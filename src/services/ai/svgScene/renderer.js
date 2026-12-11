// SVG visuals (image → SVG): deterministic renderer.
// Turns the model's JSON scene into SVG. Geometry the model only *describes* (intersections,
// tangent points, feet of perpendiculars, angle marks, function plots, shaded overlaps) is computed
// here exactly. Safety by construction: the model never supplies markup — only numbers, a small set
// of keywords, escaped text, colours matching #rrggbb and path data matching a strict character set.
//
// Colours are theme tokens (CSS variables) so one SVG works in light and dark mode:
//   --diagram-line, --diagram-text, --diagram-fill, --diagram-accent, --diagram-muted, --diagram-bg
// Pass palette: "print" to get literal colours (used to rasterise a render for the model to check).
//
// 3D: solids (cuboid, prism, pyramid, cylinder/frustum, cone) are projected, hidden-edge tested and lit
// in solids.js; spheres, hemispheres and pipes are drawn here. Shading uses white/black gradient
// overlays on top of the theme colour, so it works in light and dark mode.

import {
  analyseSolid, chainEdges, convexHull, dimensionHandles, orientation, SOLID_TYPES, solidMesh, surfaceGradient, surfaceOutline, toneOverlay, viewFor,
} from "./solids.js"

const TOKENS = ["line", "text", "fill", "accent", "muted", "bg"]
const PRINT = { line: "#1f1b18", text: "#1f1b18", fill: "#e9e2da", accent: "#c8642a", muted: "#8a8079", bg: "#ffffff" }
const CSS_FALLBACK = { line: "#e8e4dc", text: "#eee9e4", fill: "#2a211b", accent: "#e0915a", muted: "#8f8378", bg: "#0d0d0b" }
const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i
const PATH_DATA = /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,\s+-]{1,20000}$/
const LIMIT = 1e5
const MAX_ELEMENTS = 600

const fmt = (n) => (Math.round(n * 100) / 100).toString()
const finite = (v) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) < LIMIT
const num = (v, fallback = null) => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v
  return finite(n) ? n : fallback
}
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
// Control characters are not valid XML (the server would reject the SVG), so they are dropped.
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g
const escapeXml = (text) =>
  String(text ?? "").replace(CONTROL, "").replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;" })[c])
const deg = (d) => (d * Math.PI) / 180
// Screen angle convention: degrees counter-clockwise from +x as seen on screen (y points down).
const polar = (c, r, angle) => [c[0] + r * Math.cos(deg(angle)), c[1] - r * Math.sin(deg(angle))]
const angleOf = (from, to) => (Math.atan2(-(to[1] - from[1]), to[0] - from[0]) * 180) / Math.PI
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1])

// ---------------------------------------------------------------- function plotting (safe parser)

const FUNCS = { sin: Math.sin, cos: Math.cos, tan: Math.tan, sqrt: Math.sqrt, abs: Math.abs, exp: Math.exp, ln: Math.log, log: Math.log10, asin: Math.asin, acos: Math.acos, atan: Math.atan }

/** Parses e.g. "2x^2 - 3sin(x) + e^(-x)" into f(x). Throws on anything else. */
export function compileExpression(source) {
  const text = String(source || "").replace(/\s+/g, "").replace(/\*\*/g, "^").replace(/π/g, "pi")
  if (!text || text.length > 200) throw new Error("bad expression")
  const tokens = text.match(/\d*\.?\d+(?:e[+-]?\d+)?|[a-z]+|[-+*/^()]/gi)
  if (!tokens || tokens.join("") !== text) throw new Error("bad expression")
  let i = 0
  const peek = () => tokens[i]
  const next = () => tokens[i++]
  const startsFactor = (t) => t && (t === "(" || /^[\d.]/.test(t) || /^[a-z]/i.test(t))
  function primary() {
    const t = next()
    if (t === undefined) throw new Error("bad expression")
    if (/^[\d.]/.test(t)) { const v = Number(t); return () => v }
    if (t === "(") { const e = expr(); if (next() !== ")") throw new Error("bad expression"); return e }
    if (t === "x") return (x) => x
    if (t === "pi") return () => Math.PI
    if (t === "e") return () => Math.E
    if (FUNCS[t]) { const arg = unary(); const f = FUNCS[t]; return (x) => f(arg(x)) }
    throw new Error("bad expression")
  }
  function power() {
    const base = primary()
    if (peek() === "^") { next(); const exponent = unary(); return (x) => Math.pow(base(x), exponent(x)) }
    return base
  }
  function unary() {
    if (peek() === "-") { next(); const v = unary(); return (x) => -v(x) }
    if (peek() === "+") { next(); return unary() }
    return power()
  }
  function term() {
    let left = unary()
    while (peek() === "*" || peek() === "/" || startsFactor(peek())) {
      const op = peek() === "*" || peek() === "/" ? next() : "*" // implicit multiplication: 2x, 3sin(x)
      const right = unary(), l = left
      left = op === "*" ? (x) => l(x) * right(x) : (x) => l(x) / right(x)
    }
    return left
  }
  function expr() {
    let left = term()
    while (peek() === "+" || peek() === "-") {
      const op = next(), right = term(), l = left
      left = op === "+" ? (x) => l(x) + right(x) : (x) => l(x) - right(x)
    }
    return left
  }
  const f = expr()
  if (i !== tokens.length) throw new Error("bad expression")
  return f
}

// ---------------------------------------------------------------- geometry

function lineLine(a, b) {
  const [p, q] = a, [r, s] = b
  const d = (q[0] - p[0]) * (s[1] - r[1]) - (q[1] - p[1]) * (s[0] - r[0])
  if (Math.abs(d) < 1e-9) return []
  const t = ((r[0] - p[0]) * (s[1] - r[1]) - (r[1] - p[1]) * (s[0] - r[0])) / d
  return [[p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])]]
}

function lineCircle([p, q], { c, r }) {
  const dx = q[0] - p[0], dy = q[1] - p[1]
  const fx = p[0] - c[0], fy = p[1] - c[1]
  const a = dx * dx + dy * dy, b = 2 * (fx * dx + fy * dy), k = fx * fx + fy * fy - r * r
  const disc = b * b - 4 * a * k
  if (a < 1e-12 || disc < -1e-6) return []
  const root = Math.sqrt(Math.max(0, disc))
  return [(-b - root) / (2 * a), (-b + root) / (2 * a)].map((t) => [p[0] + t * dx, p[1] + t * dy])
}

function circleCircle(a, b) {
  const d = dist(a.c, b.c)
  if (d < 1e-9 || d > a.r + b.r + 1e-6 || d < Math.abs(a.r - b.r) - 1e-6) return []
  const l = (a.r * a.r - b.r * b.r + d * d) / (2 * d)
  const h = Math.sqrt(Math.max(0, a.r * a.r - l * l))
  const ux = (b.c[0] - a.c[0]) / d, uy = (b.c[1] - a.c[1]) / d
  const mx = a.c[0] + l * ux, my = a.c[1] + l * uy
  return [[mx - h * uy, my + h * ux], [mx + h * uy, my - h * ux]]
}

function pick(points, choice) {
  if (!points.length) return null
  const sorted = (key, dir) => [...points].sort((a, b) => dir * (a[key] - b[key]))[0]
  if (choice === "left") return sorted(0, 1)
  if (choice === "right") return sorted(0, -1)
  if (choice === "upper" || choice === "top") return sorted(1, 1)
  if (choice === "lower" || choice === "bottom") return sorted(1, -1)
  const index = num(choice, 0)
  return points[clamp(Math.round(index), 0, points.length - 1)]
}

/** Clip an infinite line through p,q to a rectangle. */
function clipInfinite(p, q, box) {
  const hits = []
  const edges = [
    [[box.x0, box.y0], [box.x1, box.y0]], [[box.x1, box.y0], [box.x1, box.y1]],
    [[box.x1, box.y1], [box.x0, box.y1]], [[box.x0, box.y1], [box.x0, box.y0]],
  ]
  for (const edge of edges) {
    for (const h of lineLine([p, q], edge)) {
      if (h[0] >= box.x0 - 1e-6 && h[0] <= box.x1 + 1e-6 && h[1] >= box.y0 - 1e-6 && h[1] <= box.y1 + 1e-6) hits.push(h)
    }
  }
  if (hits.length < 2) return [p, q]
  hits.sort((a, b) => dist(a, hits[0]) - dist(b, hits[0]))
  return [hits[0], hits[hits.length - 1]]
}

// Catmull-Rom spline through points → cubic Bézier path.
function smoothPath(points) {
  if (points.length < 3) return `M ${points.map((p) => `${fmt(p[0])} ${fmt(p[1])}`).join(" L ")}`
  let d = `M ${fmt(points[0][0])} ${fmt(points[0][1])}`
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i - 1] || points[i], p1 = points[i], p2 = points[i + 1], p3 = points[i + 2] || p2
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6]
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6]
    d += ` C ${fmt(c1[0])} ${fmt(c1[1])} ${fmt(c2[0])} ${fmt(c2[1])} ${fmt(p2[0])} ${fmt(p2[1])}`
  }
  return d
}

// ---------------------------------------------------------------- renderer

const FONTS = {
  serif: "'Times New Roman', 'STIX Two Text', serif",
  sans: "'Helvetica Neue', Arial, sans-serif",
  mono: "'SFMono-Regular', Menlo, monospace",
}
// Objects whose rotation is a visual transform (their geometry has no shared points).
export const TRANSFORM_ROTATABLE = new Set(["text", "rect", "path"])
const HIT_TYPES = new Set(["line", "polyline", "polygon", "circle", "ellipse", "arc", "rect", "curve", "path", "function", "angle", "axes",
  "cuboid", "prism", "pyramid", "cylinder", "cone", "sphere", "hemisphere", "pipe"])
const POINT_NAME = /^[A-Za-z][A-Za-z0-9_'′-]{0,31}$/
// 2D shading presets ("shade" on circles, ellipses, rectangles and polygons): white/black overlays.
const SHADES = {
  sphere: { kind: "radial", attrs: { cx: 0.5, cy: 0.5, r: 0.5, fx: 0.34, fy: 0.3 }, stops: [[0, "#ffffff", 0.7], [0.28, "#ffffff", 0.2], [0.62, "#000000", 0.04], [1, "#000000", 0.5]] },
  cylinder: { kind: "linear", attrs: { x1: 0, y1: 0, x2: 1, y2: 0 }, stops: [[0, "#000000", 0.42], [0.3, "#ffffff", 0.3], [0.5, "#ffffff", 0.06], [1, "#000000", 0.5]] },
  tube: { kind: "linear", attrs: { x1: 0, y1: 0, x2: 0, y2: 1 }, stops: [[0, "#000000", 0.35], [0.3, "#ffffff", 0.3], [0.5, "#ffffff", 0.06], [1, "#000000", 0.5]] },
  linear: { kind: "linear", attrs: { x1: 0, y1: 0, x2: 0, y2: 1 }, stops: [[0, "#ffffff", 0.32], [1, "#000000", 0.38]] },
}
SHADES.ball = SHADES.sphere
const truthy = (v) => v === true || v === "true"
const SAFE_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/

/** "x_1", "v^{2}", "F_{net}" → runs with a baseline shift (-1 sub, 1 sup). Plain text is one run. */
export function richTextRuns(content) {
  const runs = []
  let i = 0, plain = ""
  const flush = () => { if (plain) runs.push({ text: plain, shift: 0 }); plain = "" }
  while (i < content.length) {
    const c = content[i]
    if ((c === "_" || c === "^") && i + 1 < content.length) {
      let body, next
      if (content[i + 1] === "{") {
        const close = content.indexOf("}", i + 2)
        if (close < 0) { plain += c; i++; continue }
        body = content.slice(i + 2, close); next = close + 1
      } else { body = content[i + 1]; next = i + 2 }
      if (!body) { plain += c; i++; continue }
      flush()
      runs.push({ text: body, shift: c === "_" ? -1 : 1 })
      i = next
      continue
    }
    plain += c; i++
  }
  flush()
  return runs
}

/**
 * @param {object} scene  the JSON scene (see model.js)
 * @param {{palette?: "css"|"print", annotate?: boolean}} options
 *   annotate: editor only — wraps each object in <g data-el="id"> with an invisible wide hit area.
 *   Never used for the SVG that is saved/shown to students.
 * @returns {{svg: string, inner: string, viewBox: number[], warnings: string[], width: number, height: number,
 *            layout: Object<string, {bbox: number[], geom: object, rotate: number}>}}
 */
export function renderScene(scene, { palette = "css", annotate = false } = {}) {
  const warnings = []
  const warn = (message) => { if (warnings.length < 30 && !warnings.includes(message)) warnings.push(message) }
  if (!scene || typeof scene !== "object" || !Array.isArray(scene.elements)) {
    throw new Error("The reconstruction has no elements.")
  }
  const W = clamp(num(scene.width, 1000), 50, 4000)
  const H = clamp(num(scene.height, 700), 50, 4000)
  const canvas = { x0: 0, y0: 0, x1: W, y1: H }
  const uid = `d${Math.random().toString(36).slice(2, 8)}`
  const elements = scene.elements.slice(0, MAX_ELEMENTS)
  if (scene.elements.length > MAX_ELEMENTS) warn(`Only the first ${MAX_ELEMENTS} elements were drawn.`)
  const byId = new Map()
  elements.forEach((el) => { if (el && typeof el.id === "string") byId.set(el.id, el) })
  const constructions = new Map()
  ;(Array.isArray(scene.constructions) ? scene.constructions : []).forEach((c) => {
    if (c && typeof c.name === "string") constructions.set(c.name, c)
  })
  const fixed = scene.points && typeof scene.points === "object" ? scene.points : {}
  // Solids' vertex_labels become point names (so a line can join A to G across a cuboid).
  const vertexNames = new Map()
  elements.forEach((el) => {
    if (!el || !SOLID_TYPES.has(el.type) || !Array.isArray(el.vertex_labels)) return
    el.vertex_labels.slice(0, 60).forEach((name, index) => {
      if (typeof name === "string" && POINT_NAME.test(name) && fixed[name] === undefined && !constructions.has(name) && !vertexNames.has(name)) {
        vertexNames.set(name, { el, index })
      }
    })
  })
  const solidCache = new Map()

  // --- colour / style
  const colour = (value, fallbackToken) => {
    if (value === "none") return "none"
    if (typeof value === "string" && HEX.test(value)) return value
    const token = TOKENS.includes(value) ? value : fallbackToken
    if (token === "none") return "none"
    return palette === "print" ? PRINT[token] : `var(--diagram-${token}, ${CSS_FALLBACK[token]})`
  }

  // --- bounds (so nothing is clipped)
  const bounds = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }
  // Each object collects its own bounds (so rotation/offset can be applied), then they merge in.
  let elBounds = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }
  const grow = (p, pad = 0) => {
    if (!p || !finite(p[0]) || !finite(p[1])) return
    elBounds.x0 = Math.min(elBounds.x0, p[0] - pad); elBounds.y0 = Math.min(elBounds.y0, p[1] - pad)
    elBounds.x1 = Math.max(elBounds.x1, p[0] + pad); elBounds.y1 = Math.max(elBounds.y1, p[1] + pad)
  }
  const mergeBounds = (b) => {
    bounds.x0 = Math.min(bounds.x0, b.x0); bounds.y0 = Math.min(bounds.y0, b.y0)
    bounds.x1 = Math.max(bounds.x1, b.x1); bounds.y1 = Math.max(bounds.y1, b.y1)
  }
  const layout = {}
  let geom = null

  // --- point resolution (lazy, any order, cycle-safe)
  const resolved = new Map()
  const resolving = new Set()
  const axesCache = new Map()

  function axesOf(id) {
    if (axesCache.has(id)) return axesCache.get(id)
    const el = byId.get(id)
    if (!el || el.type !== "axes") return null
    const origin = point(el.origin)
    if (!origin) return null
    const a = {
      origin,
      ux: clamp(num(el.unit_x, 40), 0.5, 2000), uy: clamp(num(el.unit_y, num(el.unit_x, 40)), 0.5, 2000),
      xmin: num(el.x_min, -5), xmax: num(el.x_max, 5), ymin: num(el.y_min, -5), ymax: num(el.y_max, 5),
    }
    if (a.xmin >= a.xmax) [a.xmin, a.xmax] = [-5, 5]
    if (a.ymin >= a.ymax) [a.ymin, a.ymax] = [-5, 5]
    a.map = (x, y) => [a.origin[0] + x * a.ux, a.origin[1] - y * a.uy]
    axesCache.set(id, a)
    return a
  }

  function point(ref) {
    if (Array.isArray(ref)) {
      const x = num(ref[0]), y = num(ref[1])
      return x === null || y === null ? null : [x, y]
    }
    if (ref && typeof ref === "object" && typeof ref.axes === "string") {
      const a = axesOf(ref.axes)
      const at = Array.isArray(ref.at) ? ref.at : [ref.x, ref.y]
      if (!a || num(at[0]) === null || num(at[1]) === null) { warn(`Bad graph point on axes "${ref.axes}".`); return null }
      return a.map(num(at[0]), num(at[1]))
    }
    if (typeof ref !== "string") return null
    if (resolved.has(ref)) return resolved.get(ref)
    if (resolving.has(ref)) { warn(`Point "${ref}" depends on itself.`); return null }
    resolving.add(ref)
    let p = null
    if (fixed[ref] !== undefined) p = point(fixed[ref])
    else if (constructions.has(ref)) p = construct(constructions.get(ref))
    else if (vertexNames.has(ref)) { const { el, index } = vertexNames.get(ref); p = solidVertex(el, index) }
    else warn(`Unknown point "${ref}".`)
    resolving.delete(ref)
    resolved.set(ref, p)
    return p
  }

  function geometry(id) {
    const el = byId.get(id)
    if (!el) { warn(`Unknown element "${id}".`); return null }
    if (el.type === "line") {
      const p = point(el.from), q = point(el.to)
      return p && q && dist(p, q) > 1e-9 ? { kind: "line", p, q } : null
    }
    if (el.type === "circle") {
      const c = point(el.center)
      const r = el.through !== undefined ? (point(el.through) && c ? dist(c, point(el.through)) : null) : num(el.r)
      return c && r > 0 ? { kind: "circle", c, r } : null
    }
    warn(`"${id}" can't be used in a construction (only lines and circles).`)
    return null
  }

  function construct(c) {
    const type = c.type
    if (type === "midpoint") {
      const [a, b] = (c.of || []).map(point)
      return a && b ? [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] : null
    }
    if (type === "on_circle") {
      const g = geometry(c.circle)
      return g?.kind === "circle" ? polar(g.c, g.r, num(c.angle, 0)) : null
    }
    if (type === "foot") {
      const p = point(c.from), g = geometry(c.line)
      if (!p || g?.kind !== "line") return null
      const [a, b] = [g.p, g.q], dx = b[0] - a[0], dy = b[1] - a[1]
      const t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy)
      return [a[0] + t * dx, a[1] + t * dy]
    }
    if (type === "tangent_point") {
      const p = point(c.from), g = geometry(c.circle)
      if (!p || g?.kind !== "circle") return null
      const d = dist(p, g.c)
      if (d <= g.r) { warn(`"${c.name}": the point is inside the circle, so there is no tangent.`); return null }
      const base = Math.atan2(p[1] - g.c[1], p[0] - g.c[0]), alpha = Math.acos(g.r / d)
      const options = [base - alpha, base + alpha].map((t) => [g.c[0] + g.r * Math.cos(t), g.c[1] + g.r * Math.sin(t)])
      return pick(options, c.pick)
    }
    if (type === "intersection") {
      const [a, b] = (c.of || []).map(geometry)
      if (!a || !b) return null
      let hits = []
      if (a.kind === "line" && b.kind === "line") hits = lineLine([a.p, a.q], [b.p, b.q])
      else if (a.kind === "line") hits = lineCircle([a.p, a.q], b)
      else if (b.kind === "line") hits = lineCircle([b.p, b.q], a)
      else hits = circleCircle(a, b)
      if (!hits.length) warn(`"${c.name}": these shapes don't intersect.`)
      return pick(hits, c.pick)
    }
    if (type === "vertex") {
      const el = byId.get(c.solid)
      if (!el || !SOLID_TYPES.has(el.type)) { warn(`"${c.name}": "${String(c.solid).slice(0, 30)}" is not a 3D solid.`); return null }
      const index = typeof c.vertex === "string" && Array.isArray(el.vertex_labels) ? el.vertex_labels.indexOf(c.vertex) : num(c.index ?? c.vertex, -1)
      return solidVertex(el, Math.round(index))
    }
    warn(`Unknown construction type "${type}".`)
    return null
  }

  // --- 3D solids (projected and analysed once per element)
  function solidAnalysis(el) {
    if (solidCache.has(el)) return solidCache.get(el)
    solidCache.set(el, null) // cycle guard
    const at = point(el.at)
    const mesh = at ? solidMesh(el) : null
    let result = null
    if (mesh) {
      const view = viewFor(el, scene.view3d, { round: el.type === "cylinder" || el.type === "cone" })
      const orient = orientation(el)
      const open = truthy(el.open_top) ? ["top"] : []
      result = { at, mesh, view, orient, open, analysis: analyseSolid(mesh, view, orient, at, { open }) }
    }
    solidCache.set(el, result)
    return result
  }
  function solidVertex(el, index) {
    const solid = solidAnalysis(el)
    if (!solid || !(index >= 0)) return null
    const vertex = solid.analysis.labelOrder[index]
    return vertex === undefined ? null : solid.analysis.points[vertex]
  }

  // --- drawing helpers
  const out = []
  const defs = []

  function strokeAttrs(el, defaults = {}) {
    const stroke = colour(el.stroke ?? defaults.stroke ?? "line", "line")
    const fill = colour(el.fill ?? defaults.fill ?? "none", "none")
    const width = clamp(num(el.width, defaults.width ?? 2), 0.25, 12)
    const opacity = clamp(num(el.opacity, 1), 0.05, 1)
    let attrs = `stroke="${stroke}" fill="${fill}" stroke-width="${fmt(width)}" stroke-linecap="round" stroke-linejoin="round"`
    if (el.dash === "dashed") attrs += ` stroke-dasharray="${fmt(width * 4)} ${fmt(width * 3)}"`
    else if (el.dash === "dotted") attrs += ` stroke-dasharray="0.1 ${fmt(width * 2.6)}"`
    if (opacity < 1) attrs += ` opacity="${fmt(opacity)}"`
    if (fill !== "none" && num(el.fill_opacity) !== null) attrs += ` fill-opacity="${fmt(clamp(num(el.fill_opacity), 0, 1))}"`
    return { attrs, stroke, width }
  }

  function arrowHead(tip, from, stroke, width, style = "filled") {
    const len = 7 + width * 2.2, half = 3.2 + width * 1.1
    const d = dist(tip, from)
    if (d < 1e-6) return ""
    const ux = (tip[0] - from[0]) / d, uy = (tip[1] - from[1]) / d
    const base = [tip[0] - ux * len, tip[1] - uy * len]
    const left = [base[0] - uy * half, base[1] + ux * half], right = [base[0] + uy * half, base[1] - ux * half]
    grow(tip, 2)
    const paint = stroke === "none" ? colour("line", "line") : stroke
    if (style === "open") {
      return `<path d="M ${fmt(left[0])} ${fmt(left[1])} L ${fmt(tip[0])} ${fmt(tip[1])} L ${fmt(right[0])} ${fmt(right[1])}" fill="none" stroke="${paint}" stroke-width="${fmt(width)}" stroke-linecap="round" stroke-linejoin="round"/>`
    }
    return `<path d="M ${fmt(tip[0])} ${fmt(tip[1])} L ${fmt(left[0])} ${fmt(left[1])} L ${fmt(right[0])} ${fmt(right[1])} Z" fill="${paint}" stroke="none"/>`
  }

  function arrows(el, start, startDir, end, endDir, stroke, width) {
    const mode = el.arrow
    const style = el.arrow_style === "open" ? "open" : "filled"
    let s = ""
    if (mode === "end" || mode === "both") s += arrowHead(end, endDir, stroke, width, style)
    if (mode === "start" || mode === "both") s += arrowHead(start, startDir, stroke, width, style)
    return s
  }

  function textNode(at, el) {
    if (!at) return ""
    const content = String(el.text ?? el.label ?? "").slice(0, 200)
    if (!content.trim()) return ""
    const size = clamp(num(el.size, 16), 6, 72)
    const anchor = ["start", "middle", "end"].includes(el.anchor) ? el.anchor : "middle"
    const x = at[0] + num(el.dx, 0), y = at[1] + num(el.dy, 0)
    const fill = colour(el.color ?? el.fill ?? "text", "text")
    const italic = el.italic ?? /^[A-Za-zα-ωΑ-Ω]('|′)?$/.test(content.trim())
    const runs = richTextRuns(content)
    const visibleLength = runs.reduce((n, run) => n + run.text.length * (run.shift ? 0.7 : 1), 0)
    const width = visibleLength * size * 0.56
    const left = anchor === "start" ? x : anchor === "end" ? x - width : x - width / 2
    grow([left, y - size * 0.8]); grow([left + width, y + size * 0.35])
    const font = FONTS[el.font] || FONTS.serif
    const weight = el.bold ? ' font-weight="bold"' : ""
    let body
    if (runs.length === 1 && !runs[0].shift) {
      body = escapeXml(runs[0].text)
    } else {
      // Every run is a <tspan> (no loose text between them); dy moves relative to the previous run.
      let offset = 0
      body = runs.map((run) => {
        const target = run.shift === 1 ? -size * 0.38 : run.shift === -1 ? size * 0.28 : 0
        const dy = target - offset
        offset = target
        const attrs = (Math.abs(dy) > 1e-6 ? ` dy="${fmt(dy)}"` : "") + (run.shift ? ` font-size="${fmt(size * 0.7)}"` : "")
        return `<tspan${attrs}>${escapeXml(run.text)}</tspan>`
      }).join("")
    }
    return `<text x="${fmt(x)}" y="${fmt(y)}" font-size="${fmt(size)}" text-anchor="${anchor}" dominant-baseline="middle" font-family="${font}"${italic ? ' font-style="italic"' : ""}${weight} fill="${fill}" stroke="${colour("bg", "bg")}" stroke-width="${fmt(size * 0.22)}" paint-order="stroke" stroke-linejoin="round">${body}</text>`
  }

  /** Axis-aligned box [x0, y0, x1, y1] of a closed shape (for a region's bounds), or null. */
  function shapeBox(id) {
    const el = byId.get(id)
    if (!el) return null
    if (el.type === "circle") {
      const g = geometry(id)
      return g ? [g.c[0] - g.r, g.c[1] - g.r, g.c[0] + g.r, g.c[1] + g.r] : null
    }
    if (el.type === "ellipse") {
      const c = point(el.center), r = Math.max(num(el.rx, 10), num(el.ry, 10))
      return c ? [c[0] - r, c[1] - r, c[0] + r, c[1] + r] : null
    }
    if (el.type === "rect") {
      const x = num(el.x, 0), y = num(el.y, 0), w = num(el.w, 0), h = num(el.h, 0)
      return [Math.min(x, x + w), Math.min(y, y + h), Math.max(x, x + w), Math.max(y, y + h)]
    }
    if (el.type === "polygon" || el.type === "polyline") {
      const pts = (el.points || []).map(point).filter(Boolean)
      if (!pts.length) return null
      return [Math.min(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[1]))]
    }
    return null
  }

  /** Closed-shape outline (for regions): returns an SVG element string without style, or null. */
  function shapeOutline(id) {
    const el = byId.get(id)
    if (!el) { warn(`Unknown shape "${id}" in a shaded region.`); return null }
    if (el.type === "circle") {
      const g = geometry(id)
      return g ? `<circle cx="${fmt(g.c[0])}" cy="${fmt(g.c[1])}" r="${fmt(g.r)}"/>` : null
    }
    if (el.type === "ellipse") {
      const c = point(el.center)
      return c ? `<ellipse cx="${fmt(c[0])}" cy="${fmt(c[1])}" rx="${fmt(clamp(num(el.rx, 10), 0.1, LIMIT))}" ry="${fmt(clamp(num(el.ry, 10), 0.1, LIMIT))}" transform="rotate(${fmt(-num(el.rotate, 0))} ${fmt(c[0])} ${fmt(c[1])})"/>` : null
    }
    if (el.type === "rect") {
      return `<rect x="${fmt(num(el.x, 0))}" y="${fmt(num(el.y, 0))}" width="${fmt(Math.abs(num(el.w, 0)))}" height="${fmt(Math.abs(num(el.h, 0)))}"/>`
    }
    if (el.type === "polygon" || (el.type === "polyline" && el.closed)) {
      const pts = (el.points || []).map(point).filter(Boolean)
      return pts.length >= 3 ? `<polygon points="${pts.map((p) => `${fmt(p[0])},${fmt(p[1])}`).join(" ")}"/>` : null
    }
    if (el.type === "path" && typeof el.d === "string" && PATH_DATA.test(el.d)) return `<path d="${el.d}"/>`
    warn(`"${id}" is not a closed shape, so it can't bound a shaded region.`)
    return null
  }

  function drawAxes(el) {
    const a = axesOf(el.id) || (() => {
      const tmpId = `__axes${out.length}`
      byId.set(tmpId, { ...el, id: tmpId })
      return axesOf(tmpId)
    })()
    if (!a) { warn("Axes without a valid origin were skipped."); return }
    const { attrs, stroke, width } = strokeAttrs(el, { width: 1.6 })
    const x0 = a.map(a.xmin, 0), x1 = a.map(a.xmax, 0), y0 = a.map(0, a.ymin), y1 = a.map(0, a.ymax)
    let s = ""
    if (el.grid) {
      const grid = colour("muted", "muted")
      for (let x = Math.ceil(a.xmin); x <= a.xmax && x - a.xmin < 200; x++) {
        const p = a.map(x, a.ymin), q = a.map(x, a.ymax)
        s += `<line x1="${fmt(p[0])}" y1="${fmt(p[1])}" x2="${fmt(q[0])}" y2="${fmt(q[1])}" stroke="${grid}" stroke-width="0.6" opacity="0.35"/>`
      }
      for (let y = Math.ceil(a.ymin); y <= a.ymax && y - a.ymin < 200; y++) {
        const p = a.map(a.xmin, y), q = a.map(a.xmax, y)
        s += `<line x1="${fmt(p[0])}" y1="${fmt(p[1])}" x2="${fmt(q[0])}" y2="${fmt(q[1])}" stroke="${grid}" stroke-width="0.6" opacity="0.35"/>`
      }
    }
    s += `<line x1="${fmt(x0[0])}" y1="${fmt(x0[1])}" x2="${fmt(x1[0])}" y2="${fmt(x1[1])}" ${attrs}/>`
    s += `<line x1="${fmt(y0[0])}" y1="${fmt(y0[1])}" x2="${fmt(y1[0])}" y2="${fmt(y1[1])}" ${attrs}/>`
    s += arrowHead(x1, x0, stroke, width) + arrowHead(y1, y0, stroke, width)
    grow(x0); grow(x1); grow(y0); grow(y1)
    geom = { origin: a.origin, ux: a.ux, uy: a.uy }
    if (el.ticks !== false) {
      const step = (lo, hi) => Math.max(1, Math.ceil((hi - lo) / 20))
      const sx = step(a.xmin, a.xmax), sy = step(a.ymin, a.ymax)
      for (let x = Math.ceil(a.xmin / sx) * sx; x < a.xmax; x += sx) {
        if (x === 0) continue
        const p = a.map(x, 0)
        s += `<line x1="${fmt(p[0])}" y1="${fmt(p[1] - 4)}" x2="${fmt(p[0])}" y2="${fmt(p[1] + 4)}" stroke="${stroke}" stroke-width="1.2"/>`
        if (el.tick_labels !== false) s += textNode([p[0], p[1] + 16], { text: String(x), size: 12, italic: false })
      }
      for (let y = Math.ceil(a.ymin / sy) * sy; y < a.ymax; y += sy) {
        if (y === 0) continue
        const p = a.map(0, y)
        s += `<line x1="${fmt(p[0] - 4)}" y1="${fmt(p[1])}" x2="${fmt(p[0] + 4)}" y2="${fmt(p[1])}" stroke="${stroke}" stroke-width="1.2"/>`
        if (el.tick_labels !== false) s += textNode([p[0] - 10, p[1]], { text: String(y), size: 12, anchor: "end", italic: false })
      }
    }
    if (el.x_label) s += textNode([x1[0] + 6, x1[1] + 14], { text: el.x_label, size: 16, anchor: "start" })
    if (el.y_label) s += textNode([y1[0] + 10, y1[1] + 2], { text: el.y_label, size: 16, anchor: "start" })
    out.push(`<g>${s}</g>`)
  }

  function drawFunction(el) {
    const a = axesOf(el.axes)
    if (!a) { warn(`Function "${el.expr}" needs an "axes" id.`); return }
    let f
    try { f = compileExpression(el.expr) } catch { warn(`Couldn't read the function "${String(el.expr).slice(0, 40)}".`); return }
    const from = num(el.x_from, a.xmin), to = num(el.x_to, a.xmax)
    const yLo = a.ymin - (a.ymax - a.ymin) * 0.05, yHi = a.ymax + (a.ymax - a.ymin) * 0.05
    const segments = []
    let current = []
    const samples = 400
    for (let k = 0; k <= samples; k++) {
      const x = from + ((to - from) * k) / samples
      const y = f(x)
      if (!Number.isFinite(y) || y < yLo || y > yHi) { if (current.length > 1) segments.push(current); current = []; continue }
      current.push(a.map(x, y))
    }
    if (current.length > 1) segments.push(current)
    if (!segments.length) { warn(`"${el.expr}" has no visible part on these axes.`); return }
    const { attrs, stroke, width } = strokeAttrs(el, { stroke: "accent", width: 2.2 })
    const d = segments.map((seg) => `M ${seg.map((p) => `${fmt(p[0])} ${fmt(p[1])}`).join(" L ")}`).join(" ")
    segments.flat().forEach((p) => grow(p))
    const first = segments[0], last = segments[segments.length - 1]
    geom = {}
    out.push(`<path d="${d}" ${attrs}/>` + arrows(el, first[0], first[1], last[last.length - 1], last[last.length - 2], stroke, width))
  }

  // --- shading
  let gradients = 0
  function gradient(spec) {
    const id = `${uid}-g${gradients++}`
    const stops = spec.stops.map(([offset, colourValue, alpha]) =>
      `<stop offset="${fmt(clamp(offset, 0, 1))}" stop-color="${colourValue}" stop-opacity="${fmt(clamp(alpha, 0, 1))}"/>`).join("")
    const units = spec.units || "objectBoundingBox"
    const attrs = Object.entries(spec.attrs).map(([key, value]) => `${key}="${fmt(value)}"`).join(" ")
    defs.push(spec.kind === "radial"
      ? `<radialGradient id="${id}" gradientUnits="${units}" ${attrs}>${stops}</radialGradient>`
      : `<linearGradient id="${id}" gradientUnits="${units}" ${attrs}>${stops}</linearGradient>`)
    return `url(#${id})`
  }
  /** An unstyled copy of a 2D shape filled with a shading preset (or "" when there is none). */
  function shadeOverlay(el, shape) {
    const preset = typeof el.shade === "string" ? SHADES[el.shade] : null
    if (!preset || !shape) return ""
    return shape.replace("/>", ` fill="${gradient(preset)}" stroke="none"/>`)
  }
  const pointsAttr = (pts) => pts.map((p) => `${fmt(p[0])},${fmt(p[1])}`).join(" ")
  const segmentsPath = (edges) => chainEdges(edges).map((line) => `M ${line.map((p) => `${fmt(p[0])} ${fmt(p[1])}`).join(" L ")}`).join(" ")
  function onSegment(p, a, b) {
    const l2 = (b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2
    if (l2 < 1e-9) return dist(p, a) < 0.6
    const t = ((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / l2
    if (t < -0.01 || t > 1.01) return false
    return dist(p, [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]) < 0.6
  }
  let hitHull = null

  /** Faces of one analysed solid: curved surfaces as one gradient-filled outline, flat faces lit individually. */
  function solidFaces(analysis, faces, fill, { shade, alpha = 1, darken = 0 }) {
    const items = []
    const groups = new Map()
    for (const face of faces) {
      if (face.smooth) {
        if (!groups.has(face.smooth)) groups.set(face.smooth, [])
        groups.get(face.smooth).push(face)
      } else items.push({ depth: face.depth, faces: [face] })
    }
    for (const [group, list] of groups) {
      const wanted = new Set(list)
      const outline = surfaceOutline(analysis, group, (f) => wanted.has(f))
      if (outline) items.push({ depth: list.reduce((s, f) => s + f.depth, 0) / list.length, outline: outline.points, faces: list })
      else list.forEach((face) => items.push({ depth: face.depth, faces: [face] }))
    }
    items.sort((a, b) => b.depth - a.depth) // far first
    const fillAttr = `fill="${fill}"${alpha < 1 ? ` fill-opacity="${fmt(alpha)}"` : ""} stroke="none"`
    let s = ""
    for (const item of items) {
      const pts = item.outline || item.faces[0].pts
      s += `<polygon points="${pointsAttr(pts)}" ${fillAttr}/>`
      if (darken) s += `<polygon points="${pointsAttr(pts)}" fill="#000000" fill-opacity="${fmt(darken)}" stroke="none"/>`
      if (!shade) continue
      if (item.outline) {
        const g = surfaceGradient(item.faces)
        if (g) {
          const url = gradient({
            kind: "linear", units: "userSpaceOnUse",
            attrs: { x1: g.from[0], y1: g.from[1], x2: g.to[0], y2: g.to[1] },
            stops: g.stops.map((stop) => { const o = toneOverlay(stop.tone); return [stop.offset, o.colour, o.alpha * alpha ** 0.5] }),
          })
          s += `<polygon points="${pointsAttr(pts)}" fill="${url}" stroke="none"/>`
          continue
        }
      }
      const o = toneOverlay(item.faces[0].tone)
      s += `<polygon points="${pointsAttr(pts)}" fill="${o.colour}" fill-opacity="${fmt(o.alpha * alpha ** 0.5)}" stroke="none"/>`
    }
    return s
  }

  function drawSolid(el) {
    const solid = solidAnalysis(el)
    if (!solid) { warn(`A ${el.type} without a valid position ("at") was skipped.`); return }
    const { analysis, mesh, view, orient, open, at } = solid
    const glass = el.material === "glass"
    const shade = truthy(el.shade) || glass
    const fillName = el.fill ?? (shade ? "muted" : "none")
    const fill = colour(fillName, "muted")
    const hasFill = fill !== "none"
    const stroke = colour(el.stroke ?? "line", "line")
    const width = clamp(num(el.width, 1.8), 0.25, 12)
    const hiddenStyle = ["dashed", "none", "solid", "faint"].includes(el.hidden_edges) ? el.hidden_edges : glass ? "faint" : shade || hasFill ? "none" : "dashed"
    const faceAlpha = glass ? 0.16 : clamp(num(el.fill_opacity, 1), 0.05, 1)
    let s = ""
    // Inside of an open container (seen through the opening), darker.
    if (open.length && hasFill) s += solidFaces(analysis, analysis.faces.filter((f) => !f.front), fill, { shade: false, alpha: faceAlpha, darken: glass ? 0 : 0.3 })
    // Liquid in a container: the same solid filled up to the level.
    const level = clamp(num(el.liquid, 0), 0, 1)
    if (level > 0 && (glass || open.length) && ["cuboid", "cylinder", "prism"].includes(el.type)) {
      const liquidMesh = el.type === "prism"
        ? null
        : solidMesh(el, { h: mesh.height * level, ...(el.type === "cylinder" && el.r_top !== undefined ? { r_top: num(el.r, 50) + (num(el.r_top, num(el.r, 50)) - num(el.r, 50)) * level } : {}) })
      if (liquidMesh) {
        const liquid = analyseSolid(liquidMesh, view, orient, at)
        const liquidFill = colour(el.liquid_fill ?? "accent", "accent")
        s += solidFaces(liquid, liquid.faces.filter((f) => f.front), liquidFill, { shade: true, alpha: 0.6 })
        const surface = liquid.faces.find((f) => f.role === "top")
        if (surface) s += `<polygon points="${pointsAttr(surface.pts)}" fill="#ffffff" fill-opacity="0.12" stroke="${liquidFill}" stroke-width="${fmt(Math.max(0.6, width * 0.6))}"/>`
      }
    }
    if (hasFill) s += solidFaces(analysis, analysis.faces.filter((f) => f.front), fill, { shade, alpha: faceAlpha })
    // Edges: hidden ones (dashed, faint or none), then visible ones on top.
    const visible = analysis.edges.filter((e) => e.state === "visible" && dist(e.p, e.q) > 0.3)
    const hidden = analysis.edges.filter((e) => e.state === "hidden" && dist(e.p, e.q) > 0.6 &&
      !visible.some((v) => onSegment(e.p, v.p, v.q) && onSegment(e.q, v.p, v.q)))
    const base = `fill="none" stroke="${stroke}" stroke-width="${fmt(width)}" stroke-linecap="round" stroke-linejoin="round"`
    if (hidden.length && hiddenStyle !== "none") {
      const style = hiddenStyle === "dashed" ? ` stroke-dasharray="${fmt(width * 3.2)} ${fmt(width * 2.6)}"` : hiddenStyle === "faint" ? ' opacity="0.35"' : ""
      s += `<path d="${segmentsPath(hidden)}" ${base}${style}/>`
    }
    if (visible.length) s += `<path d="${segmentsPath(visible)}" ${base}/>`
    out.push(s)
    analysis.points.forEach((p) => grow(p, width))
    // Vertex labels, pushed outward from the middle of the solid.
    if (Array.isArray(el.vertex_labels)) {
      const centre = analysis.hull.reduce((m, p) => [m[0] + p[0] / analysis.hull.length, m[1] + p[1] / analysis.hull.length], [0, 0])
      const size = clamp(num(el.label_size, 15), 6, 48)
      el.vertex_labels.slice(0, 60).forEach((name, index) => {
        const vertex = analysis.points[analysis.labelOrder[index]]
        if (!vertex || typeof name !== "string" || !name.trim()) return
        const d = dist(vertex, centre) || 1
        const gap = size * 0.85 + 3
        out.push(textNode([vertex[0] + ((vertex[0] - centre[0]) / d) * gap, vertex[1] + ((vertex[1] - centre[1]) / d) * gap], { text: name, size }))
      })
    }
    geom = { at, dims: dimensionHandles(mesh, view, orient, at) }
    hitHull = analysis.hull
  }

  function drawSphere(el, hemisphere) {
    const c = point(el.center)
    const r = clamp(num(el.r, 50), 1, 5000)
    if (!c) { warn(`A ${el.type} without a valid centre was skipped.`); return }
    const view = viewFor(el, scene.view3d)
    const ry = r * view.ellipse
    const glass = el.material === "glass"
    const shade = truthy(el.shade) || glass
    const fill = colour(el.fill ?? (shade ? "muted" : "none"), "muted")
    const stroke = colour(el.stroke ?? "line", "line")
    const width = clamp(num(el.width, 1.8), 0.25, 12)
    const lineStyle = !shade && fill === "none"
    const showHidden = el.hidden_edges ? el.hidden_edges !== "none" : lineStyle
    const base = `fill="none" stroke="${stroke}" stroke-width="${fmt(width)}" stroke-linecap="round" stroke-linejoin="round"`
    const dash = ` stroke-dasharray="${fmt(width * 3.2)} ${fmt(width * 2.6)}"`
    const alpha = glass ? ' fill-opacity="0.18"' : ""
    const [x0, x1, cy] = [fmt(c[0] - r), fmt(c[0] + r), fmt(c[1])]
    let s = ""
    if (!hemisphere) {
      const disc = `<circle cx="${fmt(c[0])}" cy="${fmt(c[1])}" r="${fmt(r)}"/>`
      if (fill !== "none") s += disc.replace("/>", ` fill="${fill}"${alpha} stroke="none"/>`)
      if (shade) s += disc.replace("/>", ` fill="${gradient(SHADES.sphere)}" stroke="none"/>`)
      s += disc.replace("/>", ` ${base}/>`)
      if (el.equator ?? lineStyle) {
        s += `<path d="M ${x0} ${cy} A ${fmt(r)} ${fmt(ry)} 0 0 0 ${x1} ${cy}" ${base}/>`
        if (showHidden) s += `<path d="M ${x0} ${cy} A ${fmt(r)} ${fmt(ry)} 0 0 1 ${x1} ${cy}" ${base}${dash}/>`
      }
      grow(c, r + width)
      hitHull = convexHull([...Array(16).keys()].map((i) => polar(c, r, i * 22.5)))
    } else {
      // A dome on its flat face: the top half of the sphere plus the front half of the base.
      const dome = `M ${x0} ${cy} A ${fmt(r)} ${fmt(r)} 0 0 1 ${x1} ${cy} A ${fmt(r)} ${fmt(ry)} 0 0 1 ${x0} ${cy} Z`
      if (fill !== "none") s += `<path d="${dome}" fill="${fill}"${alpha} stroke="none"/>`
      if (shade) s += `<path d="${dome}" fill="${gradient(SHADES.sphere)}" stroke="none"/>`
      s += `<path d="${dome}" ${base}/>`
      if (showHidden) s += `<path d="M ${x0} ${cy} A ${fmt(r)} ${fmt(ry)} 0 0 1 ${x1} ${cy}" ${base}${dash}/>`
      grow([c[0] - r, c[1] - r], width); grow([c[0] + r, c[1] + ry], width)
      hitHull = convexHull([...[...Array(9).keys()].map((i) => polar(c, r, i * 22.5)), [c[0], c[1] + ry]])
    }
    out.push(s)
    geom = { center: c, r }
  }

  function drawPipe(el) {
    const pts = (el.points || []).map(point).filter(Boolean)
    if (pts.length < 2) { warn("A pipe needs at least 2 points."); return }
    const r = clamp(num(el.r, 12), 1, 500)
    const width = clamp(num(el.width, 1.6), 0.25, 12)
    const fill = colour(el.fill ?? "muted", "muted")
    const stroke = colour(el.stroke ?? "line", "line")
    const d = truthy(el.smooth) ? smoothPath(pts) : `M ${pts.map((p) => `${fmt(p[0])} ${fmt(p[1])}`).join(" L ")}`
    const layer = (paint, w, opacity = 1) =>
      `<path d="${d}" fill="none" stroke="${paint}" stroke-width="${fmt(w)}" stroke-linecap="butt" stroke-linejoin="round"${opacity < 1 ? ` opacity="${fmt(opacity)}"` : ""}/>`
    let s = layer(stroke, 2 * r + 2 * width) + layer(fill, 2 * r)
    // Round-pipe shading: darker edges, lighter middle, a thin highlight.
    if (el.shade !== false && el.shade !== "false") {
      // Many thin steps so the bands read as a smooth curve.
      s += layer("#000000", 2 * r, 0.3)
      ;[[1.8, 0.28], [1.6, 0.28], [1.4, 0.3], [1.2, 0.32]].forEach(([k, a]) => { s += layer(fill, k * r, a) })
      ;[[1.0, 0.05], [0.8, 0.06], [0.6, 0.07], [0.42, 0.09], [0.26, 0.12]].forEach(([k, a]) => { s += layer("#ffffff", k * r, a) })
    }
    const ends = ["open", "closed", "none"].includes(el.ends) ? el.ends : "open"
    if (ends !== "none") {
      for (const [tip, before] of [[pts[0], pts[1]], [pts[pts.length - 1], pts[pts.length - 2]]]) {
        const angle = (Math.atan2(tip[1] - before[1], tip[0] - before[0]) * 180) / Math.PI
        const cap = (rx, ryValue) => `<ellipse cx="${fmt(tip[0])}" cy="${fmt(tip[1])}" rx="${fmt(rx)}" ry="${fmt(ryValue)}" transform="rotate(${fmt(angle)} ${fmt(tip[0])} ${fmt(tip[1])})"/>`
        s += cap(r * 0.34, r).replace("/>", ` fill="${fill}" stroke="${stroke}" stroke-width="${fmt(width)}"/>`)
        s += ends === "open"
          ? cap(r * 0.24, r * 0.74).replace("/>", ' fill="#000000" fill-opacity="0.45" stroke="none"/>')
          : cap(r * 0.34, r).replace("/>", ' fill="#ffffff" fill-opacity="0.14" stroke="none"/>')
      }
    }
    out.push(s)
    pts.forEach((p) => grow(p, r + width))
    geom = { points: (el.points || []).map(point) }
  }

  // --- elements (array order = layer order; axes are resolved first so graph points work everywhere)
  for (const el of elements) {
    if (!el || typeof el !== "object" || el.hidden) continue
    const start = out.length
    elBounds = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }
    geom = null
    hitHull = null
    try {
      switch (el.type) {
        case "axes": drawAxes(el); break
        case "cuboid": case "prism": case "pyramid": case "cylinder": case "cone": drawSolid(el); break
        case "sphere": drawSphere(el, false); break
        case "hemisphere": drawSphere(el, true); break
        case "pipe": drawPipe(el); break
        case "function": drawFunction(el); break
        case "line": {
          let p = point(el.from), q = point(el.to)
          if (!p || !q) { warn("A line with a missing end point was skipped."); break }
          geom = { from: p, to: q }
          if (el.extend) [p, q] = clipInfinite(p, q, canvas)
          const { attrs, stroke, width } = strokeAttrs(el)
          grow(p); grow(q)
          out.push(`<line x1="${fmt(p[0])}" y1="${fmt(p[1])}" x2="${fmt(q[0])}" y2="${fmt(q[1])}" ${attrs}/>` + arrows(el, p, q, q, p, stroke, width))
          if (el.label) out.push(textNode([(p[0] + q[0]) / 2, (p[1] + q[1]) / 2], { ...el, text: el.label, dy: num(el.dy, -12) }))
          break
        }
        case "polyline":
        case "polygon": {
          const pts = (el.points || []).map(point).filter(Boolean)
          if (pts.length < 2) { warn(`A ${el.type} with fewer than 2 valid points was skipped.`); break }
          const closed = el.type === "polygon" || el.closed
          const { attrs, stroke, width } = strokeAttrs(el)
          pts.forEach((p) => grow(p))
          geom = { points: (el.points || []).map(point) }
          const list = pts.map((p) => `${fmt(p[0])},${fmt(p[1])}`).join(" ")
          out.push(`<${closed ? "polygon" : "polyline"} points="${list}" ${attrs}/>` +
            (closed ? shadeOverlay(el, `<polygon points="${list}"/>`) : arrows(el, pts[0], pts[1], pts[pts.length - 1], pts[pts.length - 2], stroke, width)))
          break
        }
        case "circle": {
          const g = geometry(el.id || (byId.set(`__c${out.length}`, el), `__c${out.length}`))
          if (!g) { warn("A circle without a valid centre/radius was skipped."); break }
          const { attrs } = strokeAttrs(el)
          grow(g.c, g.r)
          geom = { center: g.c, r: g.r }
          const disc = `<circle cx="${fmt(g.c[0])}" cy="${fmt(g.c[1])}" r="${fmt(g.r)}"/>`
          out.push(disc.replace("/>", ` ${attrs}/>`) + shadeOverlay(el, disc))
          break
        }
        case "ellipse": {
          const c = point(el.center)
          if (!c) break
          const rx = clamp(num(el.rx, 10), 0.1, LIMIT), ry = clamp(num(el.ry, 10), 0.1, LIMIT)
          const { attrs } = strokeAttrs(el)
          grow(c, Math.max(rx, ry))
          geom = { center: c, rx, ry }
          const shape = `<ellipse cx="${fmt(c[0])}" cy="${fmt(c[1])}" rx="${fmt(rx)}" ry="${fmt(ry)}" transform="rotate(${fmt(-num(el.rotate, 0))} ${fmt(c[0])} ${fmt(c[1])})"/>`
          out.push(shape.replace("/>", ` ${attrs}/>`) + shadeOverlay(el, shape))
          break
        }
        case "arc": {
          let c = point(el.center), r = num(el.r)
          if (el.circle) { const g = geometry(el.circle); if (g?.kind === "circle") { c = g.c; r = g.r } }
          if (!c || !(r > 0)) { warn("An arc without a valid centre/radius was skipped."); break }
          const start = num(el.start, 0), end = num(el.end, 90)
          const sweep = (((end - start) % 360) + 360) % 360 || 360
          const p = polar(c, r, start), q = polar(c, r, start + sweep - (sweep === 360 ? 0.01 : 0))
          const { attrs, stroke, width } = strokeAttrs(el)
          for (let t = 0; t <= sweep; t += 15) grow(polar(c, r, start + t))
          grow(q)
          geom = { center: c, r, start, end }
          const nearEnd = polar(c, r, start + sweep - 4), nearStart = polar(c, r, start + 4)
          out.push(`<path d="M ${fmt(p[0])} ${fmt(p[1])} A ${fmt(r)} ${fmt(r)} 0 ${sweep > 180 ? 1 : 0} 0 ${fmt(q[0])} ${fmt(q[1])}" ${attrs}/>` +
            arrows(el, p, nearStart, q, nearEnd, stroke, width))
          break
        }
        case "rect": {
          const x = num(el.x), y = num(el.y), w = num(el.w), h = num(el.h)
          if ([x, y, w, h].some((v) => v === null)) break
          const { attrs } = strokeAttrs(el)
          grow([x, y]); grow([x + w, y + h])
          geom = { x, y, w, h }
          const shape = `<rect x="${fmt(Math.min(x, x + w))}" y="${fmt(Math.min(y, y + h))}" width="${fmt(Math.abs(w))}" height="${fmt(Math.abs(h))}" rx="${fmt(clamp(num(el.rx, 0), 0, 500))}"/>`
          out.push(shape.replace("/>", ` ${attrs}/>`) + shadeOverlay(el, shape))
          break
        }
        case "curve": {
          const pts = (el.points || []).map(point).filter(Boolean)
          if (pts.length < 2) break
          const { attrs, stroke, width } = strokeAttrs(el)
          pts.forEach((p) => grow(p))
          geom = { points: (el.points || []).map(point) }
          out.push(`<path d="${smoothPath(pts)}" ${attrs}/>` + arrows(el, pts[0], pts[1], pts[pts.length - 1], pts[pts.length - 2], stroke, width))
          break
        }
        case "path": {
          if (typeof el.d !== "string" || !PATH_DATA.test(el.d)) { warn("A path with invalid data was skipped."); break }
          const nums = (el.d.match(/-?\d*\.?\d+(?:e[+-]?\d+)?/gi) || []).map(Number)
          if (nums.some((n) => !finite(n))) { warn("A path with out-of-range numbers was skipped."); break }
          for (let k = 0; k + 1 < nums.length; k += 2) grow([nums[k], nums[k + 1]]) // approximate bounds
          geom = {}
          out.push(`<path d="${el.d}" ${strokeAttrs(el).attrs}/>`)
          break
        }
        case "angle": {
          const b = point(el.vertex), a = point(el.from), c = point(el.to)
          if (!a || !b || !c) { warn("An angle mark with missing points was skipped."); break }
          const r = clamp(num(el.r, 18), 4, 200)
          let a1 = angleOf(b, a), a2 = angleOf(b, c)
          let sweep = (((a2 - a1) % 360) + 360) % 360
          if (sweep > 180) { [a1, a2] = [a2, a1]; sweep = 360 - sweep }
          const { attrs } = strokeAttrs(el, { width: 1.4 })
          if (el.right) {
            const u = polar(b, r * 0.75, a1), v = polar(b, r * 0.75, a2), w = [u[0] + v[0] - b[0], u[1] + v[1] - b[1]]
            out.push(`<polyline points="${fmt(u[0])},${fmt(u[1])} ${fmt(w[0])},${fmt(w[1])} ${fmt(v[0])},${fmt(v[1])}" ${attrs}/>`)
          } else {
            const p = polar(b, r, a1), q = polar(b, r, a2)
            out.push(`<path d="M ${fmt(p[0])} ${fmt(p[1])} A ${fmt(r)} ${fmt(r)} 0 0 0 ${fmt(q[0])} ${fmt(q[1])}" ${attrs}/>`)
          }
          grow(b, r)
          geom = { vertex: b }
          if (el.label) out.push(textNode(polar(b, r + 13, a1 + sweep / 2), { text: el.label, size: num(el.size, 15) }))
          break
        }
        case "text": {
          const at = point(el.at)
          if (!at) { warn(`The label "${String(el.text).slice(0, 20)}" has no position.`); break }
          geom = { at }
          out.push(textNode(at, el))
          break
        }
        case "region": {
          const inside = (Array.isArray(el.inside) ? el.inside : []).map(shapeOutline).filter(Boolean)
          const outside = (Array.isArray(el.outside) ? el.outside : []).map(shapeOutline).filter(Boolean)
          if (!inside.length) { warn("A shaded region without valid shapes was skipped."); break }
          const fill = colour(el.fill ?? "accent", "accent")
          const opacity = clamp(num(el.opacity, 0.3), 0.05, 1)
          // Intersection of all "inside" shapes = first shape, clipped by each of the others.
          let body = inside[0].replace("/>", ` fill="${fill}" stroke="none"/>`)
          inside.slice(1).forEach((shape, k) => {
            const id = `${uid}-clip-${out.length}-${k}`
            defs.push(`<clipPath id="${id}">${shape}</clipPath>`)
            body = `<g clip-path="url(#${id})">${body}</g>`
          })
          if (outside.length) {
            const id = `${uid}-mask-${out.length}`
            defs.push(`<mask id="${id}" maskUnits="userSpaceOnUse" x="-${LIMIT}" y="-${LIMIT}" width="${2 * LIMIT}" height="${2 * LIMIT}"><rect x="-${LIMIT}" y="-${LIMIT}" width="${2 * LIMIT}" height="${2 * LIMIT}" fill="#fff"/>${outside.map((s) => s.replace("/>", ' fill="#000"/>')).join("")}</mask>`)
            body = `<g mask="url(#${id})">${body}</g>`
          }
          out.push(`<g opacity="${fmt(opacity)}">${body}</g>`)
          // Bounds: where the "inside" shapes overlap.
          const boxes = (el.inside || []).map(shapeBox).filter(Boolean)
          if (boxes.length) {
            const box = boxes.reduce((a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])])
            if (box[0] <= box[2] && box[1] <= box[3]) { grow([box[0], box[1]]); grow([box[2], box[3]]) }
          }
          geom = {}
          break
        }
        default:
          warn(`Unsupported element type "${String(el.type).slice(0, 20)}" was skipped.`)
      }
    } catch {
      warn(`An element of type "${String(el.type).slice(0, 20)}" could not be drawn.`)
      out.length = start
    }
    const markup = out.splice(start).join("")
    if (!markup) continue
    finishElement(el, markup)
  }

  // Rotation/offset (visual transforms) + editor annotation, then bounds merge and layout.
  function finishElement(el, markup) {
    let b = Number.isFinite(elBounds.x0) ? { ...elBounds } : null
    const rotate = TRANSFORM_ROTATABLE.has(el.type) ? num(el.rotate, 0) : 0
    const offset = el.type === "path" && Array.isArray(el.offset) ? [num(el.offset[0], 0), num(el.offset[1], 0)] : [0, 0]
    let transform = ""
    if (b && (rotate || offset[0] || offset[1])) {
      const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2
      const parts = []
      if (offset[0] || offset[1]) parts.push(`translate(${fmt(offset[0])} ${fmt(offset[1])})`)
      if (rotate) parts.push(`rotate(${fmt(-rotate)} ${fmt(cx)} ${fmt(cy)})`)
      transform = parts.join(" ")
      const t = deg(-rotate)
      const corners = [[b.x0, b.y0], [b.x1, b.y0], [b.x1, b.y1], [b.x0, b.y1]].map(([x, y]) => {
        const rx = cx + (x - cx) * Math.cos(t) - (y - cy) * Math.sin(t)
        const ry = cy + (x - cx) * Math.sin(t) + (y - cy) * Math.cos(t)
        return [rx + offset[0], ry + offset[1]]
      })
      b = {
        x0: Math.min(...corners.map((c) => c[0])), x1: Math.max(...corners.map((c) => c[0])),
        y0: Math.min(...corners.map((c) => c[1])), y1: Math.max(...corners.map((c) => c[1])),
      }
    }
    if (b) mergeBounds(b)
    const id = typeof el.id === "string" && SAFE_ID.test(el.id) ? el.id : null
    if (id && b) layout[id] = { bbox: [b.x0, b.y0, b.x1, b.y1], geom: geom || {}, rotate, offset }
    if (annotate && id) {
      // Invisible wide stroke copy so thin lines are easy to pick (editor only).
      const hit = HIT_TYPES.has(el.type)
        ? `<g pointer-events="stroke" class="hit">${markup
            .replace(/stroke="[^"]*"/g, 'stroke="transparent"')
            .replace(/stroke-width="[^"]*"/g, 'stroke-width="14"')
            .replace(/ fill="[^"]*"/g, ' fill="none"')
            .replace(/ stroke-dasharray="[^"]*"/g, "")}</g>`
        : ""
      // Solids can be picked anywhere inside their outline, not only on their edges.
      const area = hitHull && hitHull.length >= 3 ? `<polygon points="${pointsAttr(hitHull)}" fill="transparent" stroke="none"/>` : ""
      out.push(`<g data-el="${id}"${transform ? ` transform="${transform}"` : ""}>${area}${markup}${hit}</g>`)
    } else {
      out.push(transform ? `<g transform="${transform}">${markup}</g>` : markup)
    }
  }

  if (!out.length) throw new Error("Nothing in the reconstruction could be drawn.")
  // Named points that were never drawn still count for bounds only if referenced; labels handle the rest.
  if (!Number.isFinite(bounds.x0)) Object.assign(bounds, canvas)
  const pad = Math.max(8, Math.max(bounds.x1 - bounds.x0, bounds.y1 - bounds.y0) * 0.04)
  const vb = [bounds.x0 - pad, bounds.y0 - pad, bounds.x1 - bounds.x0 + 2 * pad, bounds.y1 - bounds.y0 + 2 * pad]
  const label = escapeXml(String(scene.description || "Diagram").slice(0, 300))
  const background = palette === "print" ? `<rect x="${fmt(vb[0])}" y="${fmt(vb[1])}" width="${fmt(vb[2])}" height="${fmt(vb[3])}" fill="#ffffff"/>` : ""
  const inner = (defs.length ? `<defs>${defs.join("")}</defs>` : "") + out.join("")
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb.map(fmt).join(" ")}" width="${fmt(vb[2])}" height="${fmt(vb[3])}" role="img" aria-label="${label}" class="axion-svg-diagram">` +
    `<title>${label}</title>` +
    background + inner +
    `</svg>`
  return { svg, inner, viewBox: vb, warnings, width: vb[2], height: vb[3], layout }
}

/** Rasterise a scene (print palette, white background) to a PNG data URL for the model to compare. */
export function rasteriseScene(scene, maxSide = 1024) {
  const { svg, width, height } = renderScene(scene, { palette: "print" })
  return new Promise((resolve, reject) => {
    const image = new Image()
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }))
    image.onload = () => {
      const scale = Math.min(maxSide / width, maxSide / height, 4)
      const canvas = document.createElement("canvas")
      canvas.width = Math.max(1, Math.round(width * scale))
      canvas.height = Math.max(1, Math.round(height * scale))
      const ctx = canvas.getContext("2d")
      ctx.fillStyle = "#ffffff"
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
      URL.revokeObjectURL(url)
      resolve(canvas.toDataURL("image/png"))
    }
    image.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error("The render could not be rasterised."))
    }
    image.src = url
  })
}
