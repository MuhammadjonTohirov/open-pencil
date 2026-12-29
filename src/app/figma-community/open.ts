import { invoke } from '@tauri-apps/api/core'

import { openExternalLink } from '@/app/shell/ui'
import { IS_TAURI } from '@/constants'

/** The public website in an OpenPencil window on desktop, or a new tab on the web. */
export async function openFigmaCommunity(url: string): Promise<void> {
  if (IS_TAURI) await invoke('open_figma_community', { url })
  else await openExternalLink(url)
}
