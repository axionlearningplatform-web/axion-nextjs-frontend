// SVG visuals: 3D solids for the deterministic renderer.
// The model only says WHAT a solid is (a cuboid w×h×d, a cylinder r×h, …) and how it is viewed;
// everything else is computed here exactly: the projection, which faces face the viewer, which edges
// are hidden (dashed), the silhouette of curved surfaces and the lighting. No DOM, so it is unit-tested.
//
// Local 3D coordinates: x → right, y → up, z → away from the viewer (depth). Screen: y points down.

const rad = (d) => (d * Math.PI) / 180
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const unit = (v) => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l] }
const numberOr = (v, fallback, lo, hi) => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v
  return typeof n === "number" && Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback
}

export const SOLID_TYPES = new Set(["cuboid", "prism", "pyramid", "cylinder", "cone"])
export const VIEW_TYPES = ["oblique", "isometric", "dimetric", "front", "ortho"]
const EPS = 1e-7
// Light from the upper left, in front of the picture (view space: z points into the screen).
const LIGHT = unit([-0.45, 0.75, -0.6])

// ---------------------------------------------------------------- projection

/**
 * A view: how 3D is drawn on the page.
 * - oblique (textbook default): the front face is drawn true size, depth recedes at `angle` (deg),
 *   shortened by `depth` (0.5 = cabinet projection).
 * - isometric / dimetric / front: standard orthographic views; ortho: any `azimuth`/`elevation` (deg).
 * @returns {{type, project(p): number[], facing(n): number, depth(p): number, toView(n): number[], ellipse: number}}
 *   facing(n) < 0 means a face with outward normal n faces the viewer.
 */
export function makeView(options = {}) {
  const type = VIEW_TYPES.includes(options?.type) ? options.type : "oblique"
  if (type === "oblique") {
    const a = rad(numberOr(options.angle, 40, 5, 85))
    const k = numberOr(options.depth, 0.5, 0.15, 1)
    const cx = k * Math.cos(a), cy = k * Math.sin(a)
    // The direction that projects to a single point is the viewing direction (into the page).
    const into = unit([-cx, -cy, 1])
    return {
      type,
      project: ([x, y, z]) => [x + z * cx, -(y + z * cy)],
      facing: (n) => dot(n, into),
      depth: (p) => dot(p, into),
      toView: (n) => n,
      ellipse: 0.32, // how round a horizontal circle looks (sphere equators)
    }
  }
  const [azimuth, elevation] = type === "isometric" ? [45, 35.264] : type === "dimetric" ? [25, 20] : type === "front" ? [0, 0]
    : [numberOr(options.azimuth, 35, -180, 180), numberOr(options.elevation, 25, -89, 89)]
  const t = rad(azimuth), f = rad(elevation)
  const ct = Math.cos(t), st = Math.sin(t), cf = Math.cos(f), sf = Math.sin(f)
  const rotate = ([x, y, z]) => {
    const x1 = x * ct + z * st, z1 = -x * st + z * ct
    return [x1, y * cf + z1 * sf, -y * sf + z1 * cf]
  }
  return {
    type,
    project: (p) => { const r = rotate(p); return [r[0], -r[1]] },
    facing: (n) => rotate(n)[2],
    depth: (p) => rotate(p)[2],
    toView: rotate,
    ellipse: Math.max(0.12, Math.abs(sf)),
  }
}

/**
 * The view for one element: its own keys override the scene's `view3d`.
 * Round solids (cylinders, cones) in an oblique scene are drawn the way textbooks draw them: seen
 * from slightly above with level ellipses (a true oblique projection would skew the circles).
 */
export function viewFor(el, sceneView, { round = false } = {}) {
  const base = sceneView && typeof sceneView === "object" ? sceneView : {}
  const type = VIEW_TYPES.includes(el.view) ? el.view : VIEW_TYPES.includes(base.type) ? base.type : "oblique"
  if (round && type === "oblique") {
    return makeView({
      type: "ortho",
      // Lying along x: level axis, the end seen as an upright ellipse (viewed a little from the side).
      azimuth: el.azimuth ?? (el.axis === "x" ? 19 : 0),
      elevation: el.elevation ?? (el.axis === "x" ? 0 : 19),
    })
  }
  return makeView({
    type: el.view ?? base.type,
    angle: el.angle ?? base.angle,
    depth: el.depth_scale ?? base.depth,
    azimuth: el.azimuth ?? base.azimuth,
    elevation: el.elevation ?? base.elevation,
  })
}

/** Object orientation: roll (about the depth axis), then tilt (about x), then spin (about the vertical). */
export function orientation(el) {
  let roll = numberOr(el.roll, 0, -360, 360), tilt = numberOr(el.tilt, 0, -360, 360)
  const spin = numberOr(el.spin, 0, -360, 360)
  // Shorthand for round solids: which axis the solid's height runs along.
  if (el.axis === "x") roll -= 90
  else if (el.axis === "z") tilt += 90
  const [cr, sr, ct, stl, cs, ss] = [Math.cos(rad(roll)), Math.sin(rad(roll)), Math.cos(rad(tilt)), Math.sin(rad(tilt)), Math.cos(rad(spin)), Math.sin(rad(spin))]
  if (!roll && !tilt && !spin) return (v) => v
  return ([x, y, z]) => {
    let [a, b, c] = [x * cr - y * sr, x * sr + y * cr, z] // roll
    ;[b, c] = [b * ct - c * stl, b * stl + c * ct] // tilt
    return [a * cs + c * ss, b, -a * ss + c * cs] // spin
  }
}

// ---------------------------------------------------------------- meshes
// Faces carry their outward normal; faces of one curved surface share a `smooth` group, so the
// lines between them are never drawn (only the silhouette is).

const dim = (v, fallback) => numberOr(v, fallback, 1, 5000)
const SEGMENTS = 48

/** Vertex order (for vertex_labels): bottom front-left, front-right, back-right, back-left, then the top in the same order. */
function cuboidMesh(el) {
  const w = dim(el.w, 120), h = dim(el.h, 90), d = dim(el.d, 90)
  const verts = [[0, 0, 0], [w, 0, 0], [w, 0, d], [0, 0, d], [0, h, 0], [w, h, 0], [w, h, d], [0, h, d]]
  const faces = [
    { v: [0, 1, 2, 3], n: [0, -1, 0], role: "bottom" },
    { v: [4, 5, 6, 7], n: [0, 1, 0], role: "top" },
    { v: [0, 1, 5, 4], n: [0, 0, -1] },
    { v: [3, 2, 6, 7], n: [0, 0, 1] },
    { v: [0, 3, 7, 4], n: [-1, 0, 0] },
    { v: [1, 2, 6, 5], n: [1, 0, 0] },
  ]
  return {
    verts, faces,
    dims: [{ key: "w", from: [0, 0, 0], axis: [1, 0, 0], len: w }, { key: "h", from: [0, 0, 0], axis: [0, 1, 0], len: h }, { key: "d", from: [0, 0, 0], axis: [0, 0, 1], len: d }],
    height: h,
  }
}

/** The front face (`profile`, x right / y up) extruded `d` into the page. Vertex order: front face, then back face. */
function prismMesh(el) {
  let profile = (Array.isArray(el.profile) ? el.profile : [])
    .slice(0, 40)
    .map((p) => (Array.isArray(p) ? [numberOr(p[0], null, -5000, 5000), numberOr(p[1], null, -5000, 5000)] : null))
    .filter((p) => p && p[0] !== null && p[1] !== null)
  if (profile.length < 3) profile = [[0, 0], [120, 0], [60, 100]]
  const area = profile.reduce((s, p, i) => { const q = profile[(i + 1) % profile.length]; return s + p[0] * q[1] - q[0] * p[1] }, 0)
  const reversed = area < 0
  if (reversed) profile = [...profile].reverse()
  const m = profile.length, d = dim(el.d, 100)
  const verts = [...profile.map(([x, y]) => [x, y, 0]), ...profile.map(([x, y]) => [x, y, d])]
  const faces = [
    { v: profile.map((_, i) => i), n: [0, 0, -1] },
    { v: profile.map((_, i) => m + i), n: [0, 0, 1] },
  ]
  for (let i = 0; i < m; i++) {
    const j = (i + 1) % m
    const dx = profile[j][0] - profile[i][0], dy = profile[j][1] - profile[i][1]
    faces.push({ v: [i, j, m + j, m + i], n: unit([dy, -dx, 0]) })
  }
  const ys = profile.map((p) => p[1])
  // Labels follow the profile as the model wrote it.
  const order = reversed ? [...profile.keys()].map((i) => m - 1 - i) : [...profile.keys()]
  return {
    verts, faces,
    labelOrder: [...order, ...order.map((i) => m + i)],
    dims: [{ key: "d", from: [profile[0][0], profile[0][1], 0], axis: [0, 0, 1], len: d }],
    height: Math.max(...ys) - Math.min(...ys),
  }
}

/** Vertex order: the base corners (front-left first, going right), then the apex. */
function pyramidMesh(el) {
  const w = dim(el.w, 120), d = dim(el.d, el.w ?? 120), h = dim(el.h, 120)
  const sides = Math.round(numberOr(el.sides, 4, 3, 12))
  let base
  if (sides === 4) base = [[-w / 2, 0, -d / 2], [w / 2, 0, -d / 2], [w / 2, 0, d / 2], [-w / 2, 0, d / 2]]
  else {
    base = []
    for (let i = 0; i < sides; i++) {
      const t = -Math.PI / 2 - Math.PI / sides + (2 * Math.PI * i) / sides
      base.push([(w / 2) * Math.cos(t), 0, (d / 2) * Math.sin(t)])
    }
  }
  const offset = Array.isArray(el.apex_offset) ? [numberOr(el.apex_offset[0], 0, -5000, 5000), numberOr(el.apex_offset[1], 0, -5000, 5000)] : [0, 0]
  const apex = [offset[0], h, offset[1]]
  const verts = [...base, apex]
  const centre = [offset[0] / 4, h / 4, offset[1] / 4]
  const faces = [{ v: base.map((_, i) => i), n: [0, -1, 0], role: "bottom" }]
  for (let i = 0; i < base.length; i++) {
    const j = (i + 1) % base.length
    faces.push({ v: [i, j, base.length], n: outward([verts[i], verts[j], apex], centre) })
  }
  return {
    verts, faces,
    dims: [{ key: "w", from: [0, 0, 0], axis: [1, 0, 0], len: w / 2, scale: 2 }, { key: "d", from: [0, 0, 0], axis: [0, 0, 1], len: d / 2, scale: 2 }, { key: "h", from: [0, 0, 0], axis: [0, 1, 0], len: h }],
    height: h,
  }
}

function outward(points, centre) {
  const n = unit(cross(sub(points[1], points[0]), sub(points[2], points[0])))
  const c = points.reduce((s, p) => [s[0] + p[0] / points.length, s[1] + p[1] / points.length, s[2] + p[2] / points.length], [0, 0, 0])
  return dot(n, sub(c, centre)) < 0 ? [-n[0], -n[1], -n[2]] : n
}

/** Cylinder (or frustum with r_top), standing on the centre of its base. Cone when the top radius is 0. */
function roundMesh(el, cone) {
  const r = dim(el.r, 50), h = dim(el.h, 120)
  const rTop = cone ? 0 : numberOr(el.r_top, r, 0, 5000)
  const n = SEGMENTS
  const verts = []
  for (let i = 0; i < n; i++) { const t = (2 * Math.PI * i) / n; verts.push([r * Math.cos(t), 0, r * Math.sin(t)]) }
  const pointed = rTop < 0.5
  if (pointed) verts.push([0, h, 0])
  else for (let i = 0; i < n; i++) { const t = (2 * Math.PI * i) / n; verts.push([rTop * Math.cos(t), h, rTop * Math.sin(t)]) }
  const faces = [{ v: [...Array(n).keys()].reverse(), n: [0, -1, 0], role: "bottom" }]
  if (!pointed) faces.push({ v: [...Array(n).keys()].map((i) => n + i), n: [0, 1, 0], role: "top" })
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n, tm = (2 * Math.PI * (i + 0.5)) / n
    const normal = unit([Math.cos(tm) * h, r - rTop, Math.sin(tm) * h])
    faces.push({ v: pointed ? [i, j, n] : [i, j, n + j, n + i], n: normal, smooth: "side" })
  }
  return {
    verts, faces,
    dims: [{ key: "r", from: [0, 0, 0], axis: [1, 0, 0], len: r }, { key: "h", from: [0, 0, 0], axis: [0, 1, 0], len: h }],
    height: h,
    round: true,
  }
}

/** The mesh of a solid element (local coordinates, before orientation), or null. */
export function solidMesh(el, overrides = {}) {
  const source = { ...el, ...overrides }
  switch (source.type) {
    case "cuboid": return cuboidMesh(source)
    case "prism": return prismMesh(source)
    case "pyramid": return pyramidMesh(source)
    case "cylinder": return roundMesh(source, false)
    case "cone": return roundMesh(source, true)
    default: return null
  }
}

// ---------------------------------------------------------------- analysis

const edgeKey = (a, b) => (a < b ? `${a}-${b}` : `${b}-${a}`)

/**
 * Projects a mesh and works out visibility.
 * @param {object} mesh  from solidMesh
 * @param {object} view  from makeView
 * @param {Function} orient  from orientation
 * @param {number[]} at  screen position of the local origin
 * @param {{open?: string[]}} options  face roles to leave out (e.g. ["top"] for an open container)
 * @returns {{points, faces, edges, hull, labelOrder}}
 *   faces: {pts, depth, front (faces the viewer), tone (-1..1 lighting), smooth, role}
 *   edges: {a, b, p, q, state: "visible" | "hidden" | "smooth"}
 */
export function analyseSolid(mesh, view, orient, at, { open = [] } = {}) {
  const world = mesh.verts.map(orient)
  const points = world.map((p) => { const s = view.project(p); return [at[0] + s[0], at[1] + s[1]] })
  const faces = []
  mesh.faces.forEach((face) => {
    if (open.includes(face.role)) return
    const n = unit(orient(face.n))
    const facing = view.facing(n)
    const centre = face.v.reduce((s, i) => [s[0] + world[i][0], s[1] + world[i][1], s[2] + world[i][2]], [0, 0, 0]).map((c) => c / face.v.length)
    faces.push({
      v: face.v,
      pts: face.v.map((i) => points[i]),
      depth: view.depth(centre),
      front: facing < -EPS,
      tone: dot(unit(view.toView(n)), LIGHT),
      smooth: face.smooth || null,
      role: face.role || null,
    })
  })
  const edgeMap = new Map()
  faces.forEach((face, index) => {
    face.v.forEach((a, k) => {
      const b = face.v[(k + 1) % face.v.length]
      const key = edgeKey(a, b)
      if (!edgeMap.has(key)) edgeMap.set(key, { a: Math.min(a, b), b: Math.max(a, b), faces: [] })
      edgeMap.get(key).faces.push(index)
    })
  })
  const edges = []
  for (const edge of edgeMap.values()) {
    const adjacent = edge.faces.map((i) => faces[i])
    const seen = adjacent.some((f) => f.front)
    const sameSurface = adjacent.length >= 2 && adjacent.every((f) => f.smooth && f.smooth === adjacent[0].smooth)
    let state
    if (sameSurface) state = seen && adjacent.some((f) => !f.front) ? "visible" : "smooth" // silhouette only
    else if (adjacent.length === 1 && open.length) state = "visible" // the rim of an opening is always seen
    else state = seen ? "visible" : "hidden"
    edges.push({ a: edge.a, b: edge.b, p: points[edge.a], q: points[edge.b], state })
  }
  return { points, faces, edges, hull: convexHull(points), labelOrder: mesh.labelOrder || [...mesh.verts.keys()] }
}

/**
 * The outline of the visible part of one curved surface (e.g. the front of a cylinder) as a single
 * polygon, so it can be filled once with a smooth gradient. Null if it isn't one simple loop.
 */
export function surfaceOutline(analysis, group, faceFilter = (f) => f.front) {
  const chosen = analysis.faces.filter((f) => f.smooth === group && faceFilter(f))
  if (!chosen.length) return null
  const counts = new Map()
  for (const face of chosen) {
    face.v.forEach((a, k) => {
      const b = face.v[(k + 1) % face.v.length]
      const key = edgeKey(a, b)
      counts.set(key, (counts.get(key) || { a, b, n: 0 }))
      counts.get(key).n++
    })
  }
  const next = new Map()
  for (const { a, b, n } of counts.values()) {
    if (n !== 1) continue
    if (!next.has(a)) next.set(a, [])
    if (!next.has(b)) next.set(b, [])
    next.get(a).push(b)
    next.get(b).push(a)
  }
  if (![...next.values()].every((list) => list.length === 2)) return null
  const start = next.keys().next().value
  const loop = [start]
  let previous = null, current = start
  for (let guard = 0; guard <= next.size; guard++) {
    const [x, y] = next.get(current)
    const step = x !== previous ? x : y
    if (step === start) break
    loop.push(step)
    previous = current
    current = step
  }
  if (loop.length !== next.size) return null
  return { points: loop.map((i) => analysis.points[i]), faces: chosen }
}

/**
 * Gradient stops across a curved surface: each visible face's lighting, placed along the direction
 * the surface spreads on screen. @returns {{from, to, stops: {offset, tone}[]}} or null
 */
export function surfaceGradient(faces) {
  if (faces.length < 2) return null
  const centres = faces.map((f) => f.pts.reduce((s, p) => [s[0] + p[0] / f.pts.length, s[1] + p[1] / f.pts.length], [0, 0]))
  const mean = centres.reduce((s, c) => [s[0] + c[0] / centres.length, s[1] + c[1] / centres.length], [0, 0])
  let sxx = 0, sxy = 0, syy = 0
  for (const [x, y] of centres) { const dx = x - mean[0], dy = y - mean[1]; sxx += dx * dx; sxy += dx * dy; syy += dy * dy }
  const angle = 0.5 * Math.atan2(2 * sxy, sxx - syy)
  const axis = [Math.cos(angle), Math.sin(angle)]
  const ts = centres.map((c) => (c[0] - mean[0]) * axis[0] + (c[1] - mean[1]) * axis[1])
  const lo = Math.min(...ts), hi = Math.max(...ts)
  if (hi - lo < 1e-6) return null
  const stops = faces.map((f, i) => ({ offset: (ts[i] - lo) / (hi - lo), tone: f.tone })).sort((a, b) => a.offset - b.offset)
  // At most ~16 stops (curved surfaces have up to 48 faces).
  const step = Math.max(1, Math.ceil(stops.length / 16))
  const thinned = stops.filter((_, i) => i % step === 0 || i === stops.length - 1)
  return { from: [mean[0] + axis[0] * lo, mean[1] + axis[1] * lo], to: [mean[0] + axis[0] * hi, mean[1] + axis[1] * hi], stops: thinned }
}

/** Lighting tone (-1..1) → a white or black overlay {colour, alpha} on top of the base colour. */
export function toneOverlay(tone) {
  const light = 0.5 + 0.5 * tone
  return light > 0.62 ? { colour: "#ffffff", alpha: Math.min(0.38, (light - 0.62) * 0.95) } : { colour: "#000000", alpha: Math.min(0.5, (0.62 - light) * 0.8) }
}

/**
 * Joins edges that share vertices into continuous polylines (so a dashed hidden rim keeps one dash
 * pattern instead of restarting on every short segment). @returns {number[][][]} lists of screen points
 */
export function chainEdges(edges) {
  const byVertex = new Map()
  edges.forEach((e, i) => {
    for (const v of [e.a, e.b]) {
      if (!byVertex.has(v)) byVertex.set(v, [])
      byVertex.get(v).push(i)
    }
  })
  const used = new Set()
  const point = (e, v) => (v === e.a ? e.p : e.q)
  const walk = (start, vertex, line) => {
    let current = start, at = vertex
    for (;;) {
      const nextIndex = (byVertex.get(at) || []).find((i) => !used.has(i))
      if (nextIndex === undefined || byVertex.get(at).length !== 2) return
      used.add(nextIndex)
      const e = edges[nextIndex]
      at = e.a === at ? e.b : e.a
      line.push(point(e, at))
      current = nextIndex
    }
  }
  const lines = []
  // Start from path ends (vertices not of degree 2) first, then close remaining loops.
  const order = [...edges.keys()].sort((i, j) => {
    const ends = (k) => (byVertex.get(edges[k].a).length !== 2 || byVertex.get(edges[k].b).length !== 2 ? 0 : 1)
    return ends(i) - ends(j)
  })
  for (const i of order) {
    if (used.has(i)) continue
    used.add(i)
    const e = edges[i]
    const forward = [e.p, e.q]
    const startAtA = byVertex.get(e.a).length !== 2
    if (startAtA || byVertex.get(e.b).length === 2) {
      walk(i, e.b, forward)
      const backward = []
      walk(i, e.a, backward)
      lines.push([...backward.reverse(), ...forward])
    } else {
      const reversed = [e.q, e.p]
      walk(i, e.a, reversed)
      lines.push(reversed)
    }
  }
  return lines
}

export function convexHull(points) {
  const pts = points.filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1])).map((p) => [p[0], p[1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1])
  if (pts.length < 3) return pts
  const turn = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
  const lower = [], upper = []
  for (const p of pts) { while (lower.length >= 2 && turn(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop(); lower.push(p) }
  for (const p of [...pts].reverse()) { while (upper.length >= 2 && turn(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop(); upper.push(p) }
  return [...lower.slice(0, -1), ...upper.slice(0, -1)]
}

/** Dimension handles of a solid on screen: [{key, origin, unit (screen vector per unit of the dimension), len}]. */
export function dimensionHandles(mesh, view, orient, at) {
  const project = (p) => { const s = view.project(orient(p)); return [at[0] + s[0], at[1] + s[1]] }
  return (mesh.dims || []).map((d) => {
    const o = project(d.from)
    const tip = project([d.from[0] + d.axis[0], d.from[1] + d.axis[1], d.from[2] + d.axis[2]])
    return { key: d.key, origin: o, unit: [tip[0] - o[0], tip[1] - o[1]], len: d.len, scale: d.scale || 1 }
  })
}
