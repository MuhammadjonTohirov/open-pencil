import type { SceneGraph, SceneNode } from '@open-pencil/scene-graph'
import { instanceMainComponent } from '@open-pencil/scene-graph/instances'

import type { PreparePageOptions } from '#core/editor/pages'
import type { EditorContext } from '#core/editor/types'
import { fontManager } from '#core/text/font/manager'
import { prepareGraphFonts } from '#core/text/prepare'

const MAX_CONCURRENT_FONT_LOADS = 4
/** Inputs read for a text's face, character coverage, language fallbacks and saved emoji. */
const FONT_INPUTS = [
  'type',
  'text',
  'fontFamily',
  'fontStyle',
  'fontWeight',
  'italic',
  'styleRuns',
  'textCase',
  'textLanguage',
  'derivedTextGlyphs'
] as const satisfies readonly (keyof SceneNode)[]

/** Text on the page and in every component set its instances can switch variants in. */
function pageFontScope(graph: SceneGraph, pageId: string) {
  const sets = new Set<string>()
  const texts: SceneNode[] = []
  const pending = [pageId]
  const visited = new Set<string>()
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    if (visited.has(id)) continue
    visited.add(id)
    const node = graph.getNode(id)
    if (!node) continue
    if (node.type === 'TEXT') texts.push(node)
    if (node.type === 'INSTANCE') {
      const main = instanceMainComponent(graph, node)
      const set = main?.parentId ? graph.getNode(main.parentId) : undefined
      if (set?.type === 'COMPONENT_SET' && !sets.has(set.id) && graph.pageOf(set.id) !== pageId) {
        sets.add(set.id)
        pending.push(set.id)
      }
    }
    for (const child of node.childIds) pending.push(child)
  }
  return { sets: [...sets], texts }
}

interface PreparedFonts {
  generation: number
  sets: string[]
  roots: Set<string>
}

/** Only text whose content or faces changed needs loading and hiding while the fonts arrive. */
export function createPageFonts(ctx: EditorContext) {
  const pages = new Map<string, PreparedFonts>()
  let faceChanges = 0
  // Headless editors can receive a new font file before a CanvasKit provider is attached.
  ctx.onEditorEvent('font:loaded', () => {
    faceChanges++
  })
  const generation = () => fontManager.generation() + faceChanges
  let texts = new WeakMap<SceneNode, { generation: number }>()
  function clear() {
    pages.clear()
    texts = new WeakMap()
  }
  // A structural edit can change which sets a page reaches, including a formerly missing main.
  ctx.onEditorEvent('node:created', () => pages.clear())
  ctx.onEditorEvent('node:deleted', () => pages.clear())
  ctx.onEditorEvent('node:reparented', () => pages.clear())
  ctx.onEditorEvent('node:reordered', () => pages.clear())
  ctx.onEditorEvent('node:updated', (id, change) => {
    if ('componentId' in change || 'type' in change || 'childIds' in change) pages.clear()
    if (!FONT_INPUTS.some((key) => key in change)) return
    const node = ctx.graph.getNode(id)
    if (!node) return
    texts.delete(node)
    for (const [pageId, prepared] of pages) {
      if (ctx.graph.closest(id, (ancestor) => prepared.roots.has(ancestor.id))) pages.delete(pageId)
    }
  })
  ctx.onEditorEvent('graph:replaced', clear)
  ctx.onEditorEvent('font:resolution-changed', (event) => {
    if (event === 'reset') clear()
  })
  const dispose = fontManager.onFamilyFacesReset(clear)

  async function load(nodeIds: string[], label: string, options: PreparePageOptions) {
    const graph = ctx.graph
    const status = await prepareGraphFonts(graph, nodeIds, {
      loadFont: ctx.loadFont,
      hide: true,
      concurrency: MAX_CONCURRENT_FONT_LOADS,
      label,
      ...options
    })
    if (status.changed && ctx.graph === graph)
      for (const renderer of ctx.getRenderers()) renderer.invalidateNodesForFonts(graph, nodeIds)
    return status
  }

  async function prepare(page: SceneNode, options: PreparePageOptions): Promise<string[]> {
    const before = generation()
    const known = pages.get(page.id)
    if (known?.generation === before) return known.sets

    const scope = pageFontScope(ctx.graph, page.id)
    const prepared = {
      sets: scope.sets,
      roots: new Set([page.id, ...scope.sets]),
      generation: -1
    }
    pages.set(page.id, prepared)
    // An edit or a replacement during a load removes its entry, so completion cannot mark
    // the edited text, or a new document with the same IDs, ready.
    const batch = { generation: -1 }
    const pending = scope.texts.filter((node) => texts.get(node)?.generation !== before)
    for (const node of pending) texts.set(node, batch)
    if (pending.length) {
      const status = await load(
        pending.map((node) => node.id),
        page.name,
        options
      )
      options.signal?.throwIfAborted()
      // A resolved substitute can be reused until the catalog changes. A face without
      // even a substitute stays retryable, as does a preparation that threw or was cancelled.
      if (status.issues.some((face) => face.status === 'unresolved')) return prepared.sets
    }
    batch.generation = generation()
    // If a load also changed the basis of text skipped above, check it on the next visit.
    if (pending.length === scope.texts.length || batch.generation === before) {
      prepared.generation = batch.generation
    }
    return prepared.sets
  }

  return { prepare, load, dispose }
}
