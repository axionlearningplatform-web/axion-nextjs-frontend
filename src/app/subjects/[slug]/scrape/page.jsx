"use client"

import { useCallback, useMemo, useRef, useState } from "react"
import { useParams, useRouter, useSearchParams } from "next/navigation"
import { Loader2 } from "lucide-react"
import useSWR from "swr"

import { ImportForm } from "@/components/bookletImport/ImportForm"
import { ImportQuestion } from "@/components/bookletImport/ImportQuestion"
import { ImportReport } from "@/components/bookletImport/ImportReport"
import { Button } from "@/components/ui/button"
import { EMPTY_DECISIONS, plural, questionState } from "@/lib/bookletImport"
import fetcher from "@/lib/fetcher"

async function submitQuestion(batchId, question, decisions) {
  try {
    const response = await fetch(`/api/questions/imports/${batchId}/submit/`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question_id: question.id, decisions }),
    })
    const data = await response.json().catch(() => ({}))
    if (response.ok && data.status) return data
    return { status: "failed", errors: [data.detail || `The server returned HTTP ${response.status}.`] }
  } catch {
    // It may have been saved: sending it again is safe, because each question is only created once.
    return { status: "failed", errors: ["The connection dropped. Send it again; it will not be created twice."] }
  }
}

function Summary({ batch }) {
  const { metadata, summary } = batch
  const facts = [
    metadata.subject,
    metadata.topic,
    metadata.term && `Term ${metadata.term}`,
    metadata.week && `Week ${metadata.week}`,
  ].filter(Boolean)
  const chosen = summary.selected
  const numbers = [
    ["Questions", chosen.questions],
    ["Parts", chosen.parts],
    ["Subparts", chosen.subparts],
    ["Multiple choice", chosen.mcq],
    ["Diagrams", chosen.diagrams],
    ["Missing marks", chosen.missing_marks],
    ["To check", chosen.needs_review + chosen.failed],
  ].filter(([label, value]) => value || ["Questions", "Parts", "Diagrams"].includes(label))
  return (
    <div>
      <p className="break-words text-[14px] text-[#cfc4b9]">{batch.filename}</p>
      <p className="mt-1 text-[13px] text-[#8f8378]">{facts.length ? `${facts.join(" · ")} · ` : ""}Source: {batch.source}</p>
      <dl className="mt-5 flex flex-wrap gap-x-8 gap-y-4">
        {numbers.map(([label, value]) => (
          <div key={label}>
            <dd className="text-[26px] font-medium leading-none text-[#f0ebe4]">{value}</dd>
            <dt className="mt-1.5 text-[12px] text-[#8f8378]">{label}</dt>
          </div>
        ))}
      </dl>
      <p className="mt-5 max-w-[70ch] text-[13px] text-[#8f8378]">
        {[
          summary.examples_skipped > 0 && `Left out ${plural(summary.examples_skipped, "worked example")}.`,
          summary.diagrams_not_imported > 0 && `Left out ${plural(summary.diagrams_not_imported, "diagram")} that ${summary.diagrams_not_imported === 1 ? "is" : "are"} not in a question.`,
          summary.empty_files.length > 0 && `No questions in ${summary.empty_files.join(" or ")}.`,
        ].filter(Boolean).join(" ")}
      </p>
    </div>
  )
}

function Preview({ batch, slug, onReset }) {
  const [picks, setPicks] = useState({}) // question id -> bool, only where it differs from the default
  const [decisions, setDecisions] = useState({})
  const [results, setResults] = useState({})
  const [progress, setProgress] = useState(null) // {done, total}
  const stopRef = useRef(false)

  const onPick = useCallback((id, value) => setPicks((current) => ({ ...current, [id]: value })), [])
  const onDecide = useCallback((id, change) => {
    setDecisions((current) => ({ ...current, [id]: { ...EMPTY_DECISIONS, ...current[id], ...change } }))
  }, [])

  const rows = useMemo(() => batch.questions.map((question) => {
    const entryId = results[question.id]?.entry_id || question.entry_id
    return {
      question,
      entryId,
      picked: picks[question.id] ?? question.selected,
      state: questionState(question, decisions[question.id], entryId),
    }
  }), [batch.questions, decisions, picks, results])

  const queue = rows.filter((row) => row.picked && row.state === "ready")
  const waiting = rows.filter((row) => row.picked && row.state === "needs_decision").length
  const created = Object.values(results).filter((result) => result.status === "created").length
  const failed = Object.values(results).filter((result) => result.status === "failed").length

  async function send() {
    stopRef.current = false
    setProgress({ done: 0, total: queue.length })
    for (let index = 0; index < queue.length && !stopRef.current; index += 1) {
      const { question } = queue[index]
      const result = await submitQuestion(batch.id, question, decisions[question.id] || EMPTY_DECISIONS)
      setResults((current) => ({ ...current, [question.id]: result }))
      setProgress({ done: index + 1, total: queue.length })
    }
    setProgress(null)
  }

  return (
    <div className="grid gap-8 pb-28">
      <Summary batch={batch} />
      <ImportReport batch={batch} />

      {batch.sections.map((section) => {
        const mine = rows.filter((row) => row.question.section_id === section.id)
        const open = mine.filter((row) => row.state === "ready" || row.state === "needs_decision")
        const parts = mine.reduce((sum, row) => sum + row.question.parts_in_source, 0)
        const all = open.length > 0 && open.every((row) => row.picked)
        return (
          <section className="grid gap-3" key={section.id}>
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <h2 className="font-serif text-[20px] text-[#e8e0d8]">{section.name}</h2>
                <p className="mt-1 text-[13px] text-[#8f8378]">
                  {mine.length ? `${plural(mine.length, "question")}, ${plural(parts, "part")}` : "No questions in this file"}
                  {!section.selected && ". Not a standard import section, so nothing here is selected"}
                </p>
                {mine[0]?.question.context.length > 0 && (
                  <p className="mt-1 text-[12px] text-[#7a6d63]">Topic: {mine[0].question.context.join(", ")}</p>
                )}
              </div>
              {open.length > 0 && (
                <button
                  className="h-9 text-[13px] text-[#dba476] underline-offset-4 hover:underline disabled:opacity-40"
                  disabled={Boolean(progress)}
                  type="button"
                  onClick={() => setPicks((current) => ({ ...current, ...Object.fromEntries(open.map((row) => [row.question.id, !all])) }))}
                >
                  {all ? "Deselect all" : "Select all"}
                </button>
              )}
            </div>
            {mine.map(({ question, entryId, picked }) => (
              <ImportQuestion
                batchId={batch.id}
                decisions={decisions[question.id]}
                entryId={entryId}
                key={question.id}
                locked={Boolean(progress)}
                picked={picked}
                question={question}
                result={results[question.id]}
                slug={slug}
                onDecide={onDecide}
                onPick={onPick}
              />
            ))}
          </section>
        )
      })}

      <div className="sticky bottom-3 z-20 rounded-[10px] border border-[#5a3d2e]/70 bg-[#1b1713] px-4 py-3 shadow-2xl shadow-black/50">
        {progress && (
          <div className="mb-3 h-1.5 overflow-hidden rounded-full bg-white/[0.06]" role="progressbar" aria-label="Sending questions" aria-valuemax={progress.total} aria-valuemin={0} aria-valuenow={progress.done}>
            <div className="h-full rounded-full bg-[#d49a71] transition-[width]" style={{ width: `${(progress.done / progress.total) * 100}%` }} />
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-[13px] text-[#b5a89d]" role="status">
            {progress
              ? `Sending ${Math.min(progress.done + 1, progress.total)} of ${progress.total}`
              : [
                  created && `${plural(created, "question")} sent to moderation`,
                  failed && `${failed} not created`,
                  waiting && `${plural(waiting, "selected question")} ${waiting === 1 ? "needs" : "need"} a decision first`,
                ].filter(Boolean).join(". ") || `${plural(queue.length, "question")} selected`}
          </p>
          <div className="flex gap-2">
            {progress ? (
              <Button className="h-10 rounded-[6px] border-[#5a3d2e]/70 bg-transparent px-4 text-[#b5a89d]" type="button" variant="outline" onClick={() => { stopRef.current = true }}>
                Stop
              </Button>
            ) : (
              <>
                <Button className="h-10 rounded-[6px] border-[#5a3d2e]/70 bg-transparent px-4 text-[#b5a89d]" type="button" variant="outline" onClick={onReset}>
                  New import
                </Button>
                <Button className="h-10 rounded-[6px] bg-[#d49a71] px-5 font-semibold text-[#1b120c] hover:bg-[#e0ab85]" disabled={!queue.length} type="button" onClick={send}>
                  Send {queue.length} to moderation
                </Button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

export default function BookletImportPage() {
  const { slug } = useParams()
  const router = useRouter()
  const importId = useSearchParams().get("import")
  const { data: subjects, isLoading: subjectsLoading } = useSWR("/api/subjects/", fetcher)
  const subject = subjects?.find((item) => item.slug === slug)
  const key = importId ? `/api/questions/imports/${encodeURIComponent(importId)}/` : null
  const { data: batch, error, mutate } = useSWR(key, fetcher, { revalidateOnFocus: false, revalidateOnReconnect: false })

  function show(id) {
    router.push(`/subjects/${slug}/scrape${id ? `?import=${id}` : ""}`)
  }

  return (
    <main className="mx-auto w-full max-w-4xl px-4 py-8 text-[#e5e2e1] sm:px-6">
      <h1 className="font-serif text-[30px] font-medium text-[#f0ebe4]">Import a booklet</h1>
      <p className="mb-8 mt-2 max-w-[65ch] text-[14px] text-[#9a8880]">
        {batch
          ? "Check the questions, then send them to moderation. Nothing is created until you do."
          : "Upload an ACE Maths LaTeX booklet. Axion reads its quiz, practice questions and problem sets."}
      </p>
      {!importId && (subject ? (
        <ImportForm subject={subject} onDone={(data) => show(data.id)} />
      ) : !subjectsLoading && (
        <p className="text-[14px] text-[#8f8378]">You need access to this subject to import questions.</p>
      ))}
      {importId && !batch && !error && (
        <p className="flex items-center gap-2 text-[14px] text-[#8f8378]"><Loader2 className="size-4 animate-spin" /> Loading the import</p>
      )}
      {importId && error && !batch && (
        <div className="grid justify-items-start gap-3 text-[14px] text-[#b5a89d]">
          <p>This import could not be opened.</p>
          <div className="flex gap-2">
            <Button type="button" variant="outline" onClick={() => mutate()}>Try again</Button>
            <Button type="button" variant="outline" onClick={() => show("")}>New import</Button>
          </div>
        </div>
      )}
      {importId && batch && <Preview batch={batch} key={batch.id} slug={slug} onReset={() => show("")} />}
    </main>
  )
}
