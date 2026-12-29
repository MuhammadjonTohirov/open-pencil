import type { FigRecordPatch } from '@open-pencil/fig'

import { IS_BROWSER } from '#core/constants'

import { encodeCanvasBlocks } from './blocks'
import { decodeDatabase, encodeDatabase, type NativeSnapshot } from './database'
import type { DatabaseRequest, DatabaseResult } from './worker'

async function hostSql() {
  const { default: init } = await import('sql.js')
  return init()
}

function database(request: DatabaseRequest): Promise<DatabaseResult> {
  const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' })
  return new Promise<DatabaseResult>((resolve, reject) => {
    worker.onerror = (event) => reject(new Error(event.message))
    worker.onmessage = ({ data }: MessageEvent<DatabaseResult>) => {
      if ('error' in data) reject(new Error(data.error))
      else resolve(data)
    }
    worker.postMessage(request, [])
  }).finally(() => worker.terminate())
}

export async function readOpenPencilDatabase(file: Blob | Uint8Array): Promise<NativeSnapshot> {
  if (!IS_BROWSER || typeof Worker === 'undefined') {
    const bytes = file instanceof Uint8Array ? file : new Uint8Array(await file.arrayBuffer())
    return decodeDatabase(await hostSql(), bytes)
  }
  const result = await database({ read: file })
  if (!('snapshot' in result)) throw new Error('Could not read OpenPencil file')
  return result.snapshot
}

/** Index and encode the canvas outside the editor. The worker and its record index die with the write. */
export async function canvasBlocks(
  schema: Uint8Array,
  source: Uint8Array[],
  patch?: FigRecordPatch
) {
  const canvas = new Blob(
    source.map((part) =>
      part.buffer instanceof ArrayBuffer
        ? new Uint8Array(part.buffer, part.byteOffset, part.byteLength)
        : Uint8Array.from(part)
    )
  )
  const request = { schema, canvas, lengths: source.map((block) => block.length), patch }
  const result =
    !IS_BROWSER || typeof Worker === 'undefined'
      ? { blocks: await encodeCanvasBlocks(request) }
      : await database(request)
  if (!('blocks' in result)) throw new Error('Could not encode OpenPencil canvas')
  return result.blocks.map((block) => (typeof block === 'number' ? source[block] : block))
}

export async function writeOpenPencilDatabase(
  snapshot: NativeSnapshot
): Promise<Uint8Array<ArrayBuffer>> {
  if (!IS_BROWSER || typeof Worker === 'undefined') return encodeDatabase(await hostSql(), snapshot)
  const result = await database({ write: snapshot })
  if (!('file' in result)) throw new Error('Could not encode OpenPencil file')
  return result.file
}
