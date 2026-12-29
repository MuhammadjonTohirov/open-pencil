import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { createGridScene } from '#core-tests/canvas/renderer/tiles/helpers'

import { getCanvasKit } from '@open-pencil/core/canvaskit'
import { comparePNGs, createCanvasKitRasterCodec } from '@open-pencil/core/io/formats/raster'
import { expectDefined } from '@open-pencil/test-support/assert'

import { RenderChunkIndex, RenderChunkPictureCache } from '#core/canvas/renderer/chunks'
import { renderTile, TileImageCache, TileSurfacePool } from '#core/canvas/renderer/tiles'
import { drawPresentation, resolveVisible } from '#core/canvas/renderer/tiles/presentation'

test('a zoom reversal keeps every cached part of a screen visible', async () => {
  const ck = await getCanvasKit()
  const { graph, renderer, pageId, surface } = createGridScene(ck)
  const { index } = RenderChunkIndex.build(graph, pageId)
  const pictures = new RenderChunkPictureCache()
  const pool = new TileSurfacePool()
  const cache = new TileImageCache()
  try {
    // Previous zoom levels cover three different parts of the new tile.
    for (const [level, x, y] of [
      [2, 0, 0],
      [3, 2, 0],
      [4, 0, 2]
    ]) {
      const key = { pageId, level, x, y }
      cache.install(expectDefined(renderTile(renderer, graph, index, key, pictures, pool)), 1)
    }
    const key = { pageId, level: 1, x: 0, y: 0 }
    const visible = [{ key, tile: null }]
    const presentation = resolveVisible(cache, visible, pageId, 1, index.bounds(), true)
    expect(presentation.fallback[0]?.tiles).toHaveLength(3)
    expect(presentation.uncoveredContent).toBe(1)

    const canvas = surface.getCanvas()
    canvas.clear(ck.WHITE)
    canvas.scale(0.25, 0.25)
    drawPresentation(renderer, canvas, presentation)
    surface.flush()
    const image = surface.makeImageSnapshot([0, 0, 128, 128])
    try {
      const png = expectDefined(image.encodeToBytes())
      const snapshot = join(import.meta.dir, 'snapshots', 'partial-zoom-coverage.png')
      const reference = await Bun.file(snapshot).bytes()
      const comparison = comparePNGs(createCanvasKitRasterCodec(ck), reference, png, {
        threshold: 0
      })
      expect(comparison).toMatchObject({ width: 128, height: 128, changedPixels: 0 })
    } finally {
      image.delete()
    }
  } finally {
    cache.clear()
    pool.clear()
    pictures.clear()
    index.dispose()
    renderer.destroy()
  }
})
