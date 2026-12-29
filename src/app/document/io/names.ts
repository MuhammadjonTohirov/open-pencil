import { basename, dirname, join } from 'pathe'
import { filename } from 'pathe/utils'

import { DOCUMENT_EXTENSIONS } from '@open-pencil/core/io'
import type { DocumentKind } from '@open-pencil/scene-graph'

/** Whether a file is a Figma archive: a design's `.fig` or a FigJam board's `.jam`. */
export function isFigArchiveName(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.endsWith('.fig') || lower.endsWith('.jam')
}

/** The file name a document of this kind saves under: `.fig` for a design, `.jam` for a board. */
export function documentFileName(name: string, kind: DocumentKind): string {
  return `${name}.${DOCUMENT_EXTENSIONS[kind]}`
}

export function nativeDocumentPath(path: string): string {
  return join(dirname(path), nativeFileName(filename(path) || 'Untitled'))
}

export function documentNameFromFigPath(path: string): string {
  return filename(path) || 'Untitled'
}

export function downloadNameFromPath(path: string): string {
  return basename(path) || 'Untitled.fig'
}

export function figDownloadName(fileName: string, sourceFormat: string): string {
  return sourceFormat === 'fig' ? fileName : `${filename(fileName) ?? fileName}.fig`
}

export function isOpenPencilName(name: string): boolean {
  return name.toLowerCase().endsWith('.openpencil')
}

export function nativeFileName(name: string): string {
  return isOpenPencilName(name) ? name : `${name}.openpencil`
}
