// render_submission.js — v3
//
// Commit-only renderer. All active stroke rendering has moved to
// HandwritingCanvas (inkCanvas append model). This module handles:
//   • Drawing finished strokes (perfect-freehand quality)
//   • Eraser highlights
//
// perfect-freehand is called at most once per stroke (outline and Path2D are
// cached in WeakMaps keyed by the stroke). Undo/redo never recomputes old strokes.

import { getStroke } from "perfect-freehand"

// ─────────────────────────────────────────────────────────────────────────────
// SVG path builder
// ─────────────────────────────────────────────────────────────────────────────
function getSvgPathFromStroke(points) {
  if (!points.length) return ""
  const d = points.reduce(
    (acc, [x0, y0], i, arr) => {
      const [x1, y1] = arr[(i + 1) % arr.length]
      acc.push(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2)
      return acc
    },
    ["M", ...points[0], "Q"]
  )
  d.push("Z")
  return d.join(" ")
}

// ─────────────────────────────────────────────────────────────────────────────
// Stroke options — high quality, used only at commit time
// ─────────────────────────────────────────────────────────────────────────────
// cutStart / cutEnd mark ends made by the pixel eraser: those ends are drawn
// blunt instead of tapered, so a cut line looks cut rather than re-written.
function getStrokeOptions(width, { cutStart = false, cutEnd = false } = {}) {
  return {
    size: width,
    thinning: 0.618,
    smoothing: 0.72,
    streamline: 0.62,
    taperStart: cutStart ? 0 : 12,
    taperEnd: cutEnd ? 0 : 18,
    capStart: true,
    capEnd: true,
    simulatePressure: false,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Outline / Path2D caches — built once per stroke object, keyed by identity.
// A WeakMap (instead of a field on the stroke) means copies made with
// {...stroke} never inherit a stale outline, and saved data stays clean.
// ─────────────────────────────────────────────────────────────────────────────
const outlineCache = new WeakMap()
const pathCache = new WeakMap()
const highlightCache = new WeakMap()

function getOrBuildOutline(stroke) {
  let outline = outlineCache.get(stroke)
  if (!outline) {
    const pts = stroke.points.map((p) => [p.x, p.y, p.pressure ?? 0.5])
    outline = getStroke(pts, getStrokeOptions(stroke.width, stroke))
    outlineCache.set(stroke, outline)
  }
  return outline
}

export function getStrokePath(stroke) {
  let path = pathCache.get(stroke)
  if (!path) {
    const outline = getOrBuildOutline(stroke)
    if (!outline?.length) return null
    path = new Path2D(getSvgPathFromStroke(outline))
    pathCache.set(stroke, path)
  }
  return path
}

// ─────────────────────────────────────────────────────────────────────────────
// Draw a single committed stroke
// ─────────────────────────────────────────────────────────────────────────────
export function drawStroke(ctx, stroke, { clean = false } = {}) {
  if (!stroke?.points?.length) return
  const path = getStrokePath(stroke)
  if (!path) return

  ctx.save()
  ctx.globalCompositeOperation =
    stroke.tool === "pixel-eraser" ? "destination-out" : "source-over"
  ctx.fillStyle = clean ? "#050505" : stroke.color || "#e8d8c7"
  ctx.fill(path)
  ctx.restore()
}

// ─────────────────────────────────────────────────────────────────────────────
// Stroke eraser highlight — amber ring, no fill blob
// ─────────────────────────────────────────────────────────────────────────────
function getHighlightPaths(stroke) {
  let paths = highlightCache.get(stroke)
  if (paths) return paths
  const pts = stroke.points.map((p) => [p.x, p.y, p.pressure ?? 0.5])
  const makePath = (extra) => {
    const outline = getStroke(pts, {
      ...getStrokeOptions(stroke.width + extra),
      thinning: 0,
      taperStart: 0,
      taperEnd: 0,
    })
    return outline?.length ? new Path2D(getSvgPathFromStroke(outline)) : null
  }
  paths = { outer: makePath(7), inner: makePath(1), border: makePath(3) }
  highlightCache.set(stroke, paths)
  return paths
}

export function drawEraserHighlight(ctx, stroke) {
  if (!stroke?.points?.length) return
  const { outer, inner, border } = getHighlightPaths(stroke)
  if (!outer) return

  ctx.save()
  ctx.globalAlpha = 0.15
  ctx.fillStyle = "#f6c8aa"
  ctx.fill(outer)
  ctx.globalCompositeOperation = "destination-out"
  ctx.globalAlpha = 1
  if (inner) ctx.fill(inner)
  ctx.globalCompositeOperation = "source-over"
  ctx.globalAlpha = 0.75
  ctx.fillStyle = "#f6c8aa"
  if (border) {
    ctx.fill(border)
    ctx.globalCompositeOperation = "destination-out"
    ctx.globalAlpha = 1
    if (inner) ctx.fill(inner)
  }
  ctx.restore()
}

// ─────────────────────────────────────────────────────────────────────────────
// Draw all strokes for a page
// ─────────────────────────────────────────────────────────────────────────────
export function drawPageStrokes(ctx, strokes, { clean = false } = {}) {
  ;(strokes || []).forEach((stroke) => drawStroke(ctx, stroke, { clean }))
}

// ─────────────────────────────────────────────────────────────────────────────
// Kept for API compatibility — active stroke now uses inkCanvas append model
// ─────────────────────────────────────────────────────────────────────────────
export function drawActiveStroke() {
  // Intentionally empty.
  // Active strokes are rendered in HandwritingCanvas via append-only inkCanvas.
}

// Alias for internal callers
export { drawStroke as blitStrokeToContext }
