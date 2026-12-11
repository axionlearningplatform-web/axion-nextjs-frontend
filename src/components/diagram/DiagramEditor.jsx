"use client"

// Diagram editor for SVG visuals: a full-screen, lightweight vector editor over the scene graph.
// - The scene (model.js) is the only source of truth; the canvas is re-rendered from it.
// - Manual editing never calls the AI. Every finished action is ONE history entry (generation,
//   manual edits and accepted AI suggestions share the same undo/redo history, owned by the parent).
// - "Ask AI to improve" sends the current scene + its render (+ optionally the original image) and
//   gets back a patch tied to the scene revision. It is previewed with highlights and only applied
//   when the teacher accepts it; a suggestion for an older revision is never applied.

import { useEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import {
  Box, Check, ChevronDown, ChevronsDown, ChevronsUp, ChevronUp, Circle, Copy, Egg, Eye, EyeOff, Grid3x3, Group, Hand,
  Cone, Cylinder, Globe, Loader2, Lock, LockOpen, Magnet, Maximize, Minus, MousePointer2, MoveRight, Redo2, RotateCcw, Sparkles, Square,
  Spline, Trash2, Triangle, Type, Undo2, Ungroup, X, ZoomIn, ZoomOut,
} from "lucide-react"

import * as M from "@/services/ai/svgScene/model"
import {
  alignDelta, fitView, GRID, idsInRect, sameScene, screenAngle, shapeFor, snapPosition, unionBox, unitsPerPixel, zoomView,
} from "@/services/ai/svgScene/editorGeometry"
import { requestImprove } from "@/services/ai/svgScene/client"
import { rasteriseScene, renderScene, TRANSFORM_ROTATABLE } from "@/services/ai/svgScene/renderer"
import { cn } from "@/lib/utils"

const TOOLS = [
  { id: "select", label: "Select", key: "V", Icon: MousePointer2 },
  { id: "pan", label: "Pan", key: "H", Icon: Hand },
  { id: "text", label: "Text", key: "T", Icon: Type },
  { id: "line", label: "Line", key: "L", Icon: Minus },
  { id: "arrow", label: "Arrow", key: "A", Icon: MoveRight },
  { id: "circle", label: "Circle", key: "C", Icon: Circle },
  { id: "ellipse", label: "Ellipse", key: "E", Icon: Egg },
  { id: "rect", label: "Rectangle", key: "R", Icon: Square },
  { id: "triangle", label: "Triangle", key: "P", Icon: Triangle },
  { id: "cuboid", label: "Box (3D)", key: "B", Icon: Box, divider: true },
  { id: "cylinder", label: "Cylinder (3D)", key: "Y", Icon: Cylinder },
  { id: "cone", label: "Cone (3D)", key: "N", Icon: Cone },
  { id: "sphere", label: "Sphere (3D)", key: "O", Icon: Globe },
  { id: "pipe", label: "Pipe", key: "I", Icon: Spline },
]
const SOLIDS = new Set(["cuboid", "prism", "pyramid", "cylinder", "cone"])
const ROUND_3D = new Set(["sphere", "hemisphere"])
const TOOL_BY_KEY = Object.fromEntries(TOOLS.map((tool) => [tool.key.toLowerCase(), tool.id]))
const TOKEN_SWATCHES = [
  { value: "line", label: "Line colour (theme)" },
  { value: "text", label: "Text colour (theme)" },
  { value: "accent", label: "Accent (theme)" },
  { value: "muted", label: "Muted (theme)" },
  { value: "fill", label: "Soft fill (theme)" },
]
const HEX_SWATCHES = ["#d64545", "#2f6fd6", "#2e9e5b", "#e0a030", "#8a55c8", "#111111", "#ffffff"]
const ARROW_TYPES = new Set(["line", "polyline", "curve", "arc"])
const ROTATABLE = new Set([...TRANSFORM_ROTATABLE, "ellipse", "line", "polyline", "polygon", "curve"])
const LABELLED = new Set(["line", "polyline", "polygon", "circle"])
const HANDLE_PX = 6

const isTyping = (target) =>
  target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
const swatchColour = (value) => (value?.startsWith("#") ? value : `var(--diagram-${value})`)

function safeRender(scene, options) {
  try {
    return renderScene(scene, options)
  } catch (error) {
    return { inner: "", viewBox: [0, 0, scene?.width || 1000, scene?.height || 700], layout: {}, warnings: [error.message], failed: true }
  }
}

// ------------------------------------------------------------------ small inputs
// Text/number fields keep a local draft and commit once (blur / Enter), so typing is one undo step.
// Parents pass a `key` that includes the scene revision, so undo/redo resets the draft.

function TextField({ label, value, onCommit, multiline = false, autoFocus = false, placeholder }) {
  const [draft, setDraft] = useState(value ?? "")
  const commit = () => { if (draft !== (value ?? "")) onCommit(draft) }
  const Input = multiline ? "textarea" : "input"
  return (
    <label className="grid gap-1 text-[11px] text-[#8c8178]">
      {label}
      <Input
        value={draft}
        autoFocus={autoFocus}
        placeholder={placeholder}
        rows={multiline ? 2 : undefined}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (!multiline || event.metaKey || event.ctrlKey)) { event.preventDefault(); event.currentTarget.blur() }
          if (event.key === "Escape") { setDraft(value ?? ""); event.currentTarget.blur() }
        }}
        className="rounded-lg border border-[#3b2a22]/70 bg-black/20 px-2 py-1.5 text-[13px] text-[#e5e2e1] outline-none focus:border-[#c8864a]/60"
      />
    </label>
  )
}

function NumberField({ label, value, onCommit, min = -100000, max = 100000, step = 1 }) {
  const [draft, setDraft] = useState(value === undefined || value === null ? "" : String(value))
  const commit = () => {
    const n = Number(draft)
    if (draft.trim() === "" || !Number.isFinite(n)) { setDraft(value === undefined ? "" : String(value)); return }
    const clamped = Math.min(max, Math.max(min, n))
    if (clamped !== Number(value)) onCommit(clamped)
    setDraft(String(clamped))
  }
  return (
    <label className="grid gap-1 text-[11px] text-[#8c8178]">
      {label}
      <input
        type="number"
        inputMode="decimal"
        step={step}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur() }}
        className="w-full rounded-lg border border-[#3b2a22]/70 bg-black/20 px-2 py-1.5 text-[13px] text-[#e5e2e1] outline-none focus:border-[#c8864a]/60"
      />
    </label>
  )
}

function Choice({ label, value, options, onChange }) {
  return (
    <label className="grid gap-1 text-[11px] text-[#8c8178]">
      {label}
      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="rounded-lg border border-[#3b2a22]/70 bg-[#1a1410] px-2 py-1.5 text-[13px] text-[#e5e2e1] outline-none focus:border-[#c8864a]/60"
      >
        {options.map(([optionValue, optionLabel]) => <option key={optionValue} value={optionValue}>{optionLabel}</option>)}
      </select>
    </label>
  )
}

function ColourPicker({ label, value, onChange, allowNone = false }) {
  const current = value ?? ""
  const swatch = (option, title) => (
    <button
      key={option}
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={current === option}
      onClick={() => onChange(option)}
      className={cn("size-6 rounded-full border", current === option ? "border-[#f0c99e] ring-2 ring-[#c8864a]/60" : "border-white/20")}
      style={{ background: swatchColour(option) }}
    />
  )
  return (
    <div className="grid gap-1 text-[11px] text-[#8c8178]">
      {label}
      <div className="flex flex-wrap items-center gap-1.5">
        {allowNone && (
          <button
            type="button"
            title="None"
            aria-label="None"
            aria-pressed={current === "none"}
            onClick={() => onChange("none")}
            className={cn("flex size-6 items-center justify-center rounded-full border text-[#8c8178]", current === "none" ? "border-[#f0c99e] ring-2 ring-[#c8864a]/60" : "border-white/20")}
          >
            <X className="size-3" />
          </button>
        )}
        {TOKEN_SWATCHES.map((option) => swatch(option.value, option.label))}
        {HEX_SWATCHES.map((hex) => swatch(hex, hex))}
        <input
          type="color"
          aria-label={`Custom ${label.toLowerCase()}`}
          value={/^#[0-9a-f]{6}$/i.test(current) ? current : "#888888"}
          onChange={(event) => onChange(event.target.value)}
          className="h-6 w-8 cursor-pointer rounded border border-white/20 bg-transparent"
        />
      </div>
    </div>
  )
}

const iconButton = "inline-flex size-9 items-center justify-center rounded-lg text-[#c4b5a8] hover:bg-white/5 hover:text-[#f0c99e] disabled:pointer-events-none disabled:opacity-35"
const textButton = "inline-flex h-9 items-center gap-1.5 rounded-lg px-2.5 text-[12px] text-[#c4b5a8] hover:bg-white/5 hover:text-[#f0c99e] disabled:pointer-events-none disabled:opacity-35"

// ------------------------------------------------------------------ editor

/**
 * @param {{history: object, onHistory: (next: object, options?: {merge?: boolean}) => void, onDone: Function,
 *          onDiscard: Function, subjectId: number, sourceImage?: string|null, originalScene?: object|null}} props
 */
export function DiagramEditor({ history, onHistory, onDone, onDiscard, subjectId, sourceImage = null, originalScene = null }) {
  const scene = M.currentScene(history)
  const [tool, setTool] = useState("select")
  const [selection, setSelection] = useState([])
  const [live, setLive] = useState(null) // scene while a drag is in progress (committed on release)
  const [overlay, setOverlay] = useState(null) // {guides, marquee, snapPoint}
  const [view, setView] = useState(() => fitView(safeRender(scene).viewBox))
  const [box, setBox] = useState({ w: 900, h: 600 })
  const [grid, setGrid] = useState(true)
  const [snap, setSnap] = useState(true)
  const [focusText, setFocusText] = useState(null)
  const [renaming, setRenaming] = useState(null)
  const [ai, setAi] = useState({ instruction: "", includeImage: Boolean(sourceImage), busy: false, step: "", error: "", notice: "", proposal: null, showBefore: false, stale: false, usage: null })

  const svgRef = useRef(null)
  const canvasRef = useRef(null)
  const drag = useRef(null)
  const pointers = useRef(new Map())
  const spaceHeld = useRef(false)
  const abortRef = useRef(null)
  const mergeRef = useRef({ key: null, at: 0, revision: -1 })
  const latest = useRef({ history, onHistory })
  const handlers = useRef({})

  const previewing = Boolean(ai.proposal) && !ai.showBefore
  const shown = previewing ? ai.proposal.scene : live || scene
  const render = useMemo(() => safeRender(shown, { annotate: true }), [shown])
  const layout = render.layout
  const selected = selection.filter((id) => M.findElement(shown, id))
  const single = selected.length === 1 ? M.findElement(shown, selected[0]) : null
  const scale = unitsPerPixel(view, box)
  const visibleIds = shown.elements.filter((el) => !el.hidden).map((el) => el.id)

  // ------------------------------------------------------------ history
  // `merge` turns continuous edits (sliders, colour picker) into one undo step.
  function push(next, label, { kind = "manual", merge = null } = {}) {
    if (sameScene(next, scene)) return
    const now = Date.now()
    const last = mergeRef.current
    if (merge && last.key === merge && now - last.at < 1500 && last.revision === scene.revision) {
      const amended = M.amend(history, next, label)
      mergeRef.current = { key: merge, at: now, revision: M.currentScene(amended).revision }
      onHistory(amended)
      return
    }
    const committed = M.commit(history, next, label, kind)
    mergeRef.current = { key: merge, at: now, revision: M.currentScene(committed).revision }
    onHistory(committed)
  }
  const undo = () => { if (M.canUndo(history)) { setLive(null); onHistory(M.undo(history)) } }
  const redo = () => { if (M.canRedo(history)) { setLive(null); onHistory(M.redo(history)) } }
  const editable = (ids) => ids.filter((id) => !M.findElement(scene, id)?.locked)

  function updateSelected(changes, label, merge = null) {
    let next = scene
    for (const id of editable(selected)) next = M.updateElement(next, id, changes)
    push(next, label, { merge })
  }
  function removeSelected() {
    const ids = editable(selected)
    if (!ids.length) return
    const { scene: next, removed } = M.deleteElements(scene, ids)
    const extra = removed.length - ids.length
    push(next, extra > 0 ? `Delete ${ids.length} (+${extra} attached)` : `Delete ${ids.length === 1 ? M.displayName(M.findElement(scene, ids[0])) : `${ids.length} objects`}`)
    setSelection([])
  }
  function duplicateSelected() {
    const { scene: next, created } = M.duplicateElements(scene, selected, layout)
    if (!created.length) return
    push(next, "Duplicate")
    setSelection(created)
  }
  function reorder(where) {
    if (!selected.length) return
    push(M.reorderElements(scene, selected, where), { front: "Bring to front", back: "Send to back", forward: "Bring forward", backward: "Send backward" }[where])
  }
  function group() {
    const { scene: next, group: name } = M.groupElements(scene, selected)
    if (name) push(next, "Group")
  }
  function ungroup() {
    if (selected.some((id) => M.findElement(scene, id)?.group)) push(M.ungroupElements(scene, selected), "Ungroup")
  }
  function nudge(dx, dy) {
    const ids = selected.filter((id) => M.isMovable(scene, M.findElement(scene, id)))
    if (ids.length) push(M.moveElements(scene, ids, dx, dy, layout), "Nudge", { merge: `nudge:${ids.join(",")}` })
  }
  function restoreOriginal() {
    if (!originalScene) return
    if (!window.confirm("Replace the current diagram with the version first generated from the image? You can undo this.")) return
    push(M.normalizeScene(originalScene), "Restore original", { kind: "restore" })
    setSelection([])
  }

  // ------------------------------------------------------------ view
  const zoomBy = (factor, at) => setView((current) => zoomView(current, factor, at))
  const fit = () => setView(fitView(render.viewBox))

  // ------------------------------------------------------------ pointer interaction
  function toScene(event) {
    const ctm = svgRef.current?.getScreenCTM()
    if (!ctm) return [0, 0]
    const p = new DOMPoint(event.clientX, event.clientY).matrixTransform(ctm.inverse())
    return [p.x, p.y]
  }
  // Free positioning by default (fine, sub-unit moves). Snapping only "catches" when close:
  // named points within a few pixels; the grid only while Shift is held; Option/Alt turns all snapping off.
  const snapFree = (pos, event, exclude = null) =>
    snap && !event?.altKey
      ? snapPosition(pos, { points: scene.points, threshold: 7 * scale, grid: Boolean(event?.shiftKey), exclude })
      : { pos, point: null }

  function onPointerDown(event) {
    if (previewing || event.button === 2) return
    event.currentTarget.setPointerCapture?.(event.pointerId)
    pointers.current.set(event.pointerId, [event.clientX, event.clientY])
    if (pointers.current.size === 2) {
      // Two fingers: pinch-zoom / pan (iPad). Drops whatever the first finger started.
      setLive(null)
      setOverlay(null)
      const [a, b] = [...pointers.current.values()]
      const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
      drag.current = { kind: "pinch", view, distance: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1, mid, midScene: toScene({ clientX: mid[0], clientY: mid[1] }) }
      return
    }
    if (pointers.current.size > 2) return
    const pos = toScene(event)
    const base = { start: pos, client: [event.clientX, event.clientY], snapshot: scene, layout, moved: false, result: null }
    if (event.button === 1 || tool === "pan" || spaceHeld.current) {
      drag.current = { ...base, kind: "pan", view }
      return
    }
    if (tool !== "select") {
      drag.current = { ...base, kind: "create", tool, from: snapFree(pos, event) }
      return
    }
    const target = event.target instanceof Element ? event.target : null
    const handleKey = target?.closest("[data-handle]")?.getAttribute("data-handle")
    if (handleKey && single) {
      const handle = M.handlesFor(scene, M.findElement(scene, single.id), layout[single.id]).find((h) => h.key === handleKey)
      if (handle && !handle.fixed) {
        drag.current = { ...base, kind: "handle", id: single.id, handle }
        return
      }
    }
    if (target?.closest("[data-rotate]")) {
      const b = unionBox(selected, layout)
      if (b) {
        const center = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]
        drag.current = { ...base, kind: "rotate", ids: editable(selected), center, angle: screenAngle(center, pos) }
        return
      }
    }
    const id = target?.closest("[data-el]")?.getAttribute("data-el")
    if (id && M.findElement(scene, id)) {
      const picked = M.selectionFor(scene, id, event.altKey)
      let next
      if (event.shiftKey || event.metaKey || event.ctrlKey) {
        next = picked.every((p) => selected.includes(p)) ? selected.filter((s) => !picked.includes(s)) : [...new Set([...selected, ...picked])]
      } else {
        next = selected.includes(id) ? selected : picked
      }
      setSelection(next)
      const movable = next.filter((s) => M.isMovable(scene, M.findElement(scene, s)))
      if (movable.length) drag.current = { ...base, kind: "move", ids: movable, box: unionBox(movable, layout) }
      return
    }
    if (!event.shiftKey) setSelection([])
    drag.current = { ...base, kind: "marquee", additive: event.shiftKey ? selected : [] }
  }

  function onPointerMove(event) {
    if (pointers.current.has(event.pointerId)) pointers.current.set(event.pointerId, [event.clientX, event.clientY])
    const d = drag.current
    if (!d) return
    if (d.kind === "pinch") {
      if (pointers.current.size < 2) return
      const [a, b] = [...pointers.current.values()]
      const factor = d.distance / (Math.hypot(a[0] - b[0], a[1] - b[1]) || 1)
      const zoomed = zoomView(d.view, factor, d.midScene)
      const s = unitsPerPixel(zoomed, box)
      const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
      setView({ ...zoomed, x: zoomed.x - (mid[0] - d.mid[0]) * s, y: zoomed.y - (mid[1] - d.mid[1]) * s })
      return
    }
    if (!d.moved && Math.hypot(event.clientX - d.client[0], event.clientY - d.client[1]) < 3) return
    d.moved = true
    const pos = toScene(event)
    if (d.kind === "pan") {
      const s = unitsPerPixel(d.view, box)
      setView({ ...d.view, x: d.view.x - (event.clientX - d.client[0]) * s, y: d.view.y - (event.clientY - d.client[1]) * s })
      return
    }
    if (d.kind === "marquee") {
      setOverlay({ marquee: [d.start, pos] })
      return
    }
    let next = null
    let nextOverlay = null
    if (d.kind === "move") {
      let dx = pos[0] - d.start[0], dy = pos[1] - d.start[1]
      if (snap && d.box && !event.altKey) {
        const others = Object.entries(d.layout).filter(([id]) => !d.ids.includes(id)).map(([, entry]) => entry.bbox)
        const aligned = alignDelta(d.box, dx, dy, others, { threshold: 4 * scale, grid: event.shiftKey })
        ;({ dx, dy } = aligned)
        nextOverlay = { guides: aligned.guides }
      }
      next = M.moveElements(d.snapshot, d.ids, dx, dy, d.layout)
    } else if (d.kind === "handle") {
      if (d.handle.kind === "ref") {
        const snapped = snapFree(pos, event, d.handle.shared)
        // Dropping a free end onto a named point connects it to that point.
        next = snapped.point && !d.handle.shared
          ? M.attachRef(d.snapshot, d.id, d.handle.path, snapped.point)
          : M.applyHandle(d.snapshot, d.id, d.handle, snapped.pos, d.layout)
        nextOverlay = snapped.point ? { snapPoint: snapped.pos } : null
      } else {
        next = M.applyHandle(d.snapshot, d.id, d.handle, snap && event.shiftKey && !event.altKey && d.handle.kind === "corner" ? snapPosition(pos).pos : pos, d.layout)
      }
    } else if (d.kind === "rotate") {
      let degrees = screenAngle(d.center, pos) - d.angle
      degrees = event.shiftKey ? Math.round(degrees / 15) * 15 : Math.round(degrees)
      next = M.rotateElements(d.snapshot, d.ids, degrees, d.center, d.layout)
      nextOverlay = { label: `${degrees}°`, at: pos }
    } else if (d.kind === "create") {
      const element = shapeFor(d.tool, d.from, snapFree(pos, event))
      next = element ? M.addElement(d.snapshot, element).scene : null
    }
    d.result = next
    setLive(next)
    setOverlay(nextOverlay)
  }

  function onPointerUp(event) {
    pointers.current.delete(event.pointerId)
    const d = drag.current
    if (!d) return
    if (d.kind === "pinch") {
      if (pointers.current.size === 0) drag.current = null
      return
    }
    drag.current = null
    setOverlay(null)
    setLive(null)
    if (d.kind === "marquee") {
      if (d.moved) {
        const inside = idsInRect(layout, d.start, toScene(event), visibleIds)
        const withGroups = inside.flatMap((id) => M.selectionFor(scene, id))
        setSelection([...new Set([...d.additive, ...withGroups])])
      }
      return
    }
    if (d.kind === "create") {
      const element = shapeFor(d.tool, d.from, d.moved ? snapFree(toScene(event), event) : null)
      if (!element) return
      const { scene: next, id } = M.addElement(d.snapshot, element)
      push(next, `Add ${TOOLS.find((t) => t.id === d.tool)?.label.toLowerCase() || "object"}`)
      setSelection([id])
      setTool("select")
      if (d.tool === "text") setFocusText(id)
      return
    }
    if (d.moved && d.result) {
      const label = { move: "Move", handle: d.handle?.kind === "ref" ? "Reshape" : "Resize", rotate: "Rotate" }[d.kind] || "Edit"
      push(d.result, label)
    }
  }

  function onPointerCancel(event) {
    pointers.current.delete(event.pointerId)
    drag.current = null
    setLive(null)
    setOverlay(null)
  }

  function onDoubleClick(event) {
    // Pointer capture can retarget the double-click to the <svg>, so look up what is under the pointer.
    const hit = document.elementFromPoint(event.clientX, event.clientY)
    const id = hit?.closest("[data-el]")?.getAttribute("data-el") || null
    const el = id ? M.findElement(scene, id) : null
    if (el && (el.type === "text" || LABELLED.has(el.type))) {
      setSelection([id])
      setFocusText(id)
    }
  }

  // ------------------------------------------------------------ keyboard & wheel
  function onKeyDown(event) {
    if (event.key === " " && !isTyping(event.target)) { spaceHeld.current = true; if (!isTyping(event.target)) event.preventDefault() }
    if (isTyping(event.target)) return
    const mod = event.metaKey || event.ctrlKey
    const key = event.key.toLowerCase()
    if (key === "escape") {
      if (ai.proposal) setAi((a) => ({ ...a, proposal: null, showBefore: false }))
      else if (tool !== "select") setTool("select")
      else setSelection([])
      return
    }
    if (previewing) return // the preview is read-only: accept or reject first
    const handled = () => event.preventDefault()
    if (mod && key === "z") { handled(); if (event.shiftKey) redo(); else undo(); return }
    if (mod && key === "y") { handled(); redo(); return }
    if (mod && key === "d") { handled(); duplicateSelected(); return }
    if (mod && key === "g") { handled(); if (event.shiftKey) ungroup(); else group(); return }
    if (mod && key === "a") { handled(); setSelection(visibleIds); return }
    if (mod && (key === "=" || key === "+")) { handled(); zoomBy(0.8); return }
    if (mod && key === "-") { handled(); zoomBy(1.25); return }
    if (mod && key === "0") { handled(); fit(); return }
    if (mod) return
    if (key === "delete" || key === "backspace") { handled(); removeSelected(); return }
    if (key.startsWith("arrow")) {
      handled()
      const step = event.shiftKey ? 10 : 1
      nudge(key === "arrowleft" ? -step : key === "arrowright" ? step : 0, key === "arrowup" ? -step : key === "arrowdown" ? step : 0)
      return
    }
    if (key === "]") { handled(); reorder(event.shiftKey ? "front" : "forward"); return }
    if (key === "[") { handled(); reorder(event.shiftKey ? "back" : "backward"); return }
    if (key === "g" && event.shiftKey) { setGrid((value) => !value); return }
    if (TOOL_BY_KEY[key] && !event.altKey) { setTool(TOOL_BY_KEY[key]); return }
  }
  function onKeyUp(event) {
    if (event.key === " ") spaceHeld.current = false
  }
  function onWheel(event) {
    event.preventDefault()
    const at = toScene(event)
    if (event.ctrlKey || event.metaKey) {
      zoomBy(Math.exp(Math.max(-60, Math.min(60, event.deltaY)) * 0.01), at)
    } else {
      setView((current) => {
        const s = unitsPerPixel(current, box)
        return { ...current, x: current.x + event.deltaX * s, y: current.y + event.deltaY * s }
      })
    }
  }

  // Window/native listeners call the latest handlers through a ref (set after each render).
  useEffect(() => {
    handlers.current = { onKeyDown, onKeyUp, onWheel }
    latest.current = { history, onHistory }
  })
  useEffect(() => {
    const down = (event) => handlers.current.onKeyDown?.(event)
    const up = (event) => handlers.current.onKeyUp?.(event)
    window.addEventListener("keydown", down)
    window.addEventListener("keyup", up)
    const svg = svgRef.current
    const wheel = (event) => handlers.current.onWheel?.(event)
    svg?.addEventListener("wheel", wheel, { passive: false })
    const node = canvasRef.current
    const observer = typeof ResizeObserver === "function" && node
      ? new ResizeObserver(([entry]) => setBox({ w: entry.contentRect.width || 1, h: entry.contentRect.height || 1 }))
      : null
    if (observer) observer.observe(node)
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = "hidden"
    return () => {
      window.removeEventListener("keydown", down)
      window.removeEventListener("keyup", up)
      svg?.removeEventListener("wheel", wheel)
      observer?.disconnect()
      document.body.style.overflow = previousOverflow
      abortRef.current?.abort()
    }
  }, [])

  // ------------------------------------------------------------ AI improve (separate, explicit action)
  async function askAi() {
    const instruction = ai.instruction.trim()
    if (!instruction || ai.busy || !subjectId) return
    const base = scene
    const controller = new AbortController()
    abortRef.current = controller
    setAi((a) => ({ ...a, busy: true, error: "", notice: "", proposal: null, stale: false, step: "Rendering the current diagram…" }))
    try {
      const render = await rasteriseScene(base)
      const { patch, usage } = await requestImprove({
        subjectId, scene: base, render, image: ai.includeImage && sourceImage ? sourceImage : null, instruction,
        baseRevision: base.revision, width: base.width, height: base.height,
        onStatus: (step) => setAi((a) => ({ ...a, step })), signal: controller.signal,
      })
      if (controller.signal.aborted) return
      // Validate against the diagram as it is NOW (the teacher may have kept editing meanwhile).
      const now = M.currentScene(latest.current.history)
      const result = M.applyPatch(now, patch)
      const summary = String(patch.summary || "").slice(0, 300)
      if (result.stale) {
        setAi((a) => ({ ...a, busy: false, step: "", stale: true, usage }))
      } else if (!result.ok) {
        setAi((a) => ({ ...a, busy: false, step: "", usage, error: result.errors.join(" ") || "The suggestion could not be used." }))
      } else if (result.diff.empty) {
        setAi((a) => ({ ...a, busy: false, step: "", usage, notice: [summary || "The AI suggested no changes.", ...result.notes].join(" ") }))
      } else {
        setSelection([])
        setAi((a) => ({
          ...a, busy: false, step: "", usage, showBefore: false,
          proposal: { scene: result.scene, diff: result.diff, notes: result.notes, warnings: result.warnings, summary, baseRevision: now.revision, beforeLayout: safeRender(now).layout },
        }))
      }
    } catch (failure) {
      if (controller.signal.aborted && failure?.code !== "cancelled") return
      setAi((a) => ({ ...a, busy: false, step: "", error: failure?.code === "cancelled" ? "Cancelled." : failure?.message || "Something went wrong." }))
    } finally {
      if (abortRef.current === controller) abortRef.current = null
    }
  }
  function acceptProposal() {
    const proposal = ai.proposal
    if (!proposal) return
    if (proposal.baseRevision !== scene.revision) {
      setAi((a) => ({ ...a, proposal: null, stale: true }))
      return
    }
    push(proposal.scene, `AI: ${proposal.summary || ai.instruction.trim().slice(0, 60) || "improvement"}`, { kind: "ai" })
    setAi((a) => ({ ...a, proposal: null, showBefore: false, instruction: "", notice: proposal.notes.length ? proposal.notes.join(" ") : "" }))
  }

  // ------------------------------------------------------------ overlay geometry
  const strokeW = 1.25 * scale
  const handleR = HANDLE_PX * scale
  const singleEntry = single ? layout[single.id] : null
  const handles = !previewing && single && !live ? M.handlesFor(shown, single, singleEntry) : []
  const selectionBox = unionBox(selected, layout)
  const canRotate = !previewing && !live && selectionBox && selected.some((id) => {
    const el = M.findElement(shown, id)
    return el && !el.locked && ROTATABLE.has(el.type)
  })
  const fixedPoints = Object.entries(shown.points || {}).filter(([, p]) => Array.isArray(p))
  const diff = previewing ? ai.proposal.diff : null
  const undoLabel = M.canUndo(history) ? history.entries[history.index].label : ""
  const redoLabel = M.canRedo(history) ? history.entries[history.index + 1].label : ""
  const lockedSelection = selected.length > 0 && selected.every((id) => M.findElement(scene, id)?.locked)

  // ------------------------------------------------------------ UI
  const body = (
    <div className="fixed inset-0 z-[90] flex flex-col bg-[#120d0a] text-[#e5e2e1]" role="dialog" aria-modal="true" aria-label="Diagram editor">
      {/* Top bar */}
      <div className="flex flex-wrap items-center gap-1 border-b border-[#3b2a22]/60 px-2 py-1.5">
        <button type="button" className={iconButton} onClick={undo} disabled={previewing || !M.canUndo(history)} title={`Undo ${undoLabel} (⌘Z)`} aria-label="Undo"><Undo2 className="size-4" /></button>
        <button type="button" className={iconButton} onClick={redo} disabled={previewing || !M.canRedo(history)} title={`Redo ${redoLabel} (⇧⌘Z)`} aria-label="Redo"><Redo2 className="size-4" /></button>
        <span className="mx-1 hidden max-w-[180px] truncate text-[11px] text-[#7a6d63] sm:inline">{undoLabel ? `Last: ${undoLabel}` : "No changes yet"}</span>
        <span className="mx-1 h-6 w-px bg-[#3b2a22]" />
        <button type="button" className={iconButton} onClick={() => zoomBy(0.8)} title="Zoom in (⌘+)" aria-label="Zoom in"><ZoomIn className="size-4" /></button>
        <button type="button" className={iconButton} onClick={() => zoomBy(1.25)} title="Zoom out (⌘−)" aria-label="Zoom out"><ZoomOut className="size-4" /></button>
        <button type="button" className={iconButton} onClick={fit} title="Fit to screen (⌘0)" aria-label="Fit to screen"><Maximize className="size-4" /></button>
        <button type="button" className={cn(iconButton, grid && "bg-white/5 text-[#f0c99e]")} onClick={() => setGrid((v) => !v)} aria-pressed={grid} title="Grid (⇧G)" aria-label="Grid"><Grid3x3 className="size-4" /></button>
        <button type="button" className={cn(iconButton, snap && "bg-white/5 text-[#f0c99e]")} onClick={() => setSnap((v) => !v)} aria-pressed={snap} title="Snapping: catches named points and lines up with other objects when close. Hold Shift while dragging to snap to the grid, Option/Alt to turn snapping off for that drag." aria-label="Snapping"><Magnet className="size-4" /></button>
        {originalScene && (
          <button type="button" className={textButton} onClick={restoreOriginal} disabled={previewing} title="Go back to the version generated from the image (undoable)">
            <RotateCcw className="size-4" /> <span className="hidden md:inline">Restore original</span>
          </button>
        )}
        <div className="ml-auto flex items-center gap-1.5">
          <button type="button" onClick={onDiscard} className="inline-flex h-9 items-center rounded-full border border-[#3b2a22]/70 px-3 text-[12px] text-[#c4b5a8] hover:text-red-200">
            Discard changes
          </button>
          <button type="button" onClick={onDone} className="inline-flex h-9 items-center gap-1.5 rounded-full border border-[#c8864a]/60 bg-[#c8864a]/15 px-4 text-[12px] font-semibold text-[#f0c99e] hover:bg-[#c8864a]/25">
            <Check className="size-4" /> Done
          </button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1">
        {/* Tools */}
        <div className="flex w-12 shrink-0 flex-col items-center gap-1 overflow-y-auto border-r border-[#3b2a22]/60 py-2" role="toolbar" aria-label="Tools">
          {TOOLS.map(({ id, label, key, Icon, divider }) => [
            divider ? <span key={`${id}-divider`} className="my-1 h-px w-7 bg-[#3b2a22]" /> : null,
            <button
              key={id}
              type="button"
              onClick={() => setTool(id)}
              disabled={previewing}
              aria-pressed={tool === id}
              title={`${label} (${key})`}
              aria-label={label}
              className={cn(iconButton, tool === id && "bg-[#c8864a]/20 text-[#f0c99e]")}
            >
              <Icon className="size-4" />
            </button>,
          ])}
        </div>

        {/* Canvas */}
        <div ref={canvasRef} className="relative min-w-0 flex-1 overflow-hidden" style={{ background: "var(--diagram-bg, #0d0d0b)" }}>
          <svg
            ref={svgRef}
            viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`}
            className={cn("h-full w-full touch-none select-none", tool === "pan" ? "cursor-grab" : tool !== "select" ? "cursor-crosshair" : "cursor-default")}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerCancel}
            onDoubleClick={onDoubleClick}
            onContextMenu={(event) => event.preventDefault()}
          >
            <defs>
              <pattern id="axion-diagram-editor-grid" width={GRID} height={GRID} patternUnits="userSpaceOnUse">
                <path d={`M ${GRID} 0 L 0 0 0 ${GRID}`} fill="none" stroke="var(--diagram-muted, #8f8378)" strokeOpacity="0.18" strokeWidth={0.6 * scale} />
              </pattern>
            </defs>
            {grid && <rect x={view.x} y={view.y} width={view.w} height={view.h} fill="url(#axion-diagram-editor-grid)" pointerEvents="none" />}
            <rect x={0} y={0} width={shown.width} height={shown.height} fill="none" stroke="var(--diagram-muted, #8f8378)" strokeOpacity="0.35" strokeDasharray={`${6 * scale} ${5 * scale}`} strokeWidth={strokeW} pointerEvents="none" />
            {/* The diagram, rendered from the scene by our renderer (validated numbers, escaped text). */}
            <g dangerouslySetInnerHTML={{ __html: render.inner }} />

            {/* Named anchor points */}
            {tool === "select" && !previewing && fixedPoints.map(([name, p]) => (
              <g key={`pt-${name}`} pointerEvents="none">
                <circle cx={p[0]} cy={p[1]} r={2.5 * scale} fill="var(--diagram-accent, #e0915a)" opacity="0.7" />
              </g>
            ))}

            {/* Selection */}
            {!previewing && selected.map((id) => {
              const b = layout[id]?.bbox
              if (!b) return null
              const locked = M.findElement(shown, id)?.locked
              return (
                <rect key={`sel-${id}`} x={b[0] - 3 * scale} y={b[1] - 3 * scale} width={b[2] - b[0] + 6 * scale} height={b[3] - b[1] + 6 * scale}
                  fill="none" stroke={locked ? "#8f8378" : "#4f9cff"} strokeWidth={strokeW} strokeDasharray={`${4 * scale} ${3 * scale}`} pointerEvents="none" />
              )
            })}
            {canRotate && (
              <g data-rotate="1" className="cursor-grab">
                <line x1={(selectionBox[0] + selectionBox[2]) / 2} y1={selectionBox[1] - 3 * scale} x2={(selectionBox[0] + selectionBox[2]) / 2} y2={selectionBox[1] - 26 * scale} stroke="#4f9cff" strokeWidth={strokeW} />
                <circle cx={(selectionBox[0] + selectionBox[2]) / 2} cy={selectionBox[1] - 30 * scale} r={handleR} fill="#0d0d0b" stroke="#4f9cff" strokeWidth={1.5 * strokeW} />
                <title>Rotate (hold Shift for 15° steps)</title>
              </g>
            )}
            {handles.map((h) => (
              <g key={h.key} data-handle={h.key} className={h.fixed ? "cursor-not-allowed" : "cursor-move"}>
                {h.shared ? (
                  <rect x={h.x - handleR} y={h.y - handleR} width={2 * handleR} height={2 * handleR} fill="#f0c99e" stroke="#0d0d0b" strokeWidth={strokeW} />
                ) : (
                  <circle cx={h.x} cy={h.y} r={handleR} fill={h.fixed ? "transparent" : "#ffffff"} stroke={h.fixed ? "#8f8378" : "#4f9cff"} strokeWidth={1.5 * strokeW} />
                )}
                <title>{h.fixed ? "Computed from the geometry (can't be dragged)" : h.shared ? `Shared point ${h.shared}: everything attached moves with it` : "Drag to reshape"}</title>
              </g>
            ))}

            {/* Drag feedback */}
            {overlay?.guides?.map((g, i) => g.x !== undefined
              ? <line key={`g${i}`} x1={g.x} y1={view.y} x2={g.x} y2={view.y + view.h} stroke="#ff4fa3" strokeWidth={strokeW} pointerEvents="none" />
              : <line key={`g${i}`} x1={view.x} y1={g.y} x2={view.x + view.w} y2={g.y} stroke="#ff4fa3" strokeWidth={strokeW} pointerEvents="none" />)}
            {overlay?.snapPoint && <circle cx={overlay.snapPoint[0]} cy={overlay.snapPoint[1]} r={handleR * 1.8} fill="none" stroke="#ff4fa3" strokeWidth={1.5 * strokeW} pointerEvents="none" />}
            {overlay?.marquee && (() => {
              const [[ax, ay], [bx, by]] = overlay.marquee
              return <rect x={Math.min(ax, bx)} y={Math.min(ay, by)} width={Math.abs(bx - ax)} height={Math.abs(by - ay)} fill="#4f9cff" fillOpacity="0.08" stroke="#4f9cff" strokeWidth={strokeW} pointerEvents="none" />
            })()}
            {overlay?.label && <text x={overlay.at[0] + 12 * scale} y={overlay.at[1] - 12 * scale} fontSize={12 * scale} fill="#ff4fa3" pointerEvents="none">{overlay.label}</text>}

            {/* AI preview: what would change */}
            {diff && [
              ...diff.created.map((id) => ["c", id, layout[id]?.bbox, "#2ecc71"]),
              ...diff.updated.map((id) => ["u", id, layout[id]?.bbox, "#f5b942"]),
              ...diff.deleted.map((id) => ["d", id, ai.proposal.beforeLayout[id]?.bbox, "#ff5c5c"]),
            ].map(([kind, id, b, colour]) => b && (
              <rect key={`diff-${kind}-${id}`} x={b[0] - 5 * scale} y={b[1] - 5 * scale} width={b[2] - b[0] + 10 * scale} height={b[3] - b[1] + 10 * scale}
                fill={kind === "d" ? "#ff5c5c" : "none"} fillOpacity={kind === "d" ? 0.1 : 0} stroke={colour} strokeWidth={2 * strokeW} strokeDasharray={kind === "d" ? `${5 * scale} ${4 * scale}` : undefined} pointerEvents="none" />
            ))}
            {diff && diff.points.map((name) => {
              const p = ai.proposal.scene.points?.[name]
              return Array.isArray(p) ? <circle key={`dp-${name}`} cx={p[0]} cy={p[1]} r={handleR * 1.6} fill="none" stroke="#f5b942" strokeWidth={2 * strokeW} pointerEvents="none" /> : null
            })}
          </svg>

          {render.failed && (
            <p className="pointer-events-none absolute inset-x-0 top-6 mx-auto w-fit rounded-lg bg-black/60 px-3 py-1.5 text-[12px] text-amber-100/90">
              Nothing to draw — add a shape or undo.
            </p>
          )}
          {previewing && (
            <div className="pointer-events-none absolute inset-x-0 top-3 mx-auto w-fit rounded-full border border-[#c8864a]/50 bg-black/70 px-4 py-1.5 text-[12px] text-[#f0c99e]">
              Previewing the AI suggestion — <span className="text-[#2ecc71]">added</span> · <span className="text-[#f5b942]">changed</span> · <span className="text-[#ff5c5c]">removed</span>
            </div>
          )}
          <div className="pointer-events-none absolute bottom-2 left-2 rounded-md bg-black/50 px-2 py-1 text-[11px] text-[#8c8178]">
            {Math.round((1 / scale) * 100)}% · {selected.length ? `${selected.length} selected` : `${shown.elements.length} objects`}
            {tool !== "select" && tool !== "pan" ? " · drag on the canvas to draw, or click for a default size" : " · Shift-drag: snap to grid · Option-drag: no snapping"}
          </div>
        </div>

        {/* Side panel */}
        <aside className="flex w-[300px] shrink-0 flex-col overflow-y-auto border-l border-[#3b2a22]/60 max-md:w-[260px]">
          {/* Arrange */}
          <section className="flex flex-wrap gap-0.5 border-b border-[#3b2a22]/60 p-2" aria-label="Arrange">
            <button type="button" className={iconButton} disabled={previewing || !selected.length || lockedSelection} onClick={removeSelected} title="Delete (⌫)" aria-label="Delete"><Trash2 className="size-4" /></button>
            <button type="button" className={iconButton} disabled={previewing || !selected.length} onClick={duplicateSelected} title="Duplicate (⌘D)" aria-label="Duplicate"><Copy className="size-4" /></button>
            <button type="button" className={iconButton} disabled={previewing || selected.length < 2} onClick={group} title="Group (⌘G)" aria-label="Group"><Group className="size-4" /></button>
            <button type="button" className={iconButton} disabled={previewing || !selected.some((id) => M.findElement(scene, id)?.group)} onClick={ungroup} title="Ungroup (⇧⌘G)" aria-label="Ungroup"><Ungroup className="size-4" /></button>
            <button type="button" className={iconButton} disabled={previewing || !selected.length} onClick={() => reorder("front")} title="Bring to front (⇧])" aria-label="Bring to front"><ChevronsUp className="size-4" /></button>
            <button type="button" className={iconButton} disabled={previewing || !selected.length} onClick={() => reorder("forward")} title="Bring forward (])" aria-label="Bring forward"><ChevronUp className="size-4" /></button>
            <button type="button" className={iconButton} disabled={previewing || !selected.length} onClick={() => reorder("backward")} title="Send backward ([)" aria-label="Send backward"><ChevronDown className="size-4" /></button>
            <button type="button" className={iconButton} disabled={previewing || !selected.length} onClick={() => reorder("back")} title="Send to back (⇧[)" aria-label="Send to back"><ChevronsDown className="size-4" /></button>
          </section>

          {/* Properties */}
          {!previewing && selected.length > 0 && (
            <Properties
              key={`${selected.join(",")}:${scene.revision}`}
              scene={scene}
              ids={selected}
              layout={layout}
              focusText={focusText}
              onFocused={() => setFocusText(null)}
              update={updateSelected}
              push={push}
            />
          )}

          {/* Objects */}
          <section className="grid gap-1 border-b border-[#3b2a22]/60 p-2" aria-label="Objects">
            <h3 className="px-1 text-[11px] font-semibold uppercase tracking-wide text-[#8c8178]">Objects (top first)</h3>
            <ul className="grid max-h-[260px] gap-0.5 overflow-y-auto">
              {[...scene.elements].map((el, index) => ({ el, index })).reverse().map(({ el, index }) => (
                <li key={el.id} className={cn("flex items-center gap-1 rounded-md pr-1", selected.includes(el.id) ? "bg-[#4f9cff]/15" : "hover:bg-white/5")}>
                  {renaming === el.id ? (
                    <div className="min-w-0 flex-1 py-0.5 pl-1">
                      <TextField
                        label=""
                        value={el.name || ""}
                        autoFocus
                        placeholder={M.displayName({ ...el, name: "" }, index)}
                        onCommit={(name) => { push(M.updateElement(scene, el.id, { name: name.trim() ? name.trim().slice(0, 60) : undefined }), "Rename"); setRenaming(null) }}
                      />
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={previewing}
                      onClick={(event) => setSelection(event.shiftKey || event.metaKey ? (selected.includes(el.id) ? selected.filter((s) => s !== el.id) : [...selected, el.id]) : [el.id])}
                      onDoubleClick={() => setRenaming(el.id)}
                      title="Click to select, double-click to rename"
                      className={cn("min-w-0 flex-1 truncate px-2 py-1.5 text-left text-[12px]", el.hidden ? "text-[#6f6258] line-through" : "text-[#d6cdc5]")}
                    >
                      {M.displayName(el, index)}{el.group ? <span className="ml-1 text-[10px] text-[#7a6d63]">· {el.group.replace("_", " ")}</span> : null}
                    </button>
                  )}
                  <button type="button" disabled={previewing} className="rounded p-1 text-[#8c8178] hover:text-[#f0c99e]" aria-label={el.hidden ? `Show ${M.displayName(el, index)}` : `Hide ${M.displayName(el, index)}`} title={el.hidden ? "Show" : "Hide (hidden objects are not saved in the picture)"}
                    onClick={() => push(M.updateElement(scene, el.id, { hidden: el.hidden ? undefined : true }), el.hidden ? "Show" : "Hide")}>
                    {el.hidden ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                  </button>
                  <button type="button" disabled={previewing} className="rounded p-1 text-[#8c8178] hover:text-[#f0c99e]" aria-label={el.locked ? `Unlock ${M.displayName(el, index)}` : `Lock ${M.displayName(el, index)}`} title={el.locked ? "Unlock" : "Lock (can't be moved or changed, also by the AI)"}
                    onClick={() => push(M.updateElement(scene, el.id, { locked: el.locked ? undefined : true }), el.locked ? "Unlock" : "Lock")}>
                    {el.locked ? <Lock className="size-3.5 text-[#f0c99e]" /> : <LockOpen className="size-3.5" />}
                  </button>
                </li>
              ))}
            </ul>
          </section>

          {/* Ask AI to improve */}
          <section className="grid gap-2 p-2" aria-label="Ask AI to improve">
            <h3 className="flex items-center gap-1.5 px-1 text-[11px] font-semibold uppercase tracking-wide text-[#dba476]">
              <Sparkles className="size-3.5" /> Ask AI to improve
            </h3>
            {ai.proposal ? (
              <div className="grid gap-2 rounded-xl border border-[#c8864a]/40 bg-[#c8864a]/10 p-2 text-[12px]">
                <p className="text-[#f0c99e]">{ai.proposal.summary || "Suggested changes"}</p>
                <p className="text-[11px] text-[#c4b5a8]">
                  {ai.proposal.diff.created.length} added · {ai.proposal.diff.updated.length} changed · {ai.proposal.diff.deleted.length} removed
                  {ai.proposal.diff.points.length ? ` · ${ai.proposal.diff.points.length} points moved` : ""}
                </p>
                {[...ai.proposal.notes, ...ai.proposal.warnings].slice(0, 6).map((note, i) => <p key={i} className="text-[11px] text-amber-100/80">{note}</p>)}
                <label className="flex items-center gap-2 text-[11px] text-[#c4b5a8]">
                  <input type="checkbox" checked={ai.showBefore} onChange={(event) => setAi((a) => ({ ...a, showBefore: event.target.checked }))} className="accent-[#c8864a]" />
                  Show the diagram before the change
                </label>
                <div className="flex gap-2">
                  <button type="button" onClick={acceptProposal} className="inline-flex h-8 flex-1 items-center justify-center gap-1 rounded-full bg-[#c8864a]/30 font-semibold text-[#f0c99e] hover:bg-[#c8864a]/40"><Check className="size-3.5" /> Accept</button>
                  <button type="button" onClick={() => setAi((a) => ({ ...a, proposal: null, showBefore: false }))} className="inline-flex h-8 flex-1 items-center justify-center gap-1 rounded-full border border-[#3b2a22] text-[#c4b5a8] hover:text-red-200"><X className="size-3.5" /> Reject</button>
                </div>
              </div>
            ) : (
              <>
                <textarea
                  value={ai.instruction}
                  onChange={(event) => setAi((a) => ({ ...a, instruction: event.target.value }))}
                  onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); askAi() } }}
                  rows={3}
                  disabled={ai.busy}
                  placeholder="e.g. make the tangent dashed and label the centre O"
                  aria-label="What should the AI improve?"
                  className="resize-y rounded-xl border border-[#3b2a22]/70 bg-black/20 px-2.5 py-2 text-[13px] text-[#e5e2e1] outline-none placeholder:text-[#6f6258] focus:border-[#c8864a]/60"
                />
                {sourceImage ? (
                  <label className="flex items-center gap-2 px-1 text-[11px] text-[#c4b5a8]">
                    <input type="checkbox" checked={ai.includeImage} disabled={ai.busy} onChange={(event) => setAi((a) => ({ ...a, includeImage: event.target.checked }))} className="accent-[#c8864a]" />
                    Also send the original image
                  </label>
                ) : null}
                {ai.busy ? (
                  <div className="flex items-center gap-2 px-1 text-[12px] text-[#c99f7d]">
                    <Loader2 className="size-3.5 animate-spin" /> <span className="flex-1">{ai.step || "Working…"}</span>
                    <button type="button" onClick={() => abortRef.current?.abort()} className="text-[11px] text-red-200 hover:underline">Cancel</button>
                  </div>
                ) : (
                  <button type="button" onClick={askAi} disabled={!ai.instruction.trim() || !subjectId} className="inline-flex h-9 items-center justify-center gap-1.5 rounded-full border border-[#c8864a]/60 bg-[#c8864a]/15 text-[12px] font-semibold text-[#f0c99e] hover:bg-[#c8864a]/25 disabled:opacity-50">
                    <Sparkles className="size-4" /> Ask AI to improve
                  </button>
                )}
                <p className="px-1 text-[11px] text-[#6f6258]">Sends the diagram as it is now. You&apos;ll see a preview to accept or reject; you can keep editing meanwhile.</p>
              </>
            )}
            {ai.stale && (
              <div className="grid gap-1.5 rounded-xl border border-amber-400/30 bg-amber-400/5 p-2 text-[12px] text-amber-100/90">
                The diagram changed while the AI was working, so its suggestion wasn&apos;t applied.
                <div className="flex gap-2">
                  <button type="button" onClick={() => { setAi((a) => ({ ...a, stale: false })); askAi() }} className="text-[#f0c99e] hover:underline">Ask again</button>
                  <button type="button" onClick={() => setAi((a) => ({ ...a, stale: false }))} className="text-[#8c8178] hover:underline">Dismiss</button>
                </div>
              </div>
            )}
            {ai.error && <p role="alert" className="rounded-xl border border-red-400/25 bg-red-500/10 px-2.5 py-2 text-[12px] text-red-200">{ai.error}</p>}
            {ai.notice && <p className="rounded-xl border border-[#3b2a22] px-2.5 py-2 text-[12px] text-[#c4b5a8]">{ai.notice}</p>}
            {ai.usage && <p className="px-1 text-[10px] text-[#6f6258]">Last request: {ai.usage.calls} calls · ${Number(ai.usage.cost_usd || 0).toFixed(4)}</p>}
          </section>

          {render.warnings.length > 0 && !render.failed && (
            <section className="grid gap-1 border-t border-[#3b2a22]/60 p-2 text-[11px] text-amber-100/70">
              {render.warnings.slice(0, 5).map((w, i) => <p key={i}>{w}</p>)}
            </section>
          )}
        </aside>
      </div>
    </div>
  )
  return createPortal(body, document.body)
}

// ------------------------------------------------------------------ properties panel

function Properties({ scene, ids, layout, focusText, onFocused, update, push }) {
  const elements = ids.map((id) => M.findElement(scene, id)).filter(Boolean)
  const el = elements.length === 1 ? elements[0] : null
  const allLocked = elements.every((e) => e.locked)
  const first = elements[0]
  const types = new Set(elements.map((e) => e.type))
  const has = (...list) => [...types].some((t) => list.includes(t))
  const onlyText = types.size === 1 && types.has("text")
  const set = (key, label, merge) => (value) => update({ [key]: value }, label, merge)
  // Same rule as the renderer: single-letter labels are italic unless set otherwise.
  const italic = first.italic ?? /^[A-Za-zα-ωΑ-Ω]('|′)?$/.test(String(first.text ?? "").trim())

  if (allLocked) {
    return (
      <section className="grid gap-2 border-b border-[#3b2a22]/60 p-3 text-[12px] text-[#8c8178]">
        <p>{elements.length === 1 ? `${M.displayName(first)} is locked.` : "These objects are locked."} Unlock in the object list to change {elements.length === 1 ? "it" : "them"}.</p>
      </section>
    )
  }

  const autoFocus = Boolean(el && focusText === el.id)
  const is3d = el && (SOLIDS.has(el.type) || ROUND_3D.has(el.type) || el.type === "pipe")
  const sharedRefs = el ? M.handlesFor(scene, el, layout[el.id]).filter((h) => h.kind === "ref" && h.shared) : []

  return (
    <section className="grid gap-3 border-b border-[#3b2a22]/60 p-3" aria-label="Properties">
      <h3 className="text-[11px] font-semibold uppercase tracking-wide text-[#8c8178]">
        {el ? `${el.type}${el.name ? ` · ${el.name}` : ""}` : `${elements.length} objects`}
      </h3>

      {el?.type === "text" && (
        <TextField label="Text (use ^ and _ for super/subscript, e.g. x^2, v_0)" multiline value={el.text ?? ""} autoFocus={autoFocus}
          onCommit={(text) => { update({ text }, "Edit text"); onFocused() }} />
      )}
      {el && LABELLED.has(el.type) && (
        <TextField label="Label" value={el.label ?? ""} autoFocus={autoFocus}
          onCommit={(label) => { update({ label: label || undefined }, "Edit label"); onFocused() }} />
      )}

      {onlyText ? (
        <>
          <ColourPicker label="Colour" value={first.color ?? "text"} onChange={set("color", "Text colour", "color")} />
          <div className="grid grid-cols-2 gap-2">
            <NumberField label="Size" value={first.size ?? 16} min={6} max={72} onCommit={set("size", "Text size")} />
            <Choice label="Font" value={first.font || "serif"} options={[["serif", "Serif"], ["sans", "Sans"], ["mono", "Mono"]]} onChange={set("font", "Font")} />
            <Choice label="Align" value={first.anchor || "middle"} options={[["start", "Left"], ["middle", "Centre"], ["end", "Right"]]} onChange={set("anchor", "Text align")} />
            <div className="flex items-end gap-1">
              <button type="button" aria-pressed={Boolean(first.bold)} onClick={() => update({ bold: first.bold ? undefined : true }, "Bold")}
                className={cn("h-8 flex-1 rounded-lg border text-[13px] font-bold", first.bold ? "border-[#c8864a] bg-[#c8864a]/20 text-[#f0c99e]" : "border-[#3b2a22] text-[#c4b5a8]")}>B</button>
              <button type="button" aria-pressed={italic} onClick={() => update({ italic: !italic }, "Italic")}
                className={cn("h-8 flex-1 rounded-lg border font-serif text-[13px] italic", italic ? "border-[#c8864a] bg-[#c8864a]/20 text-[#f0c99e]" : "border-[#3b2a22] text-[#c4b5a8]")}>I</button>
            </div>
          </div>
        </>
      ) : (
        <>
          <ColourPicker label="Stroke" allowNone value={first.stroke ?? "line"} onChange={set("stroke", "Stroke colour", "stroke")} />
          {has("polygon", "circle", "ellipse", "rect", "path", "region", "polyline", "curve", ...SOLIDS, ...ROUND_3D, "pipe") && (
            <ColourPicker label="Fill" allowNone value={first.fill ?? (first.type === "region" ? "accent" : "none")} onChange={set("fill", "Fill colour", "fill")} />
          )}
          <div className="grid grid-cols-2 gap-2">
            <NumberField label="Line width" value={first.width ?? 2} min={0.25} max={12} step={0.25} onCommit={set("width", "Line width")} />
            <Choice label="Line style" value={first.dash || "solid"} options={[["solid", "Solid"], ["dashed", "Dashed"], ["dotted", "Dotted"]]} onChange={(v) => update({ dash: v === "solid" ? undefined : v }, "Line style")} />
          </div>
          {has(...ARROW_TYPES) && (
            <div className="grid grid-cols-2 gap-2">
              <Choice label="Arrows" value={first.arrow || "none"} options={[["none", "None"], ["end", "At end"], ["start", "At start"], ["both", "Both ends"]]} onChange={(v) => update({ arrow: v === "none" ? undefined : v }, "Arrows")} />
              <Choice label="Arrow head" value={first.arrow_style || "filled"} options={[["filled", "Filled"], ["open", "Open"]]} onChange={(v) => update({ arrow_style: v === "filled" ? undefined : v }, "Arrow head")} />
            </div>
          )}
        </>
      )}

      <label className="grid gap-1 text-[11px] text-[#8c8178]">
        Opacity {Math.round((first.opacity ?? (first.type === "region" ? 0.3 : 1)) * 100)}%
        <input type="range" min={0.05} max={1} step={0.05} value={first.opacity ?? (first.type === "region" ? 0.3 : 1)}
          onChange={(event) => update({ opacity: Number(event.target.value) }, "Opacity", "opacity")} className="accent-[#c8864a]" />
      </label>

      {el && is3d && <Solid3dFields el={el} update={update} />}
      {el && ["circle", "ellipse", "rect", "polygon"].includes(el.type) && (
        <Choice label="3D shading" value={typeof el.shade === "string" ? el.shade : "none"}
          options={[["none", "Flat"], ["ball", "Ball (sphere)"], ["cylinder", "Upright cylinder"], ["tube", "Lying tube"], ["linear", "Soft top light"]]}
          onChange={(v) => update({ shade: v === "none" ? undefined : v }, "Shading")} />
      )}
      {el && (
        <div className="grid grid-cols-2 gap-2">
          {el.type === "circle" && el.through === undefined && <NumberField label="Radius" value={el.r} min={1} onCommit={(r) => update({ r }, "Radius")} />}
          {el.type === "ellipse" && <><NumberField label="Width radius" value={el.rx} min={1} onCommit={(rx) => update({ rx }, "Resize")} /><NumberField label="Height radius" value={el.ry} min={1} onCommit={(ry) => update({ ry }, "Resize")} /></>}
          {el.type === "rect" && <><NumberField label="Width" value={el.w} min={1} onCommit={(w) => update({ w }, "Resize")} /><NumberField label="Height" value={el.h} min={1} onCommit={(h) => update({ h }, "Resize")} /><NumberField label="Corner radius" value={el.rx ?? 0} min={0} onCommit={(rx) => update({ rx: rx || undefined }, "Corner radius")} /></>}
          {el.type === "arc" && <><NumberField label="Start angle" value={el.start} onCommit={(start) => update({ start }, "Arc")} /><NumberField label="End angle" value={el.end} onCommit={(end) => update({ end }, "Arc")} /></>}
          {el.type === "angle" && <NumberField label="Marker size" value={el.r ?? 18} min={4} max={200} onCommit={(r) => update({ r }, "Angle size")} />}
          {(TRANSFORM_ROTATABLE.has(el.type) || el.type === "ellipse") && <NumberField label="Rotation°" value={el.rotate ?? 0} min={-360} max={360} onCommit={(rotate) => update({ rotate: rotate || undefined }, "Rotate")} />}
          {el.type === "line" && (
            <label className="col-span-2 flex items-center gap-2 text-[12px] text-[#c4b5a8]">
              <input type="checkbox" checked={Boolean(el.extend)} onChange={(event) => update({ extend: event.target.checked || undefined }, "Extend line")} className="accent-[#c8864a]" />
              Extend to the edges (infinite line)
            </label>
          )}
        </div>
      )}

      {sharedRefs.length > 0 && (
        <div className="grid gap-1 text-[11px] text-[#8c8178]">
          Connected points
          {sharedRefs.map((h) => (
            <div key={h.key} className="flex items-center justify-between gap-2 rounded-lg border border-[#3b2a22]/60 px-2 py-1 text-[12px] text-[#c4b5a8]">
              <span>{h.path.join(" ")} → point <b className="text-[#f0c99e]">{h.shared}</b></span>
              <button type="button" className="text-[11px] text-[#dba476] hover:underline" onClick={() => push(M.detachRef(scene, el.id, h.path, [h.x, h.y]), "Detach point")}>Detach</button>
            </div>
          ))}
        </div>
      )}
      {el && (
        <TextField label="Name (for the object list)" value={el.name ?? ""} placeholder={M.displayName({ ...el, name: "" })}
          onCommit={(name) => push(M.updateElement(scene, el.id, { name: name.trim() ? name.trim().slice(0, 60) : undefined }), "Rename")} />
      )}
    </section>
  )
}

// ------------------------------------------------------------------ 3D fields

const VIEW_OPTIONS = [["", "Scene default"], ["oblique", "Oblique (textbook)"], ["isometric", "Isometric"], ["dimetric", "Dimetric"], ["front", "Front"]]

function Solid3dFields({ el, update }) {
  const solid = SOLIDS.has(el.type)
  const round = el.type === "cylinder" || el.type === "cone"
  const container = el.type === "cuboid" || el.type === "cylinder" || el.type === "prism"
  const shaded = el.shade === true || el.shade === "true"
  const glass = el.material === "glass"
  const dims = {
    cuboid: [["w", "Width"], ["h", "Height"], ["d", "Depth"]],
    prism: [["d", "Length"]],
    pyramid: [["w", "Base width"], ["d", "Base depth"], ["h", "Height"]],
    cylinder: [["r", "Radius"], ["r_top", "Top radius"], ["h", "Height"]],
    cone: [["r", "Radius"], ["h", "Height"]],
    sphere: [["r", "Radius"]],
    hemisphere: [["r", "Radius"]],
    pipe: [["r", "Pipe radius"]],
  }[el.type] || []
  const check = (key, label, value, title) => (
    <label className="flex items-center gap-2 text-[12px] text-[#c4b5a8]" title={title}>
      <input type="checkbox" checked={Boolean(value)} onChange={(event) => update({ [key]: event.target.checked ? true : undefined }, label)} className="accent-[#c8864a]" />
      {label}
    </label>
  )
  return (
    <div className="grid gap-2 rounded-lg border border-[#3b2a22]/60 p-2">
      <p className="text-[11px] font-semibold uppercase tracking-wide text-[#8c8178]">3D</p>
      <div className="grid grid-cols-2 gap-2">
        {dims.map(([key, label]) => (
          <NumberField key={key} label={label} value={el[key] ?? (key === "r_top" ? el.r ?? 50 : "")} min={key === "r_top" ? 0 : 1} max={5000}
            onCommit={(value) => update({ [key]: value }, label)} />
        ))}
        {el.type === "pyramid" && <NumberField label="Base sides" value={el.sides ?? 4} min={3} max={12} onCommit={(sides) => update({ sides: Math.round(sides) }, "Sides")} />}
      </div>
      {(solid || el.type !== "pipe") && (
        <div className="grid grid-cols-2 gap-2">
          <Choice label="View" value={el.view || ""} options={VIEW_OPTIONS} onChange={(v) => update({ view: v || undefined }, "3D view")} />
          {round ? (
            <Choice label="Lies along" value={el.axis || "y"} options={[["y", "Upright"], ["x", "Left–right"], ["z", "Into the page"]]} onChange={(v) => update({ axis: v === "y" ? undefined : v }, "Axis")} />
          ) : solid ? (
            <NumberField label="Turn (°)" value={el.spin ?? 0} min={-360} max={360} onCommit={(spin) => update({ spin: spin || undefined }, "Turn")} />
          ) : null}
          {solid && !round && <NumberField label="Tilt (°)" value={el.tilt ?? 0} min={-360} max={360} onCommit={(tilt) => update({ tilt: tilt || undefined }, "Tilt")} />}
        </div>
      )}
      {el.type === "pipe" ? (
        <>
          {check("smooth", "Smooth bends", el.smooth)}
          <label className="flex items-center gap-2 text-[12px] text-[#c4b5a8]">
            <input type="checkbox" checked={el.shade !== false} onChange={(event) => update({ shade: event.target.checked ? undefined : false }, "Shading")} className="accent-[#c8864a]" />
            Shaded (round look)
          </label>
          <Choice label="Ends" value={el.ends || "open"} options={[["open", "Open"], ["closed", "Closed"], ["none", "Plain"]]} onChange={(v) => update({ ends: v === "open" ? undefined : v }, "Pipe ends")} />
        </>
      ) : (
        <>
          {check("shade", "Shaded (lit solid)", shaded)}
          <div className="grid grid-cols-2 gap-2">
            <Choice label="Hidden edges" value={el.hidden_edges || ""} options={[["", "Automatic"], ["dashed", "Dashed"], ["faint", "Faint"], ["solid", "Solid"], ["none", "Hidden"]]}
              onChange={(v) => update({ hidden_edges: v || undefined }, "Hidden edges")} />
            <Choice label="Material" value={el.material || "solid"} options={[["solid", "Solid"], ["glass", "Glass"]]} onChange={(v) => update({ material: v === "solid" ? undefined : v }, "Material")} />
          </div>
          {ROUND_3D.has(el.type) && el.type === "sphere" && check("equator", "Show equator", el.equator ?? !shaded)}
          {container && check("open_top", "Open top (container)", el.open_top)}
          {container && (glass || el.open_top) && (
            <>
              <label className="grid gap-1 text-[11px] text-[#8c8178]">
                Liquid level {Math.round((Number(el.liquid) || 0) * 100)}%
                <input type="range" min={0} max={1} step={0.05} value={Number(el.liquid) || 0}
                  onChange={(event) => update({ liquid: Number(event.target.value) || undefined }, "Liquid level", "liquid")} className="accent-[#c8864a]" />
              </label>
              {Number(el.liquid) > 0 && <ColourPicker label="Liquid colour" value={el.liquid_fill ?? "accent"} onChange={(v) => update({ liquid_fill: v }, "Liquid colour", "liquid_fill")} />}
            </>
          )}
          {solid && (
            <TextField label="Corner labels (comma separated, e.g. A, B, C, D, E, F, G, H)" value={(el.vertex_labels || []).join(", ")}
              onCommit={(text) => {
                const names = text.split(",").map((t) => t.trim()).filter(Boolean).slice(0, 60)
                update({ vertex_labels: names.length ? names : undefined }, "Corner labels")
              }} />
          )}
        </>
      )}
    </div>
  )
}
