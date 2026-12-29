import initSqlJs from 'sql.js'
import wasmURL from 'sql.js/dist/sql-wasm-browser.wasm?url'

import { errorMessage } from '@open-pencil/std/errors'

import { encodeCanvasBlocks, type CanvasBlockRequest } from './blocks'
import { decodeDatabase, encodeDatabase, type NativeSnapshot } from './database'

export type DatabaseRequest =
  | { read: Blob | Uint8Array }
  | { write: NativeSnapshot }
  | CanvasBlockRequest
export type DatabaseResult =
  | { snapshot: NativeSnapshot }
  | { file: Uint8Array<ArrayBuffer> }
  | { blocks: (number | Uint8Array)[] }
  | { error: string }

// A large document can grow the WASM heap substantially. Its owning request ends the worker.
self.onmessage = async ({ data }: MessageEvent<DatabaseRequest>) => {
  try {
    if ('canvas' in data) {
      const blocks = await encodeCanvasBlocks(data)
      const buffers = new Set<ArrayBuffer>()
      for (const block of blocks)
        if (typeof block !== 'number' && block.buffer instanceof ArrayBuffer)
          buffers.add(block.buffer)
      self.postMessage({ blocks }, { transfer: [...buffers] })
      return
    }
    const sql = await initSqlJs({ locateFile: () => wasmURL, useOldExtensionFunctions: false })
    if ('read' in data) {
      const snapshot = decodeDatabase(
        sql,
        data.read instanceof Uint8Array ? data.read : new Uint8Array(await data.read.arrayBuffer())
      )
      self.postMessage(
        { snapshot },
        { transfer: Array.from(snapshot.parts.values(), (part) => part.buffer) }
      )
    } else {
      const file = encodeDatabase(sql, data.write)
      self.postMessage({ file }, { transfer: [file.buffer] })
    }
  } catch (error) {
    self.postMessage({ error: errorMessage(error) }, { transfer: [] })
  }
}
