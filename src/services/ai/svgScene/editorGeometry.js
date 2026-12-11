// SVG visuals: pure geometry helpers for the diagram editor (view, snapping, alignment, new shapes).
// No DOM access, so they are unit-tested with node (npm run test:diagram).

export const GRID = 20
const round = (n) => Math.round(n * 100) / 100

/** Union of the layout boxes of `ids` as [x0, y0, x1, y1], or null. */
export function unionBox(ids, layout) {
  let box = null
  for (const id of ids) {
    const b = layout?.[id]?.bbox
    if (!b) continue
    box = box ? [Math.min(box[0], b[0]), Math.min(box[1], b[1]), Math.max(box[2], b[2]), Math.max(box[3], b[3])] : [...b]
  }
  return box
}

/** A view {x, y, w, h} around a viewBox [x, y, w, h], with some margin. */
export function fitView(viewBox, margin = 0.06) {
  const [x, y, w, h] = viewBox
  const mx = Math.max(w, 1) * margin, my = Math.max(h, 1) * margin
  return { x: x - mx, y: y - my, w: Math.max(w, 1) + 2 * mx, h: Math.max(h, 1) + 2 * my }
}

/** Scene units per screen pixel for a view shown in a box of {w, h} pixels (preserveAspectRatio "meet"). */
export const unitsPerPixel = (view, box) => Math.max(view.w / Math.max(box.w, 1), view.h / Math.max(box.h, 1))

export const MIN_ZOOM_SIDE = 20
export const MAX_ZOOM_SIDE = 40000

/** Zooms the view by `factor` (< 1 = in) keeping scene point `at` fixed on screen. */
export function zoomView(view, factor, at) {
  const side = Math.max(view.w, view.h) * factor
  const f = side < MIN_ZOOM_SIDE || side > MAX_ZOOM_SIDE ? 1 : factor
  const [px, py] = at || [view.x + view.w / 2, view.y + view.h / 2]
  return { x: px - (px - view.x) * f, y: py - (py - view.y) * f, w: view.w * f, h: view.h * f }
}

export const snapToGrid = (value, step = GRID) => Math.round(value / step) * step

/** Nearest fixed named point within `threshold`, ignoring `exclude`. */
export function nearestPoint(points, pos, threshold, exclude = null) {
  let best = null
  for (const [name, p] of Object.entries(points || {})) {
    if (!Array.isArray(p) || name === exclude) continue
    const d = Math.hypot(p[0] - pos[0], p[1] - pos[1])
    if (d <= threshold && (!best || d < best.d)) best = { name, pos: p, d }
  }
  return best
}

/**
 * Snaps a free position: to a named point (when `points` is given), else to the grid.
 * @returns {{pos: number[], point: string|null}}
 */
export function snapPosition(pos, { points = null, threshold = 8, grid = true, exclude = null } = {}) {
  if (points) {
    const near = nearestPoint(points, pos, threshold, exclude)
    if (near) return { pos: [...near.pos], point: near.name }
  }
  return { pos: grid ? [snapToGrid(pos[0]), snapToGrid(pos[1])] : pos, point: null }
}

/**
 * Move snapping: aligns the moving box's edges/centre with other objects' edges/centres (alignment
 * guides), otherwise snaps its top-left corner to the grid.
 * @returns {{dx: number, dy: number, guides: {x?: number, y?: number}[]}}
 */
export function alignDelta(box, dx, dy, others, { threshold = 6, grid = true } = {}) {
  const xs = [], ys = []
  for (const b of others) {
    xs.push(b[0], (b[0] + b[2]) / 2, b[2])
    ys.push(b[1], (b[1] + b[3]) / 2, b[3])
  }
  const best = (mine, targets) => {
    let found = null
    for (const v of mine) {
      for (const t of targets) {
        const d = t - v
        if (Math.abs(d) <= threshold && (!found || Math.abs(d) < Math.abs(found.d))) found = { d, at: t }
      }
    }
    return found
  }
  const guides = []
  const bx = best([box[0] + dx, (box[0] + box[2]) / 2 + dx, box[2] + dx], xs)
  const by = best([box[1] + dy, (box[1] + box[3]) / 2 + dy, box[3] + dy], ys)
  if (bx) { dx += bx.d; guides.push({ x: bx.at }) } else if (grid) dx = snapToGrid(box[0] + dx) - box[0]
  if (by) { dy += by.d; guides.push({ y: by.at }) } else if (grid) dy = snapToGrid(box[1] + dy) - box[1]
  return { dx: round(dx), dy: round(dy), guides }
}

/** Screen angle in degrees, counter-clockwise from +x (y points down on screen). */
export const screenAngle = (center, pos) => (Math.atan2(-(pos[1] - center[1]), pos[0] - center[0]) * 180) / Math.PI

/**
 * The element a creation tool makes from a press at `from` and a release at `to` (null = a click:
 * default size). `from`/`to` are {pos, point}; a snapped named point becomes a shared reference, so
 * the new line really is connected to that point.
 */
export function shapeFor(tool, from, to) {
  const ref = (s) => (s.point ? s.point : [round(s.pos[0]), round(s.pos[1])])
  const p = from.pos
  const dragged = to && Math.hypot(to.pos[0] - p[0], to.pos[1] - p[1]) >= 4
  const q = dragged ? to.pos : null
  switch (tool) {
    case "line":
    case "arrow": {
      const end = q ? ref(to) : [round(p[0] + 120), round(p[1])]
      return { type: "line", from: ref(from), to: end, ...(tool === "arrow" ? { arrow: "end" } : {}) }
    }
    case "circle":
      return { type: "circle", center: ref(from), r: q ? Math.max(2, round(Math.hypot(q[0] - p[0], q[1] - p[1]))) : 50 }
    case "ellipse": {
      const [x1, y1] = q || [p[0] + 140, p[1] + 80]
      return { type: "ellipse", center: [round((p[0] + x1) / 2), round((p[1] + y1) / 2)], rx: Math.max(2, round(Math.abs(x1 - p[0]) / 2)), ry: Math.max(2, round(Math.abs(y1 - p[1]) / 2)) }
    }
    case "rect": {
      const [x1, y1] = q || [p[0] + 120, p[1] + 80]
      return { type: "rect", x: round(Math.min(p[0], x1)), y: round(Math.min(p[1], y1)), w: Math.max(2, round(Math.abs(x1 - p[0]))), h: Math.max(2, round(Math.abs(y1 - p[1]))) }
    }
    case "triangle": {
      const [x1, y1] = q || [p[0] + 120, p[1] + 100]
      const left = Math.min(p[0], x1), right = Math.max(p[0], x1), top = Math.min(p[1], y1), bottom = Math.max(p[1], y1)
      return { type: "polygon", points: [[round(left), round(bottom)], [round(right), round(bottom)], [round((left + right) / 2), round(top)]] }
    }
    case "text":
      return { type: "text", at: ref(from), text: "Text", anchor: "middle", size: 18 }
    // 3D: drag a box on screen; the solid stands on its bottom edge.
    case "cuboid": {
      const [x1, y1] = q || [p[0] + 140, p[1] - 100]
      const w = Math.max(10, round(Math.abs(x1 - p[0]))), h = Math.max(10, round(Math.abs(y1 - p[1])))
      return { type: "cuboid", at: [round(Math.min(p[0], x1)), round(Math.max(p[1], y1))], w, h, d: round(Math.min(w, h) * 0.8) }
    }
    case "cylinder":
    case "cone": {
      const [x1, y1] = q || [p[0] + 100, p[1] - 130]
      return { type: tool, at: [round((p[0] + x1) / 2), round(Math.max(p[1], y1))], r: Math.max(5, round(Math.abs(x1 - p[0]) / 2)), h: Math.max(10, round(Math.abs(y1 - p[1]))) }
    }
    case "sphere":
      return { type: "sphere", center: ref(from), r: q ? Math.max(5, round(Math.hypot(q[0] - p[0], q[1] - p[1]))) : 60 }
    case "pipe":
      return { type: "pipe", points: [ref(from), q ? ref(to) : [round(p[0] + 200), round(p[1])]], r: 14 }
    default:
      return null
  }
}

/** Ids whose boxes lie fully inside the rectangle spanned by a and b. */
export function idsInRect(layout, a, b, visibleIds) {
  const x0 = Math.min(a[0], b[0]), x1 = Math.max(a[0], b[0]), y0 = Math.min(a[1], b[1]), y1 = Math.max(a[1], b[1])
  return visibleIds.filter((id) => {
    const box = layout?.[id]?.bbox
    return box && box[0] >= x0 && box[2] <= x1 && box[1] >= y0 && box[3] <= y1
  })
}

/** Same diagram (ignoring the revision counter)? */
export function sameScene(a, b) {
  if (a === b) return true
  if (!a || !b) return false
  return JSON.stringify({ ...a, revision: 0 }) === JSON.stringify({ ...b, revision: 0 })
}
