import { createFigBlockWriter, figMessageBlocks, type FigRecordPatch } from '@open-pencil/fig'

export interface CanvasBlockRequest {
  schema: Uint8Array
  canvas: Blob
  lengths: number[]
  patch?: FigRecordPatch
}

/** Return an index for a block identical to its source so it never crosses the worker boundary. */
export async function encodeCanvasBlocks(request: CanvasBlockRequest) {
  const bytes = new Uint8Array(await request.canvas.arrayBuffer())
  if (!request.patch) return figMessageBlocks(request.schema, bytes)
  const blocks = createFigBlockWriter(request.schema, bytes)(request.patch)
  let offset = 0
  return blocks.map((block, index) => {
    const length = request.lengths[index] ?? 0
    const start = offset
    offset += length
    if (
      length === block.length &&
      ((block.buffer === bytes.buffer && block.byteOffset === start) ||
        block.every((byte, i) => byte === bytes[start + i]))
    )
      return index
    // A moved block can still point into the source. Transfer only the bytes that changed.
    return block.buffer === bytes.buffer ? block.slice() : block
  })
}
