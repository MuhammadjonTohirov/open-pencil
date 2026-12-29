import { expect, test } from 'bun:test'

import type { NavigationTraceEvent } from '@open-pencil/core/profiler'

import { createStutterSamples } from '@/app/performance/navigation/stutter-capture'

test('records foreground gaps and timing stages without persisting document or camera data', () => {
  const samples = createStutterSamples(100)
  const trace = (
    name: NavigationTraceEvent['name'],
    timestamp: number,
    detail: NavigationTraceEvent['detail'] = {}
  ) => samples.sampleTrace({ name, timestamp, detail })
  samples.sampleFrame(100, true)
  samples.sampleFrame(108, true)
  samples.sampleFrame(160, true)
  samples.sampleFrame(220, false)
  samples.sampleFrame(400, true)
  samples.sampleFrame(408, true)

  const camera = { panX: 100.5, panY: -385.5, zoom: 0.11 }
  trace('wheel:received', 410, { cursorX: 800 })
  trace('wheel:flush', 412)
  trace('viewport:changed', 414, camera)
  trace('render:start', 415, { layer: 'scene', ...camera })
  trace('render:end', 430, {
    layer: 'scene',
    ...camera,
    sceneMs: 8,
    flushMs: 2,
    nodes: 500,
    culledNodes: 100,
    renderPath: 'image-backing',
    document: 'private',
    nodeId: 'private',
    compactTitles: true,
    viewportWidth: 1728,
    viewportHeight: 1117,
    dpr: 2,
    wheelGate: 'overview-built'
  })
  trace('render:start', 430, { layer: 'overlays', ...camera })
  trace('render:end', 444, {
    layer: 'overlays',
    ...camera,
    labelMs: 8,
    overlayMs: 5,
    hiddenTitles: 120,
    renderPath: 'none'
  })
  const report = samples.finish(490)
  expect(report.gaps).toEqual([[60, 52]])
  expect(report.wheelCount).toBe(1)
  expect(report.wheelFlushCount).toBe(1)
  expect(report.foregroundMs).toBe(68)
  expect(report.renders[0]).toEqual([
    330, 0, 15, 8, 0, 0, 2, 0, 500, 100, 0, 3, 20, 1, 1728, 1117, 2, 0.11, 3
  ])
  expect(report.renders[1]).toEqual([
    344, 1, 14, 0, 8, 5, 0, 0, 0, 0, 120, 0, -1, 0, 0, 0, 0, 0.11, -1
  ])
  const serialized = JSON.stringify(report)
  expect(serialized).not.toMatch(/camera|nodeId|panX|private|cursor/i)
})

test('bounds telemetry and counts omitted foreground gaps', () => {
  const samples = createStutterSamples(0)
  for (let i = 0; i <= 1200; i++) samples.sampleFrame(21 * i, true)
  const report = samples.finish(25_200)
  expect(report.gaps).toHaveLength(1000)
  expect(report.omittedGaps).toBe(200)
  expect(report.frameCount).toBe(1200)
})

test('matches a WebKit pinch to its scene frame and records tile coverage', () => {
  const samples = createStutterSamples(100)
  const camera = { zoom: 0.5, panX: 7, panY: 3 }
  const trace = (
    name: NavigationTraceEvent['name'],
    timestamp: number,
    detail: NavigationTraceEvent['detail'] = {}
  ) => samples.sampleTrace({ name, timestamp, detail })
  trace('gesture:change', 105)
  trace('gesture:change', 108)
  trace('gesture:flush', 112)
  trace('viewport:changed', 113, camera)
  trace('render:start', 115, { layer: 'scene' })
  trace('render:end', 119, {
    layer: 'tiled-scheduler',
    visibleTileCount: 10,
    presentedTileCount: 6,
    fallbackTileCount: 3,
    uncoveredContentAreaCount: 1,
    cancelledJobs: 2,
    maximumJobRenderMs: 1.5
  })
  trace('render:end', 120, { layer: 'scene', ...camera })
  const report = samples.finish(125)
  expect(report.pinchChangeCount).toBe(2)
  expect(report.wheelCount).toBe(0)
  expect(report.renders[0][12]).toBe(15)
  expect(report.tileFrames).toEqual([[19, 10, 6, 3, 1, 2, 1.5]])
})
