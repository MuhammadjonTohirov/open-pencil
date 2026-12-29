import { withQuery } from 'ufo'

export type CommunityResourceKind = 'file' | 'plugin'

/** The public Community ID is stable across changes to a resource's title or URL slug. */
export interface CommunityResource {
  id: string
  name: string
  publisher?: string
  /** Opens the existing Iconify picker to insert artwork into this document. */
  action?: 'insert-icon'
}

// Public listings linked by their publishers. The search button opens Figma's full directory.
const files: CommunityResource[] = [
  { id: '1651309003795292092', name: 'iOS and iPadOS 27', publisher: 'Apple' },
  { id: '1645923469870515372', name: 'App Icon Template', publisher: 'Apple' },
  { id: '1440921849343185329', name: 'USWDS Design Kit', publisher: 'U.S. Web Design System' }
]

const plugins: CommunityResource[] = [
  { id: '735098390272716381', name: 'Iconify', publisher: 'Iconify', action: 'insert-icon' },
  { id: '738454987945972471', name: 'Unsplash', publisher: 'Unsplash' },
  { id: '843461159747178978', name: 'Tokens Studio for Figma', publisher: 'Tokens Studio' },
  { id: '732603254453395948', name: 'Stark', publisher: 'Stark' }
]

export const communityResources = { file: files, plugin: plugins }

const COMMUNITY_URL = 'https://www.figma.com/community'

export function communityResourceURL(kind: CommunityResourceKind, id: string): string {
  return `${COMMUNITY_URL}/${kind}/${id}`
}

export function communitySearchURL(kind: CommunityResourceKind, query: string): string {
  const search = query.trim()
  if (!search) return `${COMMUNITY_URL}/${kind === 'plugin' ? 'plugins' : 'design-templates'}`
  return withQuery(`${COMMUNITY_URL}/search`, {
    resource_type: kind === 'plugin' ? 'plugins' : 'files',
    query: search
  })
}

export function matchingResources(resources: readonly CommunityResource[], query: string) {
  const words = query.trim().toLocaleLowerCase().split(/\s+/)
  return resources.filter((entry) => {
    const text = `${entry.name} ${entry.publisher ?? ''}`.toLocaleLowerCase()
    return words.every((word) => text.includes(word))
  })
}
