<script setup lang="ts">
import { computed, ref } from 'vue'

import { useCommonMessages, useFileMessages, useMenuMessages } from '@open-pencil/vue/i18n'

import {
  communityResources,
  communityResourceURL,
  communitySearchURL,
  matchingResources,
  type CommunityResource,
  type CommunityResourceKind
} from '@/app/figma-community/catalog'
import { openFigmaCommunity } from '@/app/figma-community/open'
import { recentFigmaPlugins, rememberFigmaPlugin } from '@/app/figma-community/recent'
import AppButton from '@/components/ui/button/AppButton.vue'
import AppInput from '@/components/ui/input/AppInput.vue'

const { kind } = defineProps<{ kind: CommunityResourceKind }>()
const emit = defineEmits<{ insertIcon: [] }>()
const common = useCommonMessages()
const files = useFileMessages()
const menu = useMenuMessages()
const query = ref('')
const failed = ref(false)
const searchLabel = computed(() =>
  kind === 'file' ? files.value.searchFiles : menu.value.searchPlugins
)
const groups = computed(() => {
  const recent = kind === 'plugin' ? matchingResources(recentFigmaPlugins.value, query.value) : []
  const listed = matchingResources(communityResources[kind], query.value).filter(
    (resource) => !recent.some((item) => item.id === resource.id)
  )
  const sections = []
  if (kind === 'plugin' && (recent.length || !query.value.trim())) {
    sections.push({ heading: menu.value.recentPlugins, resources: recent })
  }
  if (listed.length) {
    sections.push({
      heading: kind === 'file' ? menu.value.featuredFiles : menu.value.featuredPlugins,
      resources: listed
    })
  }
  return sections
})

async function open(resource?: CommunityResource) {
  failed.value = false
  try {
    await openFigmaCommunity(
      resource ? communityResourceURL(kind, resource.id) : communitySearchURL(kind, query.value)
    )
    if (resource && kind === 'plugin') rememberFigmaPlugin(resource)
  } catch {
    failed.value = true
  }
}

function insertIcon(resource: CommunityResource) {
  rememberFigmaPlugin(resource)
  emit('insertIcon')
}
</script>

<template>
  <div class="space-y-4">
    <form class="flex flex-wrap items-center gap-2" role="search" @submit.prevent="open()">
      <AppInput
        v-model="query"
        type="search"
        autocomplete="off"
        class="min-w-36 flex-1"
        size="md"
        :aria-label="searchLabel"
        :placeholder="searchLabel"
      >
        <template #leading><icon-lucide-search class="size-4" /></template>
      </AppInput>
      <AppButton type="submit" variant="outline" size="md">
        {{ menu.searchFigmaCommunity }}
        <icon-lucide-arrow-up-right class="size-3.5" />
      </AppButton>
    </form>
    <p v-if="failed" class="text-xs text-error" role="alert">{{ menu.communityOpenFailed }}</p>
    <section v-for="group in groups" :key="group.heading" :aria-label="group.heading">
      <h3 class="mb-2 text-xs font-semibold text-muted">{{ group.heading }}</h3>
      <ul
        v-if="group.resources.length"
        class="divide-y divide-border overflow-hidden rounded-lg border border-border"
      >
        <li v-for="resource in group.resources" :key="resource.id" class="flex items-center">
          <button
            type="button"
            class="flex min-w-0 flex-1 items-center gap-3 px-3 py-2.5 text-start text-xs text-surface hover:bg-hover focus-visible:bg-hover"
            @click="open(resource)"
          >
            <icon-lucide-file-image v-if="kind === 'file'" class="size-4 shrink-0 text-muted" />
            <icon-lucide-puzzle v-else class="size-4 shrink-0 text-muted" />
            <span class="min-w-0 flex-1">
              <span class="block truncate font-medium">{{ resource.name }}</span>
              <span
                v-if="resource.publisher && resource.publisher !== resource.name"
                class="block truncate text-muted"
                >{{ resource.publisher }}</span
              >
            </span>
            <icon-lucide-arrow-up-right class="size-3.5 shrink-0 text-muted" />
          </button>
          <AppButton
            v-if="resource.action === 'insert-icon'"
            class="me-2"
            variant="outline"
            @click="insertIcon(resource)"
            >{{ menu.insertIcon }}</AppButton
          >
        </li>
      </ul>
      <p v-else class="text-xs text-muted">{{ menu.noRecentPlugins }}</p>
    </section>
    <p v-if="!groups.length" class="text-xs text-muted" role="status">{{ common.noResults }}</p>
  </div>
</template>
