"use client"

import { useState } from "react"
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react"

import { RichTextArea } from "@/components/questionEditor/RichTextArea"
import { emptyTikzVisual, TikzVisualsEditor } from "@/components/questionEditor/VisualsEditor"
import { CriteriaList } from "@/components/WorkedSolution"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { criteriaStatus, emptyCriterion, marksLabel, placedDiagrams, placeDiagram, removeDiagram } from "@/lib/solutions"
import { cn } from "@/lib/utils"

const SMALL_BUTTON = "h-9 rounded-[6px] border border-[#3b2a22]/55 bg-transparent px-3 text-[13px] text-[#9a8880] hover:border-[#5a3d2e]/70 hover:bg-transparent hover:text-[#dba476]"
const ICON_BUTTON = "flex size-9 items-center justify-center rounded-[6px] text-[#8c8178] transition-colors hover:bg-white/[0.05] hover:text-[#dba476] disabled:opacity-30"

/**
 * Diagrams of a worked solution or explanation. They are copies of their own: the question's diagrams
 * are never changed here. `onTextChange` receives a function of the current text.
 */
export function SolutionDiagrams({ text, visuals = [], onTextChange, onChange, subjectId = null, questionId = null }) {
  const placed = new Set(placedDiagrams(text))

  function change(next) {
    const before = new Set(visuals.map((visual) => visual.id))
    const after = new Set(next.map((visual) => visual.id))
    const added = next.filter((visual) => !before.has(visual.id))
    const removed = visuals.filter((visual) => !after.has(visual.id))
    onChange(next)
    if (added.length || removed.length) {
      onTextChange((current) => added.reduce((value, visual) => placeDiagram(value, visual.id), removed.reduce((value, visual) => removeDiagram(value, visual.id), current)))
    }
  }

  return (
    <div className="grid grid-cols-1 gap-3">
      <p className="text-[13px] leading-relaxed text-[#8f8378]">
        Each diagram has a line like <code className="text-[#b5a89d]">[[diagram:…]]</code> in the text above. Move that line to where the diagram should appear.
      </p>
      {visuals.filter((visual) => !placed.has(String(visual.id))).map((visual) => (
        <p className="flex flex-wrap items-center gap-3 text-[13px] text-amber-200" key={visual.id}>
          {visual.name || "A diagram"} is not placed in the text, so it is shown at the end.
          <button className="min-h-9 text-[#dba476] underline-offset-4 hover:underline" type="button" onClick={() => onTextChange((current) => placeDiagram(current, visual.id))}>Place it</button>
        </p>
      ))}
      <TikzVisualsEditor questionId={questionId} subjectId={subjectId} visuals={visuals} onChange={change} />
    </div>
  )
}

/** One criterion per mark. `rows` come from syncCriteria(), so a new allocation brings its empty rows. */
export function MarkingCriteriaEditor({ marks, rows, onChange, subjectId = null, questionId = null }) {
  const [preview, setPreview] = useState(false)
  const status = criteriaStatus(marks, rows)

  const update = (index, patch) => onChange(rows.map((row, position) => (position === index ? { ...row, ...patch } : row)))
  const renumber = (next) => onChange(next.map((row, index) => ({ ...row, mark: index + 1 })))

  function move(index, by) {
    const next = [...rows]
    ;[next[index], next[index + by]] = [next[index + by], next[index]]
    renumber(next)
  }

  return (
    <div className="grid grid-cols-1 gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className={cn("text-[13px]", status.problem ? "text-amber-200" : "text-emerald-200/80")} role="status">
          {status.problem || `Complete: ${marksLabel(Number(marks) || 0)}, each with its own criterion.`}
        </p>
        <button className={SMALL_BUTTON} type="button" onClick={() => setPreview(!preview)}>{preview ? "Edit" : "Preview as student"}</button>
      </div>

      {preview ? (
        <div className="rounded-[6px] border border-[#3b2a22]/55 bg-[#120f0d] p-4">
          {status.written ? <CriteriaList editing rows={rows} /> : <p className="text-[13px] italic text-[#6f6258]">No criteria written yet.</p>}
        </div>
      ) : rows.map((row, index) => {
        const missing = !String(row.text || "").trim()
        return (
          <section
            aria-label={`Criterion ${index + 1}`}
            className={cn("grid grid-cols-1 gap-3 rounded-[8px] border p-3", missing ? "border-amber-400/30" : "border-[#3b2a22]/55")}
            key={index}
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="mr-auto text-[13px] font-semibold text-[#c4b5a8]">Criterion {index + 1}</span>
              <label className="flex items-center gap-2 text-[13px] text-[#a28c83]">
                <Input
                  className="h-9 w-16 rounded-[4px] border-[#3b2a22]/55 bg-white/[0.035] px-1 text-center text-[14px] text-[#e5e2e1]"
                  max="1"
                  min="0.25"
                  step="0.25"
                  type="number"
                  value={row.marks}
                  onChange={(event) => update(index, { marks: event.target.value === "" ? "" : Number(event.target.value) })}
                />
                {Number(row.marks) === 1 ? "mark" : "marks"}
              </label>
              <button aria-label={`Move criterion ${index + 1} up`} className={ICON_BUTTON} disabled={index === 0} type="button" onClick={() => move(index, -1)}><ArrowUp className="size-4" /></button>
              <button aria-label={`Move criterion ${index + 1} down`} className={ICON_BUTTON} disabled={index === rows.length - 1} type="button" onClick={() => move(index, 1)}><ArrowDown className="size-4" /></button>
              <button aria-label={`Delete criterion ${index + 1}`} className={ICON_BUTTON} type="button" onClick={() => renumber(rows.filter((_, position) => position !== index))}><Trash2 className="size-4" /></button>
            </div>
            <RichTextArea
              aria-label={`What earns criterion ${index + 1}`}
              className="min-h-[72px] p-3 text-[14px] text-[#e0d8d0]"
              placeholder="The exact evidence that earns this mark, e.g. Obtains $x=3$."
              toolbarHint="Required"
              value={row.text || ""}
              onValueChange={(value) => update(index, { text: value })}
            />
            <Input
              aria-label={`Also accept for criterion ${index + 1}`}
              className="h-10 rounded-[6px] border-[#3b2a22]/55 bg-white/[0.035] text-[14px] text-[#e5e2e1]"
              placeholder="Also accept (optional), e.g. or an equivalent form"
              value={row.accept || ""}
              onChange={(event) => update(index, { accept: event.target.value })}
            />
            {row.visual ? (
              <TikzVisualsEditor max={1} questionId={questionId} subjectId={subjectId} visuals={[row.visual]} onChange={(next) => update(index, { visual: next[0] || null })} />
            ) : (
              <button className="flex min-h-9 w-fit items-center gap-1.5 text-[13px] text-[#8c8178] hover:text-[#dba476]" type="button" onClick={() => update(index, { visual: { ...emptyTikzVisual(), name: `Criterion ${index + 1} diagram` } })}>
                <Plus className="size-3.5" /> Attach a diagram
              </button>
            )}
          </section>
        )
      })}
      {!preview && (
        <Button className={cn(SMALL_BUTTON, "w-fit")} type="button" variant="outline" onClick={() => renumber([...rows, emptyCriterion()])}>
          <Plus className="size-4" /> Add criterion
        </Button>
      )}
    </div>
  )
}
