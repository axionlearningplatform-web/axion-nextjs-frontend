// ink_geometry.js
//
// Pure geometry for the handwriting canvas (no DOM, no React), so it can be
// unit-tested in Node. All coordinates are page units (820 x 1060).
//
//   strokeHitBySegment     — stroke eraser: did the eraser's movement from a to b
//                            touch this stroke? Tests the whole swept segment, so a
//                            fast swipe that jumps across a stroke between two
//                            pointer samples still hits it.
//   splitStrokeByEraserPath — pixel eraser: cut a stroke where the eraser passed and
//                            return the surviving pieces as real, separate strokes
//                            (so the stroke eraser later sees each piece on its own).

import { createId } from "@/lib/utils"

const boundsCache = new WeakMap()

export function distanceToSegment(point, start, end) {
  const dx = end.x - start.x
  const dy = end.y - start.y
  const lengthSq = dx * dx + dy * dy
  if (lengthSq === 0) return Math.hypot(point.x - start.x, point.y - start.y)
  const t = Math.max(
    0,
    Math.min(1, ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSq)
  )
  return Math.hypot(point.x - (start.x + t * dx), point.y - (start.y + t * dy))
}

function cross(ax, ay, bx, by) {
  return ax * by - ay * bx
}

function segmentsIntersect(a, b, c, d) {
  const d1 = cross(d.x - c.x, d.y - c.y, a.x - c.x, a.y - c.y)
  const d2 = cross(d.x - c.x, d.y - c.y, b.x - c.x, b.y - c.y)
  const d3 = cross(b.x - a.x, b.y - a.y, c.x - a.x, c.y - a.y)
  const d4 = cross(b.x - a.x, b.y - a.y, d.x - a.x, d.y - a.y)
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) &&
    ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
}

/** Shortest distance between segment a→b and segment c→d. */
export function segmentDistance(a, b, c, d) {
  if (segmentsIntersect(a, b, c, d)) return 0
  return Math.min(
    distanceToSegment(a, c, d),
    distanceToSegment(b, c, d),
    distanceToSegment(c, a, b),
    distanceToSegment(d, a, b)
  )
}

/** Bounding box of a committed stroke, cached by object identity. */
export function strokeBounds(stroke) {
  let bounds = boundsCache.get(stroke)
  if (bounds) return bounds
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const p of stroke.points || []) {
    if (p.x < minX) minX = p.x
    if (p.y < minY) minY = p.y
    if (p.x > maxX) maxX = p.x
    if (p.y > maxY) maxY = p.y
  }
  bounds = { minX, minY, maxX, maxY }
  boundsCache.set(stroke, bounds)
  return bounds
}

function boxNearSegment(bounds, a, b, margin) {
  return !(
    Math.max(a.x, b.x) < bounds.minX - margin ||
    Math.min(a.x, b.x) > bounds.maxX + margin ||
    Math.max(a.y, b.y) < bounds.minY - margin ||
    Math.min(a.y, b.y) > bounds.maxY + margin
  )
}

/** Half of the visible ink width — erasers count a hit when they touch the ink, not its centre line. */
function inkHalfWidth(stroke) {
  return (Number(stroke.width) || 4.4) / 2
}

/**
 * Stroke eraser hit test: does the eraser movement a→b (a circle of `radius`
 * swept along the segment) touch the stroke's ink?
 */
export function strokeHitBySegment(stroke, a, b, radius) {
  const points = stroke?.points || []
  if (!points.length) return false
  const reach = radius + inkHalfWidth(stroke)
  if (!boxNearSegment(strokeBounds(stroke), a, b, reach)) return false
  if (points.length === 1) return distanceToSegment(points[0], a, b) <= reach
  for (let i = 1; i < points.length; i++) {
    if (segmentDistance(points[i - 1], points[i], a, b) <= reach) return true
  }
  return false
}

function segmentBox(a, b, margin) {
  return {
    minX: Math.min(a.x, b.x) - margin,
    minY: Math.min(a.y, b.y) - margin,
    maxX: Math.max(a.x, b.x) + margin,
    maxY: Math.max(a.y, b.y) + margin,
  }
}

function boxesOverlap(a, b) {
  return !(a.maxX < b.minX || a.minX > b.maxX || a.maxY < b.minY || a.minY > b.maxY)
}

function pointInBox(p, box) {
  return p.x >= box.minX && p.x <= box.maxX && p.y >= box.minY && p.y <= box.maxY
}

/**
 * The eraser path as segments, keeping only those near `bounds`, each with a
 * box padded by `margin` for cheap rejection. A one-point path is a zero-length
 * segment (a tap).
 */
function nearbyEraserSegments(path, bounds, margin) {
  const segments = []
  const count = Math.max(1, path.length - 1)
  for (let i = 0; i < count; i++) {
    const a = path[i]
    const b = path.length === 1 ? path[0] : path[i + 1]
    const box = segmentBox(a, b, margin)
    if (boxesOverlap(box, bounds)) segments.push({ a, b, box })
  }
  return segments
}

function pointErased(p, segments, radius) {
  for (const { a, b, box } of segments) {
    if (pointInBox(p, box) && distanceToSegment(p, a, b) <= radius) return true
  }
  return false
}

function segmentNearPath(a, b, segments, reach) {
  const own = segmentBox(a, b, 0)
  for (const seg of segments) {
    if (!boxesOverlap(own, seg.box)) continue
    if (segmentDistance(a, b, seg.a, seg.b) <= reach) return true
  }
  return false
}

function lerpPoint(a, b, t) {
  const point = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }
  if (a.pressure != null || b.pressure != null) {
    point.pressure = (a.pressure ?? b.pressure) + ((b.pressure ?? a.pressure) - (a.pressure ?? b.pressure)) * t
  }
  if (a.timestamp != null && b.timestamp != null) {
    point.timestamp = a.timestamp + (b.timestamp - a.timestamp) * t
  }
  return point
}

/**
 * Pixel eraser: cut `stroke` wherever the eraser path (circle of `radius`
 * dragged along `path`) passed over it.
 *
 * Returns:
 *   null      — the stroke was not touched (keep the original object)
 *   []        — the stroke was erased completely
 *   [pieces]  — the surviving pieces, each a separate stroke with a new id
 *
 * Sparse samples are filled in near the eraser first, so a long straight line
 * with only two points is still cut in the middle (the previous version only
 * checked the original sample points and missed it).
 */
export function splitStrokeByEraserPath(stroke, path, radius, { step = 1 } = {}) {
  if (!path?.length || stroke?.tool === "pixel-eraser") return null
  const points = stroke?.points || []
  if (!points.length) return null

  // Padding covers the eraser radius plus the densify step used below.
  const segments = nearbyEraserSegments(path, strokeBounds(stroke), radius + step)
  if (!segments.length) return null

  if (points.length === 1) {
    return pointErased(points[0], segments, radius) ? [] : null
  }

  // Densify only the segments the eraser came near, keep the rest untouched.
  const dense = [points[0]]
  const original = [true]
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]
    const b = points[i]
    if (segmentNearPath(a, b, segments, radius + step)) {
      const n = Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / step)
      for (let k = 1; k < n; k++) {
        dense.push(lerpPoint(a, b, k / n))
        original.push(false)
      }
    }
    dense.push(b)
    original.push(true)
  }

  const erased = dense.map((p) => pointErased(p, segments, radius))
  if (!erased.some(Boolean)) return null

  const runs = []
  let start = -1
  for (let i = 0; i <= dense.length; i++) {
    if (i < dense.length && !erased[i]) {
      if (start < 0) start = i
    } else if (start >= 0) {
      runs.push([start, i - 1])
      start = -1
    }
  }

  const pieces = []
  for (const [from, to] of runs) {
    if (to - from < 1) continue // a lone leftover sample is a speck, drop it
    // Keep only samples that matter: original points plus the new cut ends.
    const kept = []
    for (let i = from; i <= to; i++) {
      if (original[i] || i === from || i === to) kept.push(dense[i])
    }
    pieces.push({
      ...stroke,
      id: createId(),
      points: kept,
      cutStart: from > 0 || Boolean(stroke.cutStart),
      cutEnd: to < dense.length - 1 || Boolean(stroke.cutEnd),
    })
  }
  return pieces
}
