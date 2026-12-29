import { describe, expect, test } from 'bun:test'

import { computed, ref } from 'vue'

import { createEditor } from '@open-pencil/core'
import type { SceneNode } from '@open-pencil/scene-graph'
import { createRect, firstPageId, makeSceneGraph } from '@open-pencil/test-support/scene'
import { MIXED, type MixedValue } from '@open-pencil/vue/controls/node-props'

import { createAppearanceActions, createAppearanceState } from '#vue/controls/appearance/helpers'
function appearanceState(node: SceneNode, multi = false) {
  const selected = ref<SceneNode | null>(node)
  const nodes = ref<SceneNode[]>([node])
  const isMulti = ref(multi)

  function merged<K extends keyof SceneNode>(key: K): MixedValue<SceneNode[K]> {
    const current = selected.value
    if (!current) throw new Error('Expected selected node')
    return current[key]
  }

  return createAppearanceState({
    node: computed(() => selected.value),
    nodes: computed(() => nodes.value),
    isMulti: computed(() => isMulti.value),
    merged
  })
}

function rectangle() {
  const graph = makeSceneGraph()
  return createRect(graph, firstPageId(graph))
}

describe('appearance control state', () => {
  test('keeps equal uniform corners collapsed', () => {
    const state = appearanceState(rectangle())
    expect(state.showIndependentCorners.value).toBe(false)
  })

  test('expands corners when the explicit independent flag is set', () => {
    const node = rectangle()
    node.independentCorners = true
    const state = appearanceState(node)
    expect(state.showIndependentCorners.value).toBe(true)
  })

  test('collapses equal independent corners when they share one binding', () => {
    const node = rectangle()
    node.independentCorners = true
    node.boundVariables = {
      topLeftRadius: 'radius',
      topRightRadius: 'radius',
      bottomRightRadius: 'radius',
      bottomLeftRadius: 'radius'
    }
    expect(appearanceState(node).showIndependentCorners.value).toBe(false)
  })

  test('collapsed bound corners display their actual shared radius', () => {
    const node = rectangle()
    node.independentCorners = true
    node.cornerRadius = 0
    node.topLeftRadius = node.topRightRadius = node.bottomLeftRadius = node.bottomRightRadius = 12
    node.boundVariables = {
      topLeftRadius: 'radius',
      topRightRadius: 'radius',
      bottomLeftRadius: 'radius',
      bottomRightRadius: 'radius'
    }
    const state = appearanceState(node)
    expect(state.cornerRadiusValue.value).toBe(12)
    expect(state.cornerRadiusBindingPaths.value).toEqual([
      'topLeftRadius',
      'topRightRadius',
      'bottomRightRadius',
      'bottomLeftRadius'
    ])
  })

  test('collapsed bound corners can be expanded without detaching their bindings', () => {
    const graph = makeSceneGraph()
    const rect = graph.createNode('RECTANGLE', firstPageId(graph), {
      independentCorners: true,
      boundVariables: {
        topLeftRadius: 'radius',
        topRightRadius: 'radius',
        bottomLeftRadius: 'radius',
        bottomRightRadius: 'radius'
      }
    })
    const editor = createEditor({ graph })
    const options = {
      expandedCornerNodeId: ref<string | null>(null),
      editor,
      node: computed(() => graph.getNode(rect.id) ?? null),
      nodes: computed(() => []),
      isMulti: computed(() => false),
      merged: <K extends keyof SceneNode>(): MixedValue<SceneNode[K]> => MIXED
    }
    const actions = createAppearanceActions(options)
    actions.toggleIndependentCorners()
    expect(createAppearanceState(options).showIndependentCorners.value).toBe(true)
    expect(graph.getNode(rect.id)?.boundVariables.topLeftRadius).toBe('radius')
    expect(editor.undo.canUndo).toBe(false)
    actions.toggleIndependentCorners()
    expect(createAppearanceState(options).showIndependentCorners.value).toBe(false)
  })

  test('splitting a radius bound as a whole binds each corner, undoably', () => {
    const graph = makeSceneGraph()
    const rect = graph.createNode('RECTANGLE', firstPageId(graph), {
      cornerRadius: 8,
      boundVariables: { cornerRadius: 'radius' }
    })
    const editor = createEditor({ graph })
    const actions = createAppearanceActions({
      expandedCornerNodeId: ref<string | null>(null),
      editor,
      node: computed(() => graph.getNode(rect.id) ?? null),
      nodes: computed(() => []),
      isMulti: computed(() => false),
      merged: <K extends keyof SceneNode>(): MixedValue<SceneNode[K]> => MIXED
    })
    actions.toggleIndependentCorners()
    expect(graph.getNode(rect.id)?.boundVariables).toEqual({
      topLeftRadius: 'radius',
      topRightRadius: 'radius',
      bottomLeftRadius: 'radius',
      bottomRightRadius: 'radius'
    })
    editor.undo.undo()
    expect(graph.getNode(rect.id)?.boundVariables).toEqual({ cornerRadius: 'radius' })
  })

  test('keeps equal independent corners expanded for distinct bindings', () => {
    const node = rectangle()
    node.independentCorners = true
    node.boundVariables = {
      topLeftRadius: 'radius-a',
      topRightRadius: 'radius-b',
      bottomRightRadius: 'radius-a',
      bottomLeftRadius: 'radius-a'
    }
    expect(appearanceState(node).showIndependentCorners.value).toBe(true)
  })

  test('expands imported unequal corners when the explicit flag is stale', () => {
    const node = rectangle()
    node.independentCorners = false
    node.topLeftRadius = 4
    node.topRightRadius = 12
    const state = appearanceState(node)
    expect(state.showIndependentCorners.value).toBe(true)
  })

  test('leaves the per-corner editor collapsed for multi-selection', () => {
    const node = rectangle()
    node.independentCorners = true
    const state = appearanceState(node, true)
    expect(state.showIndependentCorners.value).toBe(false)
  })

  test('presents normalized corner smoothing as a percentage', () => {
    const node = rectangle()
    node.cornerSmoothing = 0.735
    const state = appearanceState(node)
    expect(state.cornerSmoothingPercent.value).toBe(74)
  })

  test('keeps independent corner preview and undo behavior', () => {
    const graph = makeSceneGraph()
    const pageId = firstPageId(graph)
    const rect = graph.createNode('RECTANGLE', pageId, {
      independentCorners: true,
      topLeftRadius: 8
    })
    const editor = createEditor({ graph })
    const actions = createAppearanceActions({
      editor,
      node: computed(() => graph.getNode(rect.id) ?? null),
      nodes: computed(() => []),
      isMulti: computed(() => false),
      merged: (key) => graph.getNode(rect.id)?.[key] ?? MIXED
    })

    actions.updateCornerProp('topLeftRadius', 20)
    actions.commitCornerProp('topLeftRadius', 20, 8)
    expect(graph.getNode(rect.id)?.topLeftRadius).toBe(20)
    editor.undo.undo()
    expect(graph.getNode(rect.id)?.topLeftRadius).toBe(8)
  })

  test('restores each mixed smoothing value in one undo step', () => {
    const graph = makeSceneGraph()
    const pageId = firstPageId(graph)
    const first = graph.createNode('RECTANGLE', pageId, { cornerSmoothing: 0.2 })
    const second = graph.createNode('RECTANGLE', pageId, { cornerSmoothing: 0.8 })
    const editor = createEditor({ graph })
    const nodes = computed(() => {
      const selected = [graph.getNode(first.id), graph.getNode(second.id)]
      return selected.filter((value): value is SceneNode => value !== undefined)
    })
    const actions = createAppearanceActions({
      editor,
      node: computed(() => null),
      nodes,
      isMulti: computed(() => true),
      merged: <K extends keyof SceneNode>(): MixedValue<SceneNode[K]> => MIXED
    })

    actions.updateCornerProp('cornerSmoothing', 1.4)
    expect(graph.getNode(first.id)?.cornerSmoothing).toBe(1)
    expect(graph.getNode(second.id)?.cornerSmoothing).toBe(1)
    actions.commitCornerProp('cornerSmoothing', 1, 0)

    editor.undo.undo()
    expect(graph.getNode(first.id)?.cornerSmoothing).toBe(0.2)
    expect(graph.getNode(second.id)?.cornerSmoothing).toBe(0.8)
  })
})
test('vector radius supports mixed corners, cancels previews and commits a single undo', () => {
  const graph = makeSceneGraph()
  const point = { x: 0, y: 0 }
  const vector = graph.createNode('VECTOR', firstPageId(graph), {
    width: 100,
    height: 100,
    vectorNetwork: {
      vertices: [point, { x: 100, y: 0, cornerRadius: 4 }, { x: 100, y: 100 }, { x: 0, y: 100 }],
      segments: [0, 1, 2, 3].map((start) => ({
        start,
        end: (start + 1) % 4,
        tangentStart: point,
        tangentEnd: point
      })),
      regions: [{ windingRule: 'NONZERO', loops: [[0, 1, 2, 3]] }]
    },
    fillGeometry: [{ windingRule: 'NONZERO', commandsBlob: new Uint8Array() }]
  })
  const editor = createEditor({ graph })
  const actions = createAppearanceActions({
    editor,
    node: computed(() => graph.getNode(vector.id) ?? null),
    nodes: computed(() => []),
    isMulti: computed(() => false),
    merged: (key) => graph.getNode(vector.id)?.[key] ?? MIXED
  })
  expect(appearanceState(vector).vectorCornerRadiusValue.value).toBe(MIXED)

  const read = () => graph.getNode(vector.id)
  const values = () => read()?.vectorNetwork?.vertices.map((anchor) => anchor.cornerRadius ?? 0)
  actions.updateVectorRadius(15)
  expect(values()).toEqual([15, 15, 15, 15])
  actions.cancelVectorRadius()
  expect(values()).toEqual([0, 4, 0, 0])
  expect(editor.undo.canUndo).toBe(false)

  actions.updateVectorRadius(8)
  actions.updateVectorRadius(12)
  actions.commitVectorRadius()
  expect(values()).toEqual([12, 12, 12, 12])
  expect(read()?.vectorNetwork?.vertices.map(({ x, y }) => [x, y])).toEqual([
    [0, 0],
    [100, 0],
    [100, 100],
    [0, 100]
  ])
  expect(read()?.fillGeometry[0].commandsBlob.length).toBeGreaterThan(40)
  editor.undo.undo()
  expect(values()).toEqual([0, 4, 0, 0])
  expect(read()?.fillGeometry[0].commandsBlob.length).toBe(0)
  editor.undo.redo()
  expect(values()).toEqual([12, 12, 12, 12])
})
