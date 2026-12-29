import { beforeAll, expect, test } from 'bun:test'

import {
  color,
  createGridScene,
  isPending,
  pixelAt,
  renderFramesWhile,
  stillController
} from '#core-tests/canvas/renderer/tiles/helpers'

import { getCanvasKit } from '@open-pencil/core/canvaskit'
import { SceneGraph } from '@open-pencil/scene-graph'

let ck: Awaited<ReturnType<typeof getCanvasKit>>
beforeAll(async () => {
  ck = await getCanvasKit()
})

test('revisiting a page uses its exact tiles and redraws only the tile edited while away', () => {
  const { graph, renderer, surface, pageId } = createGridScene(ck)
  const other = graph.addPage('Second')
  graph.createNode('RECTANGLE', other.id, { width: 80, height: 80, fills: color(0, 1, 0) })
  const controller = stillController()
  const show = (id: string, generation: number) => {
    renderer.pageId = id
    surface.getCanvas().clear(ck.WHITE)
    const result = renderFramesWhile(controller, { renderer, graph }, 12, isPending, generation)
    expect(result.covered).toBe(true)
    expect(result.pending).toBe(false)
  }
  try {
    show(pageId, 1)
    expect(pixelAt(ck, surface, 40, 40)).toEqual([51, 102, 204, 255])
    renderer.pageColor = { r: 0, g: 0, b: 0, a: 1 }
    show(other.id, 2)
    expect(pixelAt(ck, surface, 40, 40)).toEqual([0, 255, 0, 255])
    renderer.pageColor = { r: 1, g: 1, b: 1, a: 1 }
    const before = controller.visibleTilesRendered
    show(pageId, 3)
    expect(controller.visibleTilesRendered).toBe(before)
    expect(pixelAt(ck, surface, 40, 40)).toEqual([51, 102, 204, 255])
    renderer.pageColor = { r: 0, g: 0, b: 0, a: 1 }
    show(other.id, 4)
    const square = graph.getChildren(pageId)[0]
    graph.updateNode(square.id, { fills: color(1, 0, 0) })
    controller.invalidateNode(square.id, graph)
    renderer.pageColor = { r: 1, g: 1, b: 1, a: 1 }
    const edited = controller.visibleTilesRendered
    show(pageId, 5)
    expect(controller.visibleTilesRendered - edited).toBe(1)
    expect(pixelAt(ck, surface, 40, 40)).toEqual([255, 0, 0, 255])
    expect(pixelAt(ck, surface, 640, 40)).toEqual([51, 102, 204, 255])
  } finally {
    controller.destroy()
    renderer.destroy()
  }
})

test('moving a layer between cached pages updates both, and deleting it removes its pixels', () => {
  const { graph, renderer, surface, pageId } = createGridScene(ck)
  const other = graph.addPage('Second')
  const square = graph.getChildren(pageId)[0]
  const controller = stillController()
  const show = (id: string, generation: number) => {
    const before = controller.visibleTilesRendered
    renderer.pageId = id
    surface.getCanvas().clear(ck.WHITE)
    expect(
      renderFramesWhile(controller, { renderer, graph }, 12, isPending, generation).covered
    ).toBe(true)
    return controller.visibleTilesRendered - before
  }
  try {
    show(pageId, 1)
    show(other.id, 2)
    graph.reparentNode(square.id, other.id)
    controller.invalidateStructure(square.id, pageId)
    controller.invalidateStructure(square.id, other.id)
    expect(show(pageId, 3)).toBe(1)
    expect(pixelAt(ck, surface, 40, 40)).toEqual([255, 255, 255, 255])
    expect(pixelAt(ck, surface, 640, 40)).toEqual([51, 102, 204, 255])
    expect(show(other.id, 4)).toBe(1)
    expect(pixelAt(ck, surface, 40, 40)).toEqual([51, 102, 204, 255])
    show(pageId, 5)
    graph.deleteNode(square.id)
    controller.invalidateStructure(square.id, other.id)
    expect(show(other.id, 6)).toBe(1)
    expect(pixelAt(ck, surface, 40, 40)).toEqual([255, 255, 255, 255])
  } finally {
    controller.destroy()
    renderer.destroy()
  }
})

test('an evicted page or a new document cannot reuse its old pixels', () => {
  const { graph, renderer, surface, pageId } = createGridScene(ck)
  const controller = stillController()
  const show = (scene: SceneGraph, id: string) => {
    renderer.pageId = id
    surface.getCanvas().clear(ck.WHITE)
    expect(renderFramesWhile(controller, { renderer, graph: scene }, 12, isPending).covered).toBe(
      true
    )
  }
  try {
    show(graph, pageId)
    for (let i = 0; i < 8; i++) show(graph, graph.addPage('Another page').id)
    const before = controller.visibleTilesRendered
    show(graph, pageId)
    expect(controller.visibleTilesRendered).toBeGreaterThan(before)
    expect(pixelAt(ck, surface, 40, 40)).toEqual([51, 102, 204, 255])
    const replacement = new SceneGraph()
    const page = replacement.createNodeWithId(pageId, 'CANVAS', replacement.rootId)
    replacement.createNode('RECTANGLE', page.id, { width: 80, height: 80, fills: color(0, 1, 0) })
    show(replacement, page.id)
    expect(pixelAt(ck, surface, 40, 40)).toEqual([0, 255, 0, 255])
  } finally {
    controller.destroy()
    renderer.destroy()
  }
})
