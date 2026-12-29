import { invoke } from '@tauri-apps/api/core'

import { figThumbnailPageId, isFigPagePending } from '@open-pencil/core/io/formats/fig'
import {
  openPencilParts,
  readOpenPencilParts,
  readOpenPencilDatabase,
  writeOpenPencilDatabase,
  type NativeSnapshot
} from '@open-pencil/core/io/formats/openpencil'
import type { SceneGraph } from '@open-pencil/scene-graph'
import { createMutex } from '@open-pencil/std/async'
import { randomHex } from '@open-pencil/std/random'

import type { SaveProgress } from '@/app/document/io/save/feedback'
import { saveTauriFile } from '@/app/document/io/write'
import { isTauri } from '@/app/tauri/env'

type NativeTarget = string | FileSystemFileHandle
interface Baseline extends NativeSnapshot {
  target: NativeTarget
  subject: string | undefined
}
const baselines = new WeakMap<SceneGraph, Baseline>()

export async function readNativeDocument(file: File, target?: NativeTarget, signal?: AbortSignal) {
  const snapshot = await readOpenPencilDatabase(file)
  signal?.throwIfAborted()
  const graph = await readOpenPencilParts(snapshot.parts, signal)
  if (target)
    baselines.set(graph, { ...snapshot, target, subject: figThumbnailPageId(graph.getPages()) })
  return graph
}

/** An unopened cover page still has its saved pixels. Saving another page need not load it. */
export function canKeepNativeCover(graph: SceneGraph, subject: string | undefined) {
  const saved = baselines.get(graph)
  return (
    !!subject &&
    !!saved?.parts.has('thumbnail.png') &&
    saved.subject === subject &&
    isFigPagePending(graph, subject)
  )
}

async function portableFile(snapshot: NativeSnapshot) {
  const file = await writeOpenPencilDatabase(snapshot)
  return new Blob([file], { type: 'application/x-openpencil' })
}

async function nativeSnapshot(graph: SceneGraph, thumbnail: Uint8Array | null | undefined) {
  const cover =
    thumbnail === undefined ? baselines.get(graph)?.parts.get('thumbnail.png') : thumbnail
  return { revision: randomHex(16), parts: await openPencilParts(graph, cover) }
}

export async function nativeDocumentBlob(graph: SceneGraph, thumbnail?: Uint8Array | null) {
  return portableFile(await nativeSnapshot(graph, thumbnail))
}

function sameBytes(a: Uint8Array | undefined, b: Uint8Array) {
  if (a === b) return true
  if (!a || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/** Each entry is a UTF-8 key length and a payload length in little endian, followed by
 * their bytes. A payload length of 0xffffffff deletes the key. No unchanged assets cross IPC. */
function changedParts(previous: NativeSnapshot, next: NativeSnapshot): Blob {
  const chunks: BlobPart[] = []
  const add = (name: string, data?: Uint8Array) => {
    const key = new TextEncoder().encode(name)
    const header = new DataView(new ArrayBuffer(8))
    header.setUint32(0, key.length, true)
    header.setUint32(4, data?.length ?? 0xffffffff, true)
    chunks.push(header.buffer, key)
    if (data) chunks.push(new Uint8Array(data).buffer)
  }
  for (const [key, bytes] of next.parts)
    if (!sameBytes(previous.parts.get(key), bytes)) add(key, bytes)
  for (const key of previous.parts.keys()) if (!next.parts.has(key)) add(key)
  return new Blob(chunks)
}

export function createNativeWriter(
  buildCover: (graph: SceneGraph) => Promise<Uint8Array | null | undefined>
) {
  const writes = createMutex()
  return (
    graph: SceneGraph,
    target: NativeTarget | null,
    download: (blob: Blob) => void,
    progress: SaveProgress
  ) =>
    writes.run(async () => {
      const previous = baselines.get(graph)
      const subject = figThumbnailPageId(graph.getPages())
      const snapshot = await nativeSnapshot(graph, await buildCover(graph))
      if (typeof target === 'string' && isTauri() && previous?.target === target) {
        const delta = changedParts(previous, snapshot)
        await invoke('update_openpencil_document', await delta.arrayBuffer(), {
          headers: {
            'x-document-path': encodeURIComponent(target),
            'x-document-base': previous.revision,
            'x-document-revision': snapshot.revision
          }
        })
      } else {
        const blob = await portableFile(snapshot)
        if (typeof target === 'string') await saveTauriFile(target, progress.track(blob.stream()))
        else if (target) await progress.track(blob.stream()).pipeTo(await target.createWritable())
        else download(blob)
      }
      if (target) baselines.set(graph, { ...snapshot, target, subject })
    })
}
