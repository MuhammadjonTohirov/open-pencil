import { canvasEntryName, readZipDirectory, zipEntryContents, zipStream } from '@open-pencil/fig'
import { figImageEntries } from '@open-pencil/fig/node-change'
import {
  buildFigKiwi,
  FIG_KIWI_DEFAULT_VERSION,
  loadFigDataCompressor,
  loadFigDataDecompressor
} from '@open-pencil/kiwi/fig/container'
import { parseFigKiwiContainer } from '@open-pencil/kiwi/fig/parse'
import type { SceneGraph } from '@open-pencil/scene-graph'

import { encodeFigDocument } from '#core/io/formats/fig/export'
import { archiveImagesNamedForFigma, prepareArchivePatch } from '#core/io/formats/fig/export/patch'
import { withFigExportRuntime } from '#core/io/formats/fig/export/runtime'
import { readFigFile } from '#core/io/formats/fig/read'
import { figArchive } from '#core/kiwi/fig/session/archive/access'
import { readerCheckpoint } from '#core/kiwi/fig/session/document-state'
import { originalFigArchive } from '#core/kiwi/fig/session/original-archive'

import { canvasBlocks } from './container'

export { readOpenPencilDatabase, writeOpenPencilDatabase } from './container'
export type { NativeSnapshot } from './database'

/** V1 stores canvas data in independently replaceable blocks. Assets keep their original bytes. */
const HEADER_BYTES = 13
const ASSET_PREFIX = 'asset/'
type Parts = Map<string, Uint8Array>

interface CanvasSource {
  blocks: Uint8Array[]
  schema: Uint8Array
  version: number
  assets: Parts
  thumbnail?: Uint8Array
}

const sources = new WeakMap<SceneGraph, Promise<CanvasSource>>()

async function originalSource(bytes: Uint8Array): Promise<CanvasSource> {
  await loadFigDataDecompressor()
  const assets: Parts = new Map()
  let canvas = bytes
  const entries = readZipDirectory(bytes) ?? []
  const name = canvasEntryName(entries.map((e) => [e.name, e.size]))
  for (const entry of entries) {
    const data = zipEntryContents(bytes, entry)
    if (entry.name === name) canvas = data
    else assets.set(ASSET_PREFIX + entry.name, data)
  }
  const parsed = parseFigKiwiContainer(canvas)
  if (!parsed) throw new Error('Missing document canvas')
  const blocks = await canvasBlocks(parsed.schemaDeflated, [parsed.dataRaw])
  return { blocks, schema: parsed.schemaDeflated, version: parsed.version, assets }
}

/** The native file shares the editable record codec with Figma export, including unknown fields
 * from the source archive. A native cover is separate from the original Figma archive assets.
 * Omit it to keep the saved cover, or pass null for an empty cover page. */
export async function openPencilParts(
  graph: SceneGraph,
  thumbnail?: Uint8Array | null
): Promise<Parts> {
  const content = await withFigExportRuntime(graph, undefined, async (runtime) => {
    const archive = figArchive(graph)
    if (archive && (await archiveImagesNamedForFigma(graph))) {
      let seed = sources.get(graph)
      if (!seed && !readerCheckpoint(graph)?.droppedRecordIds?.length) {
        const original = await originalFigArchive(graph)
        if (original) {
          const source = await originalSource(original)
          sources.set(graph, Promise.resolve(source))
          return source
        }
      }
      const prepared = await prepareArchivePatch(graph, runtime)
      if (prepared) {
        if (!seed) {
          seed = archive.original().then(originalSource)
          sources.set(graph, seed)
          void seed.catch(() => sources.delete(graph))
        }
        const source = await seed
        const { built, imageNames } = prepared
        const assets = new Map(source.assets)
        for (const image of figImageEntries(graph.images, imageNames)) {
          const key = ASSET_PREFIX + image.name
          if (!assets.has(key)) assets.set(key, image.data)
        }
        return {
          ...source,
          assets,
          blocks: await canvasBlocks(source.schema, source.blocks, built.patch)
        }
      }
    }
    const full = await encodeFigDocument(graph, runtime, {})
    const original = figArchive(graph)
    const seed = sources.get(graph) ?? (original && original.original().then(originalSource))
    const assets: Parts = seed ? new Map((await seed).assets) : new Map()
    for (const image of figImageEntries(full.graph.images, full.imageNames))
      assets.set(ASSET_PREFIX + image.name, image.data)
    return {
      blocks: await canvasBlocks(full.schemaDeflated, [full.kiwiData]),
      schema: full.schemaDeflated,
      version: full.graph.figKiwiVersion ?? FIG_KIWI_DEFAULT_VERSION,
      assets
    }
  })
  const parts = new Map(content.assets)
  const cover =
    thumbnail === undefined
      ? (await sources.get(graph))?.thumbnail
      : (thumbnail ?? new Uint8Array())
  if (cover) parts.set('thumbnail.png', cover)
  const header = new Uint8Array(HEADER_BYTES)
  const view = new DataView(header.buffer)
  header[0] = graph.documentKind === 'board' ? 1 : 0
  view.setUint32(1, content.version, true)
  view.setUint32(
    5,
    content.blocks.reduce((total, block) => total + block.length, 0),
    true
  )
  parts.set('header', header)
  parts.set('schema', content.schema)
  const blocks = content.blocks
  view.setUint32(9, blocks.length, true)
  for (const [index, block] of blocks.entries()) parts.set(`canvas/${index}`, block)
  return parts
}

/** Reuses the document reader so native files have the same lazy pages, component links, and
 * round-trip metadata as imported designs. Only opening needs to assemble the record stream. */
export async function readOpenPencilParts(
  parts: ReadonlyMap<string, Uint8Array>,
  signal?: AbortSignal
): Promise<SceneGraph> {
  const header = parts.get('header')
  const schema = parts.get('schema')
  if (header?.length !== HEADER_BYTES || header[0] > 1 || !schema?.length)
    throw new Error('Invalid OpenPencil document header')
  const view = new DataView(header.buffer, header.byteOffset, HEADER_BYTES)
  const length = view.getUint32(5, true)
  const version = view.getUint32(1, true)
  const blocks: Uint8Array[] = []
  const count = view.getUint32(9, true)
  if (!count || count > parts.size) throw new Error('Invalid canvas block count')
  let size = 0
  for (let index = 0; index < count; index++) {
    const block = parts.get(`canvas/${index}`)
    if (!block?.length) throw new Error('Incomplete OpenPencil canvas')
    blocks.push(block)
    size += block.length
  }
  if (size !== length) throw new Error('Invalid canvas length')
  const data = new Uint8Array(length)
  let offset = 0
  for (const block of blocks) {
    data.set(block, offset)
    offset += block.length
  }
  const kind = header[0] === 1 ? 'board' : 'design'
  const canvas = buildFigKiwi(schema, data, version, await loadFigDataCompressor(), kind)
  const assets = new Map([...parts].filter(([key]) => key.startsWith(ASSET_PREFIX)))
  const stream = zipStream([
    { name: 'canvas.fig', data: canvas },
    ...Array.from(assets, ([key, bytes]) => ({ name: key.slice(ASSET_PREFIX.length), data: bytes }))
  ])
  signal?.throwIfAborted()
  const file = new File([await new Response(stream).blob()], 'document.fig')
  const graph = await readFigFile(file, { populate: 'none', signal })
  // The reader received these same encoded images inside the temporary archive. Share the
  // database's immutable bytes with the editable graph and the next incremental save.
  for (const hash of graph.images.keys()) {
    const image = assets.get(ASSET_PREFIX + 'images/' + hash)
    if (image) graph.images.set(hash, image)
  }
  sources.set(
    graph,
    Promise.resolve({ schema, blocks, assets, version, thumbnail: parts.get('thumbnail.png') })
  )
  return graph
}
