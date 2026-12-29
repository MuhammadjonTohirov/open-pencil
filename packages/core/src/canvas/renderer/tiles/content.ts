import type { SceneGraph } from '@open-pencil/scene-graph'

import { ResourceCache } from '#core/cache/resource'
import {
  nodeRequiresAtomicChunk,
  RenderChunkIndex,
  type RenderChunkPictureCache
} from '#core/canvas/renderer/chunks'

import type { TileImageCache } from './cache'
import {
  applyInvalidations,
  applyStructureChanges,
  MAX_INCREMENTAL_STRUCTURE_CHANGES,
  type PageTiles,
  type PendingInvalidation,
  type PendingStructureChange
} from './structure'

/** Keep recent pages' spatial indexes. Their raster tiles all share the renderer's byte budget. */
const MAX_INDEXED_PAGES = 4

interface IndexedPage extends PageTiles {
  paint: string
  generation: number
  changes: Map<string, PendingInvalidation>
  structure: PendingStructureChange[]
  changedAt: number
}

export class TilePageContent {
  private readonly pages: ResourceCache<string, IndexedPage>
  private graph: SceneGraph | null = null
  private current: IndexedPage | null = null

  constructor(
    private readonly now: () => number,
    private readonly pictureCache: RenderChunkPictureCache,
    private readonly tileCache: TileImageCache
  ) {
    this.pages = new ResourceCache({
      maxEntries: MAX_INDEXED_PAGES,
      dispose: (page) => {
        page.index.dispose()
        tileCache.clearPage(page.pageId)
        if (this.current === page) this.current = null
      }
    })
  }

  get index(): RenderChunkIndex | null {
    return this.current?.index ?? null
  }

  get generation(): number {
    return this.current?.generation ?? -1
  }

  get lastChangeAt(): number {
    return this.current?.changedAt ?? Number.NEGATIVE_INFINITY
  }

  /** Remember the old bounds even if the layer is edited repeatedly before returning to its page. */
  invalidateNode(nodeId: string, graph?: SceneGraph, keepPreview = false): void {
    for (const page of this.pages.values()) {
      if (page.structure.length > MAX_INCREMENTAL_STRUCTURE_CHANGES) continue
      const pending = page.changes.get(nodeId)
      const chunks = page.index.getChunksDependingOnNode(nodeId)
      if (!chunks.length) continue
      const node = graph?.getNode(nodeId)
      if (
        !keepPreview &&
        graph &&
        node &&
        page.index
          .getChunksForNode(nodeId)
          .some((chunk) => chunk.interruptible === nodeRequiresAtomicChunk(graph, node))
      ) {
        this.recordStructure(page, nodeId, node.parentId)
      } else if (!pending || (!keepPreview && pending.keepPreview)) {
        page.changes.set(nodeId, {
          nodeId,
          keepPreview,
          previousBounds: chunks.map(({ minX, minY, maxX, maxY }) => ({ minX, minY, maxX, maxY }))
        })
      }
    }
  }

  /** A reparent reports each parent, so both the old and new pages update their own tiles. */
  invalidateStructure(nodeId: string, parentId?: string | null): void {
    if (!this.graph) return
    if (this.pages.has(nodeId) && !this.graph.getNode(nodeId)) this.pages.delete(nodeId)
    const pageId = this.graph.pageOf(parentId ?? nodeId)
    const page = pageId ? this.pages.peek(pageId) : undefined
    if (page) this.recordStructure(page, nodeId, parentId ?? null)
  }

  private recordStructure(page: IndexedPage, nodeId: string, parentId: string | null) {
    // One beyond the limit means rebuild on return. Later edits need no more records.
    if (page.structure.length <= MAX_INCREMENTAL_STRUCTURE_CHANGES)
      page.structure.push({ nodeId, parentId })
  }

  hasPendingWork(): boolean {
    return !!this.current && (this.current.changes.size > 0 || this.current.structure.length > 0)
  }

  /** Changes since the last drawn frame belong to their page even while another is on screen. */
  sync(
    graph: SceneGraph,
    pageId: string | null,
    generation: number,
    paint: string,
    resetView: () => void
  ): void {
    if (graph !== this.graph) {
      this.reset()
      this.graph = graph
    }
    if (!pageId) {
      if (this.current) resetView()
      this.current = null
      return
    }
    let page = this.pages.get(pageId)
    const rebuild =
      page &&
      (page.paint !== paint ||
        (page.structure.length > 0 &&
          !applyStructureChanges(page, graph, page.structure, generation)))
    if (!page || this.current !== page || rebuild) resetView()
    if (rebuild) {
      this.pages.delete(pageId)
      page = undefined
    }
    if (!page) {
      page = {
        pageId,
        paint,
        generation,
        index: RenderChunkIndex.build(graph, pageId).index,
        tileCache: this.tileCache,
        pictureCache: this.pictureCache,
        changedAt: Number.NEGATIVE_INFINITY,
        changes: new Map(),
        structure: []
      }
      this.pages.set(pageId, page)
    } else {
      if (page.changes.size || page.structure.length) page.changedAt = this.now()
      if (page.changes.size || page.generation !== generation)
        applyInvalidations(page, graph, [...page.changes.values()], generation)
      page.changes.clear()
      page.structure.length = 0
      page.generation = generation
    }
    this.current = page
  }

  reset(): void {
    this.pages.clear()
    this.current = null
    this.graph = null
  }
}
