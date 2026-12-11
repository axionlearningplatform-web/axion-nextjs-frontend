"use client"

// SVG visual editor (image → SVG). One visual of kind "svg" in a question's visuals list.
// Upload a photo/scan/screenshot of a diagram → the browser cleans it up → DeepSeek (server-side)
// describes it as a JSON scene → our deterministic renderer draws the SVG → optional visual check:
// the render is rasterised and DeepSeek compares it with the original once and corrects the scene.
// Stored with the question: `scene` (to keep editing), `original_scene` (the version generated from
// the image, so it can be restored) and `svg` (sanitised again by the server).
// The uploaded image itself is never stored.
//
// One undo/redo history covers everything that changes the scene: generation, the visual check,
// manual edits in the diagram editor and accepted AI suggestions (see services/ai/svgScene/model.js).

import { useEffect, useRef, useState } from "react"
import { Code2, Copy, ImagePlus, Loader2, PenLine, Redo2, RefreshCw, RotateCcw, ScanSearch, Undo2, Wand2, X } from "lucide-react"

import { DiagramEditor } from "@/components/diagram/DiagramEditor"
import { canRedo, canUndo, commit, createHistory, currentScene, normalizeScene, redo, undo } from "@/services/ai/svgScene/model"
import { requestScene } from "@/services/ai/svgScene/client"
import { preprocessDiagramImage } from "@/services/ai/svgScene/preprocess"
import { rasteriseScene, renderScene } from "@/services/ai/svgScene/renderer"
import { cn } from "@/lib/utils"

const CANVAS_LONG_SIDE = 1000

function canvasSize(source) {
  const scale = CANVAS_LONG_SIDE / Math.max(source.width, source.height)
  return { width: Math.round(source.width * scale), height: Math.round(source.height * scale) }
}

function addUsage(total, usage) {
  if (!usage) return total
  return {
    calls: (total?.calls || 0) + (usage.calls || 0),
    tokens: (total?.tokens || 0) + (usage.prompt_tokens || 0) + (usage.completion_tokens || 0),
    cost: (total?.cost || 0) + (usage.cost_usd || 0),
  }
}

const buttonBase = "inline-flex h-9 items-center justify-center gap-1.5 rounded-full border px-3 text-[12px] disabled:opacity-50"
const quietButton = cn(buttonBase, "border-[#3b2a22]/55 text-[#c4b5a8] hover:text-[#dba476]")
const primaryButton = cn(buttonBase, "border-[#c8864a]/60 bg-[#c8864a]/15 font-semibold text-[#f0c99e] hover:bg-[#c8864a]/25")

export function SvgVisualEditor({ visual, subjectId, onApply }) {
  const [history, setHistory] = useState(() => (visual?.scene ? createHistory(visual.scene, "Saved diagram") : null))
  // The latest history for async jobs (a job may finish after the teacher made other changes).
  const historyRef = useRef(history)
  const [editing, setEditing] = useState(null) // {history} as it was when the editor opened (for Discard)
  const scene = history ? currentScene(history) : null
  const svg = visual?.svg || ""
  const [source, setSource] = useState(null) // {dataUrl, width, height, original, steps, originalUrl, name}
  const [showOriginal, setShowOriginal] = useState(false)
  const [warnings, setWarnings] = useState([])
  const [autoRefine, setAutoRefine] = useState(true)
  const [instruction, setInstruction] = useState("")
  const [busy, setBusy] = useState(false)
  const [step, setStep] = useState("")
  const [error, setError] = useState("")
  const [usage, setUsage] = useState(null)
  const [copied, setCopied] = useState(false)
  const fileRef = useRef(null)
  const abortRef = useRef(null)
  // Jobs take a while: always apply results through the latest props, so edits the teacher made
  // meanwhile (alt text, other visuals) are not overwritten by a stale callback.
  const latest = useRef({ onApply, visual })
  useEffect(() => {
    latest.current = { onApply, visual }
  })
  // If the visual is removed while a job runs, cancel it so its result can't land on another visual.
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      abortRef.current?.abort()
    }
  }, [])

  // Moves to a history state and stores its scene + rendered SVG on the visual (live, so the
  // question preview and the saved question always match the editor).
  function changeHistory(next, { original = null } = {}) {
    if (!mounted.current) return
    historyRef.current = next
    setHistory(next)
    const current = currentScene(next)
    let rendered = { svg: "", warnings: [] }
    try {
      rendered = renderScene(current)
    } catch (failure) {
      rendered = { svg: "", warnings: [failure.message || "Nothing to draw."] }
    }
    setWarnings(rendered.warnings)
    const { onApply: apply, visual: stored } = latest.current
    const description = String(current?.description || "").trim()
    apply({
      scene: current,
      svg: rendered.svg,
      // Older visuals have no original yet: the scene they were saved with counts as the original.
      ...(original ? { original_scene: original } : !stored?.original_scene && next.entries[0] ? { original_scene: next.entries[0].scene } : {}),
      // Alt text starts from the model's description (teachers can edit it; marking and the voice tutor read it).
      ...(!String(stored?.alt_description || "").trim() && description ? { alt_description: description.slice(0, 1000) } : {}),
    })
  }

  // A new scene from the AI (generation or visual check): renders first, so a broken scene is never applied.
  function pushGenerated(nextScene, label) {
    renderScene(nextScene)
    const h = historyRef.current
    const next = h ? commit(h, nextScene, label, "generate") : createHistory(nextScene, label, "generate")
    changeHistory(next, { original: currentScene(next) })
  }

  async function pickFile(file) {
    if (!file) return
    setError("")
    try {
      const cleaned = await preprocessDiagramImage(file)
      if (source?.originalUrl) URL.revokeObjectURL(source.originalUrl)
      setSource({ ...cleaned, originalUrl: URL.createObjectURL(file), name: file.name })
      setShowOriginal(false)
    } catch (failure) {
      setError(failure.message || "This image could not be used.")
    } finally {
      if (fileRef.current) fileRef.current.value = ""
    }
  }

  function clearImage() {
    abortRef.current?.abort()
    if (source?.originalUrl) URL.revokeObjectURL(source.originalUrl)
    setSource(null)
    setError("")
  }

  async function runJob(mode) {
    if (busy || !subjectId) return
    if (!source) {
      setError("Add the diagram image again to do this (images are not stored).")
      return
    }
    const controller = new AbortController()
    abortRef.current = controller
    setBusy(true)
    setError("")
    const size = source ? canvasSize(source) : { width: scene?.width || 1000, height: scene?.height || 700 }
    let total = usage
    let applied = false
    try {
      let current = scene
      if (mode === "generate") {
        const result = await requestScene({
          subjectId, mode: "generate", image: source.dataUrl, instruction, ...size, onStatus: setStep, signal: controller.signal,
        })
        total = addUsage(total, result.usage)
        current = result.scene
        pushGenerated(current, "Generated from image")
        current = currentScene(historyRef.current)
        applied = true
      }
      // Visual check: one comparison of our render against the original (bounded, never a loop).
      if (mode === "refine" || (mode === "generate" && autoRefine)) {
        setStep("Rendering for a visual check…")
        const render = await rasteriseScene(current)
        const result = await requestScene({
          subjectId, mode: "refine", image: source.dataUrl, render, scene: current, ...size, onStatus: setStep, signal: controller.signal,
        })
        total = addUsage(total, result.usage)
        try {
          pushGenerated(result.scene, "Visual check")
        } catch {
          setError("The visual check returned a scene that couldn't be drawn, so the earlier version is kept.")
        }
      }
    } catch (failure) {
      if (!mounted.current) return
      const message = failure.code === "cancelled" ? "Cancelled." : failure.message || "Something went wrong."
      if (applied) {
        // The reconstruction worked; only the visual check failed.
        setError(`The visual check didn't finish (${message}) The reconstruction is shown without it.`)
      } else {
        setError(scene ? `${message} The previous version is kept.` : message)
      }
    } finally {
      if (!mounted.current) return
      setUsage(total)
      abortRef.current = null
      setBusy(false)
      setStep("")
    }
  }

  function restoreOriginal() {
    const original = visual?.original_scene
    if (!original || !history) return
    if (!window.confirm("Replace the current diagram with the version first generated from the image? You can undo this.")) return
    changeHistory(commit(history, normalizeScene(original), "Restore original", "restore"))
  }

  function openEditor() {
    if (!history) return
    setEditing({ history })
  }

  function discardEdits() {
    if (!editing) return
    if (editing.history !== history && !window.confirm("Discard the changes made in the editor?")) return
    changeHistory(editing.history)
    setEditing(null)
  }

  async function copySvg() {
    try {
      await navigator.clipboard.writeText(svg)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      setError("Copy failed: your browser blocked clipboard access.")
    }
  }

  if (!subjectId) {
    return <p className="text-[12px] text-[#8c8178]">Choose the subject first.</p>
  }

  const uncertain = Array.isArray(scene?.uncertain) ? scene.uncertain.filter(Boolean).slice(0, 8) : []

  return (
    <div className="grid gap-3 rounded-2xl border border-[#7c573a]/40 bg-[#1e1511]/60 p-3">
      <div className="flex flex-wrap items-center gap-2 text-[12px] font-semibold text-[#dba476]">
        <ScanSearch className="size-4" aria-hidden />
        {svg ? "Change this SVG visual" : "Create an SVG visual from an image"}
        <span className="font-normal text-[#8c8178]">· the image is used only to build the diagram, never stored</span>
      </div>

      <input
        ref={fileRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={(event) => pickFile(event.target.files?.[0])}
      />

      {!source && svg ? (
        <div
          className="flex max-h-[260px] justify-center overflow-hidden rounded-xl border border-[#3b2a22]/55 bg-[#16130f] p-3 [&_svg]:h-auto [&_svg]:max-h-[236px] [&_svg]:max-w-full"
          aria-label="Saved SVG visual"
          // Built by our renderer and sanitised again by the server before it was stored.
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : null}

      {!source ? (
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          onDragOver={(event) => event.preventDefault()}
          onDrop={(event) => {
            event.preventDefault()
            pickFile(event.dataTransfer.files?.[0])
          }}
          className="flex min-h-[90px] flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-[#3b2a22] bg-white/[0.02] text-[12px] text-[#a28c83] hover:border-[#c8864a]/60 hover:text-[#dba476]"
        >
          <ImagePlus className="size-5" />
          {svg ? "Drop the original image here to regenerate or run a visual check" : "Drop a diagram image here or click to choose (photo, scan, screenshot)"}
        </button>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <figure className="grid gap-1.5">
              <figcaption className="flex items-center justify-between text-[11px] text-[#8c8178]">
                <span>{showOriginal ? "Original" : "Cleaned (sent to the model)"}</span>
                <button type="button" className="hover:text-[#dba476]" onClick={() => setShowOriginal((value) => !value)}>
                  {showOriginal ? "show cleaned" : "show original"}
                </button>
              </figcaption>
              <div className="flex h-[220px] items-center justify-center overflow-hidden rounded-xl border border-[#3b2a22]/55 bg-white">
                {/* eslint-disable-next-line @next/next/no-img-element -- local preview only */}
                <img src={showOriginal ? source.originalUrl : source.dataUrl} alt="Source diagram" className="max-h-full max-w-full object-contain" />
              </div>
            </figure>
            <figure className="grid gap-1.5">
              <figcaption className="text-[11px] text-[#8c8178]">SVG reconstruction</figcaption>
              <div
                className="flex h-[220px] items-center justify-center overflow-hidden rounded-xl border border-[#3b2a22]/55 bg-[#16130f] p-2 [&_svg]:h-auto [&_svg]:max-h-full [&_svg]:max-w-full"
                aria-label="SVG reconstruction"
              >
                {svg ? (
                  // Built by our renderer from validated numbers and escaped text, never model markup.
                  <div className="flex h-full w-full items-center justify-center" dangerouslySetInnerHTML={{ __html: svg }} />
                ) : busy ? (
                  <Loader2 className="size-5 animate-spin text-[#c8864a]" />
                ) : (
                  <span className="px-4 text-center text-[12px] text-[#6f6258]">Click Reconstruct to build the SVG.</span>
                )}
              </div>
            </figure>
          </div>
          <p className="text-[11px] text-[#7a6d63]">
            {source.name} · {source.original.width}×{source.original.height}px
            {source.steps.length ? ` · ${source.steps.join(", ")}` : " · no cleanup needed"}
          </p>
        </>
      )}

      <textarea
        value={instruction}
        onChange={(event) => setInstruction(event.target.value)}
        rows={2}
        disabled={busy}
        placeholder="Optional note for the model when reconstructing, e.g. this is a velocity–time graph"
        className="min-h-[56px] resize-y rounded-xl border border-[#3b2a22]/55 bg-white/[0.035] px-3 py-2 text-[13px] leading-relaxed text-[#e5e2e1] outline-none placeholder:text-[#6f6258] focus:border-[#ffb595]/40"
        aria-label="Note for the SVG reconstruction"
      />

      <div className="flex flex-wrap items-center gap-2">
        {busy ? (
          <button type="button" onClick={() => abortRef.current?.abort()} className={cn(buttonBase, "border-red-400/30 text-red-200 hover:bg-red-500/10")}>
            Cancel
          </button>
        ) : (
          <>
            <button type="button" disabled={!source} onClick={() => runJob("generate")} className={primaryButton}>
              <Wand2 className="size-4" /> {scene ? "Regenerate" : "Reconstruct"}
            </button>
            {scene && (
              <>
                <button type="button" onClick={openEditor} className={primaryButton}>
                  <PenLine className="size-4" /> Open editor
                </button>
                <button type="button" disabled={!source} onClick={() => runJob("refine")} className={quietButton} title={source ? "Compare the render with the original once more and fix differences" : "Add the original image to run a visual check"}>
                  <RefreshCw className="size-4" /> Check against image
                </button>
              </>
            )}
            <button type="button" onClick={() => fileRef.current?.click()} className={quietButton}>
              <ImagePlus className="size-4" /> {source ? "Replace image" : "Choose image"}
            </button>
            {history && (
              <>
                <button type="button" disabled={!canUndo(history)} onClick={() => changeHistory(undo(history))} className={quietButton} aria-label="Undo"
                  title={canUndo(history) ? `Undo ${history.entries[history.index].label}` : "Nothing to undo"}>
                  <Undo2 className="size-4" />
                </button>
                <button type="button" disabled={!canRedo(history)} onClick={() => changeHistory(redo(history))} className={quietButton} aria-label="Redo"
                  title={canRedo(history) ? `Redo ${history.entries[history.index + 1].label}` : "Nothing to redo"}>
                  <Redo2 className="size-4" />
                </button>
              </>
            )}
            {visual?.original_scene && history && (
              <button type="button" onClick={restoreOriginal} className={quietButton} title="Go back to the version generated from the image (undoable)">
                <RotateCcw className="size-4" /> Restore original
              </button>
            )}
            {svg && (
              <button type="button" onClick={copySvg} className={quietButton}>
                <Copy className="size-4" /> {copied ? "Copied" : "Copy SVG"}
              </button>
            )}
            {source && (
              <button type="button" onClick={clearImage} className={cn(quietButton, "hover:text-red-200")} aria-label="Remove the source image">
                <X className="size-4" />
              </button>
            )}
          </>
        )}
        <label className="ml-auto flex cursor-pointer items-center gap-2 text-[12px] text-[#c4b5a8]">
          <input type="checkbox" checked={autoRefine} disabled={busy} onChange={(event) => setAutoRefine(event.target.checked)} className="size-3.5 accent-[#c8864a]" />
          Visual check after reconstructing
        </label>
      </div>

      {busy && step && (
        <p className="flex items-center gap-2 text-[12px] text-[#c99f7d]">
          <Loader2 className="size-3.5 animate-spin" /> {step}
        </p>
      )}
      {error && <p role="alert" className="rounded-xl border border-red-400/25 bg-red-500/10 px-3 py-2 text-[12px] text-red-200">{error}</p>}

      {(warnings.length > 0 || uncertain.length > 0) && (
        <div className="grid gap-1 rounded-xl border border-amber-400/20 bg-amber-400/5 px-3 py-2 text-[12px] text-amber-100/80">
          {uncertain.map((item, index) => <p key={`u${index}`}>Unclear in the image: {String(item).slice(0, 200)}</p>)}
          {warnings.map((item, index) => <p key={`w${index}`}>Renderer: {item}</p>)}
        </div>
      )}

      {scene && (
        <details className="group/scene">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[12px] text-[#8c8178] hover:text-[#dba476] [&::-webkit-details-marker]:hidden">
            <Code2 className="size-3.5" /> Scene JSON from the model
            {usage ? <span className="ml-auto text-[11px] text-[#6f6258]">{usage.calls} calls · {usage.tokens.toLocaleString()} tokens · ${usage.cost.toFixed(4)}</span> : null}
          </summary>
          <pre className="mt-2 max-h-64 overflow-auto rounded-xl border border-[#3b2a22]/55 bg-black/20 p-3 text-[11px] leading-relaxed text-[#c4b5a8]">
            {JSON.stringify(scene, null, 2)}
          </pre>
        </details>
      )}

      {editing && history && (
        <DiagramEditor
          history={history}
          onHistory={changeHistory}
          onDone={() => setEditing(null)}
          onDiscard={discardEdits}
          subjectId={subjectId}
          sourceImage={source?.dataUrl || null}
          originalScene={visual?.original_scene || null}
        />
      )}
    </div>
  )
}
