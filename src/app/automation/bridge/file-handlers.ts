import * as v from 'valibot'

import { DOCUMENT_EXTENSIONS } from '@open-pencil/core/io'
import { parseToolArgs } from '@open-pencil/core/tools'

import {
  resolveAutomationTarget,
  responseWithTarget,
  type AutomationTarget,
  type TargetResponse
} from '@/app/automation/bridge/target'
import { resolveBrowserFileURL } from '@/app/document/io/browser'
import { nativeDocumentPath, isOpenPencilName } from '@/app/document/io/names'
import type { EditorStore } from '@/app/editor/active-store'
import { openBrowserFileFromURL } from '@/app/shell/menu/files'
import { openFileFromPath } from '@/app/shell/menu/use'
import { closeTab, createTab, getTabById } from '@/app/tabs'
import { isTauri } from '@/app/tauri/env'

/** Where a browser app reads and writes the paths the file tools name: the MCP server's `/files/`. */
export interface AutomationFiles {
  url: (path: string) => URL
  headers: Record<string, string>
}

const saveArgsSchema = v.object({ path: v.optional(v.string()) })

/** An explicit path can export a Figma archive. An implicit save needs a writable native file. */
function assertAutomationSaveDestination(store: AutomationTarget['store'], path?: string): void {
  const extension = DOCUMENT_EXTENSIONS[store.state.documentKind]
  if (path) {
    if (isOpenPencilName(path) || path.toLowerCase().endsWith(`.${extension}`)) return
    throw new Error(
      `Cannot save to "${path}". Save to "${nativeDocumentPath(path)}" or export a .${extension} file.`
    )
  }
  if (store.hasWritableSource()) return
  const current =
    store.getDocumentFilePath() ??
    store.getDocumentFileHandle()?.name ??
    store.getSourceIdentity().path
  if (current) throw new Error(`Save the imported document to "${nativeDocumentPath(current)}".`)
  throw new Error(
    `"${store.state.documentName}" has not been saved to a file yet. Choose an .openpencil path.`
  )
}

const closeArgsSchema = v.object({
  path: v.optional(v.string()),
  unsaved: v.optional(v.picklist(['error', 'save', 'discard']), 'error')
})


/**
 * The file commands. `files` is the MCP server a browser app reads and writes paths through;
 * without one, as in-process on the landing page, a browser path is a URL beside the page.
 */
export function createFileHandlers(files?: AutomationFiles) {
  /**
   * A browser cannot write the path, so the MCP server writes a copy there, and the document
   * counts as saved as after a download.
   */
  async function writeThroughServer(
    server: AutomationFiles,
    path: string,
    data: Uint8Array
  ): Promise<void> {
    const response = await fetch(server.url(path), {
      method: 'PUT',
      headers: { ...server.headers, 'content-type': 'application/octet-stream' },
      body: new Uint8Array(data)
    })
    if (!response.ok) throw new Error(`Could not write ${path}: ${await response.text()}`)
  }

  // Automation never opens the Save dialog: nobody may be there to answer it.
  async function saveWithoutPrompt(store: AutomationTarget['store'], path?: string): Promise<void> {
    const name = store.state.documentName
    // close_document with unsaved "save" uses this too, so an existing file is checked the same way.
    assertAutomationSaveDestination(store, path || undefined)
    if (path && files && !isTauri()) {
      await store.saveDocumentCopy(
        (data) => writeThroughServer(files, path, data),
        isOpenPencilName(path) ? 'openpencil' : 'fig'
      )
      return
    }
    // A failed save to a new path leaves the document with the source it had.
    const saved = path ? await store.saveFigFileToPath(path) : await store.saveFigFile()
    if (!saved) throw new Error(`Could not save "${name}"`)
  }

  async function handleSaveFile(target: AutomationTarget, args: unknown): Promise<unknown> {
    const { path } = parseToolArgs('save_document', saveArgsSchema, args)
    await saveWithoutPrompt(target.store, path)
    return { ok: true, result: { saved: true } }
  }

  async function handleCloseFile(target: AutomationTarget, args: unknown): Promise<unknown> {
    const { path, unsaved } = parseToolArgs('close_document', closeArgsSchema, args)
    const store = target.store
    if (store.hasUnsavedChanges()) {
      if (unsaved === 'error') {
        throw new Error(
          `"${store.state.documentName}" has unsaved changes. ` +
            'Save or discard them: CLI --save or --discard, MCP unsaved "save" or "discard"'
        )
      }
      if (unsaved === 'save') await saveWithoutPrompt(store, path)
    }
    await closeTab(target.documentId, unsaved === 'discard' ? 'discard' : 'save')
    return { ok: true, result: { closed: getTabById(target.documentId) === undefined } }
  }

  // Creating and opening work while the selected tab is Home or a New file tab.
  async function handleNewDocument(args: unknown): Promise<TargetResponse> {
    const { path } = parseToolArgs('create_document', saveArgsSchema, args)
    const tab = createTab()
    if (path) {
      try {
        await saveWithoutPrompt(tab.store, path)
      } catch (error) {
        await closeTab(tab.id, 'discard')
        throw error
      }
    }
    const target = resolveAutomationTarget(tab.store, { document_id: tab.id })
    return responseWithTarget({ ok: true, result: { created: true } }, target)
  }

  async function handleOpenFile(args: unknown): Promise<TargetResponse> {
    const path = (args as { path?: string }).path
    if (!path) throw new Error('Missing "path" in args')
    // The opened tab's own store, not the active one: another tab can come to the front while
    // the file is read and decoded.
    let store: EditorStore | undefined
    if (isTauri()) {
      store = await openFileFromPath(path)
    } else if (files) {
      // The browser cannot read the path, so it fetches it from the MCP server, with the same
      // cap and format check as every other browser open.
      store = await openBrowserFileFromURL(files.url(path), { headers: files.headers })
    } else {
      store = await openBrowserFileFromURL(resolveBrowserFileURL(path))
    }
    if (!store) throw new Error(`Could not open "${path}"`)
    const target = resolveAutomationTarget(store, undefined)
    return responseWithTarget({ ok: true, result: { opened: true } }, target)
  }

  return { handleSaveFile, handleCloseFile, handleNewDocument, handleOpenFile }
}
