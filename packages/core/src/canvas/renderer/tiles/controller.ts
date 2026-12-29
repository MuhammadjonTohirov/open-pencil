import type { Canvas } from '@open-pencil/canvaskit'
import type { SceneGraph } from '@open-pencil/scene-graph'
import { intersectVisualBounds } from '@open-pencil/scene-graph/geometry'

import { type RenderChunkIndex, RenderChunkPictureCache } from '#core/canvas/renderer/chunks'
import { rendererNow } from '#core/canvas/renderer/clock'
import type { SkiaRenderer } from '#core/canvas/renderer/skia'

import {
  type CachedTile,
  TileImageCache,
  viewportTileBytes,
  viewportTileCacheBudget,
  type TileMemory
} from './cache'
import { TilePageContent } from './content'
import { TileCostModel } from './cost'
import {
  exactTileLevel,
  type TileKey,
  tileKeysForWorldBounds,
  tileLevel,
  tileWorldBounds,
  type TileWorldBounds
} from './geometry'
import { type TilePlan, planTiles, type TilePlanOptions } from './planner'
import {
  drawPresentation,
  drawTransformPreview,
  resolveVisible,
  type VisiblePresentation
} from './presentation'
import {
  childTileKeys,
  deleteRenderedTile,
  downsampleTile,
  estimateTileCost,
  recordTilePictures,
  renderTile,
  tileJobResult
} from './render'
import {
  emptyTileSchedulerMetrics,
  TileScheduler,
  type TileJob,
  type TileSchedulerMetrics
} from './scheduler'
import {
  addBackgroundStages,
  dropBackgroundStages,
  plannedTileLevels,
  tileStageLevels
} from './stages'
import { TileSurfacePool } from './surface-pool'
import { emitTileCoverageComplete, emitTileFrameTrace } from './telemetry'

const TILE_FRAME_BUDGET_MS = 8
/** Tile work per frame while the viewport moves, leaving the rest to input and presentation. */
const NAVIGATION_TILE_BUDGET_MS = 2
/** The one tile a moving frame may still afford past its budget; dearer tiles wait for idle. */
const NAVIGATION_FIRST_TILE_LIMIT_MS = 4
const MAXIMUM_TILE_JOBS_PER_FRAME = 128
const TILE_OVERSCAN = 1
/**
 * How long after a content change the background stages wait: an edit in progress, such as
 * typing, invalidates the page copy and the backdrop under it at every keystroke, and a coarse
 * tile over thousands of chunks costs a frame or more to render from the scene, so they are
 * rebuilt once the content has been still for this long.
 */
const BACKGROUND_QUIET_MS = 300
export interface TiledSceneFrameResult {
  /** Every visible tile exists at the current level. */
  covered: boolean
  /** Visible tiles are still outstanding: settlement waits for this. */
  pending: boolean
  /**
   * Work beyond the visible tiles remains, the overscan ring, the page copy, the pyramid, or
   * the backdrop ring, which only proceeds in frames, so the caller should keep scheduling them.
   */
  backgroundPending: boolean
  metrics: TileSchedulerMetrics
  /** Tiles of other levels drawn, scaled, where the current level has none yet. */
  fallbackTileCount: number
  /** Visible tile areas no level covers; they show the page colour until their tiles render. */
  uncoveredAreaCount: number
  /** Those of the uncovered areas that lie over the page's content rather than empty canvas. */
  uncoveredContentAreaCount: number
}

export interface TiledSceneControllerOptions {
  /** The clock the scheduler's deadline and the tile cost model share. */
  now?: () => number
  /** The tile cache's byte budget for a viewport whose tiles weigh `viewportBytes`. */
  tileCacheBudget?: (viewportBytes: number, memory: TileMemory) => number
}

export class TiledSceneController {
  /**
   * Visible-level tiles rendered and kept since the controller was made, background stages left
   * out; a test reads it to prove a gesture rebuilt none.
   */
  visibleTilesRendered = 0
  private readonly now: () => number
  private navigationGeneration = -1
  private navigationActive = false
  private cancelledJobs = 0
  private lastCoveredGeneration = ''
  private lastLevel: number | null = null
  /**
   * The level whose visible tiles have all been presented at once. Another level's tiles are
   * held back where cached pixels cover them until every visible one exists, so a zoom can
   * sharpen in one frame. Elsewhere a ready tile fills the hole immediately. The level
   * once committed, tiles a pan reveals or an edit renews present as they land.
   */
  private committedLevel: number | null = null
  /** The page being transformed, through the first complete tiled frame after release. */
  private transformPage: string | null = null
  /** A completed fit-to-page view can supply the whole page before the background copy is ready. */
  private pageOverview: { keys: TileKey[]; level: number; bounds: TileWorldBounds } | null = null
  /**
   * Set when a frame of background work evicted a tile its own plan needs: the cache cannot hold
   * the plan, so the stages stop rather than render each other out until the view changes.
   */
  private backgroundSaturated = false
  /** The last frame withheld the background stages for the quiet spell: frames must go on. */
  private backgroundWaiting = false
  private readonly tileCacheBudget: (viewportBytes: number, memory: TileMemory) => number
  private memory: TileMemory = {}
  /** The tile bytes of the last frame's viewport, which a change of memory resizes the cache to. */
  private viewportBytes = 0
  private readonly pictureCache = new RenderChunkPictureCache()
  private readonly tileCache = new TileImageCache()
  private readonly surfacePool = new TileSurfacePool()
  private readonly scheduler: TileScheduler
  private readonly costs = new TileCostModel()
  private readonly content: TilePageContent

  constructor(options: TiledSceneControllerOptions = {}) {
    this.now = options.now ?? rendererNow
    this.tileCacheBudget = options.tileCacheBudget ?? viewportTileCacheBudget
    this.scheduler = new TileScheduler({
      now: this.now,
      budgetMs: TILE_FRAME_BUDGET_MS,
      maximumJobsPerFrame: MAXIMUM_TILE_JOBS_PER_FRAME
    })
    this.content = new TilePageContent(this.now, this.pictureCache, this.tileCache)
  }

  invalidateNode(
    nodeId: string,
    graph?: SceneGraph,
    reason: 'edit' | 'image-preview' = 'edit'
  ): void {
    this.content.invalidateNode(nodeId, graph, reason === 'image-preview')
  }

  /**
   * A structural change: `nodeId` was added, removed, moved under another parent, or changed in
   * a way that reshapes its chunks. The page child whose subtree holds it is rebuilt at the next
   * frame, with its pictures and the tiles it touched; the rest of the page keeps its tiles.
   * Without a layer, as when a document loads or is replaced, everything is dropped.
   */
  invalidateStructure(nodeId?: string, parentId?: string | null): void {
    if (nodeId === undefined) {
      this.invalidate()
      return
    }
    this.content.invalidateStructure(nodeId, parentId)
  }

  /**
   * Whether invalidations recorded since the last frame still await it. Unlike the renderer's
   * settlement flags, this is current between frames; queued background jobs do not count, as
   * settlement means the visible tiles.
   */
  hasPendingWork(): boolean {
    return this.content.hasPendingWork()
  }

  /**
   * Tells the cache what the host knows of the memory its tiles share. A hidden canvas draws no
   * frames, so the budget changes at once rather than at the next frame.
   */
  setMemory(memory: TileMemory): void {
    if (memory.hidden && !this.memory.hidden) {
      for (const key of this.pageOverview?.keys ?? []) this.tileCache.get(key)
      this.pictureCache.clear()
      this.surfacePool.clear()
    }
    if (this.memory.hidden && !memory.hidden) this.backgroundSaturated = false
    this.memory = memory
    if (this.viewportBytes > 0) {
      this.tileCache.setBudget(this.tileCacheBudget(this.viewportBytes, memory))
    }
  }

  /** The tile cache's current byte budget. */
  tileCacheBytes(): number {
    return this.tileCache.budget()
  }

  /**
   * Renders due tiles within the frame's budget and presents the viewport from the cache: exact
   * tiles where they exist, the nearest level's tiles scaled where they do not, and the page
   * colour where no level has one. During a transform, chunks whose tiles are missing draw
   * at their current positions until the final tiles are ready. Navigation keeps presenting
   * and renders under a shorter budget: the exact level while panning or paused, and quantized
   * tiles for areas the cache cannot cover while zooming. Idle time builds downsampled copies and a
   * backdrop around the viewport, so a zoom out finds scaled stand-ins.
   */
  renderFrame(
    renderer: SkiaRenderer,
    canvas: Canvas,
    graph: SceneGraph,
    contentGeneration: number,
    navigationGeneration: number,
    transforming = false
  ): TiledSceneFrameResult {
    this.navigationGeneration = navigationGeneration
    this.navigationActive = this.isNavigationActive(renderer)
    // A drop can rebuild the index while its live transform is still on screen.
    const showTransform = transforming || this.transformPage === renderer.pageId
    const { r, g, b, a } = renderer.pageColor
    const paint = `${r},${g},${b},${a}:${renderer.pageDotGrid}:${renderer.fontGeneration}`
    this.content.sync(graph, renderer.pageId, contentGeneration, paint, () => this.resetView())
    this.cancelledJobs += this.scheduler.setGeneration(navigationGeneration, contentGeneration)
    const viewport = {
      minX: -renderer.panX / renderer.zoom,
      minY: -renderer.panY / renderer.zoom,
      maxX: (-renderer.panX + renderer.viewportWidth) / renderer.zoom,
      maxY: (-renderer.panY + renderer.viewportHeight) / renderer.zoom
    }
    const index = this.content.index
    if (!index || !renderer.pageId) return this.emptyResult()

    // Reuse cached pixels while the zoom changes. Only holes need a new tile at the quantized
    // step. A pause or a pan refines the visible tiles at the exact device scale.
    const scale = renderer.zoom * renderer.dpr
    const level = exactTileLevel(scale)
    const zooming = renderer.navigationPhase === 'zoom' && level !== this.lastLevel
    const renderLevel = zooming ? tileLevel(scale) : level
    if (level !== this.lastLevel || this.navigationActive) this.backgroundSaturated = false
    this.lastLevel = level
    this.viewportBytes = viewportTileBytes(
      renderer.viewportWidth * renderer.dpr,
      renderer.viewportHeight * renderer.dpr
    )
    this.tileCache.setBudget(this.tileCacheBudget(this.viewportBytes, this.memory))
    const { planOptions, background } = this.planFrame(
      renderer,
      renderer.pageId,
      index,
      renderLevel,
      zooming,
      viewport,
      contentGeneration,
      navigationGeneration
    )
    const { metrics, next } = this.renderPlannedTiles(
      renderer,
      graph,
      index,
      planOptions,
      background
    )

    const visible = planTiles(
      this.tileCache,
      {
        pageId: renderer.pageId,
        level,
        viewport,
        overscanTiles: 0,
        navigationGeneration,
        contentGeneration,
        estimateCost: () => 0
      },
      true
    ).visible
    const bounds = index.bounds()
    const visibleContent = bounds && intersectVisualBounds(bounds, viewport)
    canvas.save()
    // Snapped to device pixels, an exact tile lands texel on pixel and copies rather than samples.
    canvas.translate(
      Math.round(renderer.panX * renderer.dpr) / renderer.dpr,
      Math.round(renderer.panY * renderer.dpr) / renderer.dpr
    )
    canvas.scale(renderer.zoom, renderer.zoom)
    const drawTransform =
      showTransform && !this.navigationActive && visible.some(({ tile }) => !tile)
    const presentation = drawTransform
      ? drawTransformPreview(renderer, canvas, graph, index, visible, this.pictureCache)
      : this.presentLevel(visible, renderer.pageId, level, visibleContent)
    this.transformPage = transforming || drawTransform ? renderer.pageId : null
    drawPresentation(renderer, canvas, presentation)
    canvas.restore()

    const covered = presentation.exact.length === visible.length
    if (covered) this.rememberOverview(renderer.pageId, level, viewport, bounds)
    emitTileFrameTrace({
      contentGeneration,
      metrics,
      tileCacheBytes: this.tileCache.byteSize(),
      tileCacheEntries: this.tileCache.size(),
      visibleTileCount: visible.length,
      presentedTileCount: presentation.exact.length,
      fallbackTileCount: presentation.fallback.length,
      uncoveredAreaCount: presentation.uncovered,
      uncoveredContentAreaCount: presentation.uncoveredContent,
      covered
    })
    if (covered) this.reportCoverage(level, contentGeneration, navigationGeneration)
    const visiblePending = next.visible.some(
      ({ tile }) => tile?.contentGeneration !== contentGeneration
    )
    return {
      covered,
      pending: visiblePending || !covered,
      backgroundPending:
        !this.navigationActive && (this.scheduler.pending() > 0 || this.backgroundWaiting),
      metrics,
      fallbackTileCount: presentation.fallback.length,
      uncoveredAreaCount: presentation.uncovered,
      uncoveredContentAreaCount: presentation.uncoveredContent
    }
  }

  private renderPlannedTiles(
    renderer: SkiaRenderer,
    graph: SceneGraph,
    index: RenderChunkIndex,
    planOptions: TilePlanOptions,
    background: boolean
  ) {
    const plan = planTiles(this.tileCache, planOptions)
    this.scheduler.enqueue(plan.jobs)
    const metrics = this.scheduler.runFrame(
      (job, remainingMs) => this.executeJob(renderer, graph, index, job, remainingMs),
      this.navigationActive ? NAVIGATION_TILE_BUDGET_MS : TILE_FRAME_BUDGET_MS,
      this.navigationActive ? NAVIGATION_FIRST_TILE_LIMIT_MS : Number.POSITIVE_INFINITY
    )
    metrics.cancelledJobs += this.cancelledJobs
    this.cancelledJobs = 0
    // A background tile that evicted one of the plan's own levels would render in circles.
    if (background && this.backgroundSaturated) {
      this.cancelledJobs += this.scheduler.discard((job) => job.priority === 'overscan')
      dropBackgroundStages(planOptions)
    }
    // A stage is planned only once the previous one is done, so the plan is taken again after
    // the frame's work to learn whether anything remains for the next frame, and to queue it.
    // While moving, only the visible tiles are planned, and the frame does not re-plan.
    const next = this.navigationActive ? plan : planTiles(this.tileCache, planOptions)
    if (!this.navigationActive) this.scheduler.enqueue(next.jobs)
    return { metrics, next }
  }

  /** A fitted view can stand in for the whole page when memory is trimmed or the view zooms. */
  private rememberOverview(
    pageId: string,
    level: number,
    viewport: TileWorldBounds,
    bounds: TileWorldBounds | null
  ) {
    if (
      bounds &&
      (this.pageOverview?.level !== level || this.pageOverview.bounds !== bounds) &&
      viewport.minX <= bounds.minX &&
      viewport.minY <= bounds.minY &&
      viewport.maxX >= bounds.maxX &&
      viewport.maxY >= bounds.maxY
    ) {
      this.pageOverview = {
        level,
        bounds,
        keys: tileKeysForWorldBounds(pageId, level, bounds)
      }
    }
  }

  private reportCoverage(level: number, contentGeneration: number, navigationGeneration: number) {
    const settledGenerationKey = `${navigationGeneration}:${contentGeneration}`
    if (!this.navigationActive && this.lastCoveredGeneration !== settledGenerationKey) {
      this.lastCoveredGeneration = settledGenerationKey
      emitTileCoverageComplete(
        level,
        contentGeneration,
        navigationGeneration,
        this.tileCache.size(),
        this.tileCache.byteSize()
      )
    }
  }

  /**
   * Sharpens a new level together where cached images cover the view. Elsewhere, a ready
   * tile can already fill a hole while its neighbours are being drawn.
   */
  private presentLevel(
    visible: TilePlan['visible'],
    pageId: string,
    level: number,
    content: TileWorldBounds | null
  ): VisiblePresentation {
    if (this.committedLevel !== level && visible.every(({ tile }) => tile !== null)) {
      this.committedLevel = level
    }
    return resolveVisible(
      this.tileCache,
      visible,
      pageId,
      level,
      content,
      this.committedLevel !== level
    )
  }

  private resetView(): void {
    this.cancelledJobs += this.scheduler.clear()
    this.backgroundSaturated = false
    this.lastCoveredGeneration = ''
    this.lastLevel = null
    this.committedLevel = null
    this.transformPage = null
    this.pageOverview = null
    this.backgroundWaiting = false
    this.costs.clear()
    this.pictureCache.clear()
  }

  invalidate(): void {
    this.resetView()
    this.content.reset()
  }

  destroy(): void {
    this.invalidate()
    this.cancelledJobs = 0
    this.navigationGeneration = -1
    this.navigationActive = false
    this.surfacePool.clear()
  }

  private isNavigationActive(renderer: SkiaRenderer): boolean {
    return (
      renderer.navigationPhase === 'pan' ||
      renderer.navigationPhase === 'zoom' ||
      renderer.navigationPhase === 'momentum' ||
      renderer.navigationPhase === 'settling'
    )
  }

  /**
   * The frame's plan options: the visible tiles and, while idle and the cache can hold them, the
   * background stages; queued jobs for other levels are discarded, and the cache counts the
   * evictions of the levels the plan needs.
   */
  private planFrame(
    renderer: SkiaRenderer,
    pageId: string,
    index: RenderChunkIndex,
    level: number,
    zooming: boolean,
    viewport: TileWorldBounds,
    contentGeneration: number,
    navigationGeneration: number
  ): { planOptions: TilePlanOptions; background: boolean } {
    // A moving zoom replans the newly exposed area. Background work resumes when input settles.
    const stages = tileStageLevels(level, index.bounds())
    const { pageBackdrop } = stages
    if (
      this.pageOverview &&
      this.pageOverview.level !== level &&
      this.pageOverview.level !== pageBackdrop?.level
    ) {
      for (const key of this.pageOverview.keys) this.tileCache.get(key)
    }
    if (pageBackdrop) this.tileCache.touchLevel(pageId, pageBackdrop.level)
    // The last complete level is what a zoom stands on until the new one is whole: at a zoom
    // from fit there is no coarser page copy, and the levels a zoom passes through would
    // otherwise evict it within a few steps and leave holes at the edges of the view.
    if (this.committedLevel !== null && this.committedLevel !== level) {
      this.tileCache.touchLevel(pageId, this.committedLevel)
    }
    this.cancelledJobs += this.scheduler.discard(
      (job) =>
        zooming ||
        (this.navigationActive && job.priority === 'overscan') ||
        (job.kind !== 'downsample' &&
          job.key.level !== level &&
          job.key.level !== stages.backdrop &&
          job.key.level !== pageBackdrop?.level)
    )
    const visibleContent = index.bounds()
    const area = visibleContent && intersectVisualBounds(visibleContent, viewport)
    let levels: number[] | undefined
    const planOptions: TilePlanOptions = {
      pageId,
      level,
      viewport,
      overscanTiles: this.backgroundSaturated || this.navigationActive ? 0 : TILE_OVERSCAN,
      navigationGeneration,
      contentGeneration,
      estimateCost: (key) =>
        estimateTileCost(
          renderer,
          index,
          this.pictureCache,
          this.costs,
          key,
          this.navigationActive
        ),
      reuseFallback: zooming,
      hasFallback: (key) => {
        if (!this.navigationActive || !area || !intersectVisualBounds(tileWorldBounds(key), area))
          return true
        levels ??= this.tileCache.fallbackLevels(pageId, level)
        return this.tileCache.findFallback(key, levels, area)?.complete === true
      }
    }
    // Background stages wait for idle, a moving frame having only its budget to give, and for
    // the content to have been still a while, so an edit in progress rebuilds the visible tiles
    // alone.
    const quiet = this.now() - this.content.lastChangeAt >= BACKGROUND_QUIET_MS
    const background = !this.navigationActive && !this.backgroundSaturated && quiet
    this.backgroundWaiting = !this.navigationActive && !this.backgroundSaturated && !quiet
    if (background) addBackgroundStages(planOptions, stages)
    this.tileCache.watchLevels(pageId, plannedTileLevels(level, stages))
    return { planOptions, background }
  }

  private executeJob(
    renderer: SkiaRenderer,
    graph: SceneGraph,
    index: RenderChunkIndex,
    job: TileJob,
    remainingMs: number
  ) {
    const startedAt = this.now()
    if (
      job.kind !== 'downsample' &&
      !recordTilePictures(renderer, graph, index, this.pictureCache, job.key, {
        now: this.now,
        remainingMs
      })
    ) {
      return { renderMs: this.now() - startedAt, overBudget: false, deferred: true }
    }
    const tile =
      job.kind === 'downsample'
        ? this.downsample(renderer, job)
        : renderTile(renderer, graph, index, job.key, this.pictureCache, this.surfacePool)
    if (!tile) return { renderMs: 0, overBudget: job.kind !== 'downsample' }
    if (job.kind !== 'downsample') {
      this.costs.record(job.key, this.now() - startedAt, tile.chunkCount)
    }
    if (
      job.navigationGeneration !== this.navigationGeneration ||
      job.contentGeneration !== this.content.generation
    ) {
      deleteRenderedTile(tile)
      return tileJobResult(tile, TILE_FRAME_BUDGET_MS)
    }
    this.tileCache.takeWatchedEvictions()
    this.tileCache.install(tile, job.contentGeneration)
    if (job.priority !== 'overscan') this.visibleTilesRendered++
    if (job.priority === 'overscan' && this.tileCache.takeWatchedEvictions() > 0) {
      this.backgroundSaturated = true
    }
    return tileJobResult(tile, TILE_FRAME_BUDGET_MS)
  }

  /** Null when a child has gone since the job was planned; the next plan decides again. */
  private downsample(renderer: SkiaRenderer, job: TileJob) {
    const children: CachedTile[] = []
    for (const childKey of childTileKeys(job.key)) {
      const child = this.tileCache.getIfPresent(childKey)
      if (!child || child.contentGeneration !== job.contentGeneration) return null
      children.push(child)
    }
    return downsampleTile(renderer, job.key, children, this.surfacePool)
  }

  /** Whether the cache holds a fresh tile for `key`. */
  isRendered(key: TileKey): boolean {
    return this.tileCache.getIfPresent(key)?.contentGeneration === this.content.generation
  }

  private emptyResult(): TiledSceneFrameResult {
    return {
      covered: false,
      pending: false,
      backgroundPending: false,
      metrics: emptyTileSchedulerMetrics(),
      fallbackTileCount: 0,
      uncoveredAreaCount: 1,
      uncoveredContentAreaCount: 1
    }
  }
}
