"use client"

import { useState } from "react"
import { Loader2 } from "lucide-react"
import useSWR from "swr"

import { MarkingCriteriaEditor, SolutionDiagrams } from "@/components/questionEditor/AnswerFields"
import { RichTextArea } from "@/components/questionEditor/RichTextArea"
import { AnswerSection } from "@/components/WorkedSolution"
import { Button } from "@/components/ui/button"
import { answerLabel, answerState, EMPTY_DECISIONS, openPoints, plural } from "@/lib/bookletImport"
import { criteriaPayload, syncCriteria } from "@/lib/solutions"

const BUTTON = "h-10 rounded-[6px] border-[#5a3d2e]/70 bg-transparent px-4 text-[13px] text-[#b5a89d]"

export async function post(batchId, action, body) {
  try {
    const response = await fetch(`/api/questions/imports/${batchId}/${action}/`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    const data = await response.json().catch(() => ({}))
    if (response.ok) return data
    throw new Error(typeof data.detail === "string" ? data.detail : `The server returned HTTP ${response.status}.`)
  } catch (error) {
    throw error instanceof TypeError ? new Error("The connection dropped. Try again.") : error
  }
}

export const generateAnswers = (batchId, items, force = false) => post(batchId, "generate", { items, force })

function editable(detail) {
  const marks = new Map(detail.sections.map((section) => [section.label, section.marks]))
  return {
    ...detail.content,
    sections: detail.content.sections.map((section) => ({
      ...section,
      marks: marks.get(section.label) || 0,
      marking_criteria: syncCriteria(marks.get(section.label), section.marking_criteria),
    })),
  }
}

function saved(draft) {
  return {
    version: draft.version,
    correct_option: draft.correct_option || "",
    sections: draft.sections.map((section) => ({
      label: section.label,
      sample_solution: section.sample_solution || "",
      solution_visuals: section.solution_visuals || [],
      marking_criteria: criteriaPayload(section.marking_criteria),
    })),
  }
}

function Editor({ question, draft, setDraft }) {
  const mcq = question.type === "mcq"

  function update(index, change) {
    setDraft((current) => ({
      ...current,
      sections: current.sections.map((section, position) => (position === index ? { ...section, ...change(section) } : section)),
    }))
  }

  return (
    <div className="grid gap-8">
      {mcq && (
        <fieldset>
          <legend className="mb-2 text-[13px] font-semibold text-[#d8cfc6]">Correct answer</legend>
          <div className="flex flex-wrap gap-2">
            {question.options.map((option) => (
              <label className="flex min-h-10 cursor-pointer items-center gap-2 rounded-[6px] border border-[#5a3d2e]/70 px-4 text-[14px] text-[#cfc4b9] has-checked:border-emerald-400/45 has-checked:bg-emerald-500/10 has-checked:text-emerald-200" key={option.letter}>
                <input checked={draft.correct_option === option.letter} className="accent-emerald-400" name={`correct-${question.id}`} type="radio" onChange={() => setDraft((current) => ({ ...current, correct_option: option.letter }))} />
                {option.letter}
              </label>
            ))}
          </div>
        </fieldset>
      )}
      {draft.sections.map((section, index) => (
        <section className="grid gap-4" key={section.label}>
          {section.label && <h4 className="text-[15px] font-semibold text-[#e0d8d0]">Part {section.label}, {plural(section.marks, "mark")}</h4>}
          <div className="grid gap-2">
            <p className="text-[13px] font-semibold text-[#b5a89d]">{mcq ? "Explanation" : "Sample solution"}</p>
            <RichTextArea
              aria-label={mcq ? "Explanation" : `Sample solution ${section.label}`}
              className="min-h-[180px] p-4 text-[14px] leading-relaxed text-[#e0d8d0]"
              toolbarHint="LaTeX"
              value={section.sample_solution || ""}
              onValueChange={(value) => update(index, () => ({ sample_solution: value }))}
            />
            <SolutionDiagrams
              text={section.sample_solution}
              visuals={section.solution_visuals || []}
              onChange={(visuals) => update(index, () => ({ solution_visuals: visuals }))}
              onTextChange={(change) => update(index, (current) => ({ sample_solution: change(current.sample_solution) }))}
            />
          </div>
          {!mcq && (
            <div className="grid gap-2">
              <p className="text-[13px] font-semibold text-[#b5a89d]">Marking criteria</p>
              <MarkingCriteriaEditor marks={section.marks} rows={section.marking_criteria} onChange={(rows) => update(index, () => ({ marking_criteria: rows }))} />
            </div>
          )}
        </section>
      ))}
    </div>
  )
}

/** The solution and marking criteria (or explanation) of one imported question: read, correct, write again. */
export function SolutionPanel({ batchId, question, decisions = EMPTY_DECISIONS, job, locked, saved: changesSaved, onAnswered, onDecide }) {
  const [draft, setDraft] = useState(null)
  const [busy, setBusy] = useState("")
  const [problem, setProblem] = useState("")
  const mcq = question.type === "mcq"
  const noun = mcq ? "explanation" : "solution and marking criteria"
  const waiting = openPoints(question, decisions).length > 0
  const state = answerState(decisions, job)

  // Alt text of the question's diagrams does not change its answer.
  const { marks, placements, acknowledged, correct_option } = decisions
  const body = { question_id: question.id, decisions }
  // A question changed a moment ago is asked about only once the server knows it.
  const ask = async (action, data) => {
    await changesSaved()
    return post(batchId, action, data)
  }
  const version = JSON.stringify([question.question_marks, question.stem, question.parts, question.options])
  const { data: detail, error, mutate } = useSWR(
    waiting || !job?.has_content ? null : ["import-solution", batchId, question.id, version, JSON.stringify([marks, placements, acknowledged, correct_option]), job?.updated_at || ""],
    () => ask("solution", { ...body, content: null }),
    { revalidateOnFocus: false, revalidateOnReconnect: false, keepPreviousData: true, shouldRetryOnError: false }
  )

  async function act(name, work) {
    setBusy(name)
    setProblem("")
    try {
      await work()
    } catch (failure) {
      setProblem(failure.message)
    }
    setBusy("")
  }

  function generate() {
    const replace = Boolean(job?.has_content)
    if (replace && !window.confirm(`Write this ${noun} again? The current version is replaced, and it uses AI credits.`)) return
    act("generate", async () => {
      await changesSaved()
      await generateAnswers(batchId, [body], Boolean(job))
      setDraft(null)
      await onAnswered()
    })
  }

  function save(content) {
    act("save", async () => {
      const next = await ask("solution", { ...body, content })
      // The teacher's version now decides which option is correct.
      if (correct_option && next.content.correct_option !== correct_option) onDecide({ correct_option: "" })
      await mutate(next, { revalidate: false })
      setDraft(null)
      await onAnswered()
    })
  }

  return (
    <section aria-label={mcq ? "Explanation" : "Solution and marking criteria"} className="grid min-w-0 gap-4 border-t border-[#3b2a22]/55 bg-[#14110e] px-4 py-5 sm:px-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[15px] font-semibold text-[#e0d8d0]">{mcq ? "Explanation" : "Solution and marking criteria"}</h3>
        <p className="flex items-center gap-2 text-[12px] text-[#b5a89d]" role="status">
          {state === "running" && <Loader2 className="size-3.5 animate-spin" />}
          {answerLabel(question, state)}{job?.manual && state === "ready" ? ", checked by a teacher" : ""}
        </p>
      </div>

      {waiting ? (
        <p className="text-[13px] text-amber-100">Settle the open points above first. The answer depends on them.</p>
      ) : (
        <>
          {job?.error && <p className="text-[13px] text-amber-100">{job.error}</p>}
          {job?.issues?.length > 0 && (
            <ul className="grid gap-1 rounded-[6px] border border-amber-400/25 bg-amber-400/[0.06] px-4 py-3 text-[13px] text-amber-100">
              {job.issues.map((issue, index) => (
                <li key={index}>{issue.part_id && issue.part_id !== "question" ? `Part ${issue.part_id}: ` : ""}{issue.message}</li>
              ))}
            </ul>
          )}
          {state === "mismatch" && (
            <p className="flex flex-wrap items-center gap-3 text-[13px] text-amber-100">
              You chose option {correct_option}, but the explanation is for option {job.correct_option}.
              <button className="min-h-9 text-[#dba476] underline-offset-4 hover:underline" type="button" onClick={() => onDecide({ correct_option: "" })}>Use option {job.correct_option}</button>
            </p>
          )}
          {detail?.stale && state !== "running" && !job?.outdated && <p className="text-[13px] text-amber-100">The question changed after this was written. Write it again, or check it and save it as complete.</p>}

          {draft ? (
            <Editor draft={draft} question={question} setDraft={setDraft} />
          ) : detail && job?.has_content ? (
            <div className="grid gap-8">
              {mcq && <p className="text-[14px] font-semibold text-emerald-200">Correct answer: {detail.content.correct_option || "not chosen"}</p>}
              {detail.content.sections.map((section) => (
                <AnswerSection
                  criteria={section.marking_criteria}
                  key={section.label}
                  text={section.sample_solution}
                  title={section.label && `Part ${section.label}`}
                  visuals={section.solution_visuals}
                />
              ))}
            </div>
          ) : state === "running" && (
            <p className="text-[13px] text-[#8f8378]">This is being written. You can keep working on the other questions.</p>
          )}

          {(problem || error) && <p className="rounded-[6px] border border-red-400/20 bg-red-400/10 px-4 py-2 text-[13px] text-red-100" role="alert">{problem || error.message}</p>}

          <div className="flex flex-wrap items-center gap-2">
            {draft ? (
              <>
                <Button className="h-10 rounded-[6px] bg-[#d49a71] px-4 text-[13px] font-semibold text-[#1b120c] hover:bg-[#e0ab85]" disabled={Boolean(busy) || locked} type="button" onClick={() => save(saved(draft))}>
                  {busy === "save" ? "Saving" : "Save as complete"}
                </Button>
                <Button className={BUTTON} disabled={Boolean(busy)} type="button" variant="outline" onClick={() => { setDraft(null); setProblem("") }}>Cancel</Button>
              </>
            ) : (
              <>
                {job?.has_content && (state === "needs_review" || state === "outdated" || state === "failed" || (state === "ready" && detail?.stale)) && (
                  <Button className={BUTTON} disabled={!detail || Boolean(busy) || locked} type="button" variant="outline" onClick={() => save(saved(editable(detail)))}>
                    {busy === "save" ? "Saving" : "I checked it, mark as complete"}
                  </Button>
                )}
                <Button className={BUTTON} disabled={Boolean(busy) || locked} type="button" variant="outline" onClick={() => act("open", async () => setDraft(editable(job?.has_content && detail ? detail : await ask("solution", { ...body, content: null }))))}>
                  {job?.has_content ? "Edit" : "Write it yourself"}
                </Button>
                {state !== "running" && (
                  <Button className={BUTTON} disabled={Boolean(busy) || locked} type="button" variant="outline" onClick={generate}>
                    {busy === "generate" ? "Starting" : job?.has_content ? "Write again with AI" : "Write with AI"}
                  </Button>
                )}
              </>
            )}
            {job?.tokens > 0 && <span className="text-[12px] text-[#8f8378]">{job.tokens.toLocaleString("en-AU")} tokens, US${job.cost.toFixed(4)}</span>}
          </div>
        </>
      )}
    </section>
  )
}
