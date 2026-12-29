import type { Image as CKImage } from '@open-pencil/canvaskit'
import { intersectVisualBounds } from '@open-pencil/scene-graph/geometry'

import { ResourceCache } from '#core/cache/resource'

import {
  TILE_DEVICE_SIZE,
  tileKeysForWorldBounds,
  tileKeyString,
  tileWorldBounds,
  tileWorldSize,
  type TileKey,
  type TileWorldBounds
} from './geometry'
import type { RenderedTile } from './render'

export interface CachedTile {
  key: TileKey
  /** Null for a tile with nothing in it: it draws as the page colour and holds no texture. */
  image: CKImage | null
  /** Null while a sharper image is being prepared. The existing pixels still depict this layer. */
  contentGeneration: number | null
  lastUsed: number
  bytes: number
}

interface TileFallback {
  tiles: CachedTile[]
  complete: boolean
}

const DEFAULT_MAX_TILE_BYTES = 128 * 1024 * 1024
const MAXIMUM_TILE_CACHE_BYTES = 768 * 1024 * 1024
const TILE_BYTES = TILE_DEVICE_SIZE * TILE_DEVICE_SIZE * 4
/**
 * The budget holds this many viewports' worth of tiles: the visible level with its overscan
 * ring, the level a zoom just left, the pyramid, the backdrop ring, and the page copy, so idle
 * work never evicts what the next frame draws.
 */
const TILE_CACHE_VIEWPORTS = 5
/** The share of a device's memory the tiles may hold, on a device that reports its memory. */
const DEVICE_MEMORY_SHARE = 1 / 16

/** What the host knows about the memory the tiles share. */
export interface TileMemory {
  /** The device's memory in bytes, where the host can tell. */
  deviceBytes?: number
  /** The canvas is not on screen: only the tiles it showed last are kept, to show it again. */
  hidden?: boolean
}

/** The bytes of the tiles a viewport of this many device pixels can touch. */
export function viewportTileBytes(widthPx: number, heightPx: number): number {
  return (
    (Math.ceil(widthPx / TILE_DEVICE_SIZE) + 1) *
    (Math.ceil(heightPx / TILE_DEVICE_SIZE) + 1) *
    TILE_BYTES
  )
}

/**
 * The cache's byte budget for a viewport whose tiles weigh `viewportBytes`: as many viewports as
 * the background stages use, within a share of the device's memory where it is known. The
 * visible tiles always fit, or the view could never finish drawing.
 */
export function viewportTileCacheBudget(viewportBytes: number, memory: TileMemory = {}): number {
  if (memory.hidden) return viewportBytes
  const ceiling =
    memory.deviceBytes === undefined
      ? MAXIMUM_TILE_CACHE_BYTES
      : Math.min(MAXIMUM_TILE_CACHE_BYTES, memory.deviceBytes * DEVICE_MEMORY_SHARE)
  const wanted = Math.max(DEFAULT_MAX_TILE_BYTES, viewportBytes * TILE_CACHE_VIEWPORTS)
  return Math.max(viewportBytes, Math.min(ceiling, wanted))
}

/** Levels are compared by zoom distance; a finer level wins a tie, as it stays sharp scaled down. */
function compareLevelDistance(target: number) {
  return (a: number, b: number) =>
    Math.abs(Math.log2(a / target)) - Math.abs(Math.log2(b / target)) || b - a
}

/**
 * A finer level stands in for a missing tile with (ratio)² of its own, so the ratio is capped:
 * past it the lookup would enumerate thousands of keys per tile on every frame of a zoom out.
 * A coarser level always covers a tile with at most four.
 */
const MAX_FINER_FALLBACK_RATIO = 8
/** Removes the area a cached tile supplies, leaving disjoint rectangles for coarser levels. */
function coverArea(remaining: TileWorldBounds[], bounds: TileWorldBounds): boolean {
  let used = false
  for (let i = remaining.length - 1; i >= 0; i--) {
    const area = remaining[i]
    const hit = intersectVisualBounds(area, bounds)
    if (!hit) continue
    used = true
    remaining.splice(i, 1)
    if (area.minY < hit.minY) remaining.push({ ...area, maxY: hit.minY })
    if (area.maxY > hit.maxY) remaining.push({ ...area, minY: hit.maxY })
    if (area.minX < hit.minX) remaining.push({ ...hit, minX: area.minX, maxX: hit.minX })
    if (area.maxX > hit.maxX) remaining.push({ ...hit, minX: hit.maxX, maxX: area.maxX })
  }
  return used
}

export class TileImageCache {
  private readonly entries: ResourceCache<string, CachedTile>
  /** The tiles of each page by level, so fallback lookups and the pyramid walk only what exists. */
  private readonly entriesByLevel = new Map<string, Map<number, Map<string, CachedTile>>>()
  private clock = 0
  /** Levels whose evictions the controller counts: those its current plan still needs. */
  private watchedPage = ''
  private watchedLevels: ReadonlySet<number> = new Set()
  private watchedEvictions = 0

  constructor(maxBytes = DEFAULT_MAX_TILE_BYTES) {
    this.entries = new ResourceCache({
      maxWeight: maxBytes,
      // An empty tile weighs one byte: the cache refuses weightless entries.
      weight: (entry) => Math.max(1, entry.bytes),
      dispose: (entry, _id, reason) => {
        if (
          reason === 'evict' &&
          entry.key.pageId === this.watchedPage &&
          this.watchedLevels.has(entry.key.level)
        )
          this.watchedEvictions++
        this.forgetLevelEntry(entry)
        entry.image?.delete()
      }
    })
  }

  /** The byte budget; tiles past it are evicted least recently used first. */
  budget(): number {
    return this.entries.capacity
  }

  setBudget(bytes: number): void {
    if (bytes !== this.entries.capacity) this.entries.resize(bytes)
  }

  /** Counts evictions of tiles at `levels` from now on. */
  watchLevels(pageId: string, levels: ReadonlySet<number>): void {
    this.watchedPage = pageId
    this.watchedLevels = levels
  }

  /** Evictions of watched levels since the last call. */
  takeWatchedEvictions(): number {
    const count = this.watchedEvictions
    this.watchedEvictions = 0
    return count
  }

  private rememberLevelEntry(id: string, entry: CachedTile): void {
    const levels =
      this.entriesByLevel.get(entry.key.pageId) ?? new Map<number, Map<string, CachedTile>>()
    const tiles = levels.get(entry.key.level) ?? new Map<string, CachedTile>()
    tiles.set(id, entry)
    levels.set(entry.key.level, tiles)
    this.entriesByLevel.set(entry.key.pageId, levels)
  }

  private forgetLevelEntry(entry: CachedTile): void {
    const levels = this.entriesByLevel.get(entry.key.pageId)
    const tiles = levels?.get(entry.key.level)
    if (!levels || !tiles) return
    tiles.delete(tileKeyString(entry.key))
    if (tiles.size === 0) levels.delete(entry.key.level)
    if (levels.size === 0) this.entriesByLevel.delete(entry.key.pageId)
  }

  /**
   * Marks every tile of `level` as used now, so it is evicted after everything else: the page
   * copy and the last complete level are the stand-ins of last resort, and a zoom that renders
   * through the budget must not lose them to tiles it will discard at the next step.
   */
  touchLevel(pageId: string, level: number): void {
    const tiles = this.entriesByLevel.get(pageId)?.get(level)
    if (!tiles) return
    for (const id of tiles.keys()) {
      const entry = this.entries.get(id)
      if (entry) entry.lastUsed = ++this.clock
    }
  }

  /** The cached tiles of one level of a page, in no particular order. */
  tilesAtLevel(pageId: string, level: number): Iterable<CachedTile> {
    return this.entriesByLevel.get(pageId)?.get(level)?.values() ?? []
  }

  /** The levels `findFallback` may draw from for a page shown at `level`, nearest first. */
  fallbackLevels(pageId: string, level: number): number[] {
    return [...(this.entriesByLevel.get(pageId)?.keys() ?? [])]
      .filter((candidate) => candidate < level || candidate / level <= MAX_FINER_FALLBACK_RATIO)
      .filter((candidate) => candidate !== level)
      .sort(compareLevelDistance(level))
  }

  /**
   * Covers a missing tile with the nearest cached pixels at each point. A farther level only
   * contributes if it fills a remaining hole. Draw it first so the sharper stand-ins stay on top.
   */
  findFallback(
    key: TileKey,
    levels: number[],
    content: TileWorldBounds | null = null
  ): TileFallback | null {
    const bounds = tileWorldBounds(key)
    // A tile off the page keeps its own area.
    const area = content ? (intersectVisualBounds(bounds, content) ?? bounds) : bounds
    // Shrink by a hair so a boundary shared with the next tile does not ask for that tile too.
    const inset = {
      minX: area.minX + 1e-6,
      minY: area.minY + 1e-6,
      maxX: area.maxX - 1e-6,
      maxY: area.maxY - 1e-6
    }
    const remaining = [inset]
    const tiles: CachedTile[] = []
    for (const level of levels) {
      for (const candidate of tileKeysForWorldBounds(key.pageId, level, inset)) {
        const entry = this.getIfPresent(candidate)
        if (entry && coverArea(remaining, tileWorldBounds(candidate))) {
          this.get(candidate)
          tiles.push(entry)
        }
      }
      if (remaining.length === 0) break
    }
    return tiles.length ? { tiles: tiles.reverse(), complete: remaining.length === 0 } : null
  }

  get(key: TileKey): CachedTile | null {
    const id = tileKeyString(key)
    const entry = this.entries.get(id)
    if (!entry) return null
    entry.lastUsed = ++this.clock
    return entry
  }

  getIfPresent(key: TileKey): CachedTile | null {
    return this.entries.peek(tileKeyString(key)) ?? null
  }

  install(tile: RenderedTile, contentGeneration: number): CachedTile | null {
    const id = tileKeyString(tile.key)
    const entry: CachedTile = {
      key: tile.key,
      image: tile.image,
      contentGeneration,
      lastUsed: ++this.clock,
      bytes: tile.image ? tile.image.width() * tile.image.height() * 4 : 0
    }
    if (!this.entries.set(id, entry)) {
      entry.image?.delete()
      return null
    }
    this.rememberLevelEntry(id, entry)
    return entry
  }

  /** Release this page's images when its chunk index is evicted. */
  clearPage(pageId: string): void {
    for (const tiles of this.entriesByLevel.get(pageId)?.values() ?? [])
      for (const id of tiles.keys()) this.entries.delete(id)
  }

  invalidateBounds(
    pageId: string,
    bounds: TileWorldBounds,
    contentGeneration: number,
    keepPreview = false
  ): number {
    let invalidated = 0
    for (const tiles of this.entriesByLevel.get(pageId)?.values() ?? [])
      for (const [id, entry] of tiles) {
        const size = tileWorldSize(entry.key.level)
        const minX = entry.key.x * size
        const minY = entry.key.y * size
        if (
          minX >= bounds.maxX ||
          minY >= bounds.maxY ||
          minX + size <= bounds.minX ||
          minY + size <= bounds.minY
        ) {
          if (entry.contentGeneration !== null) entry.contentGeneration = contentGeneration
          continue
        }
        if (keepPreview) entry.contentGeneration = null
        else this.entries.delete(id)
        invalidated++
      }
    return invalidated
  }

  advanceGeneration(pageId: string, contentGeneration: number): void {
    for (const tiles of this.entriesByLevel.get(pageId)?.values() ?? [])
      for (const entry of tiles.values())
        if (entry.contentGeneration !== null) entry.contentGeneration = contentGeneration
  }

  clear(): void {
    this.entries.clear()
  }

  size(): number {
    return this.entries.size
  }

  byteSize(): number {
    return this.entries.weight
  }
}
