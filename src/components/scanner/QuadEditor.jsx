"use client"

// QuadEditor — drag the 4 page corners (or a whole edge by its midpoint) over
// the photo, CamScanner-style. A magnifier shows the area under your finger
// while dragging; the outline turns red if the shape is not a valid page.

import { useEffect, useLayoutEffect, useRef, useState } from "react"

import { isValidQuad } from "@/services/scanner/detect"

const LOUPE_SIZE = 116
const LOUPE_ZOOM = 2.6

export default function QuadEditor({ imageUrl, width, height, quad, onChange }) {
  const containerRef = useRef(null)
  const svgRef = useRef(null)
  const imgRef = useRef(null)
  const loupeRef = useRef(null)
  const dragRef = useRef(null)
  const [box, setBox] = useState({ w: 0, h: 0 })
  const [loupe, setLoupe] = useState(null) // { left: boolean } while dragging

  useLayoutEffect(() => {
    const el = containerRef.current
    if (!el) return undefined
    const measure = () => setBox({ w: el.clientWidth, h: el.clientHeight })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const scale = box.w && box.h ? Math.min(box.w / width, box.h / height) : 0
  const displayW = width * scale
  const displayH = height * scale
  const valid = isValidQuad(quad)
  const unit = scale ? 1 / scale : 1 // one screen pixel in image pixels

  function toImage(event) {
    const rect = svgRef.current.getBoundingClientRect()
    return {
      x: ((event.clientX - rect.left) / rect.width) * width,
      y: ((event.clientY - rect.top) / rect.height) * height,
    }
  }

  const clamp = (p) => ({ x: Math.max(0, Math.min(width, p.x)), y: Math.max(0, Math.min(height, p.y)) })

  function drawLoupe(point) {
    const canvas = loupeRef.current
    const img = imgRef.current
    if (!canvas || !img || !scale) return
    const ctx = canvas.getContext("2d")
    const dpr = window.devicePixelRatio || 1
    if (canvas.width !== LOUPE_SIZE * dpr) {
      canvas.width = LOUPE_SIZE * dpr
      canvas.height = LOUPE_SIZE * dpr
    }
    const region = LOUPE_SIZE / (scale * LOUPE_ZOOM) // image pixels shown across the loupe
    const sx = (point.x / width) * img.naturalWidth - (region / 2) * (img.naturalWidth / width)
    const sy = (point.y / height) * img.naturalHeight - (region / 2) * (img.naturalHeight / height)
    const sw = region * (img.naturalWidth / width)
    ctx.save()
    ctx.scale(dpr, dpr)
    ctx.fillStyle = "#000"
    ctx.fillRect(0, 0, LOUPE_SIZE, LOUPE_SIZE)
    ctx.drawImage(img, sx, sy, sw, sw, 0, 0, LOUPE_SIZE, LOUPE_SIZE)
    ctx.strokeStyle = "#dba476"
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(LOUPE_SIZE / 2, LOUPE_SIZE / 2 - 14)
    ctx.lineTo(LOUPE_SIZE / 2, LOUPE_SIZE / 2 + 14)
    ctx.moveTo(LOUPE_SIZE / 2 - 14, LOUPE_SIZE / 2)
    ctx.lineTo(LOUPE_SIZE / 2 + 14, LOUPE_SIZE / 2)
    ctx.stroke()
    ctx.restore()
  }

  function startDrag(event, type, index) {
    event.preventDefault()
    event.stopPropagation()
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId)
    } catch {
      // Capture is a nicety (keeps the drag if the finger leaves the handle); never block the drag.
    }
    const start = toImage(event)
    dragRef.current = { type, index, start, quad: quad.map((p) => ({ ...p })), pointerId: event.pointerId }
    const focus = type === "corner" ? quad[index] : midpoint(quad[index], quad[(index + 1) % 4])
    // Put the magnifier on the side away from the finger.
    setLoupe({ left: focus.x > width / 2 })
    requestAnimationFrame(() => drawLoupe(focus))
  }

  function moveDrag(event) {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    event.preventDefault()
    const p = toImage(event)
    const dx = p.x - drag.start.x
    const dy = p.y - drag.start.y
    const next = drag.quad.map((c) => ({ ...c }))
    let focus
    if (drag.type === "corner") {
      next[drag.index] = clamp({ x: drag.quad[drag.index].x + dx, y: drag.quad[drag.index].y + dy })
      focus = next[drag.index]
    } else {
      // Slide the whole edge along its normal (keeps the edge's direction).
      const a = drag.quad[drag.index]
      const b = drag.quad[(drag.index + 1) % 4]
      const len = Math.hypot(b.x - a.x, b.y - a.y) || 1
      const nx = -(b.y - a.y) / len
      const ny = (b.x - a.x) / len
      const d = dx * nx + dy * ny
      next[drag.index] = clamp({ x: a.x + nx * d, y: a.y + ny * d })
      next[(drag.index + 1) % 4] = clamp({ x: b.x + nx * d, y: b.y + ny * d })
      focus = midpoint(next[drag.index], next[(drag.index + 1) % 4])
    }
    onChange(next)
    drawLoupe(focus)
  }

  function endDrag(event) {
    if (dragRef.current?.pointerId !== event.pointerId) return
    dragRef.current = null
    setLoupe(null)
  }

  // Redraw the loupe once the image has loaded (first drag can start immediately).
  useEffect(() => {
    if (!loupe) return
    const drag = dragRef.current
    if (drag) drawLoupe(drag.type === "corner" ? quad[drag.index] : midpoint(quad[drag.index], quad[(drag.index + 1) % 4]))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loupe])

  const points = quad.map((p) => `${p.x},${p.y}`).join(" ")
  const outline = valid ? "#dba476" : "#ef6b5b"

  return (
    <div ref={containerRef} className="relative flex h-full w-full items-center justify-center overflow-hidden">
      {scale > 0 && (
        <div className="relative" style={{ width: displayW, height: displayH }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            ref={imgRef}
            src={imageUrl}
            alt="Captured page"
            draggable={false}
            className="pointer-events-none absolute inset-0 h-full w-full select-none"
          />
          <svg
            ref={svgRef}
            viewBox={`0 0 ${width} ${height}`}
            className="absolute inset-0 h-full w-full touch-none select-none"
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
          >
            <path
              d={`M0 0H${width}V${height}H0Z M${quad.map((p) => `${p.x} ${p.y}`).join(" L")} Z`}
              fill="rgba(0,0,0,0.45)"
              fillRule="evenodd"
            />
            <polygon points={points} fill={valid ? "rgba(219,164,118,0.10)" : "rgba(239,107,91,0.12)"} stroke={outline} strokeWidth={2.5 * unit} />
            {quad.map((a, i) => {
              const m = midpoint(a, quad[(i + 1) % 4])
              return (
                <g key={`edge-${i}`} onPointerDown={(e) => startDrag(e, "edge", i)} style={{ cursor: "grab" }}>
                  <circle cx={m.x} cy={m.y} r={22 * unit} fill="transparent" />
                  <circle cx={m.x} cy={m.y} r={7 * unit} fill="#1a1714" stroke={outline} strokeWidth={2.5 * unit} />
                </g>
              )
            })}
            {quad.map((p, i) => (
              <g key={`corner-${i}`} onPointerDown={(e) => startDrag(e, "corner", i)} style={{ cursor: "grab" }}>
                <circle cx={p.x} cy={p.y} r={28 * unit} fill="transparent" />
                <circle cx={p.x} cy={p.y} r={12 * unit} fill="rgba(219,164,118,0.25)" stroke={outline} strokeWidth={3 * unit} />
              </g>
            ))}
          </svg>
        </div>
      )}
      {loupe && (
        <canvas
          ref={loupeRef}
          className="pointer-events-none absolute top-3 rounded-full border-2 border-[#dba476] shadow-[0_8px_24px_rgba(0,0,0,0.5)]"
          style={{ width: LOUPE_SIZE, height: LOUPE_SIZE, [loupe.left ? "left" : "right"]: 12 }}
        />
      )}
    </div>
  )
}

function midpoint(a, b) {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
}
