"use client"

// After a question is submitted to moderation: the server makes AI tag suggestions in the
// background. This follows that job and says plainly what happened. Moderation never waits on it.

import { useEffect, useRef, useState } from "react"
import { CheckCircle2, Info, Loader2 } from "lucide-react"

import { runQuestionTagging } from "@/services/ai/tagging"
import { cn } from "@/lib/utils"

export function TaggingRunNotice({ questionId }) {
  const [state, setState] = useState({ phase: "running", text: "Preparing tag suggestions…" })
  const startedRef = useRef(false)

  useEffect(() => {
    if (!questionId || startedRef.current) return
    // Once per submission (re-renders, StrictMode). The job runs on the server either way.
    startedRef.current = true
    runQuestionTagging(questionId, {
      onStatus: (text) => setState({ phase: "running", text }),
    }).then((result) => {
      if (result.state === "done") {
        const count = result.aiTagging?.suggestions?.paths?.length || 0
        setState({ phase: "done", text: `Suggested ${count} curriculum tag${count === 1 ? "" : "s"} for the moderator to review.` })
      } else if (result.state === "failed") {
        setState({ phase: "manual", text: `Tags will be added manually in moderation. ${result.message || ""}` })
      } else {
        setState({ phase: "done", text: "Tag suggestions are already up to date for this question." })
      }
    })
  }, [questionId])

  const Icon = state.phase === "running" ? Loader2 : state.phase === "done" ? CheckCircle2 : Info
  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        "flex items-start gap-2 rounded-xl border px-4 py-3 text-[13px]",
        state.phase === "manual" ? "border-amber-400/25 bg-amber-500/[0.06] text-amber-100/90" : "border-[#3b2a22]/55 bg-[#1b1713] text-[#c4b5a8]"
      )}
    >
      <Icon className={cn("mt-0.5 size-4 shrink-0", state.phase === "running" && "animate-spin")} aria-hidden />
      <span>
        <span className="font-semibold">Question #{questionId} submitted to moderation.</span> {state.text}
      </span>
    </div>
  )
}
