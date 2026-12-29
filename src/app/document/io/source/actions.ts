import { createEventHook } from '@vueuse/core'

import type { Editor, EditorState } from '@open-pencil/core'
import {
  exportFigFile,
  exportFigFileStream,
  figThumbnailPageId
} from '@open-pencil/core/io/formats/fig'
import type { SceneGraph } from '@open-pencil/scene-graph'
import { createDeferred } from '@open-pencil/std/async'

import { createAutosave } from '@/app/document/autosave'
import { downloadBlob } from '@/app/document/io/browser'
import { isFileWriteRefused } from '@/app/document/io/capability'
import { createDocumentChanges } from '@/app/document/io/changes'
import {
  documentFileName,
  documentNameFromFigPath,
  downloadNameFromPath,
  figDownloadName,
  isFigArchiveName,
  isOpenPencilName,
  nativeFileName
} from '@/app/document/io/names'
import {
  canKeepNativeCover,
  createNativeWriter,
  nativeDocumentBlob
} from '@/app/document/io/openpencil'
import { createSaveActions } from '@/app/document/io/save/actions'
import { startSaveProgress } from '@/app/document/io/save/feedback'
import { chooseNativeTarget, chooseTauriFigSavePath } from '@/app/document/io/save/targets'
import { createDocumentSourceState } from '@/app/document/io/source/state'
import type { DocumentSourceAccess } from '@/app/document/io/types'
import { saveTauriFile } from '@/app/document/io/write'
import { createDocumentRecovery } from '@/app/document/recovery'
import { createRecoveryCover } from '@/app/document/recovery/cover'
import { recoveryEnabled } from '@/app/document/recovery/preferences'
import { storageLocationOf } from '@/app/integrations/storage/location'
import { storageKeepsComments } from '@/app/integrations/storage/providers'
import type { StorageDocumentBinding, StorageLocation } from '@/app/integrations/storage/types'
import { cacheRecentFileCover, drawHomeCardCover, rememberRecentFile } from '@/app/recent-files'
import { createCanvasId } from '@/app/storage/id'
import { isTauri } from '@/app/tauri/env'
import { trackDocumentFormat } from '@/app/telemetry'

type DocumentSourceState = EditorState & {
  documentName: string
  autosaveEnabled: boolean
  roomKeepsEdits: boolean
}

export { createDocumentSourceState }

type DocumentSourceOptions = DocumentSourceAccess & {
  editor: Editor
  state: DocumentSourceState
  stopWatchingFile: () => void
  startWatchingFile: () => Promise<void>
  getRenderer: () => Editor['renderer']
}

export function createDocumentSourceActions({
  editor,
  state,
  stopWatchingFile,
  startWatchingFile,
  getFileHandle,
  setFileHandle,
  getFilePath,
  setFilePath,
  getDownloadName,
  setDownloadName,
  getStorageBinding,
  setStorageBinding,
  hasWritableSource,
  setSourceIdentity,
  getSavedVersion,
  setSavedVersion,
  setLastWriteTime,
  getRenderer
}: DocumentSourceOptions) {
  const changes = createDocumentChanges(editor)

  /** Runs a save, marking the revision it started from saved if it succeeds, releasing it if not. */
  async function saveAndTrack(save: () => Promise<boolean>) {
    const revision = changes.capture()
    let saved = false
    try {
      saved = await save()
    } finally {
      if (saved) changes.markSaved(revision)
      else changes.release(revision)
    }
    return saved
  }

  function figExportOptions() {
    const renderer = getRenderer()
    return {
      ck: renderer?.ck,
      renderer: renderer ?? undefined,
      pageId: state.currentPageId,
      documentName: state.documentName
    }
  }

  /**
   * The document as its next save writes it. Storage that keeps comments itself, as Cloud does,
   * gets the file without them; every other target, a download included, keeps them.
   */
  function buildFigStream() {
    const withoutComments = storageKeepsComments(getStorageBinding()?.providerId)
    return exportFigFileStream(editor.graph, { ...figExportOptions(), withoutComments })
  }

  /**
   * A write changes the file's time, which keys its Home preview, so the sharp cover is drawn
   * again for it; without it Home falls back to the small cover inside the file. An edit made
   * while `version` was being written is not in the file, so the cover is left to the next save.
   */
  function recacheRecentCover(version: number) {
    const path = getFilePath()
    const renderer = getRenderer()
    if (!path || !renderer || !isFigArchiveName(path)) return
    if (changes.revision() !== version) return
    void cacheRecentFileCover(path, editor.graph, renderer).catch((error: unknown) => {
      console.warn('[Recent files] Could not cache the preview after saving', error)
    })
  }

  async function buildRecoveryFigFile() {
    const stream = await exportFigFileStream(editor.graph, {
      pageId: state.currentPageId,
      documentName: state.documentName
    })
    return new Response(stream).blob()
  }

  const pendingNativeSaves = new Set<Promise<void>>()
  const documentCover = createRecoveryCover(editor, () => {
    const renderer = getRenderer()
    return renderer ? drawHomeCardCover(editor.graph, renderer) : null
  })

  async function nativeCover(graph: SceneGraph) {
    if (graph !== editor.graph || !getRenderer()) return undefined
    try {
      const pageId = figThumbnailPageId(graph.getPages())
      if (!pageId) return null
      if (canKeepNativeCover(graph, pageId)) return undefined
      if (!(await editor.preparePageNodes(pageId)) || graph !== editor.graph) return undefined
      return documentCover()
    } catch (error) {
      console.warn('[Recent files] Could not draw the document thumbnail', error)
      return undefined
    }
  }

  const recovery = createDocumentRecovery({
    waitForSave: async () => {
      await Promise.all(pendingNativeSaves)
    },
    state,
    version: changes.revision,
    isEnabled: () => recoveryEnabled.value,
    buildFigFile: buildRecoveryFigFile,
    buildCover: documentCover,
    autosaves: () => hasWritableSource() && state.autosaveEnabled
  })

  const { saveFigFile, writeFile } = createSaveActions({
    state,
    version: changes.revision,
    buildFigStream,
    getFilePath,
    setFilePath,
    getFileHandle,
    setFileHandle,
    getDownloadName,
    setDownloadName,
    getStorageBinding,
    setStorageBinding,
    hasWritableSource,
    setSourceIdentity,
    setSavedVersion,
    setLastWriteTime,
    startWatchingFile: () => {
      void startWatchingFile()
    },
    onWriteSuccess: (version) => {
      recacheRecentCover(version)
      return recovery.markProtectedVersion(version)
    },
    onDownloadSuccess: (version) => recovery.markProtectedVersion(version)
  })

  const writeNative = createNativeWriter(nativeCover)

  function nativeTarget() {
    return getFileHandle() ?? (isTauri() ? getFilePath() : null)
  }

  async function saveNative(target: string | FileSystemFileHandle | null) {
    const name = nativeFileName(state.documentName)
    const targetName = typeof target === 'string' ? target : (target?.name ?? name)
    if (!isOpenPencilName(targetName)) throw new Error('Choose a file ending in .openpencil')
    const graph = editor.graph
    const version = changes.revision()
    const finished = createDeferred<undefined>()
    pendingNativeSaves.add(finished.promise)
    const progress = startSaveProgress()
    try {
      try {
        await writeNative(graph, target, (blob) => downloadBlob(blob, name, blob.type), progress)
      } catch (error) {
        if (!target || typeof target === 'string' || !isFileWriteRefused(error)) throw error
        await writeNative(
          graph,
          null,
          (blob) => downloadBlob(blob, targetName, blob.type),
          progress
        )
        target = null
      }
      if (graph !== editor.graph) return false
      stopWatchingFile()
      setStorageBinding(null)
      const path = typeof target === 'string' ? target : null
      const handle = typeof target === 'string' ? null : target
      setFilePath(path)
      setFileHandle(handle)
      setDownloadName(nativeFileName(documentNameFromFigPath(targetName)))
      setSourceIdentity({ path, handle })
      state.documentName = documentNameFromFigPath(targetName)
      setSavedVersion(version)
      setLastWriteTime(Date.now())
      if (path) rememberRecentFile(path, state.documentKind)
      if (target) void startWatchingFile()
      await recovery
        .markProtectedVersion(version)
        .catch((error: unknown) => console.warn('[Recovery] Cleanup after save failed', error))
      return true
    } finally {
      pendingNativeSaves.delete(finished.promise)
      finished.resolve(undefined)
      progress.end()
    }
  }

  async function saveNativeAs() {
    const graph = editor.graph
    const target = await chooseNativeTarget(state.documentName)
    return target === undefined || graph !== editor.graph
      ? false
      : saveAndTrack(() => saveNative(target))
  }

  function saveLocalDocument() {
    if (getStorageBinding()) return saveAndTrack(saveFigFile)
    const target = nativeTarget()
    if (target && isOpenPencilName(typeof target === 'string' ? target : target.name))
      return saveAndTrack(() => saveNative(target))
    return saveNativeAs()
  }

  async function exportFigDocument() {
    const name = documentFileName(state.documentName, state.documentKind)
    if (isTauri()) {
      const path = await chooseTauriFigSavePath(state.documentKind, state.documentName)
      if (!path) return false
      if (!isFigArchiveName(path)) throw new Error('Choose a Figma file extension')
      await saveTauriFile(path, await exportFigFileStream(editor.graph, figExportOptions()))
    } else {
      downloadBlob(
        await new Response(await exportFigFileStream(editor.graph, figExportOptions())).blob(),
        name,
        'application/octet-stream'
      )
    }
    return true
  }

  const autosaveFailed = createEventHook<unknown>()
  const autosave = createAutosave({
    state,
    version: changes.revision,
    getSavedVersion,
    hasWritableSource,
    saveCurrentDocument: async (version) => {
      if (getStorageBinding())
        await saveAndTrack(async () => writeFile(await buildFigStream(), version))
      else {
        const target = nativeTarget()
        if (target && isOpenPencilName(typeof target === 'string' ? target : target.name))
          await saveAndTrack(() => saveNative(target))
      }
    },
    onFailed: (error) => void autosaveFailed.trigger(error)
  })

  function markDocumentSaved() {
    changes.markSaved()
    setSavedVersion(changes.revision())
  }

  // Only names the person gives; a save's provisional name and the room's own are no rename.
  const renamed = createEventHook<string>()

  function renameDocument(name: string) {
    const trimmed = name.trim()
    if (state.hostRestrictions.readOnly || !trimmed || trimmed === state.documentName) return
    state.documentName = trimmed
    // Storage keeps the name with the document; a file's name is its path, which saving leaves as is.
    if (getStorageBinding()) changes.markChanged()
    void renamed.trigger(trimmed)
  }

  function setDocumentSource(
    fileName: string,
    sourceFormat: string,
    handle?: FileSystemFileHandle,
    path?: string
  ) {
    stopWatchingFile()
    setStorageBinding(null)
    const writable = sourceFormat === 'openpencil'
    const fileSource = writable || sourceFormat === 'fig'
    setFileHandle(fileSource ? (handle ?? null) : null)
    setFilePath(fileSource ? (path ?? null) : null)
    setDownloadName(writable ? fileName : figDownloadName(fileName, sourceFormat))
    setSourceIdentity({ handle: handle ?? null, path: path ?? null })
    markDocumentSaved()
    void recovery.markProtectedVersion(changes.revision())
    trackDocumentFormat('document_opened', sourceFormat)
    if (writable && (handle || path)) {
      void startWatchingFile()
    }
  }

  function setStorageDocumentSource(binding: StorageDocumentBinding, documentName: string) {
    stopWatchingFile()
    setFileHandle(null)
    setFilePath(null)
    setDownloadName(documentFileName(documentName, state.documentKind))
    setSourceIdentity({ handle: null, path: null })
    setStorageBinding(binding)
    state.documentName = documentName
    state.autosaveEnabled = true
    markDocumentSaved()
    void recovery.markProtectedVersion(changes.revision())
  }

  function setPlannedFilePath(path: string) {
    stopWatchingFile()
    setStorageBinding(null)
    setFileHandle(null)
    setFilePath(path)
    const downloadName = downloadNameFromPath(path)
    setDownloadName(downloadName)
    state.documentName = documentNameFromFigPath(downloadName)
  }

  let retargeting = false

  /**
   * Save to a new target; when the write fails, the document keeps the source it had. A second
   * retarget while one is in flight is refused, so a failure never restores another save's target.
   */
  async function saveToNewTarget(planTarget: () => void): Promise<boolean> {
    if (retargeting) return false
    retargeting = true
    const previous = {
      filePath: getFilePath(),
      fileHandle: getFileHandle(),
      storageBinding: getStorageBinding(),
      downloadName: getDownloadName(),
      documentName: state.documentName
    }
    const restore = () => {
      setStorageBinding(previous.storageBinding)
      setFileHandle(previous.fileHandle)
      setFilePath(previous.filePath)
      setDownloadName(previous.downloadName)
      state.documentName = previous.documentName
      if (previous.filePath || previous.fileHandle) void startWatchingFile()
    }
    planTarget()
    try {
      const saved = await saveAndTrack(saveFigFile)
      if (!saved) restore()
      return saved
    } catch (error) {
      restore()
      throw error
    } finally {
      retargeting = false
    }
  }

  async function saveFigFileToPath(path: string): Promise<boolean> {
    // Only the desktop app writes paths; a browser would fall back to a download.
    if (!isTauri()) return false
    if (isOpenPencilName(path)) return saveAndTrack(() => saveNative(path))
    if (!isFigArchiveName(path)) throw new Error('Unknown document extension')
    return saveAndTrack(async () => {
      const version = changes.revision()
      await saveTauriFile(path, await exportFigFileStream(editor.graph, figExportOptions()))
      await recovery.markProtectedVersion(version)
      return true
    })
  }

  /**
   * Hand the document to `write`, such as an MCP server saving it to a path a browser cannot
   * reach, and count it saved as a download is. Where the document saves next does not change.
   */
  async function saveDocumentCopy(
    write: (data: Uint8Array) => Promise<void>,
    format: 'fig' | 'openpencil' = 'fig'
  ): Promise<boolean> {
    const version = changes.revision()
    const bytes =
      format === 'openpencil'
        ? new Uint8Array(
            await (
              await nativeDocumentBlob(editor.graph, await nativeCover(editor.graph))
            ).arrayBuffer()
          )
        : await exportFigFile(editor.graph, figExportOptions())
    await write(bytes)
    await recovery.markProtectedVersion(version)
    return true
  }

  /** Upload the document to storage as a new stored document and keep editing it there. */
  async function saveFigFileToStorage(location: StorageLocation): Promise<boolean> {
    const saved = await saveToNewTarget(() => {
      stopWatchingFile()
      setFileHandle(null)
      setFilePath(null)
      setDownloadName(documentFileName(state.documentName, state.documentKind))
      setStorageBinding({ ...storageLocationOf(location), documentId: createCanvasId() })
    })
    if (saved) {
      setSourceIdentity({ handle: null, path: null })
      state.autosaveEnabled = true
    }
    return saved
  }

  function startWatchingCurrentFile() {
    void startWatchingFile()
  }

  function disposeDocumentIO() {
    changes.dispose()
    stopWatchingFile()
    autosave.disposeAutosave()
    recovery.disposeRecovery()
  }

  return {
    renameDocument,
    onDocumentRenamed: renamed.on,
    onAutosaveFailed: autosaveFailed.on,
    setDocumentSource,
    setStorageDocumentSource,
    setPlannedFilePath,
    saveFigFileToPath,
    saveDocumentCopy: (write: (data: Uint8Array) => Promise<void>, format?: 'fig' | 'openpencil') =>
      saveAndTrack(() => saveDocumentCopy(write, format)),
    saveFigFileToStorage,
    startWatchingCurrentFile,
    disposeDocumentIO,
    saveFigFile: saveLocalDocument,
    exportFigDocument,
    saveFigFileAs: saveNativeAs,
    hasUnsavedChanges: changes.hasUnsavedChanges,
    markDocumentSaved,
    markDocumentChanged: changes.markChanged,
    adoptChanges: changes.adopt,
    getStorageBinding,
    getRecoveryId: () => recovery.getRecoveryId(),
    adoptRecoverySnapshot: (id: string) => {
      changes.markChanged()
      return recovery.adoptRecoverySnapshot(id)
    },
    persistRecoveryNow: (beforeReload = false) =>
      recovery.persistNow(beforeReload && !!getFilePath() && isTauri()),
    discardRecovery: () => recovery.discardRecovery()
  }
}
