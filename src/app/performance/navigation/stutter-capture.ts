import { subscribeNavigationTrace, type NavigationTraceEvent } from '@open-pencil/core/profiler'

const MAX_RENDERS = 7200
const MAX_GAPS = 1000
export const STUTTER_CAPTURE_LIMIT_MS = 30_000

const paths = [
  'none',
  'backing',
  'retained-pictures',
  'image-backing',
  'live',
  'picture',
  'record',
  'tiled',
  'tiled-fallback',
  'wheel-overview',
  'wheel-exact'
] as const
const layers = ['scene', 'overlays', 'full'] as const
const wheelGates = [
  'not-wheel',
  'exact-backing',
  'overview-reuse',
  'overview-built',
  'live-content',
  'tiled',
  'wide-gamut',
  'viewport-budget',
  'allocation',
  'coverage'
] as const

export interface StutterReport {
  elapsedMs: number
  foregroundMs: number
  zoomWheelCount: number
  pinchChangeCount: number
  frameCount: number
  wheelCount: number
  wheelFlushCount: number
  omittedRenders: number
  omittedGaps: number
  omittedTileFrames: number
  tileFrames: [
    elapsedMs: number,
    visible: number,
    exact: number,
    fallback: number,
    uncoveredContent: number,
    cancelledJobs: number,
    maxJobMs: number
  ][]
  gaps: [relativeMs: number, gapMs: number][]
  renders: [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number
  ][]
}

function numeric(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function ms(value: number): number {
  return Math.round(Math.max(0, value) * 100) / 100
}

interface Camera {
  panX: unknown
  panY: unknown
  zoom: unknown
}

function sameCamera(a: Camera, b: Camera): boolean {
  return a.panX === b.panX && a.panY === b.panY && a.zoom === b.zoom
}

/** Numeric allowlist only. Camera coordinates are matched in memory and are never saved. */
export function createStutterSamples(startedAt: number) {
  const report: StutterReport = {
    elapsedMs: 0,
    foregroundMs: 0,
    zoomWheelCount: 0,
    pinchChangeCount: 0,
    frameCount: 0,
    wheelCount: 0,
    wheelFlushCount: 0,
    omittedRenders: 0,
    omittedGaps: 0,
    omittedTileFrames: 0,
    tileFrames: [],
    gaps: [],
    renders: []
  }
  const renderStarts = new Map<unknown, number>()
  let lastFrame: number | null = null
  let foregroundMs = 0
  let wheelAt: number | null = null
  let pinchAt: number | null = null
  let flushedInputAt: number | null = null
  let viewport: { camera: Camera; inputAt: number } | null = null

  function resetGap() {
    lastFrame = null
    wheelAt = null
    pinchAt = null
    flushedInputAt = null
    viewport = null
    renderStarts.clear()
  }

  function sampleFrame(timestamp: number, visible: boolean) {
    if (!visible) {
      resetGap()
      return
    }
    const last = lastFrame
    lastFrame = timestamp
    if (last === null || timestamp < last) return
    report.frameCount++
    foregroundMs += timestamp - last
    if (timestamp - last < 20) return
    if (report.gaps.length >= MAX_GAPS) {
      report.omittedGaps++
      return
    }
    report.gaps.push([ms(timestamp - startedAt), ms(timestamp - last)])
  }

  function sampleTrace({ name, timestamp, detail }: NavigationTraceEvent) {
    switch (name) {
      case 'gesture:change':
        report.pinchChangeCount++
        pinchAt ??= timestamp
        break
      case 'gesture:flush':
        flushedInputAt = pinchAt
        pinchAt = null
        viewport = null
        break
      case 'wheel:received':
        report.wheelCount++
        if (detail.ctrlKey === true || detail.metaKey === true) report.zoomWheelCount++
        wheelAt ??= timestamp
        break
      case 'wheel:flush':
        // Upstream emits this marker before applying the batched camera.
        report.wheelFlushCount++
        flushedInputAt = wheelAt
        wheelAt = null
        viewport = null
        break
      case 'viewport:changed':
        if (flushedInputAt !== null) {
          // A mixed wheel batch can emit multiple camera updates in one frame.
          viewport = {
            camera: { panX: detail.panX, panY: detail.panY, zoom: detail.zoom },
            inputAt: flushedInputAt
          }
        }
        break
      case 'render:start':
        renderStarts.set(detail.layer, timestamp)
        break
      case 'render:end': {
        if (detail.layer === 'tiled-scheduler') {
          if (report.tileFrames.length >= MAX_RENDERS) {
            report.omittedTileFrames++
            return
          }
          report.tileFrames.push([
            ms(timestamp - startedAt),
            numeric(detail.visibleTileCount),
            numeric(detail.presentedTileCount),
            numeric(detail.fallbackTileCount),
            numeric(detail.uncoveredContentAreaCount),
            numeric(detail.cancelledJobs),
            ms(numeric(detail.maximumJobRenderMs))
          ])
          return
        }
        const layer = layers.findIndex((value) => value === detail.layer)
        if (layer === -1) return
        const start = renderStarts.get(detail.layer)
        renderStarts.delete(detail.layer)
        const camera = { panX: detail.panX, panY: detail.panY, zoom: detail.zoom }
        let inputMs = -1
        if (layer !== 1 && viewport && sameCamera(camera, viewport.camera)) {
          inputMs = ms(timestamp - viewport.inputAt)
          viewport = null
          flushedInputAt = null
        }
        if (start === undefined) return
        if (report.renders.length >= MAX_RENDERS) {
          report.omittedRenders++
          return
        }
        report.renders.push([
          ms(timestamp - startedAt),
          layer,
          ms(timestamp - start),
          ms(numeric(detail.sceneMs)),
          ms(numeric(detail.labelMs)),
          ms(numeric(detail.overlayMs)),
          ms(numeric(detail.flushMs)),
          ms(numeric(detail.seedMs)),
          numeric(detail.nodes),
          numeric(detail.culledNodes),
          numeric(detail.hiddenTitles),
          paths.findIndex((value) => value === detail.renderPath),
          inputMs,
          detail.compactTitles === true ? 1 : 0,
          numeric(detail.viewportWidth),
          numeric(detail.viewportHeight),
          numeric(detail.dpr),
          numeric(detail.zoom),
          wheelGates.findIndex((value) => value === detail.wheelGate)
        ])
        break
      }
    }
  }

  function finish(timestamp: number): StutterReport {
    report.elapsedMs = ms(timestamp - startedAt)
    report.foregroundMs = ms(foregroundMs)
    return report
  }

  return { resetGap, sampleFrame, sampleTrace, finish }
}

function isForeground() {
  return document.visibilityState === 'visible' && document.hasFocus()
}

export function startStutterCapture(): () => StutterReport {
  const samples = createStutterSamples(performance.now())
  let active = true
  let frameId = 0
  let report: StutterReport | null = null
  const off = subscribeNavigationTrace(
    (event) => {
      if (isForeground()) samples.sampleTrace(event)
    },
    { marks: false }
  )
  function frame(timestamp: number) {
    samples.sampleFrame(timestamp, isForeground())
    if (active) frameId = requestAnimationFrame(frame)
  }
  frameId = requestAnimationFrame(frame)
  window.addEventListener('blur', samples.resetGap)
  document.addEventListener('visibilitychange', samples.resetGap)
  return () => {
    if (report) return report
    active = false
    off()
    cancelAnimationFrame(frameId)
    window.removeEventListener('blur', samples.resetGap)
    document.removeEventListener('visibilitychange', samples.resetGap)
    report = samples.finish(performance.now())
    return report
  }
}
