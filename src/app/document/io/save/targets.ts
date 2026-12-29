import { save } from '@tauri-apps/plugin-dialog'

import { DOCUMENT_EXTENSIONS } from '@open-pencil/core/io'
import type { DocumentKind } from '@open-pencil/scene-graph'
import { isAbortError } from '@open-pencil/std/errors'

import { pickBrowserSaveFile } from '@/app/document/io/capability'
import { documentFileName, nativeFileName } from '@/app/document/io/names'
import { isTauri } from '@/app/tauri/env'

/** What the save dialog calls a document's file type. */
const FILE_TYPE_NAMES: Readonly<Record<DocumentKind, string>> = {
  design: 'Figma file',
  board: 'FigJam board'
}

export async function chooseTauriFigSavePath(kind: DocumentKind, name = 'Untitled') {
  return save({
    defaultPath: documentFileName(name, kind),
    filters: [{ name: FILE_TYPE_NAMES[kind], extensions: [DOCUMENT_EXTENSIONS[kind]] }]
  })
}

export async function chooseBrowserFigSaveHandle(kind: DocumentKind) {
  try {
    return await pickBrowserSaveFile({
      suggestedName: documentFileName('Untitled', kind),
      types: [
        {
          description: FILE_TYPE_NAMES[kind],
          accept: { 'application/octet-stream': [`.${DOCUMENT_EXTENSIONS[kind]}`] }
        }
      ]
    })
  } catch (error) {
    if (isAbortError(error)) return null
    throw error
  }
}

/** Undefined means cancelled. Null means the browser saves by downloading a copy. */
export async function chooseNativeTarget(
  name: string
): Promise<string | FileSystemFileHandle | null | undefined> {
  const suggestedName = nativeFileName(name)
  if (isTauri()) {
    const path = await save({
      defaultPath: suggestedName,
      filters: [{ name: 'OpenPencil document', extensions: ['openpencil'] }]
    })
    return path ? nativeFileName(path) : undefined
  }
  try {
    return await pickBrowserSaveFile({
      suggestedName,
      types: [
        {
          description: 'OpenPencil document',
          accept: { 'application/octet-stream': ['.openpencil'] }
        }
      ]
    })
  } catch (error) {
    if (isAbortError(error)) return undefined
    throw error
  }
}
