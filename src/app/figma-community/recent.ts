import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { useLocalStorage } from '@vueuse/core'
import { uniqBy } from 'es-toolkit/array'
import * as v from 'valibot'
import { computed, onScopeDispose } from 'vue'

import { IS_TAURI } from '@/constants'

import { communityResources, type CommunityResource } from './catalog'

const MAX_RECENT_PLUGINS = 12
const pluginSchema = v.object({
  id: v.pipe(v.string(), v.regex(/^\d{1,24}$/)),
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(180))
})
const historySchema = v.pipe(v.string(), v.parseJson(), v.array(pluginSchema))

const history = useLocalStorage<CommunityResource[]>('open-pencil:recent-figma-plugins', [], {
  writeDefaults: false,
  serializer: {
    read(text) {
      const parsed = v.safeParse(historySchema, text)
      return parsed.success
        ? uniqBy(parsed.output, (item) => item.id).slice(0, MAX_RECENT_PLUGINS)
        : []
    },
    write: (value) => JSON.stringify(value)
  }
})

export const recentFigmaPlugins = computed(() =>
  history.value.map(
    (item) => communityResources.plugin.find((entry) => entry.id === item.id) ?? item
  )
)

export function rememberFigmaPlugin(resource: unknown) {
  const parsed = v.safeParse(pluginSchema, resource)
  if (parsed.success) {
    history.value = uniqBy([parsed.output, ...history.value], (item) => item.id).slice(
      0,
      MAX_RECENT_PLUGINS
    )
  }
}

/** Includes plugins opened from search results inside the desktop Community window. */
export function useFigmaPluginHistory() {
  if (!IS_TAURI) return
  const listening = getCurrentWebviewWindow().listen<unknown>('figma-community:plugin', (event) =>
    rememberFigmaPlugin(event.payload)
  )
  onScopeDispose(() => {
    void listening.then((stop) => stop())
  })
}
