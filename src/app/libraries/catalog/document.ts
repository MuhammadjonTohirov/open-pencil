import type { ComponentCatalog } from '@open-pencil/core/tools'
import type { EditorStore } from '@/app/editor/session'
import type { LibraryService } from '@/app/libraries/service'

/** Bind tool calls to the document that owns the chat, including after another tab opens. */
export function documentCatalog(service: LibraryService, editor: EditorStore): ComponentCatalog {
  return {
    listLibraries: () => service.listLibraries(),
    listComponents: (input) => service.listComponents(input, editor),
    insertComponent: (input) => service.insertComponent(input, editor)
  }
}
