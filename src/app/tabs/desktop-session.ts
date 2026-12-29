import { invoke } from '@tauri-apps/api/core'
import { until, useDocumentVisibility, useSessionStorage, useWindowFocus } from '@vueuse/core'
import * as v from 'valibot'
import { computed, ref, watch, watchEffect, type Ref } from 'vue'

import { recoveryEnabled } from '@/app/document/recovery/preferences'
import { recoverySessionId } from '@/app/document/recovery/session'
import { openFileFromPath } from '@/app/shell/menu/files'
import { openingDocumentPath } from '@/app/tabs/open/file'
import { listRecoverySnapshots, restoreRecoverySnapshot } from '@/app/tabs/open/recovery'
import {
  activeTab,
  createHomeTab,
  getTabForStore,
  getTabsSnapshot,
  switchTab
} from '@/app/tabs/state'

const desktopSessionSchema = v.object({
  sessionId: v.string(),
  inactive: v.optional(v.boolean(), false),
  active: v.nullable(v.string()),
  documents: v.array(
    v.object({
      id: v.string(),
      pageId: v.string(),
      path: v.nullable(v.string()),
      dirty: v.boolean(),
      name: v.string()
    })
  )
})

type DesktopSession = v.InferOutput<typeof desktopSessionSchema>

function currentWorkspace(inactive: boolean): DesktopSession {
  return {
    sessionId: recoverySessionId,
    inactive,
    active: activeTab.value?.kind === 'document' ? activeTab.value.store.getRecoveryId() : null,
    documents: getTabsSnapshot().flatMap(({ kind, store }) => {
      if (kind !== 'document' || store.getStorageBinding()) return []
      const path =
        store.getDocumentFilePath() ?? store.getSourceIdentity().path ?? openingDocumentPath(store)
      const dirty = store.hasUnsavedChanges()
      if (!path && !dirty) return []
      return [
        {
          id: store.getRecoveryId(),
          pageId: store.state.currentPageId,
          path,
          dirty,
          name: store.state.documentName
        }
      ]
    })
  }
}

/** Reopen only files and recovery copies from this window. Other windows own their own copies. */
async function reopenWorkspace(
  session: DesktopSession,
  report: (name: string, error: unknown) => void
) {
  const needsRecovery =
    recoveryEnabled.value && session.documents.some((document) => document.dirty)
  const snapshots = needsRecovery ? await listRecoverySnapshots() : []
  const owned = new Set(
    snapshots.filter((copy) => copy.sessionId === session.sessionId).map((copy) => copy.id)
  )
  let focus: string | undefined
  for (const doc of session.documents) {
    try {
      let store
      if (doc.dirty && owned.has(doc.id)) store = await restoreRecoverySnapshot(doc.id, doc.pageId)
      else if (doc.path) store = await openFileFromPath(doc.path, doc.pageId)
      if (store && doc.id === session.active) focus = getTabForStore(store)?.id
    } catch (error) {
      report(doc.name, error)
    }
  }
  if (focus) switchTab(focus)
  else if (session.active === null) createHomeTab()
}

function useInactiveWindow() {
  const visibility = useDocumentVisibility()
  const focused = useWindowFocus()
  return computed(() => visibility.value === 'hidden' || !focused.value)
}

/** Session storage belongs to this webview and survives WebKit replacing its content process. */
export function useDesktopTabSession(
  saved = useSessionStorage<string | null>('open-pencil:desktop-tabs', null, {
    writeDefaults: false,
    listenToStorageChanges: false,
    flush: 'sync'
  }),
  takeProcessTermination = () =>
    invoke<boolean>('take_editor_process_termination').catch(() => true),
  inactive: Readonly<Ref<boolean>> = useInactiveWindow()
) {
  const tracking = ref(false)
  function persistWorkspace() {
    if (!tracking.value) return
    const workspace = currentWorkspace(inactive.value)
    saved.value = workspace.documents.length ? JSON.stringify(workspace) : null
  }
  // Let an edit finish updating its undo and dirty state before storing the manifest.
  watchEffect(persistWorkspace)
  // WebKit can suspend immediately on lock, before the next Vue flush.
  watch(inactive, persistWorkspace, { flush: 'sync' })

  return async (resume: boolean, report: (name: string, error: unknown) => void) => {
    const previous = saved.value
    try {
      const terminated = await takeProcessTermination()
      const session = v.safeParse(v.pipe(v.string(), v.parseJson(), desktopSessionSchema), previous)
      if (terminated && (!session.success || !session.output.inactive)) {
        saved.value = null
        createHomeTab()
        return
      }
      if (resume && session.success && terminated && inactive.value)
        await until(inactive).toBe(false)
      // A second failure during the reopen lands on Home. Until the user returns, the
      // replacement page keeps the manifest without allocating the document again.
      saved.value = null
      if (resume && session.success) await reopenWorkspace(session.output, report)
    } finally {
      tracking.value = true
    }
  }
}
