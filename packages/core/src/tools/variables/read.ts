import * as v from 'valibot'

import { colorToHex } from '@open-pencil/scene-graph/color'
import type { SceneGraph,Variable,VariableType } from '@open-pencil/scene-graph'

import type { FigmaAPI } from '#core/figma-api'
import { graphOf } from '#core/figma-api/graph'
import { defineTool } from '#core/tools/schema'

/** The document's variables as tools report them, of one type or all. */
function documentVariables(figma: FigmaAPI, type?: VariableType) {
  return figma.variables.getLocalVariables(type).flatMap((variable) => {
    const record = graphOf(figma).variables.get(variable.id)
    return record ? [record] : []
  })
}

function variableValueText(variable: Variable, graph: SceneGraph): string {
  const modeId = graph.variableCollections.get(variable.collectionId)?.defaultModeId ?? ''
  const raw = variable.valuesByMode[modeId]

  if (typeof raw === 'object' && 'aliasId' in raw) {
    const alias = graph.variables.get(raw.aliasId)
    return alias ? `→ ${alias.name}` : `→ ${raw.aliasId}`
  }
  if (typeof raw === 'object' && 'r' in raw) return colorToHex(raw).toLowerCase()
  if (typeof raw === 'object' && 'expression' in raw) {
    const result = graph.resolveVariable(variable.id,modeId)
    if (typeof result === 'object' && 'r' in result) return colorToHex(result).toLowerCase()
    return String(result ?? '—')
  }
  return String(raw)
}

export const listVariables = defineTool({
  name: 'list_variables',
  description: 'List design variables (colors, numbers, strings, booleans), optionally by name or collection.',
  execution: { kind: 'sync', mutation: 'none' },
  input: v.strictObject({
    collection: v.optional(v.string()),
    query: v.optional(v.pipe(v.string(), v.description('Name substring (case-insensitive)'))),
    type: v.optional(
      v.pipe(
        v.picklist(['COLOR', 'FLOAT', 'STRING', 'BOOLEAN']),
        v.description('Filter by variable type')
      )
    )
  }),
  execute: (figma, args) => {
    const graph = graphOf(figma)
    const query = args.query?.toLowerCase()
    const collection = args.collection?.toLowerCase()
    const variables = documentVariables(figma,args.type)
      .filter(item=>!collection || graph.variableCollections.get(item.collectionId)?.name.toLowerCase().includes(collection))
      .filter(item=>!query || item.name.toLowerCase().includes(query))
      .map(item=>({...item,value:variableValueText(item,graph)}))
    const collections = [...graph.variableCollections.values()]
    const usedIds = new Set(variables.map((variable) => variable.collectionId))
    return {
      count: variables.length,
      collections: collections
        .filter((collection) => usedIds.has(collection.id))
        .map((collection) => ({
          id: collection.id,
          name: collection.name,
          modes: collection.modes.map((mode) => mode.name)
        })),
      variables
    }
  }
})

export const getVariable = defineTool({
  name: 'get_variable',
  description: 'Get a variable by ID.',
  execution: { kind: 'sync', mutation: 'none' },
  input: v.strictObject({
    id: v.pipe(v.string(), v.description('Variable ID'))
  }),
  execute: (figma, { id }) => {
    const variable = graphOf(figma).variables.get(id)
    if (!variable) return { error: `Variable "${id}" not found` }
    return variable
  }
})
