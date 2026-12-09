"use client"

/**
 * HandwritingCanvas v4 — Incremental Ink Engine
 *
 * Builds on v3 (append-only live ink + perfect-freehand on lift) and fixes the
 * iPad issues found in testing:
 *
 *   • Coordinates are stored in PAGE units (820 x 1060), not screen pixels, so
 *     ink lands under the Pencil at any display size (iPad portrait, zoom).
 *   • Pixel eraser cuts the ink live and, on lift, really splits the strokes —
 *     sparse samples are filled in first, so a long straight line is cut too,
 *     and the stroke eraser then sees each piece separately.
 *   • Stroke eraser deletes strokes the moment it touches them, testing the
 *     whole movement between samples, so a quick swipe catches everything.
 *     One swipe = one undo step, and undo restores the original drawing order.
 *   • Hover highlight / eraser cursor are drawn without React re-renders, and
 *     only from the current data (no "ghosts" of erased strokes).
 *   • Lifting the pen never redraws the whole page (it is already on screen).
 *   • Pencil / palm handling: the Pencil never scrolls the page (that used to
 *     cancel fast strokes), palms are ignored, fingers can still scroll.
 *   • Toolbar and page list use CSS sticky: they follow you down the page and
 *     leave with the canvas. The toolbar can be collapsed.
 *
 * LAYER STACK (bottom → top):
 *   paperCanvas      — ruled paper, drawn once
 *   committedCanvas  — finished strokes
 *   inkCanvas        — live pen ink: append only, cleared on lift
 *   overlayCanvas    — pen prediction while writing / stroke-eraser hover highlight
 *   activeCanvas     — transparent pointer layer
 */

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react"

import PageNavigator from "@/components/answering/PageNavigator"
import PencilToolbar from "@/components/answering/PencilToolbar"
import { createId } from "@/lib/utils"
import { buildStrokeData } from "@/services/handwriting/answer_export"
import {
  splitStrokeByEraserPath,
  strokeHitBySegment,
} from "@/services/handwriting/ink_geometry"
import {
  drawEraserHighlight,
  drawStroke,
} from "@/services/handwriting/render_submission"

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────
const PAGE_WIDTH = 820
const PAGE_HEIGHT = 1060
const PEN_COLOR = "#e8d6c4"
const PEN_WIDTH = 4.4
const DEFAULT_ERASER_SIZE = 24
// After the Pencil was last seen (touching or hovering), touches on the page
// are treated as a resting palm for this long and cannot scroll it.
const PALM_GUARD_MS = 600
// A touch contact at least this wide (CSS px) is a palm, not a fingertip.
const PALM_MIN_DIAMETER = 44

function isEraserTool(tool) {
  return tool === "stroke-eraser" || tool === "pixel-eraser"
}

// ─────────────────────────────────────────────────────────────────────────────
// Point creation — page units
// ─────────────────────────────────────────────────────────────────────────────
function createPoint(event, bounds) {
  const x = ((event.clientX - bounds.left) * PAGE_WIDTH) / (bounds.width || PAGE_WIDTH)
  const y = ((event.clientY - bounds.top) * PAGE_HEIGHT) / (bounds.height || PAGE_HEIGHT)
  let pressure
  if (event.pointerType === "pen") {
    pressure = Math.min(Math.max(event.pressure ?? 0.5, 0.08), 1.0)
  } else if (event.pressure > 0) {
    pressure = event.pressure
  }
  return { x, y, pressure, timestamp: event.timeStamp || performance.now() }
}

// Accept coalesced samples, reject only true duplicates/jitter.
function shouldAddPoint(newPoint, lastPoint, velocityRef) {
  if (!lastPoint) return true
  const dist = Math.hypot(newPoint.x - lastPoint.x, newPoint.y - lastPoint.y)
  if (velocityRef && newPoint.timestamp && lastPoint.timestamp) {
    const dt = Math.max(newPoint.timestamp - lastPoint.timestamp, 1)
    velocityRef.current = dist / dt
  }
  return dist >= 0.5
}

// Chaikin smoothing — commit-time only
function chaikinSmooth(points, iterations = 2) {
  if (points.length < 3) return points
  let pts = points
  for (let i = 0; i < iterations; i++) {
    const s = [pts[0]]
    for (let j = 0; j < pts.length - 1; j++) {
      s.push({
        x: pts[j].x * 0.75 + pts[j + 1].x * 0.25,
        y: pts[j].y * 0.75 + pts[j + 1].y * 0.25,
        pressure: pts[j].pressure,
        timestamp: pts[j].timestamp,
      })
      s.push({
        x: pts[j].x * 0.25 + pts[j + 1].x * 0.75,
        y: pts[j].y * 0.25 + pts[j + 1].y * 0.75,
        pressure: pts[j + 1].pressure,
        timestamp: pts[j + 1].timestamp,
      })
    }
    s.push(pts[pts.length - 1])
    pts = s
  }
  return pts
}

// Live ink width — cheap pressure + velocity bias (perfect-freehand on lift)
function liveStrokeWidth(baseWidth, pressure, velocity) {
  const p = pressure != null ? pressure : 0.55
  const pressureMul = 0.62 + 0.38 * p
  const velClamp = Math.min(Math.max(velocity, 0), 4.5)
  const velocityMul = 1.05 - velClamp * 0.055
  return baseWidth * pressureMul * Math.max(0.72, Math.min(velocityMul, 1.08))
}

function drawPaper(ctx) {
  ctx.fillStyle = "#191410"
  ctx.fillRect(0, 0, PAGE_WIDTH, PAGE_HEIGHT)
  ctx.strokeStyle = "rgba(232,216,199,0.075)"
  ctx.lineWidth = 1
  for (let y = 86; y < PAGE_HEIGHT - 46; y += 34) {
    ctx.beginPath()
    ctx.moveTo(58, y)
    ctx.lineTo(PAGE_WIDTH - 58, y)
    ctx.stroke()
  }
  ctx.strokeStyle = "rgba(212,154,113,0.13)"
  ctx.beginPath()
  ctx.moveTo(58, 52)
  ctx.lineTo(58, PAGE_HEIGHT - 52)
  ctx.stroke()
}

function createPage(index) {
  return {
    id: createId(),
    page_number: index + 1,
    strokes: [],
    history: [],
    redoStack: [],
  }
}

const LAYER_CLASS =
  "absolute inset-0 block h-full w-full touch-none select-none [touch-action:none] [-webkit-touch-callout:none] [-webkit-user-drag:none] [-webkit-user-select:none]"
// Fingers may scroll over the page (pan only — no pinch or double-tap zoom);
// the Pencil and palms are stopped by the touchstart guard below.
const ACTIVE_CANVAS_CLASS =
  "absolute inset-0 block h-full w-full select-none [touch-action:pan-x_pan-y] [-webkit-touch-callout:none] [-webkit-user-drag:none] [-webkit-user-select:none]"

// ─────────────────────────────────────────────────────────────────────────────
// Component
// ─────────────────────────────────────────────────────────────────────────────
const HandwritingCanvas = forwardRef(function HandwritingCanvas(
  {
    lockedQuestionHeight = 0,
    onSubmit,
    onToggleQuestionLock,
    isVisible = true,
    questionId,
    questionLocked = false,
    readOnly = false,
    // "notepad": scratch paper for the Voice tab — one page, no page list,
    // never exported or marked.
    variant = "answer",
  },
  ref
) {
  const isNotepad = variant === "notepad"
  const paperCanvasRef = useRef(null)
  const committedCanvasRef = useRef(null)
  const inkCanvasRef = useRef(null)
  const overlayCanvasRef = useRef(null)
  const activeCanvasRef = useRef(null)
  const eraserRingRef = useRef(null)
  const eraserDotRef = useRef(null)

  const paperCtxRef = useRef(null)
  const committedCtxRef = useRef(null)
  const inkCtxRef = useRef(null)
  const overlayCtxRef = useRef(null)

  // Canvas position on screen (CSS px). Re-measured lazily after scroll/resize
  // and always at the start of a stroke — never inside pointermove.
  const boundsRef = useRef({ left: 0, top: 0, width: PAGE_WIDTH, height: PAGE_HEIGHT })
  const boundsDirtyRef = useRef(true)

  // ── Gesture state (refs — never trigger re-renders) ──────────────────────
  const activePointerRef = useRef(null)
  const currentStrokeRef = useRef(null)
  const eraseGestureRef = useRef(null) // stroke eraser: { before, removed }
  const lastInkPointRef = useRef(null)
  const lastEraserPointRef = useRef(null)
  const velocityRef = useRef(0)
  const predictedPointsRef = useRef([])
  const overlayHasPredictionRef = useRef(false)
  const lastEraserToolRef = useRef("stroke-eraser")
  const lastPenSeenRef = useRef(-Infinity)

  const overlayRafRef = useRef(null)
  const committedRafRef = useRef(null)
  const hoverHitIdsRef = useRef(new Set())
  // The strokes array the committed canvas currently shows. When React state
  // catches up with something already drawn, no redraw is needed.
  const drawnStrokesRef = useRef(null)

  // ── Page data ─────────────────────────────────────────────────────────────
  const initialPages = useMemo(() => [createPage(0)], [])
  const pagesRef = useRef(initialPages)
  const currentPageIndexRef = useRef(0)
  const pageScrollPositionsRef = useRef(new Map())

  // ── React UI state ────────────────────────────────────────────────────────
  const [pages, setPages] = useState(initialPages)
  const [currentPageIndex, setCurrentPageIndex] = useState(0)
  const [tool, setTool] = useState("pen")
  const [eraserSize, setEraserSize] = useState(DEFAULT_ERASER_SIZE)
  const [eraserPanelOpen, setEraserPanelOpen] = useState(true)
  const [toolbarCollapsed, setToolbarCollapsed] = useState(false)
  const [writingSurfaceActive, setWritingSurfaceActive] = useState(false)
  const [navbarHeight, setNavbarHeight] = useState(64)

  const toolRef = useRef(tool)
  const eraserSizeRef = useRef(eraserSize)

  const currentPage = pages[currentPageIndex] || pages[0]
  const canUndo = Boolean(currentPage?.history?.length)
  const canRedo = Boolean(currentPage?.redoStack?.length)
  const floatingControlsTop = navbarHeight + lockedQuestionHeight + 8

  const canvasScale = useMemo(() => {
    if (typeof window === "undefined") return 2
    return Math.min(Math.max(window.devicePixelRatio || 2, 2), 3)
  }, [])

  // ─────────────────────────────────────────────────────────────────────────
  // Tool selection
  // ─────────────────────────────────────────────────────────────────────────
  const pulseToolHaptic = useCallback(() => {
    navigator.vibrate?.(8)
  }, [])

  const selectTool = useCallback((nextTool) => {
    if (readOnly) return
    if (isEraserTool(nextTool)) {
      lastEraserToolRef.current = nextTool
      setEraserPanelOpen(true)
    }
    setTool(nextTool)
  }, [readOnly])

  const togglePenAndLastEraser = useCallback(() => {
    if (readOnly) return
    setTool((currentTool) => {
      const nextTool = currentTool === "pen" ? lastEraserToolRef.current : "pen"
      if (isEraserTool(nextTool)) setEraserPanelOpen(true)
      pulseToolHaptic()
      return nextTool
    })
  }, [pulseToolHaptic, readOnly])

  const handlePenAuxToolToggle = useCallback((event) => {
    const pointerType = event.pointerType || event.nativeEvent?.pointerType
    const isPenAuxButton =
      pointerType === "pen" &&
      (event.button === 2 ||
        event.button === 5 ||
        event.buttons === 2 ||
        event.buttons === 32)

    if (!isPenAuxButton) return false
    event.preventDefault()
    event.stopPropagation()
    togglePenAndLastEraser()
    return true
  }, [togglePenAndLastEraser])

  // ─────────────────────────────────────────────────────────────────────────
  // Bounds
  // ─────────────────────────────────────────────────────────────────────────
  const measureBounds = useCallback(() => {
    const el = activeCanvasRef.current
    if (!el) return boundsRef.current
    const r = el.getBoundingClientRect()
    if (r.width > 0 && r.height > 0) {
      boundsRef.current = { left: r.left, top: r.top, width: r.width, height: r.height }
      boundsDirtyRef.current = false
    }
    return boundsRef.current
  }, [])

  const getBounds = useCallback(() => {
    return boundsDirtyRef.current ? measureBounds() : boundsRef.current
  }, [measureBounds])

  // ─────────────────────────────────────────────────────────────────────────
  // Drawing helpers
  // ─────────────────────────────────────────────────────────────────────────
  const drawPaperLayer = useCallback(() => {
    const ctx = paperCtxRef.current
    if (!ctx) return
    ctx.save()
    ctx.setTransform(canvasScale, 0, 0, canvasScale, 0, 0)
    drawPaper(ctx)
    ctx.restore()
  }, [canvasScale])

  const currentStrokes = useCallback(
    () => pagesRef.current[currentPageIndexRef.current]?.strokes || [],
    []
  )

  // Full redraw of finished strokes — page switch, undo/redo, clear, erasing.
  const redrawCommitted = useCallback(() => {
    if (committedRafRef.current != null) {
      cancelAnimationFrame(committedRafRef.current)
      committedRafRef.current = null
    }
    const canvas = committedCanvasRef.current
    const ctx = committedCtxRef.current
    if (!canvas || !ctx) return
    const strokes = currentStrokes()
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.save()
    ctx.setTransform(canvasScale, 0, 0, canvasScale, 0, 0)
    for (const s of strokes) drawStroke(ctx, s)
    ctx.restore()
    drawnStrokesRef.current = strokes
  }, [canvasScale, currentStrokes])

  const scheduleCommittedRedraw = useCallback(() => {
    if (committedRafRef.current != null) return
    committedRafRef.current = requestAnimationFrame(() => {
      committedRafRef.current = null
      redrawCommitted()
    })
  }, [redrawCommitted])

  const clearCanvas = useCallback((canvasRef, ctxRef) => {
    const canvas = canvasRef.current
    const ctx = ctxRef.current
    if (canvas && ctx) ctx.clearRect(0, 0, canvas.width, canvas.height)
  }, [])

  // Overlay: pen prediction while writing, hover highlights for the stroke eraser.
  const runOverlayFrame = useCallback(function runOverlayFrame() {
    overlayRafRef.current = null
    const canvas = overlayCanvasRef.current
    const ctx = overlayCtxRef.current
    if (!canvas || !ctx) return

    const stroke = currentStrokeRef.current
    if (stroke?.tool === "pen") {
      const predicted = predictedPointsRef.current
      const lastPt = lastInkPointRef.current
      // Only clear when something was drawn last frame (full clears are costly on iPad).
      if (overlayHasPredictionRef.current) {
        ctx.clearRect(0, 0, canvas.width, canvas.height)
        overlayHasPredictionRef.current = false
      }
      if (predicted.length > 0 && lastPt) {
        ctx.save()
        ctx.setTransform(canvasScale, 0, 0, canvasScale, 0, 0)
        ctx.lineCap = "round"
        ctx.lineJoin = "round"
        ctx.strokeStyle = stroke.color
        let px = lastPt.x
        let py = lastPt.y
        const n = predicted.length
        for (let i = 0; i < n; i++) {
          const p = predicted[i]
          ctx.globalAlpha = 0.22 + ((i + 1) / (n + 1)) * 0.28
          ctx.lineWidth = liveStrokeWidth(stroke.width, p.pressure, velocityRef.current) * 0.82
          ctx.beginPath()
          ctx.moveTo(px, py)
          ctx.lineTo(p.x, p.y)
          ctx.stroke()
          px = p.x
          py = p.y
        }
        ctx.restore()
        overlayHasPredictionRef.current = true
      }
      overlayRafRef.current = requestAnimationFrame(runOverlayFrame)
      return
    }

    // Hover highlight (stroke eraser, Pencil hovering or mouse/trackpad).
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    overlayHasPredictionRef.current = false
    const ids = hoverHitIdsRef.current
    if (!ids.size || activePointerRef.current !== null) return
    ctx.save()
    ctx.setTransform(canvasScale, 0, 0, canvasScale, 0, 0)
    // Drawn from the current data only, so erased strokes can never reappear here.
    for (const s of currentStrokes()) {
      if (ids.has(s.id)) drawEraserHighlight(ctx, s)
    }
    ctx.restore()
  }, [canvasScale, currentStrokes])

  const scheduleOverlayFrame = useCallback(() => {
    if (overlayRafRef.current != null) return
    overlayRafRef.current = requestAnimationFrame(runOverlayFrame)
  }, [runOverlayFrame])

  const setHoverHits = useCallback((ids) => {
    const prev = hoverHitIdsRef.current
    const changed = ids.size !== prev.size || [...ids].some((id) => !prev.has(id))
    if (!changed) return
    hoverHitIdsRef.current = ids
    scheduleOverlayFrame()
  }, [scheduleOverlayFrame])

  // Eraser cursor — positioned directly on the DOM nodes, no React render.
  const moveEraserCursor = useCallback((point, hit = false) => {
    const ring = eraserRingRef.current
    const dot = eraserDotRef.current
    if (!ring || !dot) return
    if (!point || !isEraserTool(toolRef.current)) {
      ring.style.display = "none"
      dot.style.display = "none"
      return
    }
    const cssPerUnit = (boundsRef.current.width || PAGE_WIDTH) / PAGE_WIDTH
    const cx = point.x * cssPerUnit
    const cy = point.y * cssPerUnit
    const r = eraserSizeRef.current * cssPerUnit
    ring.style.display = "block"
    ring.style.width = `${r * 2}px`
    ring.style.height = `${r * 2}px`
    ring.style.transform = `translate3d(${cx - r}px, ${cy - r}px, 0)`
    dot.style.display = "block"
    dot.dataset.hit = hit ? "true" : "false"
    dot.style.transform = `translate3d(${cx}px, ${cy}px, 0) translate(-50%, -50%)`
  }, [])

  const hideEraserCursor = useCallback(() => {
    moveEraserCursor(null)
    setHoverHits(new Set())
  }, [moveEraserCursor, setHoverHits])

  // ─────────────────────────────────────────────────────────────────────────
  // Effects
  // ─────────────────────────────────────────────────────────────────────────
  useEffect(() => {
    currentPageIndexRef.current = currentPageIndex
  }, [currentPageIndex])

  useEffect(() => {
    eraserSizeRef.current = eraserSize
  }, [eraserSize])

  // Tool change: drop any hover highlight; hide the cursor when not erasing.
  useEffect(() => {
    toolRef.current = tool
    hoverHitIdsRef.current = new Set()
    if (!isEraserTool(tool)) moveEraserCursor(null)
    if (activePointerRef.current === null) {
      clearCanvas(overlayCanvasRef, overlayCtxRef)
      overlayHasPredictionRef.current = false
    }
  }, [tool, clearCanvas, moveEraserCursor])

  // Size the backing stores once (page units x canvasScale).
  useEffect(() => {
    const canvases = [
      paperCanvasRef.current,
      committedCanvasRef.current,
      inkCanvasRef.current,
      overlayCanvasRef.current,
    ]
    if (canvases.some((c) => !c)) return
    const w = Math.round(PAGE_WIDTH * canvasScale)
    const h = Math.round(PAGE_HEIGHT * canvasScale)
    canvases.forEach((c) => {
      c.width = w
      c.height = h
    })
    const opts = { alpha: true, desynchronized: true }
    paperCtxRef.current = paperCanvasRef.current.getContext("2d", opts)
    committedCtxRef.current = committedCanvasRef.current.getContext("2d", opts)
    inkCtxRef.current = inkCanvasRef.current.getContext("2d", opts)
    overlayCtxRef.current = overlayCanvasRef.current.getContext("2d", opts)
    drawPaperLayer()
    redrawCommitted()
  }, [canvasScale, drawPaperLayer, redrawCommitted])

  // Redraw finished strokes only when the data differs from what is on screen.
  useEffect(() => {
    const strokes = pages[currentPageIndex]?.strokes
    if (strokes && strokes !== drawnStrokesRef.current) redrawCommitted()
  }, [pages, currentPageIndex, redrawCommitted])

  // Mark bounds stale whenever the canvas could have moved.
  useEffect(() => {
    const el = activeCanvasRef.current
    if (!el) return
    const markDirty = () => {
      boundsDirtyRef.current = true
    }
    const ro = new ResizeObserver(markDirty)
    ro.observe(el)
    window.addEventListener("scroll", markDirty, { passive: true, capture: true })
    window.addEventListener("resize", markDirty, { passive: true })
    return () => {
      ro.disconnect()
      window.removeEventListener("scroll", markDirty, { capture: true })
      window.removeEventListener("resize", markDirty)
    }
  }, [])

  useEffect(() => {
    if (isVisible) boundsDirtyRef.current = true
  }, [isVisible])

  // Pencil + palm guard. iPadOS also sends touch events for the Pencil
  // (touchType "stylus"); cancelling them stops Safari treating a fast stroke
  // as a scroll, which used to fire pointercancel and lose the stroke. Wide
  // contacts, and any touch while or just after the Pencil is in use, are
  // palms: they must not scroll the page under the pen. Normal finger swipes
  // still scroll.
  useEffect(() => {
    const el = activeCanvasRef.current
    if (!el) return
    const blocked = new Set()

    const isPenOrPalm = (touch, now) => {
      if (touch.touchType === "stylus") return true
      if ((touch.radiusX || 0) * 2 >= PALM_MIN_DIAMETER) return true
      if (activePointerRef.current !== null) return true
      return now - lastPenSeenRef.current < PALM_GUARD_MS
    }

    const onTouchStart = (e) => {
      const now = performance.now()
      let block = false
      for (const t of e.changedTouches) {
        if (isPenOrPalm(t, now)) {
          blocked.add(t.identifier)
          block = true
        }
      }
      if (block && e.cancelable) e.preventDefault()
    }
    const onTouchMove = (e) => {
      if (!e.cancelable) return
      if (activePointerRef.current !== null) {
        e.preventDefault()
        return
      }
      for (const t of e.changedTouches) {
        if (blocked.has(t.identifier)) {
          e.preventDefault()
          return
        }
      }
    }
    const onTouchEnd = (e) => {
      for (const t of e.changedTouches) blocked.delete(t.identifier)
    }

    el.addEventListener("touchstart", onTouchStart, { passive: false })
    el.addEventListener("touchmove", onTouchMove, { passive: false })
    el.addEventListener("touchend", onTouchEnd)
    el.addEventListener("touchcancel", onTouchEnd)
    return () => {
      el.removeEventListener("touchstart", onTouchStart)
      el.removeEventListener("touchmove", onTouchMove)
      el.removeEventListener("touchend", onTouchEnd)
      el.removeEventListener("touchcancel", onTouchEnd)
    }
  }, [])

  useEffect(() => {
    const frameId = requestAnimationFrame(() => {
      const navbar =
        document.querySelector("header") ||
        document.querySelector('nav[role="navigation"]') ||
        document.querySelector("[data-navbar]")
      if (navbar) setNavbarHeight(navbar.getBoundingClientRect().height)
    })
    return () => cancelAnimationFrame(frameId)
  }, [])

  useEffect(() => () => {
    if (overlayRafRef.current != null) cancelAnimationFrame(overlayRafRef.current)
    if (committedRafRef.current != null) cancelAnimationFrame(committedRafRef.current)
  }, [])

  // Keyboard shortcuts
  useEffect(() => {
    if (!writingSurfaceActive) return
    function onKey(e) {
      if (e.key === "e" || e.key === "E") {
        e.preventDefault()
        togglePenAndLastEraser()
      }
      if (e.key === "p" || e.key === "P") {
        e.preventDefault()
        selectTool("pen")
      }
      if (e.key === "q" || e.key === "Q") {
        e.preventDefault()
        onToggleQuestionLock?.()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onToggleQuestionLock, selectTool, togglePenAndLastEraser, writingSurfaceActive])

  // ─────────────────────────────────────────────────────────────────────────
  // Page state helpers
  // ─────────────────────────────────────────────────────────────────────────
  function commitPages(nextPages) {
    pagesRef.current = nextPages
    setPages(nextPages)
  }

  function updateCurrentPage(updater) {
    const next = pagesRef.current.map((page, i) =>
      i === currentPageIndexRef.current ? updater(page) : page
    )
    commitPages(next)
  }

  /** Change the current page's strokes without a React render (mid-gesture). */
  function setStrokesQuietly(strokes) {
    pagesRef.current = pagesRef.current.map((page, i) =>
      i === currentPageIndexRef.current ? { ...page, strokes } : page
    )
  }

  function pageTopInDocument() {
    const page = activeCanvasRef.current?.parentElement
    if (!page) return null
    return window.scrollY + page.getBoundingClientRect().top
  }

  function saveCurrentPageScrollPosition() {
    const top = pageTopInDocument()
    pageScrollPositionsRef.current.set(
      currentPageIndexRef.current,
      top == null ? 0 : Math.max(0, window.scrollY - top)
    )
  }

  function restorePageScrollPosition(pageIndex) {
    const offset = pageScrollPositionsRef.current.get(pageIndex) || 0
    requestAnimationFrame(() => {
      const top = pageTopInDocument()
      if (top == null) return
      window.scrollTo({ top: top + offset, behavior: "auto" })
    })
  }

  function resetLiveLayers() {
    clearCanvas(inkCanvasRef, inkCtxRef)
    clearCanvas(overlayCanvasRef, overlayCtxRef)
    overlayHasPredictionRef.current = false
    hoverHitIdsRef.current = new Set()
  }

  function selectPage(pageIndex) {
    // Allowed after submitting too: the student can still look through their
    // pages; drawing, adding and deleting stay locked.
    if (pageIndex === currentPageIndexRef.current) return
    if (activePointerRef.current !== null) return
    saveCurrentPageScrollPosition()
    currentPageIndexRef.current = pageIndex
    resetLiveLayers()
    setCurrentPageIndex(pageIndex)
    restorePageScrollPosition(pageIndex)
  }

  function noteInput(event) {
    if (event.pointerType === "pen") lastPenSeenRef.current = performance.now()
  }

  function stopDefault(e) {
    e.preventDefault()
  }

  function handleCanvasContextMenu(e) {
    if (handlePenAuxToolToggle(e)) return
    stopDefault(e)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Stroke eraser
  // ─────────────────────────────────────────────────────────────────────────
  function hoverHitsAt(point) {
    const radius = eraserSizeRef.current
    const ids = new Set()
    for (const s of currentStrokes()) {
      if (s.tool !== "pixel-eraser" && strokeHitBySegment(s, point, point, radius)) {
        ids.add(s.id)
      }
    }
    return ids
  }

  /** Delete every stroke the eraser touched while moving from a to b. */
  function strokeEraseAlong(a, b) {
    const gesture = eraseGestureRef.current
    if (!gesture) return
    const radius = eraserSizeRef.current
    const strokes = currentStrokes()
    const hit = new Set()
    for (const s of strokes) {
      if (s.tool !== "pixel-eraser" && strokeHitBySegment(s, a, b, radius)) hit.add(s)
    }
    if (!hit.size) return
    gesture.removed.push(...hit)
    setStrokesQuietly(strokes.filter((s) => !hit.has(s)))
    scheduleCommittedRedraw()
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Pointer handlers
  // ─────────────────────────────────────────────────────────────────────────
  function startStroke(event) {
    if (readOnly || !activeCanvasRef.current) return
    noteInput(event)
    if (handlePenAuxToolToggle(event)) return
    // Fingers scroll and palms are ignored — only pen and mouse/trackpad write.
    if (event.pointerType === "touch") return
    event.preventDefault()

    // A pen-down while another gesture is still open means its "up" was lost:
    // finish that gesture properly instead of leaving the canvas stuck.
    if (activePointerRef.current !== null) {
      finishGesture(activePointerRef.current, false)
    }

    const bounds = measureBounds()
    try {
      activeCanvasRef.current.setPointerCapture(event.pointerId)
    } catch {
      // Pointer already gone — nothing to capture.
    }
    activePointerRef.current = event.pointerId
    velocityRef.current = 0
    predictedPointsRef.current = []

    const activeTool = toolRef.current
    const point = createPoint(event, bounds)
    lastInkPointRef.current = point
    lastEraserPointRef.current = point
    currentStrokeRef.current = {
      id: createId(),
      tool: activeTool,
      color: PEN_COLOR,
      width: activeTool === "pen" ? PEN_WIDTH : eraserSizeRef.current * 2,
      points: [point],
    }

    if (activeTool === "pen") {
      const ink = inkCtxRef.current
      if (ink) {
        ink.setTransform(canvasScale, 0, 0, canvasScale, 0, 0)
        ink.fillStyle = PEN_COLOR
        ink.beginPath()
        ink.arc(point.x, point.y, PEN_WIDTH / 2, 0, Math.PI * 2)
        ink.fill()
        ink.strokeStyle = PEN_COLOR
        ink.lineCap = "round"
        ink.lineJoin = "round"
      }
      scheduleOverlayFrame()
      return
    }

    // Erasers: the hover highlight goes away while pressing.
    hoverHitIdsRef.current = new Set()
    scheduleOverlayFrame()
    moveEraserCursor(point)

    if (activeTool === "pixel-eraser") {
      const ctx = committedCtxRef.current
      if (ctx) {
        ctx.save()
        ctx.setTransform(canvasScale, 0, 0, canvasScale, 0, 0)
        ctx.globalCompositeOperation = "destination-out"
        ctx.beginPath()
        ctx.arc(point.x, point.y, eraserSizeRef.current, 0, Math.PI * 2)
        ctx.fillStyle = "rgba(0,0,0,1)"
        ctx.fill()
        ctx.restore()
      }
    } else if (activeTool === "stroke-eraser") {
      eraseGestureRef.current = { before: currentStrokes(), removed: [] }
      strokeEraseAlong(point, point)
    }
  }

  function extendStroke(event) {
    if (readOnly) return
    noteInput(event)
    if (event.pointerType === "touch") return

    const stroke = currentStrokeRef.current
    if (activePointerRef.current === null || !stroke) {
      // Hover (Pencil hover or mouse): eraser cursor + highlight only.
      if (!isEraserTool(toolRef.current)) return
      const point = createPoint(event, getBounds())
      if (toolRef.current === "stroke-eraser") {
        const ids = hoverHitsAt(point)
        setHoverHits(ids)
        moveEraserCursor(point, ids.size > 0)
      } else {
        moveEraserCursor(point)
      }
      return
    }
    if (activePointerRef.current !== event.pointerId) return
    event.preventDefault()

    const bounds = boundsRef.current
    const coalesced = event.getCoalescedEvents?.() || []
    const samples = coalesced.length ? coalesced : [event]
    const pts = stroke.points
    let lastPoint = null

    for (const e of samples) {
      const p = createPoint(e, bounds)
      if (!shouldAddPoint(p, pts[pts.length - 1], velocityRef)) continue
      pts.push(p)
      lastPoint = p

      if (stroke.tool === "pen") {
        // Draw ONE segment — O(1) per sample, no clears, no redraws.
        const prev = lastInkPointRef.current
        const ink = inkCtxRef.current
        if (prev && ink) {
          ink.setTransform(canvasScale, 0, 0, canvasScale, 0, 0)
          ink.lineWidth = liveStrokeWidth(PEN_WIDTH, p.pressure, velocityRef.current)
          ink.beginPath()
          ink.moveTo(prev.x, prev.y)
          ink.lineTo(p.x, p.y)
          ink.stroke()
        }
        lastInkPointRef.current = p
      } else if (stroke.tool === "pixel-eraser") {
        // Rub out the ink immediately; the data is split on lift.
        const ctx = committedCtxRef.current
        const prev = lastEraserPointRef.current
        if (ctx && prev) {
          ctx.save()
          ctx.setTransform(canvasScale, 0, 0, canvasScale, 0, 0)
          ctx.globalCompositeOperation = "destination-out"
          ctx.lineCap = "round"
          ctx.lineJoin = "round"
          ctx.lineWidth = eraserSizeRef.current * 2
          ctx.strokeStyle = "rgba(0,0,0,1)"
          ctx.beginPath()
          ctx.moveTo(prev.x, prev.y)
          ctx.lineTo(p.x, p.y)
          ctx.stroke()
          ctx.restore()
        }
        lastEraserPointRef.current = p
      } else if (stroke.tool === "stroke-eraser") {
        strokeEraseAlong(lastEraserPointRef.current || p, p)
        lastEraserPointRef.current = p
      }
    }

    if (stroke.tool === "pen") {
      const predicted = event.getPredictedEvents?.() || []
      predictedPointsRef.current = predicted.slice(0, 3).map((e) => createPoint(e, bounds))
    } else if (lastPoint) {
      moveEraserCursor(lastPoint)
    }
  }

  function finishStroke(event) {
    if (readOnly) return
    noteInput(event)
    if (activePointerRef.current !== event.pointerId) return
    if (event.cancelable) event.preventDefault()
    finishGesture(event.pointerId, event.type === "pointercancel")
  }

  function finishGesture(pointerId, isCancelled) {
    const completedStroke = currentStrokeRef.current
    const eraseGesture = eraseGestureRef.current

    activePointerRef.current = null
    currentStrokeRef.current = null
    eraseGestureRef.current = null
    predictedPointsRef.current = []
    lastInkPointRef.current = null
    lastEraserPointRef.current = null
    try {
      if (activeCanvasRef.current?.hasPointerCapture?.(pointerId)) {
        activeCanvasRef.current.releasePointerCapture(pointerId)
      }
    } catch {
      // Already released.
    }

    if (overlayRafRef.current != null) {
      cancelAnimationFrame(overlayRafRef.current)
      overlayRafRef.current = null
    }
    clearCanvas(overlayCanvasRef, overlayCtxRef)
    overlayHasPredictionRef.current = false

    if (!completedStroke) return

    // ── STROKE ERASER: strokes were already removed live; record one undo step.
    if (completedStroke.tool === "stroke-eraser") {
      if (eraseGesture?.removed.length) {
        const after = currentStrokes()
        const { before, removed } = eraseGesture
        updateCurrentPage((page) => ({
          ...page,
          strokes: after,
          history: [...(page.history || []), { type: "erase", strokes: removed, before, after }],
          redoStack: [],
        }))
      }
      return
    }

    // ── PIXEL ERASER: split the strokes the eraser passed over.
    if (completedStroke.tool === "pixel-eraser") {
      const path = completedStroke.points
      const radius = completedStroke.width / 2
      const before = currentStrokes()
      let changed = false
      const after = []
      for (const s of before) {
        const pieces = splitStrokeByEraserPath(s, path, radius)
        if (pieces === null) {
          after.push(s)
        } else {
          changed = true
          after.push(...pieces)
        }
      }
      if (changed) {
        updateCurrentPage((page) => ({
          ...page,
          strokes: after,
          history: [...(page.history || []), { type: "pixel-erase", before, after }],
          redoStack: [],
        }))
      }
      // Replace the live rubbed-out pixels with a clean render of the data.
      redrawCommitted()
      return
    }

    // ── PEN ──────────────────────────────────────────────────────────────
    clearCanvas(inkCanvasRef, inkCtxRef)
    // A cancelled single tap is noise (e.g. a palm). Anything longer is real
    // writing and is kept even if the system cancelled the pointer.
    if (isCancelled && completedStroke.points.length < 2) return

    const finalStroke = {
      ...completedStroke,
      points: chaikinSmooth(completedStroke.points, 2),
    }
    const ctx = committedCtxRef.current
    if (ctx) {
      ctx.save()
      ctx.setTransform(canvasScale, 0, 0, canvasScale, 0, 0)
      drawStroke(ctx, finalStroke)
      ctx.restore()
    }

    const strokes = [...currentStrokes(), finalStroke]
    // Already on screen — stop the redraw effect repainting the whole page.
    drawnStrokesRef.current = strokes
    updateCurrentPage((page) => ({
      ...page,
      strokes,
      history: [...(page.history || []), { type: "add", stroke: finalStroke }],
      redoStack: [],
    }))
  }

  function handleLostPointerCapture(event) {
    if (activePointerRef.current === event.pointerId) {
      finishGesture(event.pointerId, false)
    }
  }

  function handlePointerLeave(event) {
    if (event.pointerType === "touch") return
    if (activePointerRef.current === null) hideEraserCursor()
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Undo / Redo / Clear
  // ─────────────────────────────────────────────────────────────────────────
  function undo() {
    if (readOnly || activePointerRef.current !== null) return
    updateCurrentPage((page) => {
      const history = page.history || []
      if (!history.length) return page
      const action = history[history.length - 1]
      let strokes = page.strokes
      if (action.type === "add") {
        strokes = page.strokes.filter((s) => s.id !== action.stroke.id)
      } else if (action.before) {
        // Exact previous state — keeps the original drawing order.
        strokes = action.before
      } else if (action.type === "erase") {
        strokes = [...page.strokes, ...action.strokes]
      }
      return {
        ...page,
        strokes,
        history: history.slice(0, -1),
        redoStack: [action, ...(page.redoStack || [])],
      }
    })
  }

  function redo() {
    if (readOnly || activePointerRef.current !== null) return
    updateCurrentPage((page) => {
      if (!page.redoStack?.length) return page
      const [action, ...redoStack] = page.redoStack
      let strokes = page.strokes
      if (action.type === "add") {
        strokes = [...page.strokes, action.stroke]
      } else if (action.after) {
        strokes = action.after
      } else if (action.type === "erase") {
        const ids = new Set(action.strokes.map((x) => x.id))
        strokes = page.strokes.filter((s) => !ids.has(s.id))
      }
      return {
        ...page,
        strokes,
        history: [...(page.history || []), action],
        redoStack,
      }
    })
  }

  function clearPage() {
    if (readOnly || activePointerRef.current !== null) return
    updateCurrentPage((page) =>
      page.strokes.length
        ? {
            ...page,
            strokes: [],
            history: [
              ...(page.history || []),
              { type: "erase", strokes: page.strokes, before: page.strokes, after: [] },
            ],
            redoStack: [],
          }
        : page
    )
    resetLiveLayers()
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Page management
  // ─────────────────────────────────────────────────────────────────────────
  function addPage() {
    if (readOnly || activePointerRef.current !== null) return
    saveCurrentPageScrollPosition()
    const next = [...pagesRef.current, createPage(pagesRef.current.length)]
    const nextIndex = next.length - 1
    pageScrollPositionsRef.current.set(nextIndex, 0)
    commitPages(next)
    currentPageIndexRef.current = nextIndex
    resetLiveLayers()
    setCurrentPageIndex(nextIndex)
    restorePageScrollPosition(nextIndex)
  }

  function deletePage(pageIndex) {
    if (readOnly || activePointerRef.current !== null) return
    if (pagesRef.current.length <= 1) return
    saveCurrentPageScrollPosition()
    const next = pagesRef.current
      .filter((_, i) => i !== pageIndex)
      .map((p, i) => ({ ...p, page_number: i + 1 }))
    const nextScrollPositions = new Map()
    pageScrollPositionsRef.current.forEach((offset, index) => {
      if (index < pageIndex) nextScrollPositions.set(index, offset)
      if (index > pageIndex) nextScrollPositions.set(index - 1, offset)
    })
    pageScrollPositionsRef.current = nextScrollPositions
    commitPages(next)
    const nextIndex = (() => {
      const i = currentPageIndexRef.current
      if (i === pageIndex) return Math.max(0, pageIndex - 1)
      if (i > pageIndex) return i - 1
      return Math.min(i, next.length - 1)
    })()
    currentPageIndexRef.current = nextIndex
    resetLiveLayers()
    setCurrentPageIndex(nextIndex)
    restorePageScrollPosition(nextIndex)
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Export
  // ─────────────────────────────────────────────────────────────────────────
  // Plain stroke data for MyScript and for storage (no rendered images).
  async function submit() {
    const payload = {
      question_id: questionId,
      stroke_data: buildStrokeData({ pages: pagesRef.current, width: PAGE_WIDTH, height: PAGE_HEIGHT }),
    }
    onSubmit?.(payload)
    return payload
  }

  useImperativeHandle(ref, () => ({
    exportAnswer: submit,
    getPages: () => pagesRef.current,
  }))

  // ─────────────────────────────────────────────────────────────────────────
  // Render
  // ─────────────────────────────────────────────────────────────────────────
  return (
    // overflow-clip (not overflow-hidden) keeps the rounded corners while still
    // letting the toolbar and page list use position: sticky.
    <div className="overflow-clip rounded-[6px] border border-white/[0.06] bg-[#120f0d]">
      {isNotepad && (
        <div className="flex items-center justify-between gap-3 border-b border-white/[0.06] bg-[#15110e] px-4 py-2.5">
          <p className="text-[11px] tracking-[0.04em] text-[#8f8378]">
            <span className="font-semibold uppercase tracking-[0.12em] text-[#dba476]">Notepad</span>
            <span className="ml-2 text-[#5f5953]">Jot ideas before you explain. Not marked or sent anywhere.</span>
          </p>
          <button
            type="button"
            onClick={clearPage}
            disabled={readOnly}
            className="shrink-0 rounded-[2px] border border-white/[0.08] px-3 py-1.5 text-[11px] font-medium tracking-[0.04em] text-[#9b8f84] transition-colors hover:border-[#c8864a]/50 hover:text-[#dba476] disabled:opacity-50"
          >
            Clear notepad
          </button>
        </div>
      )}
      <div className={isNotepad ? "flex min-h-[420px] flex-col" : "flex min-h-[640px] flex-col md:flex-row"}>
        {!isNotepad && (
          <div className="shrink-0 md:w-28">
            <PageNavigator
              currentPageIndex={currentPageIndex}
              onAddPage={addPage}
              onDeletePage={deletePage}
              onSelectPage={selectPage}
              pages={pages}
              readOnly={readOnly}
              stickyTop={floatingControlsTop}
            />
          </div>
        )}
        <div
          className="relative flex min-w-0 flex-1 justify-center bg-[#100d0b] p-4 outline-none select-none [-webkit-touch-callout:none] [-webkit-user-drag:none] [-webkit-user-select:none] md:p-6"
          onContextMenu={handleCanvasContextMenu}
          onDragStart={stopDefault}
          onPointerEnter={(event) => {
            if (event.pointerType !== "touch") setWritingSurfaceActive(true)
          }}
          onPointerLeave={(event) => {
            if (event.pointerType === "touch") return
            setWritingSurfaceActive(false)
            handlePointerLeave(event)
          }}
          onSelect={stopDefault}
          onSelectCapture={stopDefault}
        >
          {/* Toolbar rail spans the canvas column; the toolbar inside sticks
              below the header while any part of the canvas is on screen. */}
          <div className="pointer-events-none absolute inset-y-4 right-4 z-30 md:inset-y-6 md:right-6">
            <div className="pointer-events-auto sticky" style={{ top: `${floatingControlsTop}px` }}>
              <PencilToolbar
                activeTool={tool}
                canRedo={canRedo}
                canUndo={canUndo}
                collapsed={toolbarCollapsed}
                eraserPanelOpen={eraserPanelOpen}
                eraserSize={eraserSize}
                onClear={clearPage}
                onEraserSizeChange={readOnly ? () => {} : setEraserSize}
                onRedo={redo}
                onToggleCollapsed={() => setToolbarCollapsed((value) => !value)}
                onToggleEraserPanel={readOnly ? () => {} : () => setEraserPanelOpen((value) => !value)}
                onTogglePenEraser={togglePenAndLastEraser}
                onToggleQuestionLock={onToggleQuestionLock}
                onToolChange={selectTool}
                onUndo={undo}
                questionLocked={questionLocked}
              />
            </div>
          </div>

          <div
            className="relative h-auto w-full max-w-[820px]"
            style={{
              aspectRatio: `${PAGE_WIDTH} / ${PAGE_HEIGHT}`,
              WebkitUserSelect: "none",
              userSelect: "none",
            }}
          >
            <canvas
              ref={paperCanvasRef}
              draggable={false}
              className="block h-full w-full touch-none rounded-[4px] border border-[#3a2b23]/70 shadow-[0_18px_70px_rgba(0,0,0,0.42)] select-none [touch-action:none] [-webkit-touch-callout:none] [-webkit-user-drag:none] [-webkit-user-select:none]"
            />
            <canvas ref={committedCanvasRef} draggable={false} className={`${LAYER_CLASS} pointer-events-none`} />
            <canvas ref={inkCanvasRef} draggable={false} className={`${LAYER_CLASS} pointer-events-none`} />
            <canvas ref={overlayCanvasRef} draggable={false} className={`${LAYER_CLASS} pointer-events-none`} />

            {/* Pointer layer — transparent; its own pixels are never drawn. */}
            <canvas
              ref={activeCanvasRef}
              inputMode="none"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              data-gramm="false"
              draggable={false}
              className={`${ACTIVE_CANVAS_CLASS} ${readOnly ? "pointer-events-none" : ""}`}
              style={{
                background: "transparent",
                cursor: isEraserTool(tool) ? "none" : "crosshair",
              }}
              onAuxClick={handlePenAuxToolToggle}
              onContextMenu={handleCanvasContextMenu}
              onDragStart={stopDefault}
              onLostPointerCapture={handleLostPointerCapture}
              onPointerCancel={finishStroke}
              onPointerDown={startStroke}
              onPointerLeave={handlePointerLeave}
              onPointerMove={extendStroke}
              onPointerUp={finishStroke}
            />

            {/* Eraser cursor — moved directly via refs (no React render per move). */}
            <div
              ref={eraserRingRef}
              className="pointer-events-none absolute left-0 top-0 z-10 rounded-full border border-[#f6c8aa]/85 bg-[#f1d0b9]/10 shadow-[0_0_0_1px_rgba(0,0,0,0.28),0_0_24px_rgba(212,154,113,0.28)]"
              style={{ display: "none" }}
            />
            <div
              ref={eraserDotRef}
              data-hit="false"
              className="pointer-events-none absolute left-0 top-0 z-10 size-1.5 rounded-full bg-[#8f8982]/70 data-[hit=true]:size-2.5 data-[hit=true]:bg-[#f6c8aa] data-[hit=true]:shadow-[0_0_18px_rgba(246,200,170,0.72)]"
              style={{ display: "none" }}
            />
          </div>

          {!isNotepad && (
            <div className="pointer-events-none absolute bottom-5 left-1/2 -translate-x-1/2 rounded-full border border-white/[0.06] bg-[#15110e]/75 px-3 py-1.5 text-[11px] font-medium tracking-[0.06em] text-[#8f8982] backdrop-blur">
              Page {currentPageIndex + 1} of {pages.length}
            </div>
          )}
        </div>
      </div>
    </div>
  )
})

export default HandwritingCanvas
