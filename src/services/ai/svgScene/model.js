// SVG visuals: the scene graph — the single source of truth for an SVG diagram.
// Manual editing (the diagram editor) and AI refinement (patches from DeepSeek) both change the
// scene ONLY through the pure functions in this file; the SVG is always re-rendered from the scene.
//
// Scene (version 2):
// {
//   version: 2, revision: <unique per committed state>, width, height, description,
//   points: { A: [x, y], ... },          shared anchor points (several objects can use one point:
//                                        moving it moves everything attached — e.g. line endpoints)
//   constructions: [ {name, type, ...} ] derived points (intersection, tangent point, midpoint,
//                                        foot, on_circle) recomputed exactly by the renderer
//   elements: [ {id, type, name?, hidden?, locked?, group?, rotate?, ...type fields, ...style} ]
//                                        array order = layer order (first = bottom)
// }
// A point reference ("ref") is: a point name (shared), an [x, y] pair (own), or
// {axes: id, at: [x, y]} (graph units). Derived points cannot be dragged — they follow geometry.
//
// Nothing here touches the DOM, so it is unit-tested with node (npm run test:diagram).

import { renderScene, TRANSFORM_ROTATABLE } from "./renderer.js"

export const SCENE_VERSION = 2
export const ELEMENT_TYPES = ["line", "polyline", "polygon", "circle", "ellipse", "arc", "rect", "curve", "path",
  "function", "axes", "angle", "text", "region",
  "cuboid", "prism", "pyramid", "cylinder", "cone", "sphere", "hemisphere", "pipe"]
// 3D solids positioned by "at" (screen point of their local origin).
export const SOLID_ELEMENT_TYPES = new Set(["cuboid", "prism", "pyramid", "cylinder", "cone"])
export const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
export const POINT_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_'′-]{0,31}$/
const MAX_ELEMENTS = 600
const MAX_PATCH_OPERATIONS = 200
const HISTORY_LIMIT = 200
const PROTECTED_KEYS = new Set(["id", "type"])
// The AI may not lock/unlock or hide/show objects; those are the teacher's decisions.
const AI_PROTECTED_KEYS = new Set(["id", "type", "locked", "hidden"])
// Attached objects: drawn from other objects, so they follow them instead of moving on their own.
const ATTACHED_TYPES = new Set(["function", "region", "angle"])

const round = (n, places = 2) => Math.round(n * 10 ** places) / 10 ** places
const isNum = (v) => typeof v === "number" && Number.isFinite(v)
export const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))

// ------------------------------------------------------------------ ids & normalisation

export function newId(scene, type = "obj", taken = null) {
  const used = taken || new Set((scene.elements || []).map((el) => el?.id))
  const prefix = String(type).replace(/[^A-Za-z0-9]/g, "") || "obj"
  for (let n = 1; ; n++) {
    const id = `${prefix}_${n}`
    if (!used.has(id)) {
      used.add(id)
      return id
    }
  }
}

/** Returns a clean version-2 scene: every element has a stable, unique, valid id. Never drops objects. */
export function normalizeScene(raw) {
  const source = raw && typeof raw === "object" ? clone(raw) : {}
  const elements = (Array.isArray(source.elements) ? source.elements : []).filter((el) => el && typeof el === "object")
  const used = new Set()
  for (const el of elements) {
    if (typeof el.id === "string" && ID_PATTERN.test(el.id) && !used.has(el.id)) used.add(el.id)
    else el.id = undefined
  }
  for (const el of elements) if (!el.id) el.id = newId(null, el.type, used)
  return {
    ...source,
    version: SCENE_VERSION,
    revision: Number.isInteger(source.revision) && source.revision >= 0 ? source.revision : 0,
    width: isNum(source.width) ? source.width : 1000,
    height: isNum(source.height) ? source.height : 700,
    points: source.points && typeof source.points === "object" && !Array.isArray(source.points) ? source.points : {},
    constructions: Array.isArray(source.constructions) ? source.constructions.filter((c) => c && typeof c === "object") : [],
    elements,
  }
}

export const findElement = (scene, id) => (scene.elements || []).find((el) => el.id === id) || null
export const displayName = (el, index = 0) => el?.name || (el?.type === "text" && el?.text ? `Label “${String(el.text).slice(0, 18)}”` : `${(el?.type || "object").replace(/^\w/, (c) => c.toUpperCase())} ${index + 1}`)

// ------------------------------------------------------------------ references

/** The point references of an element that move with it, as [path, ref] pairs. */
export function elementRefs(el) {
  const refs = []
  const add = (path, ref) => { if (ref !== undefined && ref !== null) refs.push([path, ref]) }
  switch (el?.type) {
    case "line": add(["from"], el.from); add(["to"], el.to); break
    case "circle": add(["center"], el.center); if (el.through !== undefined) add(["through"], el.through); break
    case "ellipse": add(["center"], el.center); break
    case "arc": if (!el.circle) add(["center"], el.center); break
    case "text": add(["at"], el.at); break
    case "axes": add(["origin"], el.origin); break
    case "polyline": case "polygon": case "curve": case "pipe":
      (Array.isArray(el.points) ? el.points : []).forEach((ref, i) => add(["points", i], ref)); break
    case "cuboid": case "prism": case "pyramid": case "cylinder": case "cone": add(["at"], el.at); break
    case "sphere": case "hemisphere": add(["center"], el.center); break
    case "angle": add(["vertex"], el.vertex); add(["from"], el.from); add(["to"], el.to); break
    default: break
  }
  return refs
}

/** "inline" (own coordinates) | "point" (shared, draggable) | "derived" (computed) | "graph" | "missing" */
export function refKind(scene, ref) {
  if (Array.isArray(ref)) return "inline"
  if (ref && typeof ref === "object" && typeof ref.axes === "string") return "graph"
  if (typeof ref === "string") {
    if (scene.points && scene.points[ref] !== undefined) return Array.isArray(scene.points[ref]) ? "point" : "derived"
    if ((scene.constructions || []).some((c) => c.name === ref)) return "derived"
  }
  return "missing"
}

const getPath = (obj, path) => path.reduce((value, key) => (value == null ? undefined : value[key]), obj)
function setPath(obj, path, value) {
  let target = obj
  for (let i = 0; i < path.length - 1; i++) target = target[path[i]]
  target[path[path.length - 1]] = value
}

/** Axes geometry by id from a render layout (for graph-unit refs). */
const axesGeom = (layout, id) => layout?.[id]?.geom?.ux ? layout[id].geom : null

/** Moves one reference by (dx, dy). Mutates `scene` (a working copy). Returns false when it can't. */
function shiftRef(scene, el, path, dx, dy, layout, movedPoints) {
  const ref = getPath(el, path)
  const kind = refKind(scene, ref)
  if (kind === "inline") {
    setPath(el, path, [round(ref[0] + dx), round(ref[1] + dy)])
    return true
  }
  if (kind === "point") {
    if (!movedPoints.has(ref)) {
      const p = scene.points[ref]
      scene.points[ref] = [round(p[0] + dx), round(p[1] + dy)]
      movedPoints.add(ref)
    }
    return true
  }
  if (kind === "graph") {
    const a = axesGeom(layout, ref.axes)
    const at = Array.isArray(ref.at) ? ref.at : [ref.x, ref.y]
    if (!a || !isNum(Number(at[0])) || !isNum(Number(at[1]))) return false
    setPath(el, path, { axes: ref.axes, at: [round(Number(at[0]) + dx / a.ux, 3), round(Number(at[1]) - dy / a.uy, 3)] })
    return true
  }
  return false
}

/** Puts one reference at an absolute position. Mutates `scene`. Returns false for derived points. */
export function placeRef(scene, el, path, pos, layout) {
  const ref = getPath(el, path)
  const kind = refKind(scene, ref)
  if (kind === "inline" || kind === "missing") { setPath(el, path, [round(pos[0]), round(pos[1])]); return true }
  if (kind === "point") { scene.points[ref] = [round(pos[0]), round(pos[1])]; return true }
  if (kind === "graph") {
    const a = axesGeom(layout, ref.axes)
    if (!a) return false
    setPath(el, path, { axes: ref.axes, at: [round((pos[0] - a.origin[0]) / a.ux, 3), round((a.origin[1] - pos[1]) / a.uy, 3)] })
    return true
  }
  return false
}

/** Can this element be dragged as a whole? (attached/locked objects follow other objects instead) */
export function isMovable(scene, el) {
  if (!el || el.locked) return false
  if (ATTACHED_TYPES.has(el.type)) return false
  if (el.type === "arc" && el.circle) return false
  if (el.type === "rect" || el.type === "path") return true
  const refs = elementRefs(el)
  return refs.length > 0 && refs.some(([, ref]) => refKind(scene, ref) !== "derived")
}

// ------------------------------------------------------------------ manual edit operations
// All return a NEW scene; the input is never mutated.

export function moveElements(scene, ids, dx, dy, layout) {
  const next = clone(scene)
  const moved = new Set()
  for (const id of ids) {
    const el = findElement(next, id)
    if (!isMovable(next, el)) continue
    if (el.type === "rect") { el.x = round((Number(el.x) || 0) + dx); el.y = round((Number(el.y) || 0) + dy); continue }
    if (el.type === "path") {
      const o = Array.isArray(el.offset) ? el.offset : [0, 0]
      el.offset = [round((Number(o[0]) || 0) + dx), round((Number(o[1]) || 0) + dy)]
      continue
    }
    for (const [path] of elementRefs(el)) {
      if (el.type === "angle") continue
      shiftRef(next, el, path, dx, dy, layout, moved)
    }
  }
  return next
}

/** Rotates by `degrees` (counter-clockwise on screen) about `center`. */
export function rotateElements(scene, ids, degrees, center, layout) {
  const next = clone(scene)
  const moved = new Set()
  const t = (degrees * Math.PI) / 180
  const turn = ([x, y]) => {
    const dx = x - center[0], dy = y - center[1]
    return [center[0] + dx * Math.cos(t) + dy * Math.sin(t), center[1] - dx * Math.sin(t) + dy * Math.cos(t)]
  }
  for (const id of ids) {
    const el = findElement(next, id)
    if (!el || el.locked) continue
    if (TRANSFORM_ROTATABLE.has(el.type) || el.type === "ellipse") {
      el.rotate = round((((Number(el.rotate) || 0) + degrees) % 360 + 360) % 360, 1)
      continue
    }
    if (!["line", "polyline", "polygon", "curve"].includes(el.type)) continue
    const geom = layout?.[id]?.geom
    for (const [path, ref] of elementRefs(el)) {
      const kind = refKind(next, ref)
      if (kind === "derived" || (kind === "point" && moved.has(ref))) continue
      const current = path[0] === "points" ? geom?.points?.[path[1]] : geom?.[path[0]]
      if (!current) continue
      placeRef(next, el, path, turn(current), layout)
      if (kind === "point") moved.add(ref)
    }
  }
  return next
}

export function updateElement(scene, id, changes) {
  const next = clone(scene)
  const el = findElement(next, id)
  if (!el) return next
  for (const [key, value] of Object.entries(changes || {})) {
    if (PROTECTED_KEYS.has(key)) continue
    if (value === undefined) delete el[key]
    else el[key] = clone(value)
  }
  return next
}

export function setPoint(scene, name, pos) {
  const next = clone(scene)
  if (refKind(next, name) === "derived") return next
  next.points[name] = [round(pos[0]), round(pos[1])]
  return next
}

/** Attach a reference to a shared point (e.g. a line end onto point A). */
export function attachRef(scene, id, path, pointName) {
  const next = clone(scene)
  const el = findElement(next, id)
  if (!el || refKind(next, pointName) === "missing") return next
  setPath(el, path, pointName)
  return next
}

/** Detach a reference from a shared point: it keeps its current position but moves on its own. */
export function detachRef(scene, id, path, pos) {
  const next = clone(scene)
  const el = findElement(next, id)
  if (!el || !pos) return next
  setPath(el, path, [round(pos[0]), round(pos[1])])
  return next
}

export function addElement(scene, element) {
  const next = clone(scene)
  const el = clone(element)
  if (!el.id || !ID_PATTERN.test(el.id) || findElement(next, el.id)) el.id = newId(next, el.type)
  next.elements.push(el)
  return { scene: next, id: el.id }
}

/** Elements (and constructions) that can no longer be drawn without `ids`. */
export function dependentsOf(scene, ids) {
  const gone = new Set(ids)
  const brokenPoints = new Set()
  let changed = true
  while (changed) {
    changed = false
    // A deleted solid takes its vertex-label point names with it.
    for (const el of scene.elements || []) {
      if (!gone.has(el.id) || !Array.isArray(el.vertex_labels)) continue
      for (const name of el.vertex_labels) if (typeof name === "string" && !brokenPoints.has(name)) { brokenPoints.add(name); changed = true }
    }
    for (const c of scene.constructions || []) {
      if (brokenPoints.has(c.name)) continue
      const deps = [...(Array.isArray(c.of) ? c.of : []), c.circle, c.line, c.from, c.solid].filter((v) => typeof v === "string")
      if (deps.some((d) => gone.has(d) || brokenPoints.has(d))) { brokenPoints.add(c.name); changed = true }
    }
    for (const el of scene.elements || []) {
      if (gone.has(el.id)) continue
      const elementDeps = [
        ...(el.type === "region" ? [...(el.inside || []), ...(el.outside || [])] : []),
        el.type === "function" ? el.axes : null,
        el.type === "arc" ? el.circle : null,
      ].filter(Boolean)
      const refs = elementRefs(el).map(([, ref]) => ref)
      const usesGone = elementDeps.some((d) => gone.has(d)) ||
        refs.some((ref) => (typeof ref === "string" && brokenPoints.has(ref)) || (ref && typeof ref === "object" && !Array.isArray(ref) && gone.has(ref.axes)))
      // A region survives while at least one of its "inside" shapes exists.
      const regionAlive = el.type === "region" && (el.inside || []).some((d) => !gone.has(d))
      if (usesGone && !(el.type === "region" && regionAlive)) { gone.add(el.id); changed = true }
    }
  }
  ids.forEach((id) => gone.delete(id))
  return { elements: [...gone], constructions: [...brokenPoints] }
}

export function deleteElements(scene, ids) {
  const deps = dependentsOf(scene, ids)
  const remove = new Set([...ids, ...deps.elements])
  const next = clone(scene)
  next.elements = next.elements.filter((el) => !remove.has(el.id))
  next.constructions = next.constructions.filter((c) => !deps.constructions.includes(c.name))
  for (const el of next.elements) {
    if (el.type === "region") {
      el.inside = (el.inside || []).filter((id) => !remove.has(id))
      el.outside = (el.outside || []).filter((id) => !remove.has(id))
    }
  }
  return { scene: next, removed: [...remove] }
}

/** where: "forward" | "backward" | "front" | "back" — keeps the relative order of the moved objects. */
export function reorderElements(scene, ids, where) {
  const next = clone(scene)
  const selected = new Set(ids)
  const list = next.elements
  if (where === "front" || where === "back") {
    const moving = list.filter((el) => selected.has(el.id))
    const rest = list.filter((el) => !selected.has(el.id))
    next.elements = where === "front" ? [...rest, ...moving] : [...moving, ...rest]
    return next
  }
  if (where === "forward") {
    for (let i = list.length - 2; i >= 0; i--) {
      if (selected.has(list[i].id) && !selected.has(list[i + 1].id)) [list[i], list[i + 1]] = [list[i + 1], list[i]]
    }
  } else if (where === "backward") {
    for (let i = 1; i < list.length; i++) {
      if (selected.has(list[i].id) && !selected.has(list[i - 1].id)) [list[i], list[i - 1]] = [list[i - 1], list[i]]
    }
  }
  return next
}

export function groupElements(scene, ids) {
  if (ids.length < 2) return { scene, group: null }
  const next = clone(scene)
  const taken = new Set(next.elements.map((el) => el.group).filter(Boolean))
  let n = 1
  while (taken.has(`group_${n}`)) n++
  const group = `group_${n}`
  next.elements.forEach((el) => { if (ids.includes(el.id)) el.group = group })
  return { scene: next, group }
}

export function ungroupElements(scene, ids) {
  const next = clone(scene)
  next.elements.forEach((el) => { if (ids.includes(el.id)) delete el.group })
  return next
}

/** Ids to select when clicking `id` (its whole group, unless `single`). */
export function selectionFor(scene, id, single = false) {
  const el = findElement(scene, id)
  if (!el) return []
  if (single || !el.group) return [id]
  return scene.elements.filter((other) => other.group === el.group).map((other) => other.id)
}

const DUPLICABLE = new Set(["line", "polyline", "polygon", "circle", "ellipse", "arc", "rect", "curve", "path", "text",
  "cuboid", "prism", "pyramid", "cylinder", "cone", "sphere", "hemisphere", "pipe"])

/** Copies elements as independent objects (shared points become own coordinates), offset by `offset`. */
export function duplicateElements(scene, ids, layout, offset = [20, 20]) {
  const next = clone(scene)
  const created = []
  const groupMap = new Map()
  const taken = new Set(next.elements.map((el) => el.id))
  for (const id of ids) {
    const source = findElement(scene, id)
    if (!source || !DUPLICABLE.has(source.type) || (source.type === "arc" && source.circle)) continue
    const el = clone(source)
    el.id = newId(next, el.type, taken)
    delete el.locked
    delete el.vertex_labels // point names must stay unique
    if (el.name) el.name = `${el.name} copy`
    if (el.group) {
      if (!groupMap.has(el.group)) groupMap.set(el.group, `${el.group}_copy${created.length + 1}`)
      el.group = groupMap.get(el.group)
    }
    const geom = layout?.[id]?.geom || {}
    for (const [path, ref] of elementRefs(el)) {
      if (refKind(scene, ref) === "inline") continue
      const pos = path[0] === "points" ? geom.points?.[path[1]] : geom[path[0]]
      if (pos) setPath(el, path, [round(pos[0]), round(pos[1])])
    }
    if (el.type === "circle" && el.through !== undefined && geom.r) { el.r = round(geom.r); delete el.through }
    next.elements.push(el)
    created.push(el.id)
  }
  const shifted = moveElements(next, created, offset[0], offset[1], layout)
  return { scene: shifted, created }
}

// ------------------------------------------------------------------ handles (resize / reshape)

/**
 * Handles for one selected element, in scene coordinates.
 * kind: "ref" (a point: path), "radius", "rx", "ry", "corner" (index 0..3), "arc-start", "arc-end", "angle-r"
 * `fixed: true` marks derived points (shown, not draggable).
 */
export function handlesFor(scene, el, entry) {
  if (!el || !entry || el.locked) return []
  const g = entry.geom || {}
  const handles = []
  const refHandle = (path, pos) => {
    if (!pos) return
    const ref = getPath(el, path)
    handles.push({ key: `ref:${path.join(".")}`, kind: "ref", path, x: pos[0], y: pos[1], fixed: refKind(scene, ref) === "derived", shared: refKind(scene, ref) === "point" ? ref : null })
  }
  switch (el.type) {
    case "line": refHandle(["from"], g.from); refHandle(["to"], g.to); break
    case "polyline": case "polygon": case "curve": case "pipe": (g.points || []).forEach((p, i) => refHandle(["points", i], p)); break
    case "sphere": case "hemisphere":
      refHandle(["center"], g.center)
      if (g.center && g.r) handles.push({ key: "radius", kind: "radius", x: g.center[0] + g.r, y: g.center[1] })
      break
    case "cuboid": case "prism": case "pyramid": case "cylinder": case "cone":
      refHandle(["at"], g.at)
      // Size handles slide along the solid's own (projected) axes.
      for (const d of g.dims || []) {
        handles.push({ key: `dim:${d.key}`, kind: "dim", dim: d.key, origin: d.origin, unit: d.unit, scale: d.scale, x: d.origin[0] + d.unit[0] * d.len, y: d.origin[1] + d.unit[1] * d.len })
      }
      break
    case "circle":
      refHandle(["center"], g.center)
      if (el.through !== undefined) {
        const through = (() => {
          const ref = el.through
          if (Array.isArray(ref)) return ref
          if (typeof ref === "string" && Array.isArray(scene.points?.[ref])) return scene.points[ref]
          return g.center && g.r ? [g.center[0] + g.r, g.center[1]] : null
        })()
        refHandle(["through"], through)
      } else if (g.center && g.r) handles.push({ key: "radius", kind: "radius", x: g.center[0] + g.r, y: g.center[1] })
      break
    case "ellipse": {
      refHandle(["center"], g.center)
      if (g.center) {
        const t = ((Number(el.rotate) || 0) * Math.PI) / 180
        handles.push({ key: "rx", kind: "rx", x: g.center[0] + g.rx * Math.cos(t), y: g.center[1] - g.rx * Math.sin(t) })
        handles.push({ key: "ry", kind: "ry", x: g.center[0] - g.ry * Math.sin(t), y: g.center[1] - g.ry * Math.cos(t) })
      }
      break
    }
    case "arc":
      if (!el.circle) refHandle(["center"], g.center)
      if (g.center && g.r) {
        const at = (deg) => [g.center[0] + g.r * Math.cos((deg * Math.PI) / 180), g.center[1] - g.r * Math.sin((deg * Math.PI) / 180)]
        const [sx, sy] = at(g.start), [ex, ey] = at(g.end)
        handles.push({ key: "arc-start", kind: "arc-start", x: sx, y: sy })
        handles.push({ key: "arc-end", kind: "arc-end", x: ex, y: ey })
      }
      break
    case "rect":
      if (!Number(el.rotate) && isNum(g.x)) {
        const x0 = Math.min(g.x, g.x + g.w), x1 = Math.max(g.x, g.x + g.w), y0 = Math.min(g.y, g.y + g.h), y1 = Math.max(g.y, g.y + g.h)
        ;[[x0, y0], [x1, y0], [x1, y1], [x0, y1]].forEach(([x, y], i) => handles.push({ key: `corner:${i}`, kind: "corner", index: i, x, y }))
      }
      break
    case "axes": refHandle(["origin"], g.origin); break
    case "text": refHandle(["at"], g.at); break
    case "angle":
      if (g.vertex) {
        const r = Number(el.r) || 18
        handles.push({ key: "angle-r", kind: "angle-r", x: g.vertex[0] + r, y: g.vertex[1] })
      }
      break
    default: break
  }
  return handles
}

/** Applies a handle drag (absolute scene position) to the snapshot taken when the drag started. */
export function applyHandle(snapshot, id, handle, pos, layout) {
  const next = clone(snapshot)
  const el = findElement(next, id)
  if (!el || el.locked) return next
  const g = layout?.[id]?.geom || {}
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1])
  switch (handle.kind) {
    case "ref": placeRef(next, el, handle.path, pos, layout); break
    case "radius": if (g.center) el.r = Math.max(1, round(dist(g.center, pos))); break
    case "rx": case "ry": {
      if (!g.center) break
      const t = ((Number(el.rotate) || 0) * Math.PI) / 180
      const dx = pos[0] - g.center[0], dy = pos[1] - g.center[1]
      const along = handle.kind === "rx" ? dx * Math.cos(t) - dy * Math.sin(t) : -dx * Math.sin(t) - dy * Math.cos(t)
      el[handle.kind] = Math.max(1, round(Math.abs(along)))
      break
    }
    case "corner": {
      const x0 = Math.min(g.x, g.x + g.w), x1 = Math.max(g.x, g.x + g.w), y0 = Math.min(g.y, g.y + g.h), y1 = Math.max(g.y, g.y + g.h)
      const opposite = [[x1, y1], [x0, y1], [x0, y0], [x1, y0]][handle.index]
      el.x = round(Math.min(opposite[0], pos[0])); el.y = round(Math.min(opposite[1], pos[1]))
      el.w = Math.max(1, round(Math.abs(pos[0] - opposite[0]))); el.h = Math.max(1, round(Math.abs(pos[1] - opposite[1])))
      break
    }
    case "arc-start": case "arc-end": {
      if (!g.center) break
      const angle = round((Math.atan2(-(pos[1] - g.center[1]), pos[0] - g.center[0]) * 180) / Math.PI, 1)
      el[handle.kind === "arc-start" ? "start" : "end"] = angle
      break
    }
    case "angle-r": if (g.vertex) el.r = Math.max(4, Math.min(200, round(dist(g.vertex, pos)))); break
    case "dim": {
      const u = handle.unit, uu = u[0] * u[0] + u[1] * u[1]
      if (!(uu > 1e-9)) break
      const t = ((pos[0] - handle.origin[0]) * u[0] + (pos[1] - handle.origin[1]) * u[1]) / uu
      el[handle.dim] = Math.max(1, Math.min(5000, round(t * (handle.scale || 1))))
      break
    }
    default: break
  }
  return next
}

// ------------------------------------------------------------------ AI patches

/**
 * Validates an AI patch against the CURRENT scene. Never trusts the model:
 * stale revision, unknown ids, duplicate ids, protected keys, unsupported types and bad names are
 * reported; ops that are unsafe are dropped (and listed) rather than guessed.
 * @returns {{ok: boolean, stale: boolean, errors: string[], notes: string[], operations: object[]}}
 */
export function validatePatch(scene, patch) {
  const errors = [], notes = [], operations = []
  if (!patch || typeof patch !== "object" || !Array.isArray(patch.operations)) {
    return { ok: false, stale: false, errors: ["The AI response was not a list of changes."], notes, operations }
  }
  const stale = Number(patch.base_revision) !== Number(scene.revision)
  if (stale) errors.push("The diagram changed after this suggestion was requested.")
  if (patch.operations.length > MAX_PATCH_OPERATIONS) errors.push(`Too many changes (${patch.operations.length}).`)
  const ids = new Set(scene.elements.map((el) => el.id))
  const locked = new Set(scene.elements.filter((el) => el.locked).map((el) => el.id))
  const deleted = new Set()
  const constructionNames = new Set((scene.constructions || []).map((c) => c.name))
  const taken = new Set(ids)
  for (const [index, raw] of patch.operations.slice(0, MAX_PATCH_OPERATIONS).entries()) {
    const op = raw && typeof raw === "object" ? raw : {}
    const label = `Change ${index + 1}`
    switch (op.op) {
      case "update": {
        if (!ids.has(op.id) || deleted.has(op.id)) { notes.push(`${label}: skipped — no object "${String(op.id).slice(0, 40)}".`); break }
        if (locked.has(op.id)) { notes.push(`${label}: skipped — "${op.id}" is locked.`); break }
        if (!op.changes || typeof op.changes !== "object" || Array.isArray(op.changes)) { notes.push(`${label}: skipped — no changes given.`); break }
        const changes = {}
        for (const [key, value] of Object.entries(op.changes)) {
          if (AI_PROTECTED_KEYS.has(key)) { notes.push(`${label}: "${key}" can't be changed.`); continue }
          if (!/^[a-z_]{1,32}$/.test(key)) { notes.push(`${label}: unknown property "${key.slice(0, 30)}" ignored.`); continue }
          changes[key] = value
        }
        if (Object.keys(changes).length) operations.push({ op: "update", id: op.id, changes })
        break
      }
      case "create": {
        const el = op.element && typeof op.element === "object" ? clone(op.element) : null
        if (!el || !ELEMENT_TYPES.includes(el.type)) { notes.push(`${label}: skipped — unsupported object type "${String(el?.type).slice(0, 20)}".`); break }
        if (!el.id || !ID_PATTERN.test(el.id) || taken.has(el.id)) {
          const fresh = newId(null, el.type, taken)
          if (el.id) notes.push(`${label}: new object id "${String(el.id).slice(0, 40)}" was already used, so it became "${fresh}".`)
          el.id = fresh
        } else taken.add(el.id)
        delete el.locked
        operations.push({ op: "create", element: el })
        break
      }
      case "delete": {
        if (!ids.has(op.id) || deleted.has(op.id)) { notes.push(`${label}: skipped — no object "${String(op.id).slice(0, 40)}" to delete.`); break }
        if (locked.has(op.id)) { notes.push(`${label}: skipped — "${op.id}" is locked.`); break }
        deleted.add(op.id)
        operations.push({ op: "delete", id: op.id })
        break
      }
      case "set_point": {
        const at = Array.isArray(op.at) ? op.at.map(Number) : null
        if (!POINT_NAME_PATTERN.test(String(op.name || "")) || !at || at.length !== 2 || !at.every(isNum)) { notes.push(`${label}: skipped — invalid point.`); break }
        if (constructionNames.has(op.name)) { notes.push(`${label}: "${op.name}" is computed from the geometry, so it can't be moved directly.`); break }
        operations.push({ op: "set_point", name: op.name, at })
        break
      }
      case "reorder": {
        if (!ids.has(op.id) || !["front", "back", "forward", "backward"].includes(op.to)) { notes.push(`${label}: skipped — invalid reorder.`); break }
        operations.push({ op: "reorder", id: op.id, to: op.to })
        break
      }
      case "create_construction": {
        const c = op.construction && typeof op.construction === "object" ? clone(op.construction) : null
        if (!c || !POINT_NAME_PATTERN.test(String(c.name || "")) || constructionNames.has(c.name) || scene.points[c.name] !== undefined) {
          notes.push(`${label}: skipped — invalid or duplicate construction name.`); break
        }
        constructionNames.add(c.name)
        operations.push({ op: "create_construction", construction: c })
        break
      }
      case "update_construction": {
        if (!constructionNames.has(op.name) || !op.changes || typeof op.changes !== "object") { notes.push(`${label}: skipped — no construction "${String(op.name).slice(0, 30)}".`); break }
        const changes = { ...op.changes }
        delete changes.name
        operations.push({ op: "update_construction", name: op.name, changes })
        break
      }
      case "delete_construction": {
        if (!constructionNames.has(op.name)) { notes.push(`${label}: skipped — no construction "${String(op.name).slice(0, 30)}".`); break }
        operations.push({ op: "delete_construction", name: op.name })
        break
      }
      default:
        notes.push(`${label}: skipped — unknown operation "${String(op.op).slice(0, 30)}".`)
    }
  }
  return { ok: errors.length === 0, stale, errors, notes, operations }
}

/**
 * Applies a validated patch to a copy of the scene and checks the result still renders.
 * @returns {{ok, stale, errors, notes, scene?, diff?, warnings?}}
 */
export function applyPatch(scene, patch) {
  const check = validatePatch(scene, patch)
  if (!check.ok) return check
  let next = clone(scene)
  for (const op of check.operations) {
    if (op.op === "update") {
      const el = findElement(next, op.id)
      for (const [key, value] of Object.entries(op.changes)) {
        if (value === null) delete el[key]
        else el[key] = clone(value)
      }
    } else if (op.op === "create") {
      next.elements.push(op.element)
    } else if (op.op === "delete") {
      next = deleteElements(next, [op.id]).scene
    } else if (op.op === "set_point") {
      next.points[op.name] = [round(op.at[0]), round(op.at[1])]
    } else if (op.op === "reorder") {
      next = reorderElements(next, [op.id], op.to)
    } else if (op.op === "create_construction") {
      next.constructions.push(op.construction)
    } else if (op.op === "update_construction") {
      const c = next.constructions.find((item) => item.name === op.name)
      Object.assign(c, clone(op.changes))
    } else if (op.op === "delete_construction") {
      next.constructions = next.constructions.filter((c) => c.name !== op.name)
    }
  }
  if (next.elements.length > MAX_ELEMENTS) return { ...check, ok: false, errors: ["The suggestion has too many objects."] }
  let before, after
  try {
    before = renderScene(scene)
    after = renderScene(next)
  } catch (error) {
    return { ...check, ok: false, errors: [`The suggested diagram can't be drawn: ${error.message}`] }
  }
  const warnings = after.warnings.filter((w) => !before.warnings.includes(w))
  return { ...check, ok: true, scene: next, diff: diffScenes(scene, next), warnings }
}

/** Which objects/points differ between two scenes (by stable id / point name). */
export function diffScenes(a, b) {
  const aById = new Map(a.elements.map((el) => [el.id, el]))
  const bById = new Map(b.elements.map((el) => [el.id, el]))
  const created = [...bById.keys()].filter((id) => !aById.has(id))
  const deleted = [...aById.keys()].filter((id) => !bById.has(id))
  const updated = [...bById.keys()].filter((id) => aById.has(id) && JSON.stringify(aById.get(id)) !== JSON.stringify(bById.get(id)))
  const names = new Set([...Object.keys(a.points || {}), ...Object.keys(b.points || {})])
  const points = [...names].filter((n) => JSON.stringify(a.points?.[n]) !== JSON.stringify(b.points?.[n]))
  const constructions = JSON.stringify(a.constructions || []) !== JSON.stringify(b.constructions || [])
  const order = JSON.stringify(a.elements.map((el) => el.id).filter((id) => bById.has(id))) !==
    JSON.stringify(b.elements.map((el) => el.id).filter((id) => aById.has(id)))
  return { created, deleted, updated, points, constructions, order, empty: !created.length && !deleted.length && !updated.length && !points.length && !constructions && !order }
}

// ------------------------------------------------------------------ history
// One history for everything: generation, manual edits, accepted AI refinements. Each entry is a
// full scene snapshot (scenes are small), so undo restores the exact previous scene graph.
// Revisions are unique per committed state, so an AI suggestion made for one state can never be
// applied to another (even after undo/redo).

export function createHistory(scene, label = "Diagram", kind = "load") {
  const start = normalizeScene(scene)
  return { entries: [{ scene: start, label, kind }], index: 0, nextRevision: start.revision + 1 }
}

export const currentScene = (history) => history.entries[history.index].scene
export const canUndo = (history) => history.index > 0
export const canRedo = (history) => history.index < history.entries.length - 1

export function commit(history, scene, label, kind = "manual") {
  const committed = { ...normalizeScene(scene), revision: history.nextRevision }
  let entries = [...history.entries.slice(0, history.index + 1), { scene: committed, label, kind }]
  if (entries.length > HISTORY_LIMIT) entries = entries.slice(entries.length - HISTORY_LIMIT)
  return { entries, index: entries.length - 1, nextRevision: history.nextRevision + 1 }
}

/**
 * Replaces the current entry instead of adding one (continuous edits such as dragging a colour
 * picker or opacity slider become ONE undo step). Still gets a fresh revision. Redo entries are dropped.
 */
export function amend(history, scene, label) {
  const entries = history.entries.slice(0, history.index + 1)
  const last = entries[entries.length - 1]
  entries[entries.length - 1] = { ...last, label: label || last.label, scene: { ...normalizeScene(scene), revision: history.nextRevision } }
  return { entries, index: entries.length - 1, nextRevision: history.nextRevision + 1 }
}

export const undo = (history) => (canUndo(history) ? { ...history, index: history.index - 1 } : history)
export const redo = (history) => (canRedo(history) ? { ...history, index: history.index + 1 } : history)
