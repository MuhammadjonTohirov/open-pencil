import { beforeAll, expect, test } from 'bun:test'

import { createEditor } from '@open-pencil/core'
import { fontManager, fontResolver } from '@open-pencil/core/text'
import { SceneGraph } from '@open-pencil/scene-graph'
import { createDeferred } from '@open-pencil/std/async'

beforeAll(async () => {
  await fontManager.loadFont('Inter', 'Regular')
})

test('returning to a page reuses settled fonts and prepares only edited or new text', async () => {
  const requests: string[] = []
  const editor = createEditor({
    loadFont: async (_family, _style, text = '') => {
      requests.push(text)
      return null
    }
  })
  const graph = editor.graph
  const first = editor.state.currentPageId
  const second = graph.addPage('Second').id
  const label = graph.createNode('TEXT', first, { text: 'A' })
  graph.createNode('TEXT', first, { text: 'B' })
  try {
    await editor.switchPage(first)
    expect(requests.length).toBeGreaterThan(0)
    requests.length = 0
    await editor.switchPage(second)
    graph.updateNode(label.id, { x: 100 })
    await editor.switchPage(first, {
      onProgress: ({ phase }) => expect(phase).not.toBe('resolving-fonts')
    })
    expect(requests).toEqual([])

    graph.updateNode(label.id, { text: 'Z' })
    await editor.switchPage(second)
    await editor.switchPage(first)
    expect(requests).toEqual(['Z'])

    requests.length = 0
    graph.createNode('TEXT', first, { text: 'Ω' })
    await editor.switchPage(first)
    expect(requests).toEqual(['Ω'])
  } finally {
    editor.dispose()
  }
})

test('an inactive variant and a replacement document with reused IDs get their own font checks', async () => {
  const requests: string[] = []
  const editor = createEditor({
    loadFont: async (_family, _style, text = '') => {
      requests.push(text)
      return null
    }
  })
  const graph = editor.graph
  const first = editor.state.currentPageId
  const library = graph.addPage('Library')
  const set = graph.createNode('COMPONENT_SET', library.id)
  const active = graph.createNode('COMPONENT', set.id)
  const other = graph.createNode('COMPONENT', set.id)
  const label = graph.createNode('TEXT', other.id, { text: 'A' })
  graph.createInstance(active.id, first)
  try {
    await editor.switchPage(first)
    requests.length = 0
    graph.updateNode(label.id, { text: 'B' })
    await editor.switchPage(first)
    expect(requests).toEqual(['B'])

    const replacement = new SceneGraph()
    const page = replacement.createNodeWithId(first, 'CANVAS', replacement.rootId)
    replacement.createNode('TEXT', page.id, { text: 'C' })
    editor.replaceGraph(replacement)
    requests.length = 0
    await editor.switchPage(page.id)
    expect(requests).toEqual(['C'])
  } finally {
    editor.dispose()
  }
})

test('editing text during preparation leaves the new characters pending on the next visit', async () => {
  const started = createDeferred<undefined>()
  const ready = createDeferred<undefined>()
  const requests: string[] = []
  const editor = createEditor({
    loadFont: async (_family, _style, text = '') => {
      requests.push(text)
      started.resolve(undefined)
      await ready.promise
      return null
    }
  })
  const pageId = editor.state.currentPageId
  const label = editor.graph.createNode('TEXT', pageId, { text: 'A' })
  try {
    const preparing = editor.preparePage(pageId)
    await started.promise
    editor.graph.updateNode(label.id, { text: 'B' })
    ready.resolve(undefined)
    await preparing
    await editor.switchPage(pageId)
    expect(requests).toEqual(['A', 'B'])
  } finally {
    ready.resolve(undefined)
    editor.dispose()
  }
})

test('failed font preparation can be retried and a font retry rechecks a settled page', async () => {
  const requests: string[] = []
  const editor = createEditor({
    loadFont: async (family) => {
      requests.push(family)
      if (requests.length === 1) throw new Error('Font read failed')
      return null
    }
  })
  const page = editor.state.currentPageId
  editor.graph.createNode('TEXT', page, { text: 'A' })
  try {
    await expect(editor.preparePage(page)).rejects.toThrow('Font read failed')
    await editor.switchPage(page)
    await editor.switchPage(page)
    expect(requests).toHaveLength(2)
    fontResolver.reset('face:inter:regular')
    await editor.switchPage(page)
    expect(requests).toHaveLength(3)
  } finally {
    editor.dispose()
  }
})
