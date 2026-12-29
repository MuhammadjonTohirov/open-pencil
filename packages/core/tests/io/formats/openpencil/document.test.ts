import { describe, expect, test } from 'bun:test'

import { BUILTIN_IO_FORMATS, IORegistry } from '@open-pencil/core/io'
import { exportFigFile, parseFigFile, populateFigPage } from '@open-pencil/core/io/formats/fig'
import {
  openPencilParts,
  readOpenPencilDatabase,
  readOpenPencilParts
} from '@open-pencil/core/io/formats/openpencil'
import { SceneGraph } from '@open-pencil/scene-graph'
import { imageHeader } from '@open-pencil/scene-graph/images'

describe('native documents', () => {
  test('a frame edit keeps its identity and unopened pages through a native save and Figma export', async () => {
    const source = new SceneGraph()
    const page = source.getPages()[0]
    const frame = source.createNode('FRAME', page.id, { name: 'Main', x: 12 })
    const otherPage = source.addPage('Driver')
    const other = source.createNode('RECTANGLE', otherPage.id, { name: 'Car' })
    const parts = await openPencilParts(source)
    const imported = await readOpenPencilParts(parts)
    await populateFigPage(imported, page.id)
    imported.updateNode(frame.id, { x: 47 })
    const reopened = await readOpenPencilParts(await openPencilParts(imported))
    await populateFigPage(reopened, page.id)
    expect(reopened.getNode(frame.id)?.x).toBe(47)
    const fig = await parseFigFile((await exportFigFile(reopened)).slice().buffer)
    expect(fig.getNode(other.id)?.name).toBe('Car')
    expect(fig.getNode(frame.id)?.x).toBe(47)
  })

  test('reuses unchanged canvas blocks when one layer moves between saves', async () => {
    const graph = new SceneGraph()
    const page = graph.getPages()[0]
    const layers = Array.from({ length: 400 }, (_, x) =>
      graph.createNode('RECTANGLE', page.id, { x })
    )
    const parts = await openPencilParts(graph)
    const opened = await readOpenPencilParts(parts)
    await populateFigPage(opened, page.id)
    const moved = layers[200]
    opened.updateNode(moved.id, { x: 900 })
    const edited = await openPencilParts(opened)
    const blocks = [...parts].filter(([key]) => key.startsWith('canvas/'))
    expect(blocks.length).toBeGreaterThan(2)
    expect(blocks.some(([key, bytes]) => edited.get(key) === bytes)).toBe(true)
    expect(blocks.some(([key, bytes]) => edited.get(key) !== bytes)).toBe(true)
    const reopened = await readOpenPencilParts(edited)
    await populateFigPage(reopened, page.id)
    expect(layers.map(({ id }) => reopened.getNode(id)?.x)).toEqual(
      layers.map(({ id, x }) => (id === moved.id ? 900 : x))
    )
  })

  test('the public registry reads and writes a native document with its pages and format identity', async () => {
    const io = new IORegistry(BUILTIN_IO_FORMATS)
    const graph = new SceneGraph()
    graph.documentKind = 'board'
    const page = graph.addPage('Notes')
    const note = graph.createNode('RECTANGLE', page.id, { name: 'Card' })
    const written = await io.writeDocument('openpencil', graph)
    if (!(written.data instanceof Uint8Array)) throw new Error('Expected a binary document')
    expect(new TextDecoder().decode(written.data.subarray(0, 15))).toBe('SQLite format 3')
    const { graph: reopened, sourceFormat } = await io.readDocument({
      name: 'Notes.OPENPENCIL',
      data: written.data
    })
    expect(sourceFormat).toBe('openpencil')
    expect(reopened.documentKind).toBe('board')
    expect(reopened.getNode(note.id)?.name).toBe('Card')
    expect(io.findReader('Notes.fig')?.role).toBe('interchange-document')
  })

  test('embeds the Cover page and retains it when saving without a renderer', async () => {
    const graph = new SceneGraph()
    const cover = graph.addPage('Cover')
    graph.createNode('RECTANGLE', cover.id, { width: 120, height: 60 })
    const io = new IORegistry(BUILTIN_IO_FORMATS)
    const result = await io.writeDocument('openpencil', graph, { renderThumbnail: true })
    if (!(result.data instanceof Uint8Array)) throw new Error('Expected a binary document')
    const { parts } = await readOpenPencilDatabase(result.data)
    const thumbnail = parts.get('thumbnail.png')
    expect(thumbnail && imageHeader(thumbnail)).toMatchObject({
      type: 'image/png',
      width: 800,
      height: 450
    })
    const reopened = await readOpenPencilParts(parts)
    expect((await openPencilParts(reopened)).get('thumbnail.png')).toEqual(thumbnail)
    expect((await openPencilParts(reopened, null)).get('thumbnail.png')?.length).toBe(0)
  })

  test('rejects a missing block before opening the document', async () => {
    const parts = await openPencilParts(new SceneGraph())
    parts.delete('canvas/0')
    await expect(readOpenPencilParts(parts)).rejects.toThrow('Incomplete OpenPencil canvas')
  })
})
