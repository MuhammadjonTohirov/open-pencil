<script setup lang="ts">
import { invoke } from '@tauri-apps/api/core'
import { onBeforeUnmount, ref } from 'vue'

import {
  startStutterCapture,
  STUTTER_CAPTURE_LIMIT_MS
} from '@/app/performance/navigation/stutter-capture'
import AppButton from '@/components/ui/button/AppButton.vue'

const compact = defineModel<boolean>('compact', { required: true })
const recording = ref(false)
const saving = ref(false)
const message = ref('')
let stop: ReturnType<typeof startStutterCapture> | null = null
let deadline: ReturnType<typeof setTimeout> | null = null

async function finish() {
  if (deadline !== null) clearTimeout(deadline)
  deadline = null
  const report = stop?.()
  stop = null
  recording.value = false
  if (!report) return
  saving.value = true
  try {
    await invoke<string>('save_canvas_stutter_capture', { report })
    message.value = 'Saved locally'
  } catch {
    message.value = 'Could not save local log'
  } finally {
    saving.value = false
  }
}

function toggleRecording() {
  if (recording.value) {
    void finish()
    return
  }
  message.value = ''
  stop = startStutterCapture()
  recording.value = true
  deadline = setTimeout(() => void finish(), STUTTER_CAPTURE_LIMIT_MS)
}

onBeforeUnmount(() => void finish())
</script>

<template>
  <div
    class="absolute right-3 top-5 z-20 flex items-center gap-1 rounded-md border bg-panel p-1"
    data-test-id="stutter-diagnostics"
    @pointerdown.stop
    @mousedown.stop
  >
    <AppButton size="xs" variant="outline" :loading="saving" @click="toggleRecording">
      {{ recording ? 'Stop and save log' : 'Start stutter log' }}
    </AppButton>
    <AppButton size="xs" variant="outline" :aria-pressed="compact" @click="compact = !compact">
      Tiny titles: {{ compact ? 'hidden' : 'shown' }}
    </AppButton>
    <span v-if="message" class="px-1 text-xs" role="status">{{ message }}</span>
  </div>
</template>
