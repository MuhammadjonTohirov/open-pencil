import { promiseTimeout } from '@vueuse/core'

import { figThumbnailPageId } from '@open-pencil/core/io/formats/fig'

import { isFigArchiveName, isOpenPencilName } from '@/app/document/io/names'
import type { EditorStore } from '@/app/editor/session'
import {
  cacheRecentFileCover,
  loadCachedRecentFileThumbnail,
  loadRecentFileThumbnail
} from '@/app/recent-files'

/** Per open document, stops listening for its cover page to show. */
const coverThumbnailListeners = new WeakMap<EditorStore, () => void>()

/** Check the native cover before presenting the page, while opening still owns the canvas. */
export async function hasNativeFileCover(path?: string): Promise<boolean | undefined> {
  if (!path || !isOpenPencilName(path)) return undefined
  try {
    return !!(await loadRecentFileThumbnail(path))
  } catch (error) {
    console.warn('[Recent files] Could not read the document thumbnail', error)
    return false
  }
}

async function cacheOpenedFileCover(
  path: string,
  store: EditorStore,
  hasCover?: boolean
): Promise<void> {
  const graph = store.graph
  const native = isOpenPencilName(path)
  const readCover = native ? loadRecentFileThumbnail : loadCachedRecentFileThumbnail
  if (hasCover ?? Boolean(await readCover(path))) return
  // A legacy native file with no usable thumbnail gets one on open. Figma covers stay lazy.
  const thumbnailPageId = figThumbnailPageId(graph.getPages())
  if (!thumbnailPageId || (!native && thumbnailPageId !== store.state.currentPageId)) return
  for (let attempt = 0; attempt < 240 && !store.renderer; attempt++) {
    await promiseTimeout(250)
  }
  const renderer = store.renderer
  if (!renderer) {
    console.warn('[Recent files] Thumbnail skipped because the renderer was unavailable')
    return
  }
  if (graph !== store.graph || store.getSourceIdentity().path !== path) return
  if (
    native &&
    thumbnailPageId !== store.state.currentPageId &&
    !(await store.preparePageNodes(thumbnailPageId))
  )
    return
  if (graph !== store.graph || store.getSourceIdentity().path !== path) return
  if (!(await cacheRecentFileCover(path, graph, renderer))) {
    console.warn('[Recent files] Thumbnail skipped because its page was empty')
  }
}

/** Caches the cover of a file a tab shows, unless Recent files already has it. */
function refreshOpenedFileCover(path: string, store: EditorStore, hasCover?: boolean): void {
  void cacheOpenedFileCover(path, store, hasCover).catch((error) => {
    console.warn('[Recent files] Failed to cache the thumbnail', error)
  })
}

/** Caches a file's cover again each time its tab shows the cover page. */
export function watchOpenedFileCover(
  path: string | undefined,
  store: EditorStore,
  hasCover?: boolean
): void {
  forgetOpenedFileCover(store)
  if (!path || (!isFigArchiveName(path) && !isOpenPencilName(path))) return
  const thumbnailPageId = figThumbnailPageId(store.graph.getPages())
  if (!thumbnailPageId) return
  refreshOpenedFileCover(path, store, hasCover)
  coverThumbnailListeners.set(
    store,
    store.onEditorEvent('page:changed', (pageId) => {
      if (pageId !== thumbnailPageId) return
      refreshOpenedFileCover(path, store)
    })
  )
}

/** Stops caching the cover of the document `store` shows, as its tab goes. */
export function forgetOpenedFileCover(store: EditorStore): void {
  coverThumbnailListeners.get(store)?.()
  coverThumbnailListeners.delete(store)
}
