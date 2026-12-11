"use client"

// Status of a question's AI tag suggestions (made on the server when the question was submitted),
// with a manual retry where it makes sense (failed, abandoned, or the question changed since).

import { useEffect, useRef, useState } from "react"
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, Sparkles } from "lucide-react"

import { runQuestionTagging } from "@/services/ai/tagging"
import { cn } from "@/lib/utils"

const LABELS = {
  pending: "AI tagging not run yet",
  processing: "AI tagging in progress",
  ready: "AI suggestions ready",
  needs_review: "AI suggestions need review",
  failed: "Manual tagging required",
}

export function AiTaggingStatus({ questionId, aiTagging, onUpdated, onApply, applied = false }) {
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState("")
  const [message, setMessage] = useState("")
  const status = aiTagging?.status || "pending"
  const reasons = aiTagging?.suggestions?.review_reasons || []
  const canRun = !running && (status === "pending" || aiTagging?.can_retry || aiTagging?.outdated || !aiTagging)

  // A job that is queued or running on the server: follow it until it settles (once per mount).
  const followRef = useRef(null)
  const onUpdatedRef = useRef(onUpdated)
  useEffect(() => {
    onUpdatedRef.current = onUpdated
  }, [onUpdated])
  const status0 = aiTagging?.status
  useEffect(() => {
    if (!questionId || followRef.current || (status0 !== "pending" && status0 !== "processing")) return
    const controller = new AbortController()
    followRef.current = controller
    runQuestionTagging(questionId, { signal: controller.signal })
      .then((result) => {
        if (result.aiTagging) onUpdatedRef.current?.(result.aiTagging)
      })
      .catch(() => {})
  }, [questionId, status0])
  useEffect(() => () => followRef.current?.abort(), [])

  async function run() {
    setRunning(true)
    setMessage("")
    const result = await runQuestionTagging(questionId, {
      retry: true,
      onStatus: setProgress,
    })
    setRunning(false)
    setProgress("")
    if (result.state === "failed") setMessage(result.message)
    if (result.state === "skipped") setMessage(result.message)
    if (result.aiTagging) onUpdated?.(result.aiTagging)
  }

  const tone =
    status === "ready" ? "border-sky-400/25 bg-sky-500/[0.06]"
      : status === "needs_review" ? "border-amber-400/30 bg-amber-500/[0.06]"
        : status === "failed" ? "border-red-400/25 bg-red-500/[0.06]"
          : "border-[#3b2a22]/55 bg-[#181410]"
  const Icon = running || status === "processing" ? Loader2 : status === "failed" || status === "needs_review" ? AlertTriangle : status === "ready" ? CheckCircle2 : Sparkles

  return (
    <div className={cn("rounded-2xl border px-4 py-3 text-[13px] text-[#c4b5a8]", tone)} role="status" aria-live="polite">
      <div className="flex flex-wrap items-center gap-2">
        <Icon className={cn("size-4", (running || status === "processing") && "animate-spin")} aria-hidden />
        <span className="font-semibold text-[#e5e2e1]">{running ? progress || "Running…" : LABELS[status] || status}</span>
        {aiTagging?.model && !running && <span className="text-[11px] text-[#8c8178]">· {aiTagging.model}</span>}
        {aiTagging?.outdated && !running && <span className="text-[11px] text-amber-200/80">· the question changed since</span>}
        <span className="ml-auto flex gap-2">
          {onApply && (status === "ready" || status === "needs_review") && !running && (
            <button
              type="button"
              onClick={onApply}
              className="rounded-full border border-sky-400/35 px-3 py-1 text-[12px] text-sky-100 hover:bg-sky-500/10"
            >
              {applied ? "Re-apply suggestions" : "Apply suggestions"}
            </button>
          )}
          {canRun && (
            <button
              type="button"
              onClick={run}
              className="inline-flex items-center gap-1.5 rounded-full border border-[#7c573a]/55 px-3 py-1 text-[12px] text-[#dba476] hover:bg-[#261a12]"
            >
              <RefreshCw className="size-3.5" />
              {status === "pending" && !aiTagging?.attempts ? "Suggest tags with AI" : "Retry AI tagging"}
            </button>
          )}
        </span>
      </div>
      {aiTagging?.suggestions?.summary && !running && (
        <p className="mt-2 text-[12px] leading-relaxed text-[#a28c83]">{aiTagging.suggestions.summary}</p>
      )}
      {status === "failed" && aiTagging?.error && !running && (
        <p className="mt-2 text-[12px] text-red-200/80">{aiTagging.error}</p>
      )}
      {reasons.length > 0 && !running && (
        <ul className="mt-2 list-disc pl-5 text-[12px] text-amber-100/80">
          {reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      )}
      {message && <p className="mt-2 text-[12px] text-[#dba476]">{message}</p>}
    </div>
  )
}
