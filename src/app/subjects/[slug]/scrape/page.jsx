"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useParams, useRouter, useSearchParams } from "next/navigation"
import { Loader2, Undo2 } from "lucide-react"
import useSWR from "swr"

import { AiUsage } from "@/components/bookletImport/AiUsage"
import { ImportForm } from "@/components/bookletImport/ImportForm"
import { ImportQuestion } from "@/components/bookletImport/ImportQuestion"
import { ImportReport } from "@/components/bookletImport/ImportReport"
import { generateAnswers } from "@/components/bookletImport/SolutionPanel"
import { useArrange } from "@/components/bookletImport/useArrange"
import { Button } from "@/components/ui/button"
import { answerState, EMPTY_DECISIONS, isPending, plural, questionState } from "@/lib/bookletImport"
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
  const chosen = Object.fromEntries(Object.entries(summary.selected).map(([key, value]) => [key, value + (summary.other?.[key] || 0)]))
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

/** Ticks and typed decisions of an import, kept in this browser so that a reload loses nothing. */
function remembered(batchId) {
  try {
    return JSON.parse(window.localStorage.getItem(`axion-import-${batchId}`)) || {}
  } catch {
    return {}
  }
}

const shorten = (text) => text.replace(/\s+/g, " ").trim().slice(0, 70)

function Preview({ batch, slug, mutate, onReset }) {
  const [kept] = useState(() => remembered(batch.id))
  // Nothing is chosen until a teacher has looked at it.
  const [picks, setPicks] = useState(kept.picks || {}) // question id -> bool
  const [decisions, setDecisions] = useState(kept.decisions || {})
  const [editing, setEditing] = useState(null) // id of the question being changed
  const [fresh, setFresh] = useState(() => new Set()) // made by a split just now, so shown open
  const [history, setHistory] = useState([]) // what undo goes back to
  const [notice, setNotice] = useState(null) // {message, without}
  const [results, setResults] = useState({})
  const [progress, setProgress] = useState(null) // {done, total}
  const [starting, setStarting] = useState(false)
  const [startError, setStartError] = useState("")
  const stopRef = useRef(false)
  // Answers are written in the background; only their states are fetched again, while any is being written.
  const { data: answers, error: answersError, mutate: refreshAnswers } = useSWR(`/api/questions/imports/${batch.id}/solutions/`, fetcher, {
    refreshInterval: (latest) => (Object.values(latest?.jobs || {}).some(isPending) ? 4000 : 0),
  })
  const jobs = answers?.jobs

  useEffect(() => {
    try {
      window.localStorage.setItem(`axion-import-${batch.id}`, JSON.stringify({ picks, decisions }))
    } catch {
      // Private mode or a full disk: the page still works.
    }
  }, [batch.id, decisions, picks])

  const onFailed = useCallback(() => {
    setHistory([])
    setNotice(null)
    setEditing(null)
  }, [])
  const { change, restore, saving, error: saveError, settled: saved } = useArrange(batch, mutate, onFailed)
  const questionsRef = useRef(batch.questions)
  const decisionsRef = useRef(decisions)
  useEffect(() => {
    questionsRef.current = batch.questions
    decisionsRef.current = decisions
  })

  const forget = useCallback((ids, back = {}) => {
    setDecisions((current) => ({ ...Object.fromEntries(Object.entries(current).filter(([id]) => !ids.includes(id))), ...back }))
  }, [])

  // Answers of changed questions may no longer count: ask for their states once the change is saved.
  const refreshAfter = useCallback((job) => { job.then((data) => data && refreshAnswers()) }, [refreshAnswers])

  const onArrange = useCallback((operation) => {
    const { replace, next, message, without } = operation
    const before = questionsRef.current.filter((question) => replace.includes(question.id))
    const typed = Object.fromEntries(replace.filter((id) => decisionsRef.current[id]).map((id) => [id, decisionsRef.current[id]]))
    const made = next.filter((question) => !replace.includes(question.id)).map((question) => question.id)
    setHistory((current) => [...current.slice(-49), { before, typed, after: next.map((question) => question.id) }])
    setNotice({ message, without })
    setFresh((current) => new Set([...current, ...made]))
    if (next.length > 2) setEditing(null) // split completely: there is nothing left to take apart
    forget(replace)
    refreshAfter(change(replace, next))
  }, [change, forget, refreshAfter])

  function undo() {
    const last = history[history.length - 1]
    if (!last) return
    setHistory(history.slice(0, -1))
    setNotice(history.length > 1 ? { message: "Undone." } : null)
    forget(last.after, last.typed)
    refreshAfter(change(last.after, last.before.map((question) => ({ ...question, from: last.after }))))
  }

  /** The same split, without the copies of the shared stem. Undo still goes back to before the split. */
  function leaveStemOut() {
    const last = history[history.length - 1]
    const { next } = notice.without
    setHistory([...history.slice(0, -1), { ...last, after: next.map((question) => question.id) }])
    setFresh((current) => new Set([...current, ...next.map((question) => question.id)]))
    setNotice({ message: notice.without.message })
    refreshAfter(change(last.after, next.map((question) => ({ ...question, from: last.after }))))
  }

  const onRestore = useCallback((id) => {
    setEditing(null)
    const job = restore(id)
    job.then((data) => {
      if (!data) return
      // Undo would put back questions that share content with these, so the history ends here.
      setHistory([])
      setNotice({ message: `Back to how the booklet had ${data.questions.length === 1 ? "it" : "them"}.` })
      forget(data.removed)
    })
    refreshAfter(job)
  }, [forget, refreshAfter, restore])

  const onPick = useCallback((id, value) => setPicks((current) => ({ ...current, [id]: value })), [])
  const onDecide = useCallback((id, change) => {
    setDecisions((current) => ({ ...current, [id]: { ...EMPTY_DECISIONS, ...current[id], ...change } }))
  }, [])

  const rows = useMemo(() => batch.questions.map((question) => {
    const entryId = results[question.id]?.entry_id || question.entry_id
    return {
      question,
      entryId,
      picked: picks[question.id] ?? false,
      state: questionState(question, decisions[question.id], entryId),
      answer: answerState(decisions[question.id], jobs?.[question.id]),
    }
  }), [batch.questions, decisions, jobs, picks, results])

  const settled = rows.filter((row) => row.picked && row.state === "ready" && row.question.id !== editing)
  const queue = settled.filter((row) => row.answer === "ready")
  const writing = settled.filter((row) => row.answer === "running").length
  const toReview = settled.filter((row) => row.answer === "needs_review" || row.answer === "mismatch").length
  const unwritten = jobs ? settled.filter((row) => ["missing", "failed", "outdated"].includes(row.answer)) : []
  const waiting = rows.filter((row) => row.picked && row.state === "needs_decision").length
  const created = Object.values(results).filter((result) => result.status === "created").length
  const failed = Object.values(results).filter((result) => result.status === "failed").length

  const open = editing ? rows.find((row) => row.question.id === editing) : null
  // Where a part of the question being changed can go, and the question it can be joined with.
  const others = useMemo(() => (!open || open.question.type !== "saq" ? [] : rows
    .filter((row) => row !== open && row.question.type === "saq" && !row.entryId && !isPending(jobs?.[row.question.id]))
    .map((row) => ({
      question: row.question,
      decisions: decisions[row.question.id],
      label: `${row.question.title.replace(/, question [\d.]+$/, "")}, ${row.question.number}: ${shorten(row.question.stem.text || row.question.parts[0]?.text || row.question.parts[0]?.subparts[0]?.text || "Diagram only")}`,
    }))), [decisions, jobs, open, rows])
  const following = open && rows[rows.indexOf(open) + 1]
  const nextOne = following?.question.section_id === open?.question.section_id ? others.find((item) => item.question === following?.question) : undefined

  const onAnswered = useCallback(() => refreshAnswers(), [refreshAnswers])

  async function writeAnswers() {
    setStarting(true)
    setStartError("")
    try {
      if (saving && !await saved()) throw new Error("A change was not saved. Check the questions and try again.")
      const items = unwritten.map(({ question }) => ({ question_id: question.id, decisions: decisions[question.id] || EMPTY_DECISIONS }))
      await generateAnswers(batch.id, items)
      await refreshAnswers()
    } catch (failure) {
      setStartError(failure.message)
    }
    setStarting(false)
  }

  async function send() {
    if (saving && !await saved()) return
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
                editing={editing === question.id}
                entryId={entryId}
                fresh={fresh.has(question.id)}
                next={editing === question.id ? nextOne : undefined}
                targets={editing === question.id ? others : undefined}
                job={jobs?.[question.id]}
                key={question.id}
                locked={Boolean(progress)}
                picked={picked}
                question={question}
                result={results[question.id]}
                slug={slug}
                onAnswered={onAnswered}
                onArrange={onArrange}
                onEdit={setEditing}
                onRestore={onRestore}
                saved={saved}
                onDecide={onDecide}
                onPick={onPick}
              />
            ))}
          </section>
        )
      })}

      <AiUsage usage={answers?.usage} />

      <div className="sticky bottom-3 z-20 rounded-[10px] border border-[#5a3d2e]/70 bg-[#1b1713] px-4 py-3 shadow-2xl shadow-black/50">
        {progress && (
          <div className="mb-3 h-1.5 overflow-hidden rounded-full bg-white/[0.06]" role="progressbar" aria-label="Sending questions" aria-valuemax={progress.total} aria-valuemin={0} aria-valuenow={progress.done}>
            <div className="h-full rounded-full bg-[#d49a71] transition-[width]" style={{ width: `${(progress.done / progress.total) * 100}%` }} />
          </div>
        )}
        {!progress && (saveError || notice) && (
          <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-[#3b2a22]/55 pb-3 text-[13px]">
            <p className={saveError ? "text-red-200" : "text-[#d8cfc6]"} role={saveError ? "alert" : "status"}>{saveError || notice.message}</p>
            {!saveError && notice.without && (
              <button className="min-h-9 text-[#dba476] underline-offset-4 hover:underline" type="button" onClick={leaveStemOut}>Leave the stem out</button>
            )}
            {!saveError && history.length > 0 && (
              <button className="flex min-h-9 items-center gap-1.5 text-[#dba476] underline-offset-4 hover:underline" type="button" onClick={undo}><Undo2 className="size-3.5" />Undo</button>
            )}
            <span className="ml-auto text-[12px] text-[#7a6d63]">{saving ? "Saving" : saveError ? "" : "Saved"}</span>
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
                  writing && `${plural(writing, "answer")} in progress`,
                  toReview && `${plural(toReview, "answer")} to review`,
                  unwritten.length && `${plural(unwritten.length, "answer")} not written`,
                  startError,
                  answersError && !answers && "The state of the answers could not be loaded",
                ].filter(Boolean).join(". ") || (queue.length ? `${plural(queue.length, "question")} ready to send` : "Select the questions you are happy with")}
          </p>
          <div className="flex flex-wrap gap-2">
            {progress ? (
              <Button className="h-10 rounded-[6px] border-[#5a3d2e]/70 bg-transparent px-4 text-[#b5a89d]" type="button" variant="outline" onClick={() => { stopRef.current = true }}>
                Stop
              </Button>
            ) : (
              <>
                <Button className="h-10 rounded-[6px] border-[#5a3d2e]/70 bg-transparent px-4 text-[#b5a89d]" type="button" variant="outline" onClick={onReset}>
                  New import
                </Button>
                {unwritten.length > 0 && (
                  <Button className="h-10 rounded-[6px] border-[#5a3d2e]/70 bg-transparent px-4 text-[#dba476]" disabled={starting} type="button" variant="outline" onClick={writeAnswers}>
                    Write {plural(unwritten.length, "answer")} with AI
                  </Button>
                )}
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
          ? "Check each question, then select the ones you are happy with. The AI only writes answers for selected questions, when you ask it to."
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
      {importId && batch && <Preview batch={batch} key={batch.id} mutate={mutate} slug={slug} onReset={() => show("")} />}
    </main>
  )
}
