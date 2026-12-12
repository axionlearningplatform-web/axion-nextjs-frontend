"use client"

import { memo, useState } from "react"
import Link from "next/link"
import { ChevronDown, Loader2, Pencil, RotateCcw, Scissors } from "lucide-react"

import { EditQuestion } from "@/components/bookletImport/EditQuestion"
import { SolutionPanel } from "@/components/bookletImport/SolutionPanel"
import { LatexSegmentPreview } from "@/components/questionEditor/LatexSegmentPreview"
import { TikzInlinePreview } from "@/components/questionEditor/previewPanel"
import { Input } from "@/components/ui/input"
import { answerLabel, answerState, EMPTY_DECISIONS, isPending, isSettled, lineRange, openPoints, plural, questionState, totalMarks } from "@/lib/bookletImport"
import { settle, splitAll } from "@/lib/importEdit"
import { cn } from "@/lib/utils"

const STATE = {
  needs_decision: ["Needs a decision", "text-amber-200"],
  blocked: ["Cannot import", "text-red-200"],
  imported: ["In Axion", "text-[#8f8378]"],
}

const ANSWER_TONE = {
  missing: "text-[#b5a89d]",
  running: "text-sky-200",
  ready: "text-emerald-200/80",
  needs_review: "text-amber-200",
  mismatch: "text-amber-200",
  outdated: "text-amber-200",
  failed: "text-red-200",
}

const TOOL = "inline-flex h-9 items-center gap-1.5 rounded-[6px] border border-[#5a3d2e]/70 px-3 text-[13px] text-[#cfc4b9] transition-colors hover:border-[#dba476]/70 hover:text-[#f0ebe4]"

function Marks({ marks, need, decisions, onDecide }) {
  if (!need) return marks ? <span className="shrink-0 text-[12px] text-[#8f8378]">{plural(marks, "mark")}</span> : null
  return (
    <label className="flex shrink-0 items-center gap-2 text-[12px] text-amber-200">
      <Input
        aria-label="Marks"
        className="h-9 w-16 rounded-[4px] border-amber-400/40 bg-amber-400/10 text-center text-[14px] text-[#f0ebe4]"
        inputMode="numeric"
        min="1"
        type="number"
        value={decisions.marks?.[need.key] ?? ""}
        onChange={(event) => onDecide({ marks: { ...decisions.marks, [need.key]: event.target.value } })}
      />
      marks, not in the file
    </label>
  )
}

function Content({ content, title, where = "", decisions, onDecide }) {
  return (
    <>
      {content.text && <LatexSegmentPreview className="text-[16px]" value={content.text} />}
      {content.diagrams.map((diagram) => (
        <div className="my-3 rounded-[8px] border border-[#3b2a22]/55 bg-[#100d0b] p-3" key={diagram.id}>
          <TikzInlinePreview code={diagram.code} server />
          <label className="block text-[12px] text-[#8f8378]">
            Alt description
            <Input
              className="mt-1 h-9 rounded-[4px] border-[#3b2a22]/55 bg-white/[0.035] text-[13px] text-[#e5e2e1]"
              placeholder={diagram.alt || `Diagram for ${title}${where ? ` ${where}` : ""}`}
              value={decisions.alts?.[diagram.id] ?? ""}
              onChange={(event) => onDecide({ alts: { ...decisions.alts, [diagram.id]: event.target.value } })}
            />
          </label>
          <details className="mt-2 text-[12px] text-[#8f8378]">
            <summary className="cursor-pointer py-1">TikZ, {lineRange(diagram)}</summary>
            <pre className="mt-1 max-h-64 overflow-auto rounded-[6px] bg-black/30 p-3 text-[11px] text-[#cfc4b9]">{diagram.code}</pre>
          </details>
        </div>
      ))}
    </>
  )
}

function Row({ label, children, marks, nested = false }) {
  return (
    <section className={cn("grid grid-cols-[2.25rem_minmax(0,1fr)] gap-2", nested && "ml-9")}>
      <span className="pt-0.5 font-serif text-[16px] text-[#8f8982]">({label})</span>
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-60">{children}</div>
        {marks}
      </div>
    </section>
  )
}

function Fragment({ fragment, question, batchId, decisions, onDecide }) {
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState("")
  const choice = decisions.placements?.[fragment.id] || ""
  const choices = [
    ["previous", `End of (${fragment.previous})`, fragment.previous],
    ["next", `Start of (${fragment.next})`, fragment.next],
    ["stem", "Shared stem", true],
    ["exclude", "Leave out", true],
  ].filter(([, , shown]) => shown)

  function place(value) {
    onDecide({ placements: { ...decisions.placements, [fragment.id]: value } })
  }

  async function suggest() {
    setBusy(true)
    setNote("")
    try {
      const response = await fetch(`/api/questions/imports/${batchId}/suggest/`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question_id: question.id, fragment_id: fragment.id }),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) setNote(data.detail || "No suggestion is available. Choose where it belongs yourself.")
      else if (!data.placement) setNote("The AI could not tell. Choose where it belongs yourself.")
      else {
        const label = choices.find(([value]) => value === data.placement)?.[1]
        setNote(`The AI suggests “${label}”. Choose it if you agree.`)
      }
    } catch {
      setNote("No suggestion is available. Choose where it belongs yourself.")
    }
    setBusy(false)
  }

  return (
    <div className="rounded-[8px] border border-amber-400/25 bg-amber-400/[0.06] p-4">
      <p className="mb-3 text-[13px] text-amber-100">Where does this text belong? (line {fragment.line})</p>
      <Content content={fragment} decisions={decisions} title={question.title} onDecide={onDecide} />
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {choices.map(([value, label]) => (
          <button
            aria-pressed={choice === value}
            className={cn(
              "h-9 rounded-[6px] border px-3 text-[13px] transition-colors",
              choice === value ? "border-[#dba476] bg-[#d49a71]/20 text-[#f0ebe4]" : "border-[#5a3d2e]/70 text-[#b5a89d] hover:text-[#f0ebe4]"
            )}
            key={value}
            type="button"
            onClick={() => place(value)}
          >
            {label}
          </button>
        ))}
        <button className="flex h-9 items-center gap-2 px-2 text-[13px] text-[#8f8378] underline-offset-4 hover:underline" disabled={busy} type="button" onClick={suggest}>
          {busy && <Loader2 className="size-3.5 animate-spin" />}
          Ask AI
        </button>
      </div>
      {note && <p className="mt-2 text-[12px] text-[#b5a89d]" role="status">{note}</p>}
    </div>
  )
}

function Details({ question, batchId, decisions, job, onDecide, locked }) {
  const needs = question.needs || []
  const marksNeed = (key) => needs.find((need) => need.kind === "marks" && need.key === key)
  const shared = { decisions, onDecide, title: question.title }
  const fragmentsAfter = (label) => question.fragments
    .filter((fragment) => fragment.previous === label)
    .map((fragment) => (
      <Fragment batchId={batchId} decisions={decisions} fragment={fragment} key={fragment.id} question={question} onDecide={onDecide} />
    ))
  const notes = needs.filter((need) => need.kind === "blocked" || need.kind === "check")
  const warnings = question.warnings.filter((warning) => warning.severity === "warning")
  const unmarked = needs.some((need) => need.kind === "correct_option")
  // Once the answer is written, it says which option is correct; change it there.
  const answered = job?.correct_option || ""
  const choosing = unmarked && !answered

  return (
    <fieldset className="grid min-w-0 gap-5 px-4 py-5 sm:px-6" disabled={locked}>
      {notes.map((need) => (
        <div
          className={cn(
            "rounded-[6px] border px-4 py-3 text-[13px]",
            need.kind === "blocked" ? "border-red-400/25 bg-red-400/10 text-red-100" : "border-amber-400/25 bg-amber-400/[0.06] text-amber-100"
          )}
          key={need.id}
        >
          <p>{need.message}{need.line ? ` (line ${need.line})` : ""}</p>
          {need.kind === "check" && (
            <label className="mt-2 flex min-h-9 cursor-pointer items-center gap-2 text-[#e5e2e1]">
              <input
                checked={isSettled(need, decisions)}
                className="size-4 accent-[#d49a71]"
                type="checkbox"
                onChange={(event) => onDecide({
                  acknowledged: event.target.checked
                    ? [...(decisions.acknowledged || []), need.id]
                    : (decisions.acknowledged || []).filter((id) => id !== need.id),
                })}
              />
              I have checked this
            </label>
          )}
        </div>
      ))}
      {warnings.map((warning) => (
        <p className="text-[13px] text-[#b5a89d]" key={`${warning.code}-${warning.line}-${warning.message}`}>{warning.message} (line {warning.line})</p>
      ))}

      {(question.stem.text || question.stem.diagrams.length > 0) && (
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1 basis-60"><Content content={question.stem} {...shared} /></div>
          {!question.parts.length && question.type === "saq" && (
            <Marks decisions={decisions} marks={question.question_marks} need={marksNeed("question")} onDecide={onDecide} />
          )}
        </div>
      )}

      {question.parts.map((part) => {
        const own = part.marks && !(part.subparts.length && !part.subparts.some((sub) => sub.marks)) ? part.marks : null
        return (
          <div className="grid gap-4" key={part.label}>
            <Row
              label={part.label}
              marks={<Marks decisions={decisions} marks={own} need={part.subparts.length ? null : marksNeed(part.label)} onDecide={onDecide} />}
            >
              <Content content={part} where={`(${part.label})`} {...shared} />
            </Row>
            {fragmentsAfter(part.label)}
            {part.subparts.map((sub) => {
              const key = `${part.label}(${sub.label})`
              return (
                <div className="grid gap-4" key={key}>
                  <Row label={sub.label} marks={<Marks decisions={decisions} marks={sub.marks} need={marksNeed(key)} onDecide={onDecide} />} nested>
                    <Content content={sub} where={`(${part.label})(${sub.label})`} {...shared} />
                  </Row>
                  {fragmentsAfter(key)}
                </div>
              )
            })}
          </div>
        )
      })}

      {question.options && (
        <div className={cn("grid gap-2", question.options.some((option) => option.diagrams.length) && "sm:grid-cols-2")}>
          {choosing && <p className="col-span-full text-[13px] text-amber-100">The file does not mark the correct answer. The AI works it out, or choose it yourself.</p>}
          {unmarked && answered && <p className="col-span-full text-[13px] text-[#b5a89d]">The file does not mark the correct answer. Option {answered} comes from the answer below.</p>}
          {question.options.map((option) => {
            const correct = choosing ? decisions.correct_option === option.letter : (unmarked ? [answered] : question.correct_options).includes(option.letter)
            return (
              <div
                className={cn(
                  "flex min-w-0 items-start gap-3 rounded-[8px] border px-3 py-3",
                  choosing && !locked && "cursor-pointer",
                  correct ? "border-emerald-400/35 bg-emerald-500/10" : "border-[#3c2c24] bg-[#171410]"
                )}
                key={option.letter}
                onClick={(event) => {
                  // Anywhere on the option chooses it, except its own alt text and source.
                  if (choosing && !locked && !event.target.closest("label, details")) onDecide({ correct_option: option.letter })
                }}
              >
                <button
                  aria-label={`Option ${option.letter} is correct`}
                  aria-pressed={correct}
                  className={cn(
                    "size-8 shrink-0 rounded-full border text-[14px] font-semibold",
                    correct ? "border-emerald-300/60 text-emerald-200" : "border-[#3c322b] text-[#8f8982]"
                  )}
                  disabled={!choosing}
                  type="button"
                >
                  {option.letter}
                </button>
                <div className="min-w-0 flex-1"><Content content={option} where={`option ${option.letter}`} {...shared} /></div>
              </div>
            )
          })}
        </div>
      )}

      <details className="text-[12px] text-[#8f8378]">
        <summary className="cursor-pointer py-1">Original LaTeX: {question.path}, {lineRange(question)}</summary>
        <pre className="mt-2 max-h-96 overflow-auto rounded-[6px] bg-black/30 p-3 text-[11px] leading-relaxed text-[#cfc4b9]">{question.source}</pre>
      </details>
    </fieldset>
  )
}

export const ImportQuestion = memo(function ImportQuestion({ question, batchId, slug, decisions = EMPTY_DECISIONS, entryId, picked, result, locked, job, editing, fresh, targets, next, onPick, onDecide, onAnswered, onEdit, onArrange, onRestore, saved }) {
  const state = questionState(question, decisions, entryId)
  const [open, setOpen] = useState(state === "needs_decision" || fresh)
  const answer = answerState(decisions, job)
  const running = state === "ready" && answer === "running"
  const [label, tone] = state === "ready" ? [answerLabel(question, answer), ANSWER_TONE[answer]] : STATE[state]
  // The pieces of one question start alike, so show where they differ.
  const piece = question.edited && !question.parts.length && String(question.number).includes(".")
  const first = (piece && question.stem.text.split(/\n{2,}/).pop()) || question.stem.text || question.parts[0]?.text || question.parts[0]?.subparts[0]?.text || "Diagram only"
  const diagrams = [question.stem, ...question.parts.flatMap((part) => [part, ...part.subparts]), ...question.fragments, ...(question.options || [])]
    .reduce((sum, content) => sum + content.diagrams.length, 0)
  const subparts = question.parts.reduce((sum, part) => sum + part.subparts.length, 0)
  const facts = [
    question.type === "mcq" ? "Multiple choice" : question.parts.length ? plural(question.parts.length, "part") : null,
    subparts ? plural(subparts, "subpart") : null,
    diagrams ? plural(diagrams, "diagram") : null,
    plural(totalMarks(question, decisions), "mark"),
  ].filter(Boolean)
  const left = openPoints(question, decisions).length

  return (
    <article className="overflow-hidden rounded-[8px] border border-[#3b2a22]/55 bg-[#181410]">
      <div className="flex items-center gap-1 pl-2 pr-1">
        <label className="flex size-11 shrink-0 cursor-pointer items-center justify-center">
          <span className="sr-only">Include {question.title}{running && `. ${question.type === "mcq" ? "AI explanation" : "AI solutions + marking"} in progress`}</span>
          <input
            checked={picked && state !== "blocked" && state !== "imported"}
            className="size-4 accent-[#d49a71] disabled:opacity-30"
            disabled={locked || running || state === "blocked" || state === "imported"}
            title={running ? (question.type === "mcq" ? "AI explanation in progress" : "AI solutions + marking in progress") : undefined}
            type="checkbox"
            onChange={(event) => onPick(question.id, event.target.checked)}
          />
        </label>
        <button aria-expanded={open} className="flex min-w-0 flex-1 items-center gap-3 py-3 pr-2 text-left" type="button" onClick={() => { if (open && editing) onEdit(null); setOpen(!open) }}>
          <span className="min-w-7 shrink-0 text-[14px] font-semibold text-[#d8cfc6]">{question.number}</span>
          <span className="min-w-0 flex-1">
            <span className="block h-7 overflow-hidden [&_.axion-question-math]:truncate [&_.katex-display]:my-0">
              <LatexSegmentPreview className="text-[14px] leading-7 text-[#cfc4b9]" value={first.replace(/\$\$/g, "$").replace(/\\d?frac(?![A-Za-z])/g, "\\tfrac").replace(/\\displaystyle(?![A-Za-z])|\s*\n\s*/g, " ")} />
            </span>
            <span className="mt-0.5 block text-[12px] text-[#7a6d63]">
              {facts.join(" · ")}
              <span className={cn("ml-2 inline-flex items-center gap-1.5", tone)}>{running && <Loader2 className="size-3 animate-spin" />}{label}{state === "needs_decision" && left > 1 ? ` (${left})` : ""}</span>
            </span>
          </span>
          <ChevronDown className={cn("size-4 shrink-0 text-[#8f8378] transition-transform", open && "rotate-180")} />
        </button>
      </div>
      {result?.status === "failed" && (
        <p className="border-t border-red-400/20 bg-red-400/10 px-4 py-2 text-[13px] text-red-100" role="alert">Not created: {result.errors.join(" ")}</p>
      )}
      {result?.warnings?.map((warning) => (
        <p className="border-t border-amber-400/20 bg-amber-400/10 px-4 py-2 text-[13px] text-amber-100" key={warning}>{warning}</p>
      ))}
      {entryId && (
        <p className="border-t border-[#3b2a22]/55 px-4 py-2 text-[13px] text-[#8f8378]">
          <Link className="text-[#dba476] underline-offset-4 hover:underline" href={`/subjects/${slug}/questions/${entryId}`}>Open question {entryId}</Link>
        </p>
      )}
      {open && !entryId && !locked && !running && !isPending(job) && !editing && (
        <div className="flex flex-wrap items-center gap-2 border-t border-[#3b2a22]/55 px-4 pt-4 sm:px-6">
          <button className={TOOL} type="button" onClick={() => onEdit(question.id)}><Pencil className="size-3.5" />Edit question</button>
          {question.parts.length > 1 && (
            <button className={TOOL} type="button" onClick={() => onArrange(splitAll(settle(question, decisions)))}>
              <Scissors className="size-3.5" />Split into {plural(question.parts.length, "question")}
            </button>
          )}
          {question.edited && (
            <button className={cn(TOOL, "border-transparent text-[#8f8378]")} type="button" onClick={() => onRestore(question.id)}><RotateCcw className="size-3.5" />Back to the original</button>
          )}
        </div>
      )}
      {open && editing && (
        <EditQuestion decisions={decisions} next={next} question={question} targets={targets} onArrange={onArrange} onDone={() => onEdit(null)} />
      )}
      {open && !editing && (
        <>
        <Details
          batchId={batchId}
          decisions={decisions}
          job={job}
          locked={locked || Boolean(entryId)}
          question={question}
          onDecide={(change) => onDecide(question.id, change)}
        />
        {!entryId && state !== "blocked" && (
          <SolutionPanel
            batchId={batchId}
            decisions={decisions}
            job={job}
            locked={locked}
            question={question}
            saved={saved}
            onAnswered={onAnswered}
            onDecide={(change) => onDecide(question.id, change)}
          />
        )}
        </>
      )}
    </article>
  )
}, (before, after) => (
  // Polling replaces every job object: only a changed one redraws its question.
  Object.keys(after).every((key) => (
    key === "job"
      ? before.job?.updated_at === after.job?.updated_at && before.job?.status === after.job?.status && before.job?.tokens === after.job?.tokens
      : before[key] === after[key]
  ))
))
