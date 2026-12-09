"use client"

// DocumentScanner — CamScanner-style multi-page scanning, entirely on device.
//
//   camera  → live camera with page-edge overlay (+ optional auto-capture), or the
//             device camera app / photo library when live video is unavailable
//             (browsers only allow live camera on https or localhost)
//   adjust  → auto-detected corners; drag corners or edges to fine-tune
//   review  → straightened greyscale scan; rotate, switch filter, re-crop, retake
//   keep    → page added; carry on scanning, or Done
//
// task.mode: "new" (scan several pages) | "retake" (replace one page with a new
// photo) | "edit" (re-crop/filter an existing page). Nothing is uploaded here;
// pages are handed back via onComplete and live only until the question closes.

import { useCallback, useEffect, useRef, useState } from "react"
import {
  Camera,
  Check,
  Crop,
  Expand,
  ImagePlus,
  Loader2,
  RotateCcw,
  RotateCw,
  ScanLine,
  Wand2,
  X,
} from "lucide-react"

import QuadEditor from "@/components/scanner/QuadEditor"
import { cn, createId } from "@/lib/utils"
import { defaultQuad, isValidQuad } from "@/services/scanner/detect"
import {
  canvasToBlob,
  detectInCanvas,
  drawToCanvas,
  loadImageToCanvas,
  nextFrame,
  renderPage,
} from "@/services/scanner/imageIO"

const LIVE_DETECT_MS = 350
const LIVE_DETECT_SIDE = 320
const AUTO_CAPTURE_STEADY = 4 // consecutive steady detections (~1.4 s)

function liveCameraSupported() {
  return (
    typeof window !== "undefined" &&
    window.isSecureContext &&
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia)
  )
}

function fullQuad(width, height) {
  return [
    { x: 0, y: 0 },
    { x: width, y: 0 },
    { x: width, y: height },
    { x: 0, y: height },
  ]
}

/**
 * A page object (kept by the Photo tab). Object URLs are revoked by the owner.
 * `rendered` is the already-processed result from the review step, if any.
 */
async function makePage({ id, sourceCanvas, sourceBlob, quad, detectedQuad, found, filter, rotation, rendered }) {
  const result = rendered || (await renderPage(sourceCanvas, quad, { filter, rotation }))
  const blob = sourceBlob || (await canvasToBlob(sourceCanvas, "image/jpeg", 0.92))
  return {
    id: id || createId(),
    sourceBlob: blob,
    sourceWidth: sourceCanvas.width,
    sourceHeight: sourceCanvas.height,
    quad,
    detectedQuad,
    found,
    filter,
    rotation,
    resultBlob: result.blob,
    resultUrl: URL.createObjectURL(result.blob),
    width: result.width,
    height: result.height,
  }
}

export default function DocumentScanner({ task, maxPages, onComplete, onClose }) {
  const mode = task?.mode || "new"
  const [step, setStep] = useState(mode === "edit" ? "adjust" : "camera")
  const [busy, setBusy] = useState(mode === "edit" ? "Opening page…" : "")
  const [error, setError] = useState("")
  const [sessionPages, setSessionPages] = useState([]) // pages kept in this session ("new" mode)
  const [current, setCurrent] = useState(null) // { canvas, url, quad, detectedQuad, found, filter, rotation, previewUrl }
  // Live camera needs https (or localhost); otherwise the device camera app is used.
  const [live, setLive] = useState(() => ({ supported: liveCameraSupported(), active: false, quad: null, videoW: 0, videoH: 0 }))
  const [autoCapture, setAutoCapture] = useState(false)
  const [steady, setSteady] = useState(0)

  const videoRef = useRef(null)
  const streamRef = useRef(null)
  const detectCanvasRef = useRef(null)
  const lastQuadRef = useRef(null)
  const steadyRef = useRef(0)
  const capturingRef = useRef(false)
  const takePhotoRef = useRef(null)
  const libraryRef = useRef(null)
  const autoCaptureRef = useRef(false)

  const remaining = Math.max(0, maxPages - sessionPages.length)

  // ── Current photo lifecycle ───────────────────────────────────────────────
  const replaceCurrent = useCallback((next) => {
    setCurrent((prev) => {
      if (prev?.url && prev.url !== next?.url) URL.revokeObjectURL(prev.url)
      if (prev?.previewUrl && prev.previewUrl !== next?.previewUrl) URL.revokeObjectURL(prev.previewUrl)
      return next
    })
  }, [])

  async function beginAdjust(canvas, { quad, detectedQuad, found, filter = "scan", rotation = 0, blob } = {}) {
    const sourceBlob = blob || (await canvasToBlob(canvas, "image/jpeg", 0.92))
    let detection = { quad: detectedQuad, found }
    if (!quad) {
      setBusy("Finding the page…")
      await nextFrame()
      detection = detectInCanvas(canvas)
    }
    replaceCurrent({
      canvas,
      blob: sourceBlob,
      url: URL.createObjectURL(sourceBlob),
      quad: quad || detection.quad,
      detectedQuad: detection.quad || quad,
      found: Boolean(detection.found),
      filter,
      rotation,
      previewUrl: "",
      previewSize: null,
    })
    setBusy("")
    setStep("adjust")
  }

  // "edit" mode: open the existing page's photo straight into the corner editor.
  useEffect(() => {
    if (mode !== "edit" || !task?.page) return
    let cancelled = false
    ;(async () => {
      try {
        const canvas = await loadImageToCanvas(task.page.sourceBlob)
        if (cancelled) return
        await beginAdjust(canvas, {
          quad: task.page.quad,
          detectedQuad: task.page.detectedQuad,
          found: task.page.found,
          filter: task.page.filter,
          rotation: task.page.rotation,
          blob: task.page.sourceBlob,
        })
      } catch (err) {
        if (!cancelled) setError(err.message || "Could not open this page.")
        setBusy("")
      }
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ── Live camera ───────────────────────────────────────────────────────────
  const stopCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop())
    streamRef.current = null
    setLive((prev) => ({ ...prev, active: false, quad: null }))
  }, [])

  useEffect(() => {
    if (step !== "camera" || !live.supported) return undefined
    let cancelled = false
    ;(async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: "environment" }, width: { ideal: 3840 }, height: { ideal: 2160 } },
        })
        if (cancelled) {
          stream.getTracks().forEach((track) => track.stop())
          return
        }
        streamRef.current = stream
        const video = videoRef.current
        if (video) {
          video.srcObject = stream
          await video.play().catch(() => {})
        }
        setLive((prev) => ({ ...prev, active: true }))
      } catch {
        // Permission denied or no camera: the photo buttons below still work.
        setLive((prev) => ({ ...prev, supported: false }))
      }
    })()
    return () => {
      cancelled = true
      stopCamera()
    }
  }, [step, live.supported, stopCamera])

  // Attach the stream once both it and the <video> element exist.
  useEffect(() => {
    const video = videoRef.current
    const stream = streamRef.current
    if (!live.active || !video || !stream || video.srcObject === stream) return
    video.srcObject = stream
    video.play().catch(() => {})
  }, [live.active, live.supported])

  const captureFromVideo = useCallback(async () => {
    const video = videoRef.current
    if (!video?.videoWidth || capturingRef.current) return
    capturingRef.current = true
    try {
      const canvas = drawToCanvas(video, video.videoWidth, video.videoHeight)
      stopCamera()
      await beginAdjust(canvas)
    } catch (err) {
      setError(err.message || "Could not capture the photo.")
      setBusy("")
    } finally {
      capturingRef.current = false
      steadyRef.current = 0
      lastQuadRef.current = null
      setSteady(0)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stopCamera])

  // Live page outline (and auto-capture when the page is held steady).
  useEffect(() => {
    if (step !== "camera" || !live.active) return undefined
    const timer = setInterval(() => {
      const video = videoRef.current
      if (!video || video.readyState < 2 || !video.videoWidth || capturingRef.current) return
      const scale = Math.min(1, LIVE_DETECT_SIDE / Math.max(video.videoWidth, video.videoHeight))
      const w = Math.round(video.videoWidth * scale)
      const h = Math.round(video.videoHeight * scale)
      let canvas = detectCanvasRef.current
      if (!canvas) {
        canvas = document.createElement("canvas")
        detectCanvasRef.current = canvas
      }
      canvas.width = w
      canvas.height = h
      canvas.getContext("2d", { willReadFrequently: true }).drawImage(video, 0, 0, w, h)
      const result = detectInCanvas(canvas, { maxSide: LIVE_DETECT_SIDE, refine: false })
      const quad = result.found ? result.quad.map((p) => ({ x: p.x / scale, y: p.y / scale })) : null
      setLive((prev) => ({ ...prev, quad, videoW: video.videoWidth, videoH: video.videoHeight }))

      // Steadiness: every corner moved less than 1.5% of the frame diagonal.
      const diag = Math.hypot(video.videoWidth, video.videoHeight)
      const previous = lastQuadRef.current
      const isSteady =
        quad && previous && quad.every((p, i) => Math.hypot(p.x - previous[i].x, p.y - previous[i].y) < diag * 0.015)
      steadyRef.current = quad && result.score >= 0.45 && isSteady ? steadyRef.current + 1 : 0
      lastQuadRef.current = quad
      setSteady(steadyRef.current)
      if (autoCaptureRef.current && steadyRef.current >= AUTO_CAPTURE_STEADY) captureFromVideo()
    }, LIVE_DETECT_MS)
    return () => clearInterval(timer)
  }, [step, live.active, captureFromVideo])

  async function openPhotoFile(file) {
    if (!file) return
    setError("")
    setBusy("Opening photo…")
    try {
      await nextFrame()
      const canvas = await loadImageToCanvas(file)
      stopCamera()
      await beginAdjust(canvas)
    } catch (err) {
      setError(err.message || "This photo could not be opened.")
      setBusy("")
    }
  }

  // ── Adjust / review ───────────────────────────────────────────────────────
  async function renderPreview(next) {
    setBusy("Straightening and cleaning…")
    await nextFrame()
    try {
      const result = await renderPage(next.canvas, next.quad, { filter: next.filter, rotation: next.rotation })
      const previewUrl = URL.createObjectURL(result.blob)
      setCurrent((prev) => {
        if (prev?.previewUrl) URL.revokeObjectURL(prev.previewUrl)
        return { ...next, previewUrl, previewBlob: result.blob, previewSize: { width: result.width, height: result.height } }
      })
      setStep("review")
    } catch (err) {
      setError(err.message || "Could not process this page.")
    } finally {
      setBusy("")
    }
  }

  function retake() {
    replaceCurrent(null)
    setError("")
    setStep("camera")
  }

  async function keepPage({ finish = false } = {}) {
    if (!current) return
    setBusy("Saving page…")
    await nextFrame()
    try {
      const page = await makePage({
        id: mode === "new" ? undefined : task?.page?.id,
        sourceCanvas: current.canvas,
        sourceBlob: current.blob,
        quad: current.quad,
        detectedQuad: current.detectedQuad,
        found: current.found,
        filter: current.filter,
        rotation: current.rotation,
        rendered: current.previewBlob ? { blob: current.previewBlob, ...current.previewSize } : null,
      })
      replaceCurrent(null)
      if (mode !== "new") {
        onComplete([page], task)
        return
      }
      const pages = [...sessionPages, page]
      setSessionPages(pages)
      if (finish || pages.length >= maxPages) {
        onComplete(pages, task)
        return
      }
      setStep("camera")
    } catch (err) {
      setError(err.message || "Could not save this page.")
    } finally {
      setBusy("")
    }
  }

  function removeSessionPage(id) {
    setSessionPages((pages) => {
      const page = pages.find((p) => p.id === id)
      if (page?.resultUrl) URL.revokeObjectURL(page.resultUrl)
      return pages.filter((p) => p.id !== id)
    })
  }

  function close() {
    const unsaved = sessionPages.length
    if (unsaved && !window.confirm(`Discard ${unsaved} scanned page${unsaved === 1 ? "" : "s"}?`)) return
    sessionPages.forEach((p) => p.resultUrl && URL.revokeObjectURL(p.resultUrl))
    stopCamera()
    replaceCurrent(null)
    onClose()
  }

  function finishSession() {
    stopCamera()
    replaceCurrent(null)
    onComplete(sessionPages, task)
  }

  // Release the camera if the scanner unmounts unexpectedly.
  useEffect(() => () => streamRef.current?.getTracks().forEach((track) => track.stop()), [])

  // Stop the page behind the scanner from scrolling while it is open.
  useEffect(() => {
    const previous = document.body.style.overflow
    document.body.style.overflow = "hidden"
    return () => {
      document.body.style.overflow = previous
    }
  }, [])

  // ── Render ────────────────────────────────────────────────────────────────
  const title =
    mode === "edit" ? "Adjust page" : mode === "retake" ? "Retake page" : `Scan pages${sessionPages.length ? ` · ${sessionPages.length} kept` : ""}`

  return (
    <div className="fixed inset-0 z-[100] flex flex-col bg-[#0c0a09] text-[#e8e4dc]" role="dialog" aria-modal="true" aria-label="Document scanner">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-white/[0.06] px-4">
        <ScanLine className="size-5 text-[#dba476]" />
        <p className="flex-1 text-[14px] font-semibold tracking-[0.02em]">{title}</p>
        <button type="button" onClick={close} className="flex size-10 items-center justify-center rounded-full hover:bg-white/[0.06]" aria-label="Close scanner">
          <X className="size-5" />
        </button>
      </header>

      <main className="relative min-h-0 flex-1">
        {step === "camera" && (
          <CameraView
            live={live}
            videoRef={videoRef}
            steady={autoCapture ? steady : 0}
            remaining={remaining}
            onTakePhoto={() => takePhotoRef.current?.click()}
            onLibrary={() => libraryRef.current?.click()}
          />
        )}
        {step === "adjust" && current && (
          <div className="absolute inset-0 p-4 pb-2">
            <QuadEditor
              imageUrl={current.url}
              width={current.canvas.width}
              height={current.canvas.height}
              quad={current.quad}
              onChange={(quad) => setCurrent((prev) => ({ ...prev, quad }))}
            />
          </div>
        )}
        {step === "review" && current?.previewUrl && (
          <div className="absolute inset-0 flex items-center justify-center p-4">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={current.previewUrl} alt="Scanned page" className="max-h-full max-w-full rounded-[3px] bg-white object-contain shadow-[0_12px_40px_rgba(0,0,0,0.6)]" />
          </div>
        )}
        {busy && (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-black/55">
            <p className="inline-flex items-center gap-2 rounded-full bg-[#1a1714] px-4 py-2 text-[13px]">
              <Loader2 className="size-4 animate-spin text-[#dba476]" />
              {busy}
            </p>
          </div>
        )}
      </main>

      {error && (
        <p className="shrink-0 border-t border-[#d99658]/20 bg-[#d99658]/10 px-4 py-2 text-center text-[13px] text-[#f0b98a]">{error}</p>
      )}

      <footer className="shrink-0 border-t border-white/[0.06] px-4 py-3">
        {step === "camera" && (
          <div className="flex items-center gap-3">
            <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto">
              {sessionPages.map((page, index) => (
                <div key={page.id} className="relative shrink-0">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={page.resultUrl} alt={`Page ${index + 1}`} className="h-14 w-10 rounded-[2px] bg-white object-cover" />
                  <span className="absolute bottom-0.5 left-0.5 rounded-[2px] bg-black/70 px-1 text-[9px]">{index + 1}</span>
                  <button
                    type="button"
                    onClick={() => removeSessionPage(page.id)}
                    className="absolute -right-1.5 -top-1.5 flex size-5 items-center justify-center rounded-full bg-[#2a2420] text-[#e8e4dc]"
                    aria-label={`Remove page ${index + 1}`}
                  >
                    <X className="size-3" />
                  </button>
                </div>
              ))}
              {live.active && (
                <button
                  type="button"
                  onClick={() => {
                    autoCaptureRef.current = !autoCapture
                    setAutoCapture(!autoCapture)
                  }}
                  className={cn(
                    "ml-1 shrink-0 rounded-full border px-3 py-1.5 text-[11px] font-semibold uppercase tracking-[0.08em]",
                    autoCapture ? "border-[#dba476] bg-[#c8864a]/20 text-[#efbd94]" : "border-white/[0.12] text-[#9b8f84]"
                  )}
                >
                  Auto {autoCapture ? "on" : "off"}
                </button>
              )}
            </div>
            {live.active ? (
              <button
                type="button"
                onClick={captureFromVideo}
                disabled={remaining === 0 || Boolean(busy)}
                className="flex size-16 shrink-0 items-center justify-center rounded-full border-4 border-[#e8e4dc] disabled:opacity-40"
                aria-label="Capture page"
              >
                <span className="size-12 rounded-full bg-[#e8e4dc]" />
              </button>
            ) : null}
            <div className="flex flex-1 justify-end gap-2">
              {mode === "new" && sessionPages.length > 0 && (
                <button
                  type="button"
                  onClick={finishSession}
                  className="inline-flex h-11 items-center gap-2 rounded-[3px] border border-[#9b673d]/60 bg-[#c8864a]/15 px-5 text-[13px] font-semibold text-[#efbd94]"
                >
                  <Check className="size-4" />
                  Done ({sessionPages.length})
                </button>
              )}
            </div>
          </div>
        )}

        {step === "adjust" && current && (
          <div className="flex flex-wrap items-center gap-2">
            <p className="w-full pb-1 text-center text-[12px] text-[#9b8f84]">
              {current.found
                ? "Page edges found. Drag the corners or edges to fine-tune."
                : "Couldn’t find the page edges. Drag the corners onto the page corners."}
            </p>
            <ToolButton icon={Camera} label={mode === "edit" ? "Cancel" : "Retake"} onClick={mode === "edit" ? close : retake} />
            <ToolButton
              icon={Wand2}
              label="Auto"
              onClick={() => setCurrent((prev) => ({ ...prev, quad: prev.found ? prev.detectedQuad : defaultQuad(prev.canvas.width, prev.canvas.height) }))}
            />
            <ToolButton
              icon={Expand}
              label="Full photo"
              onClick={() => setCurrent((prev) => ({ ...prev, quad: fullQuad(prev.canvas.width, prev.canvas.height) }))}
            />
            <button
              type="button"
              disabled={!isValidQuad(current.quad) || Boolean(busy)}
              onClick={() => renderPreview(current)}
              className="ml-auto inline-flex h-11 items-center gap-2 rounded-[3px] border border-[#9b673d]/60 bg-[#c8864a]/20 px-6 text-[13px] font-semibold text-[#efbd94] disabled:opacity-40"
            >
              <Crop className="size-4" />
              Crop
            </button>
          </div>
        )}

        {step === "review" && current && (
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex overflow-hidden rounded-[3px] border border-white/[0.1]">
              {[
                ["scan", "Scan"],
                ["grey", "Grey"],
              ].map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => current.filter !== value && renderPreview({ ...current, filter: value })}
                  className={cn(
                    "h-11 px-4 text-[12px] font-semibold",
                    current.filter === value ? "bg-[#c8864a]/25 text-[#efbd94]" : "text-[#9b8f84]"
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
            <ToolButton icon={RotateCcw} label="Left" onClick={() => renderPreview({ ...current, rotation: current.rotation - 1 })} />
            <ToolButton icon={RotateCw} label="Right" onClick={() => renderPreview({ ...current, rotation: current.rotation + 1 })} />
            <ToolButton icon={Crop} label="Re-crop" onClick={() => setStep("adjust")} />
            {mode !== "edit" && <ToolButton icon={Camera} label="Retake" onClick={retake} />}
            <div className="ml-auto flex gap-2">
              {mode === "new" && remaining > 1 && (
                <button
                  type="button"
                  onClick={() => keepPage()}
                  disabled={Boolean(busy)}
                  className="inline-flex h-11 items-center gap-2 rounded-[3px] border border-white/[0.14] px-4 text-[13px] font-semibold text-[#e8e4dc] disabled:opacity-40"
                >
                  <ImagePlus className="size-4" />
                  Keep &amp; scan next
                </button>
              )}
              <button
                type="button"
                onClick={() => keepPage({ finish: true })}
                disabled={Boolean(busy)}
                className="inline-flex h-11 items-center gap-2 rounded-[3px] border border-[#9b673d]/60 bg-[#c8864a]/20 px-5 text-[13px] font-semibold text-[#efbd94] disabled:opacity-40"
              >
                <Check className="size-4" />
                {mode === "new" ? `Keep & finish (${sessionPages.length + 1})` : "Save page"}
              </button>
            </div>
          </div>
        )}
      </footer>

      {/* Device camera app / photo library (always available; the only option without live camera). */}
      <input
        ref={takePhotoRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={(event) => {
          openPhotoFile(event.target.files?.[0])
          event.target.value = ""
        }}
      />
      <input
        ref={libraryRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(event) => {
          openPhotoFile(event.target.files?.[0])
          event.target.value = ""
        }}
      />
    </div>
  )
}

function ToolButton({ icon: Icon, label, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex h-11 items-center gap-1.5 rounded-[3px] border border-white/[0.1] px-3 text-[12px] text-[#c4b5a8] hover:border-[#9b673d]/45 hover:text-[#efbd94]"
    >
      <Icon className="size-4" />
      {label}
    </button>
  )
}

function CameraView({ live, videoRef, steady, remaining, onTakePhoto, onLibrary }) {
  const boxRef = useRef(null)
  const [box, setBox] = useState({ w: 0, h: 0 })

  useEffect(() => {
    const el = boxRef.current
    if (!el) return undefined
    const measure = () => setBox({ w: el.clientWidth, h: el.clientHeight })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  if (remaining === 0) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-[14px] text-[#9b8f84]">
        Page limit reached. Tap Done to use your scans.
      </div>
    )
  }

  // Map video pixels onto the letterboxed (object-contain) video element.
  const scale = live.videoW ? Math.min(box.w / live.videoW, box.h / live.videoH) : 0
  const offsetX = (box.w - live.videoW * scale) / 2
  const offsetY = (box.h - live.videoH * scale) / 2
  const points = live.quad?.map((p) => `${offsetX + p.x * scale},${offsetY + p.y * scale}`).join(" ")

  return (
    <div ref={boxRef} className="absolute inset-0 bg-black">
      {live.supported && (
        <video ref={videoRef} playsInline muted autoPlay className="absolute inset-0 h-full w-full object-contain" />
      )}
      {live.active && points && (
        <svg className="pointer-events-none absolute inset-0 h-full w-full">
          <polygon points={points} fill="rgba(219,164,118,0.18)" stroke="#dba476" strokeWidth="3" strokeLinejoin="round" />
        </svg>
      )}
      {live.active && (
        <p className="absolute inset-x-0 bottom-4 text-center text-[13px] text-white/85 [text-shadow:0_1px_4px_rgba(0,0,0,0.9)]">
          {steady > 0 ? "Hold steady…" : points ? "Page found. Tap the shutter." : "Point the camera at your page"}
        </p>
      )}
      <div className={cn("flex flex-col items-center justify-center gap-3 p-6 text-center", live.active ? "absolute right-3 top-3 !p-0" : "h-full")}>
        {!live.active && (
          <>
            <ScanLine className="size-10 text-[#dba476]" />
            <p className="max-w-sm text-[14px] text-[#c4b5a8]">
              Lay your page on a darker surface, fill the frame, and make sure it&apos;s well lit.
            </p>
            {!live.supported && (
              <p className="max-w-sm text-[12px] text-[#6f6861]">
                Live camera preview needs a secure (https) connection, so your device&apos;s camera will open instead.
                The page edges are still found automatically.
              </p>
            )}
          </>
        )}
        <div className={cn("flex gap-2", live.active ? "flex-col" : "flex-wrap justify-center")}>
          {!live.active && (
            <button
              type="button"
              onClick={onTakePhoto}
              className="inline-flex h-12 items-center gap-2 rounded-[3px] border border-[#9b673d]/60 bg-[#c8864a]/20 px-6 text-[14px] font-semibold text-[#efbd94]"
            >
              <Camera className="size-5" />
              Take photo
            </button>
          )}
          <button
            type="button"
            onClick={onLibrary}
            className={cn(
              "inline-flex items-center gap-2 rounded-[3px] border border-white/[0.14] font-semibold text-[#e8e4dc]",
              live.active ? "h-10 bg-black/50 px-3 text-[12px]" : "h-12 px-6 text-[14px]"
            )}
          >
            <ImagePlus className="size-5" />
            {live.active ? "Photos" : "Choose from photos"}
          </button>
        </div>
      </div>
    </div>
  )
}
