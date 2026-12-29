import type { Vector } from './primitives'
import type { VectorNetwork, VectorSegment } from './types'

const EPSILON = 1e-6

type Edge = { segment: number; length: number; direction: Vector }
type Corner = { index: number; a: Edge; b: Edge; turn: number }

const isStraight = ({ tangentStart, tangentEnd }: VectorSegment) =>
  tangentStart.x === 0 && tangentStart.y === 0 && tangentEnd.x === 0 && tangentEnd.y === 0

function straightCorners(network: VectorNetwork, onlyRounded = false): Corner[] {
  const { vertices, segments } = network
  const connections = new Map<number, number[]>()
  for (const [index, segment] of segments.entries()) {
    for (const vertex of [segment.start, segment.end]) {
      if (onlyRounded && !(Number(vertices[vertex]?.cornerRadius) > 0)) continue
      const list = connections.get(vertex)
      if (list) list.push(index)
      else connections.set(vertex, [index])
    }
  }
  const corners: Corner[] = []
  for (const [index, edges] of connections) {
    if (edges.length !== 2 || edges[0] === edges[1]) continue
    const vertex = vertices[index]
    const directionOf = (segment: number): Edge | undefined => {
      const edge = segments[segment]
      if (!isStraight(edge)) return undefined
      const other = vertices[edge.start === index ? edge.end : edge.start]
      const dx = other.x - vertex.x
      const dy = other.y - vertex.y
      const length = Math.hypot(dx, dy)
      if (!(length > EPSILON) || !Number.isFinite(length)) return undefined
      return { direction: { x: dx / length, y: dy / length }, length, segment }
    }
    const a = directionOf(edges[0])
    const b = directionOf(edges[1])
    if (!a || !b) continue
    const cos = -a.direction.x * b.direction.x - a.direction.y * b.direction.y
    const turn = Math.acos(Math.min(1, Math.max(-1, cos)))
    if (turn > EPSILON && turn < Math.PI - EPSILON) corners.push({ index, a, b, turn })
  }
  return corners
}

/** Vertices between two non-collinear straight edges, excluding branch junctions and open ends. */
export function vectorCornerIndices(network: VectorNetwork): number[] {
  return straightCorners(network).map(({ index }) => index)
}

/** A transient path network with tangent arcs. The saved vector anchors, topology and styles are unchanged. */
export function roundedVectorNetwork(network: VectorNetwork): VectorNetwork {
  if (!network.vertices.some((vertex) => (vertex.cornerRadius ?? 0) > 0)) return network
  const corners = straightCorners(network, true).filter(({ index }) =>
    Number.isFinite(network.vertices[index].cornerRadius)
  )
  if (corners.length === 0) return network

  const wanted = new Map(
    corners.map((corner) => [
      corner.index,
      (network.vertices[corner.index].cornerRadius ?? 0) * Math.tan(corner.turn / 2)
    ])
  )
  const { segments: originalSegments, regions } = network
  const vertices = [...network.vertices]
  const segments = [...originalSegments]
  const arcs = new Map<number, number>()
  for (const { index, a, b, turn } of corners) {
    const original = vertices[index]
    const request = wanted.get(index) ?? 0
    const edgeLimit = ({ segment, length }: Edge) => {
      const edge = originalSegments[segment]
      const other = edge.start === index ? edge.end : edge.start
      const adjacent = wanted.get(other) ?? 0
      // Ratio of the original demands leaves room for a neighbouring corner, even on short edges.
      return length / (1 + adjacent / request)
    }
    if (!(request > EPSILON) || !Number.isFinite(request)) continue
    const extent = Math.min(request, edgeLimit(a), edgeLimit(b))
    if (!(extent > EPSILON)) continue
    const handle = (4 / 3) * Math.tan(turn / 4) * (extent / Math.tan(turn / 2))
    const splice = ({ segment, direction }: Edge) => {
      const point = vertices.length
      vertices.push({ x: original.x + extent * direction.x, y: original.y + extent * direction.y })
      const edge = segments[segment]
      segments[segment] = edge.start === index ? { ...edge, start: point } : { ...edge, end: point }
      return point
    }
    const start = splice(a)
    const end = splice(b)
    arcs.set(index, segments.length)
    segments.push({
      start,
      end,
      tangentStart: { x: -a.direction.x * handle, y: -a.direction.y * handle },
      tangentEnd: { x: -b.direction.x * handle, y: -b.direction.y * handle }
    })
  }
  if (!arcs.size) return network

  return {
    vertices,
    segments,
    regions: regions.map((region) => ({
      ...region,
      loops: region.loops.map((loop) =>
        loop.flatMap((segment, index) => {
          const current = originalSegments[segment]
          const next = originalSegments[loop[(index + 1) % loop.length]]
          if (segment === loop[(index + 1) % loop.length]) return [segment]
          const shared =
            current.start === next.start || current.start === next.end ? current.start : current.end
          const rounding = arcs.get(shared)
          return rounding === undefined ? [segment] : [segment, rounding]
        })
      )
    }))
  }
}
