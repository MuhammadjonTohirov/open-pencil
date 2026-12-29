import { expect, test } from 'bun:test'

import type { VectorNetwork } from '../src/types'
import { roundedVectorNetwork, vectorCornerIndices } from '../src/vector-network'

function segment(start: number, end: number) {
  return { start, end, tangentStart: { x: 0, y: 0 }, tangentEnd: { x: 0, y: 0 } }
}

test('rounds a right angle with tangent handles without changing editable vertices', () => {
  const network: VectorNetwork = {
    vertices: [
      { x: 0, y: 0 },
      { x: 100, y: 0, cornerRadius: 12 },
      { x: 100, y: 100 }
    ],
    segments: [segment(0, 1), segment(1, 2)],
    regions: []
  }
  expect(vectorCornerIndices(network)).toEqual([1])
  const rounded = roundedVectorNetwork(network)
  expect(rounded.vertices[3].x).toBeCloseTo(88)
  expect(rounded.vertices[4].y).toBeCloseTo(12)
  expect(rounded.segments.map(({ start, end }) => [start, end])).toEqual([
    [0, 3],
    [4, 2],
    [3, 4]
  ])
  expect(rounded.segments[2].tangentStart.x).toBeCloseTo(6.6274)
  expect(rounded.segments[2].tangentEnd.y).toBeCloseTo(-6.6274)
  expect(network.vertices).toHaveLength(3)
  expect(network.vertices[1]).toEqual({ x: 100, y: 0, cornerRadius: 12 })
})

test('fits large adjacent radii and keeps a reversed closed region connected', () => {
  const network: VectorNetwork = {
    vertices: [
      [0, 0],
      [20, 0],
      [20, 20],
      [0, 20]
    ].map(([x, y]) => ({ x, y, cornerRadius: 300 })),
    segments: [segment(1, 0), segment(1, 2), segment(3, 2), segment(0, 3)],
    regions: [{ windingRule: 'EVENODD', loops: [[0, 1, 2, 3]] }]
  }
  const rounded = roundedVectorNetwork(network)
  const loop = rounded.regions[0].loops[0]
  expect(rounded.regions[0].windingRule).toBe('EVENODD')
  expect(loop).toHaveLength(8)
  for (const [index, segmentIndex] of loop.entries()) {
    const { start, end } = rounded.segments[segmentIndex]
    const next = rounded.segments[loop[(index + 1) % loop.length]]
    expect([start, end].some((vertex) => vertex === next.start || vertex === next.end)).toBe(true)
  }
  for (const { start, end } of rounded.segments.slice(0, 4)) {
    const a = rounded.vertices[start]
    const b = rounded.vertices[end]
    expect(Math.hypot(b.x - a.x, b.y - a.y)).toBeCloseTo(0)
  }
})

test('preserves original geometry for junctions, curved edges and open ends', () => {
  const network: VectorNetwork = {
    vertices: [
      { x: 0, y: 0, cornerRadius: 4 },
      { x: 10, y: 0, cornerRadius: 4 },
      { x: 10, y: 10, cornerRadius: 4 },
      { x: 10, y: 20 },
      { x: 20, y: 0 }
    ],
    segments: [
      segment(0, 1),
      segment(1, 2),
      segment(1, 4),
      { ...segment(2, 3), tangentStart: { x: 2, y: 0 } }
    ],
    regions: []
  }
  expect(vectorCornerIndices(network)).toEqual([])
  expect(roundedVectorNetwork(network)).toBe(network)
})
