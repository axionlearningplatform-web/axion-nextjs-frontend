"use client"

import { useState } from "react"
import { ChevronDown } from "lucide-react"

import { SvgSourcePreview } from "@/components/diagram/SvgSourcePreview"
import { MarkdownMath } from "@/components/MarkdownMath"
import { TikzInlinePreview } from "@/components/questionEditor/previewPanel"
import { criterionMarks, isBlankSolution, marksLabel, preferredSolutionText, solutionBlocks } from "@/lib/solutions"
import { uniqueSvgIds } from "@/lib/svgIds"
import { cn } from "@/lib/utils"

/** `editing`: a diagram not saved yet is compiled for the preview. Students only ever get the saved, checked SVG. */
function Diagram({ visual, editing }) {
  if (editing && visual.svg && visual.kind === "svg" && !visual.scene) return <SvgSourcePreview alt={visual.alt_description} svg={visual.svg} />
  if (visual.svg) {
    return (
      <figure className="my-5 flex justify-center overflow-x-auto" aria-label={visual.alt_description || "Diagram"} role="img">
        <div
          className="flex w-full min-w-0 justify-center [&_svg]:block [&_svg]:h-auto [&_svg]:max-h-[360px] [&_svg]:max-w-full"
          dangerouslySetInnerHTML={{ __html: uniqueSvgIds(visual.svg) }}
        />
      </figure>
    )
  }
  if (editing && visual.code) return <TikzInlinePreview code={visual.code} server />
  return <p className="my-4 text-[13px] italic text-[#8f8378]">This diagram could not be shown.</p>
}

/** A worked solution (or explanation) with each diagram at its place in the working. */
export function WorkedSolution({ text, visuals = [], editing = false, className }) {
  return solutionBlocks(text, visuals).map((block, index) => (
    block.visual
      ? <Diagram editing={editing} key={`${block.visual.id}-${index}`} visual={block.visual} />
      : (
        <MarkdownMath
          className={cn("overflow-x-auto text-[14px] leading-relaxed text-[#d8c4b0] [&_.katex-display]:my-3 [&_.katex-display]:overflow-x-auto [&_.katex-display]:overflow-y-hidden [&_.katex-display]:py-1", className)}
          key={index}
        >
          {block.text}
        </MarkdownMath>
      )
  ))
}

/** Marking criteria with the value of each, as students see them. */
export function CriteriaList({ rows, editing = false }) {
  const shown = (rows || []).filter((row) => String(row.text || "").trim())
  return (
    <ol className="grid gap-3">
      {shown.map((row, index) => (
        <li className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-4 border-b border-white/[0.06] pb-3 last:border-0 last:pb-0" key={index}>
          <div className="min-w-0 text-[13px] leading-relaxed text-[#cfc4b9]">
            <MarkdownMath className="text-[13px] leading-relaxed text-[#cfc4b9]">{row.text}</MarkdownMath>
            {row.accept && (
              <div className="mt-1 text-[#9b8f84]">
                <MarkdownMath className="text-[12px] leading-relaxed text-[#9b8f84]">{`Accept: ${row.accept}`}</MarkdownMath>
              </div>
            )}
            {row.visual && <Diagram editing={editing} visual={row.visual} />}
          </div>
          <span className="whitespace-nowrap pt-0.5 text-[12px] font-semibold text-[#dba476]">{marksLabel(criterionMarks(row))}</span>
        </li>
      ))}
    </ol>
  )
}

/** One answer: the solution, then its criteria. */
export function AnswerSection({ title, text, visuals, criteria, editing = false }) {
  const written = (criteria || []).some((row) => String(row.text || "").trim())
  return (
    <section className="grid gap-4">
      {title && <h3 className="text-[14px] font-semibold text-[#d8cfc6]">{title}</h3>}
      {isBlankSolution(text) && !visuals?.length
        ? <p className="text-[13px] italic text-[#8f8378]">Nothing written yet.</p>
        : <div><WorkedSolution editing={editing} text={text} visuals={visuals} /></div>}
      {written && (
        <div className="rounded-[6px] border border-white/[0.06] bg-[#120f0d] p-4">
          <p className="mb-3 text-[13px] font-semibold text-[#b5a89d]">Marking criteria</p>
          <CriteriaList editing={editing} rows={criteria} />
        </div>
      )}
    </section>
  )
}

/** Editors and moderators: what students see after answering. Only drawn while it is open. */
export function AnswerPreview({ getQuestion }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="min-w-0 rounded-[12px] border border-[#4c3427]/60 bg-[#0d0d0b]">
      <button aria-expanded={open} className="flex min-h-12 w-full items-center justify-between gap-3 px-5 text-left text-[14px] font-semibold text-[#cfc4b9]" type="button" onClick={() => setOpen(!open)}>
        Preview the answers as students see them
        <ChevronDown className={cn("size-4 shrink-0 text-[#8f8378] transition-transform", open && "rotate-180")} />
      </button>
      {open && <PreviewedAnswers question={getQuestion()} />}
    </div>
  )
}

function PreviewedAnswers({ question }) {
  if (!question) return null
  const mcq = question.question_type === "mcq"
  const sources = mcq || !question.parts?.length ? [question] : question.parts
  return (
    <div className="grid gap-8 border-t border-[#3b2a22]/55 p-5">
      {sources.map((source, index) => (
        <AnswerSection
          criteria={mcq ? [] : source.marking_criteria}
          editing
          key={source.label || index}
          text={mcq ? source.explanation : preferredSolutionText(source)}
          title={mcq ? `Correct answer: ${source.correct_option || "not chosen"}` : sources === question.parts ? `Part ${source.label}` : ""}
          visuals={source.solution_visuals}
        />
      ))}
    </div>
  )
}
