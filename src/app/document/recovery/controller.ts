import { watchDebounced } from '@vueuse/core'
import { shallowRef, watch, type WatchHandle } from 'vue'

import { recoverySessionId } from '@/app/document/recovery/session'
import { getRecoveryStore } from '@/app/document/recovery/store'
import type { RecoverySnapshotInput, RecoveryStore } from '@/app/document/recovery/types'
import { createCanvasId } from '@/app/storage/id'

interface DocumentRecoveryOptions {
  state: { documentName: string }
  /** The document's content revision; rendering and layout do not advance it. */
  version: () => number
  buildFigFile: () => Promise<RecoverySnapshotInput['figBytes']> | Uint8Array
  /** The copy's Home card cover, drawn with the document as `buildFigFile` writes it. */
  waitForSave?: () => Promise<void>
  buildCover?: () => Uint8Array | null
  /**
   * Whether autosave writes the document's edits to its own source, which then keeps them; a file
   * saved only by hand still needs a recovery copy of what is unsaved.
   */
  autosaves: () => boolean
  isEnabled?: () => boolean
  store?: RecoveryStore
  recoveryId?: string
}

export interface DocumentRecoveryController {
  getRecoveryId(): string
  adoptRecoverySnapshot(id: string): Promise<void>
  persistNow(includeAutosaved?: boolean): Promise<void>
  markProtectedVersion(version: number): Promise<void>
  discardRecovery(): Promise<void>
  disposeRecovery(): void
}

export function createDocumentRecovery({
  state,
  version: currentVersion,
  buildFigFile,
  buildCover,
  waitForSave,
  autosaves,
  isEnabled = () => true,
  store = getRecoveryStore(),
  recoveryId = createCanvasId()
}: DocumentRecoveryOptions): DocumentRecoveryController {
  const id = shallowRef(recoveryId)
  let protectedVersion = currentVersion()
  let persistedVersion: number | null = null
  let requestedVersion = protectedVersion
  let lifecycleGeneration = 0
  let writing: Promise<void> | null = null
  let cleanup: Promise<void> = Promise.resolve()
  let disposed = false

  /** A copy without a cover still keeps the work, so a failed drawing never stops the write. */
  function drawCover(): Uint8Array | null {
    try {
      return buildCover?.() ?? null
    } catch (error) {
      console.warn('[Recovery] Could not draw the cover:', error)
      return null
    }
  }

  async function runWrites(generation: number, includeAutosaved: boolean): Promise<void> {
    if (disposed || generation !== lifecycleGeneration || !isEnabled()) return
    if ((!includeAutosaved && autosaves()) || requestedVersion === protectedVersion) return
    const version = requestedVersion
    const cover = drawCover()
    const bytes = await buildFigFile()
    if (generation !== lifecycleGeneration || (!includeAutosaved && autosaves()) || !isEnabled())
      return
    await store.write({
      id: id.value,
      sessionId: recoverySessionId,
      documentName: state.documentName,
      figBytes: bytes,
      cover
    })
    persistedVersion = version
    if (generation !== lifecycleGeneration) return
    protectedVersion = version
    if (requestedVersion !== version) await runWrites(generation, includeAutosaved)
  }

  async function persistNow(includeAutosaved = false): Promise<void> {
    if (waitForSave) await waitForSave()
    await cleanup
    if (disposed || (!includeAutosaved && autosaves()) || !isEnabled()) return
    requestedVersion = currentVersion()
    if (requestedVersion === protectedVersion) return
    if (!writing) {
      const generation = lifecycleGeneration
      writing = runWrites(generation, includeAutosaved).finally(() => {
        writing = null
      })
    }
    await writing
  }

  const stopVersionWatch: WatchHandle = watchDebounced(
    currentVersion,
    () => {
      void persistNow().catch((error) => console.warn('[Recovery] Snapshot failed:', error))
    },
    { debounce: 3000, maxWait: 10000 }
  )

  // Edits autosave had not written yet stay unsaved once it stops, so they get a copy now rather
  // than at the next edit.
  const stopAutosaveWatch: WatchHandle = watch(autosaves, (autosaving) => {
    if (autosaving) return
    void persistNow().catch((error) => console.warn('[Recovery] Snapshot failed:', error))
  })

  const stopEnabledWatch: WatchHandle = watch(
    isEnabled,
    (enabled) => {
      if (enabled) {
        protectedVersion = currentVersion()
        requestedVersion = currentVersion()
        return
      }
      lifecycleGeneration++
      const cleanupGeneration = lifecycleGeneration
      const snapshotId = id.value
      requestedVersion = currentVersion()
      protectedVersion = currentVersion()
      const activeWrite = writing
      cleanup = cleanup
        .then(async () => {
          await activeWrite
          await store.remove(snapshotId)
          if (cleanupGeneration === lifecycleGeneration) persistedVersion = null
          return undefined
        })
        .catch((error) => console.warn('[Recovery] Failed to disable recovery:', error))
    },
    { flush: 'sync' }
  )

  async function invalidateActiveWrite(): Promise<void> {
    lifecycleGeneration++
    await Promise.all([writing, cleanup])
  }

  return {
    getRecoveryId: () => id.value,
    async adoptRecoverySnapshot(nextId) {
      const previousId = id.value
      await invalidateActiveWrite()
      id.value = nextId
      // The adopted snapshot holds the document as it is now.
      const version = currentVersion()
      protectedVersion = version
      persistedVersion = version
      requestedVersion = version
      disposed = false
      if (previousId !== nextId) await store.remove(previousId)
    },
    persistNow,
    async markProtectedVersion(version) {
      await invalidateActiveWrite()
      protectedVersion = version
      requestedVersion = currentVersion()
      if (persistedVersion == null || persistedVersion <= version) {
        await store.remove(id.value)
        persistedVersion = null
      }
    },
    async discardRecovery() {
      await invalidateActiveWrite()
      protectedVersion = currentVersion()
      persistedVersion = null
      requestedVersion = currentVersion()
      await store.remove(id.value)
    },
    disposeRecovery() {
      disposed = true
      lifecycleGeneration++
      stopVersionWatch()
      stopEnabledWatch()
      stopAutosaveWatch()
    }
  }
}
