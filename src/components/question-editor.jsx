"use client"

import { useEffect, useId, useMemo, useRef, useState } from "react"
import { ChevronDown, Plus, Trash2 } from "lucide-react"
import useSWR from "swr"

import { optionHasContent } from "@/lib/questionText"
import { errorLines } from "@/lib/formErrors"
import { answersMissing, criteriaPayload, criteriaStatus, diagramsFor, isBlankSolution, preferredSolutionText, syncCriteria } from "@/lib/solutions"
import { cn, createId } from "@/lib/utils"
import fetcher from "@/lib/fetcher"
import { subjectIsMathematics } from "@/lib/subjectMath"

import { Button } from "@/components/ui/button"
import { PreviewPanel } from "@/components/questionEditor/previewPanel"
import { MarkingCriteriaEditor, SolutionDiagrams } from "@/components/questionEditor/AnswerFields"
import { RichTextArea } from "@/components/questionEditor/RichTextArea"
import { emptyTikzVisual, isSvgVisual, TikzVisualsEditor, visualHasContent } from "@/components/questionEditor/VisualsEditor"
import { AnswerPreview, WorkedSolution } from "@/components/WorkedSolution"
import { LatexSegmentPreview } from "@/components/questionEditor/LatexSegmentPreview"
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Field,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { AiTaggingStatus } from "@/components/tagging/AiTaggingStatus"
import { selectionFromSuggestions, TaggingWorkspace } from "@/components/tagging/TaggingWorkspace"

const emptySolution = (name = "Main Solution", isPreferred = true) => ({
  id: createId(),
  name,
  is_preferred: isPreferred,
  sample_solution: "",
})

const answerModeOptions = [
  { value: "procedural", label: "procedural" },
  { value: "proof", label: "proof" },
  { value: "conceptual", label: "conceptual" },
]

function defaultAnswerModes(isMathSubject = true) {
  return isMathSubject ? ["proof"] : ["conceptual"]
}

function normalizeAnswerModes(modes = [], legacyType = "proof", isMathSubject = true) {
  const aliases = {
    value: "procedural",
    numerical: "procedural",
    procedural: "procedural",
    proof: "proof",
    explanation: "conceptual",
    conceptual: "conceptual",
  }
  const incoming = Array.isArray(modes) ? modes : []
  const selected = incoming.length ? incoming : [legacyType]
  const seen = new Set()
  const normalized = selected
    .map((mode) => aliases[String(mode || "").toLowerCase()])
    .filter((mode) => mode && !seen.has(mode) && seen.add(mode))
    .filter((mode) => isMathSubject || mode !== "proof")

  if (normalized.length) {
    return answerModeOptions.map((option) => option.value).filter((mode) => normalized.includes(mode))
  }
  return defaultAnswerModes(isMathSubject)
}

function legacyAnswerTypeFromModes(modes = []) {
  if (modes.includes("procedural") && modes.length === 1) return "value"
  if (modes.includes("proof")) return "proof"
  if (modes.includes("conceptual")) return "explanation"
  return "proof"
}

function hasProceduralMode(modes = []) {
  return modes.includes("procedural")
}

const emptyPart = (index = 0, answerModes = ["proof"]) => ({
  id: createId(),
  label: String.fromCharCode(97 + index),
  text: "",
  marks: 1,
  sample_solution: "",
  answer_type: legacyAnswerTypeFromModes(answerModes),
  answer_modes: answerModes,
  answer_value: "",
  use_tag_marking: true,
  tag_ids: [],
  solutions: [emptySolution()],
  attachments: [],
  tikz_visuals: [],
  solution_visuals: [],
  marking_criteria: syncCriteria(1),
  hints: [],
})

const emptyMcqOption = (index = 0) => ({
  id: createId(),
  letter: String.fromCharCode(65 + index),
  text: "",
  tikz_visuals: [],
})

const defaultMcqOptions = () => [0, 1, 2, 3].map(emptyMcqOption)

const levelOptions = [
  { value: "foundational", label: "Foundational" },
  { value: "intermediate", label: "Intermediate" },
  { value: "exam_practice", label: "Exam Practice" },
  { value: "challenge", label: "Challenge" },
]

function SectionTitle({ children }) {
  return (
    <div className="font-serif text-[18px] font-medium tracking-[0.01em] text-[#c8bdb6]">
      {children}
    </div>
  )
}

function DropdownSection({ title, summary, children, defaultOpen = false }) {
  const [isOpen, setIsOpen] = useState(defaultOpen)
  const summaryText = summary != null ? String(summary) : ""
  return (
    <div className="overflow-hidden rounded-[8px] border border-[#3b2a22]/55 bg-[#181410]">
      <button
        className="flex w-full cursor-pointer list-none items-center gap-2 px-4 py-3 text-left text-[13px] font-semibold tracking-[0.01em] text-[#c4b5a8] transition-colors hover:bg-[#1b1713]"
        type="button"
        onClick={() => setIsOpen((open) => !open)}
      >
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <span className="flex shrink-0 items-center gap-2 pl-2 text-[11px] font-normal tracking-[0.04em] text-[#6f6258]">
          <span
            className="max-w-[9rem] truncate text-right sm:max-w-[11rem]"
            title={summaryText}
          >
            {summary}
          </span>
          <ChevronDown className={cn("size-3.5 shrink-0 text-[#77716b] transition-transform", isOpen && "rotate-180")} />
        </span>
      </button>
      {isOpen && <div className="border-t border-[#3b2a22]/55 p-4">{children}</div>}
    </div>
  )
}

function moderationStatusBadgeLabel(status) {
  switch (status) {
    case "published":
      return "Published"
    case "submitted":
      return "Submitted"
    case "under_review":
      return "In review"
    case "needs_revision":
      return "Needs changes"
    case "rejected":
      return "Rejected"
    default:
      return status ? String(status).replace(/_/g, " ") : ""
  }
}

function ModerationStatusBadge({ status }) {
  if (!status) return null
  const label = moderationStatusBadgeLabel(status)
  const known = ["published", "submitted", "under_review", "needs_revision", "rejected"].includes(status)
  return (
    <span
      className={cn(
        "shrink-0 rounded-full border px-3 py-1 text-[11px] font-semibold tracking-wide",
        !known && "border-[#3b2a22]/55 bg-[#211913] text-[#dac1b7]",
        status === "published" && "border-emerald-400/25 bg-emerald-400/10 text-emerald-100",
        status === "submitted" && "border-sky-400/25 bg-sky-500/10 text-sky-100",
        status === "under_review" && "border-sky-400/25 bg-sky-500/10 text-sky-100",
        status === "needs_revision" && "border-orange-400/30 bg-orange-500/12 text-orange-100",
        status === "rejected" && "border-red-400/25 bg-red-400/10 text-red-100"
      )}
    >
      {label}
    </span>
  )
}

function QuestionTypeBadge({ questionType }) {
  const label = String(questionType || "saq").toLowerCase() === "mcq" ? "MCQ" : "SAQ"
  return (
    <span className="shrink-0 rounded-full border border-[#8b5e42]/45 bg-[#d49a71]/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-[0.12em] text-[#dba476]">
      {label}
    </span>
  )
}

function QuestionTypeSwitch({ value, onChange }) {
  const options = [
    { value: "saq", label: "Short Answer" },
    { value: "mcq", label: "Multiple Choice" },
  ]

  return (
    <div className="grid grid-cols-2 overflow-hidden rounded-[10px] border border-[#3b2a22]/55 bg-[#181410] p-[3px]">
      {options.map((option) => {
        const active = value === option.value
        return (
          <button
            className={cn(
              "h-9 rounded-[7px] border border-transparent text-[13px] font-semibold tracking-[0.02em] transition-colors",
              active
                ? "border-[#7c573a]/60 bg-[#2a1f1a] text-[#e8d5c4] shadow-[0_1px_4px_rgba(0,0,0,0.4)]"
                : "text-[#766860] hover:text-[#c4b0a3]"
            )}
            key={option.value}
            type="button"
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

function LevelSegmentedControl({ value, onChange }) {
  return (
    <div className="flex flex-wrap gap-1">
      {levelOptions.map((option) => {
        const active = value === option.value
        return (
          <button
            key={option.value}
            type="button"
            onClick={() => onChange(option.value)}
            className={cn(
              "h-8 rounded-[2px] border px-3 text-[11px] font-semibold uppercase tracking-[0.08em] transition-colors",
              active
                ? "border-[#d49a71]/70 bg-[#d49a71]/13 text-[#e0a77c]"
                : "border-[#3c2c24] bg-[#120f0d] text-[#968a80] hover:border-[#8b5e42]/70 hover:text-[#e1d8d0]"
            )}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

function AnswerMetadataFields({
  answerModes,
  answerType,
  answerValue,
  onAnswerModesChange,
  onAnswerValueChange,
  isMathSubject = true,
}) {
  const modes = normalizeAnswerModes(answerModes, answerType, isMathSubject)
  const visibleOptions = answerModeOptions.filter((option) => isMathSubject || option.value !== "proof")

  function toggleMode(mode) {
    const next = modes.includes(mode)
      ? modes.filter((item) => item !== mode)
      : [...modes, mode]
    onAnswerModesChange?.(normalizeAnswerModes(next, legacyAnswerTypeFromModes(next), isMathSubject))
  }

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-xs text-[#6f6861]">Answer modes:</span>
        {visibleOptions.map((option) => (
          <label key={option.value} className="flex items-center gap-1 text-xs text-[#9b8f84]">
            <input
              type="checkbox"
              value={option.value}
              checked={modes.includes(option.value)}
              onChange={() => toggleMode(option.value)}
              className="accent-[#c8864a]"
            />
            {option.label}
          </label>
        ))}
      </div>
      {hasProceduralMode(modes) && (
        <div className="grid gap-2">
          <RichTextArea
            className="min-h-[82px] px-3 py-2 text-[14px] leading-relaxed text-[#e8e4dc]"
            value={answerValue || ""}
            onValueChange={(value) => onAnswerValueChange?.(value)}
            toolbarHint="LaTeX"
            placeholder="Final procedural answer or value, with LaTeX if useful..."
          />
          {String(answerValue || "").trim() && (
            <div className="rounded-[4px] border border-[#3b2a22]/50 bg-[#181410] px-3 py-2">
              <LatexSegmentPreview value={answerValue} />
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function SampleSolutionEditor({
  value,
  onChange,
  answerType = "proof",
  answerModes = ["proof"],
  answerValue = "",
  onAnswerModesChange,
  onAnswerValueChange,
  isMathSubject = true,
  showAnswerMetadata = true,
  compact = false,
  visuals = [],
}) {
  const [previewOpen, setPreviewOpen] = useState(false)

  return (
    <div className="grid gap-3">
      <div className="flex justify-end">
        <button
          type="button"
          className={cn(
            "rounded-[4px] border px-3 py-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] transition-colors",
            previewOpen
              ? "border-[#5a3d2e]/60 bg-[#1b1713] text-[#dba476]"
              : "border-[#3b2a22]/55 bg-transparent text-[#6f6258] hover:border-[#3b2a22]/70 hover:text-[#7a6d63]"
          )}
          onClick={() => setPreviewOpen((open) => !open)}
        >
          {previewOpen ? "Hide preview" : "Preview"}
        </button>
      </div>
      <RichTextArea
        className={cn("p-4 text-[15px] leading-relaxed text-[#e0d8d0]", compact ? "min-h-[100px]" : "min-h-[145px]")}
        value={value}
        onValueChange={onChange}
        toolbarHint="LaTeX"
        placeholder="Write the sample solution (LaTeX environments do not need $$ wrappers)..."
      />
      {showAnswerMetadata && (
        <AnswerMetadataFields
          answerModes={answerModes}
          answerType={answerType || "proof"}
          answerValue={answerValue || ""}
          onAnswerModesChange={onAnswerModesChange}
          onAnswerValueChange={onAnswerValueChange}
          isMathSubject={isMathSubject}
        />
      )}
      {previewOpen && (
        <div className="rounded-[6px] border border-[#3b2a22]/55 bg-[#181410] p-4">
          {isBlankSolution(value) && !visuals.some(visualHasContent)
            ? <p className="text-[13px] italic text-[#6f6258]">Nothing written yet.</p>
            : <WorkedSolution editing text={value} visuals={visuals} />}
        </div>
      )}
    </div>
  )
}

function VoiceModeFields({ enabled, guidance, onEnabledChange, onGuidanceChange }) {
  return (
    <div className="grid gap-3 rounded-2xl border border-[#3b2a22]/55 bg-[#181410] p-4">
      <label className="flex cursor-pointer items-center justify-between gap-4">
        <span>
          <span className="block text-sm font-semibold text-[#e5e2e1]">Enable Voice Mode</span>
          <span className="block text-xs text-[#8c8178]">
            Students can explain their answer out loud to the AI tutor. Off: no Voice tab for this question.
          </span>
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          onClick={() => onEnabledChange(!enabled)}
          className={cn(
            "relative h-6 w-11 shrink-0 rounded-full border transition-colors",
            enabled ? "border-[#c8864a]/70 bg-[#c8864a]/60" : "border-[#3b2a22] bg-white/[0.06]"
          )}
        >
          <span
            className={cn(
              "absolute top-0.5 size-[18px] rounded-full bg-[#f0ebe4] transition-all",
              enabled ? "left-[22px]" : "left-0.5"
            )}
          />
        </button>
      </label>
      {enabled && (
        <div className="grid gap-1.5">
          <label htmlFor="voice-guidance" className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#7a6d63]">
            Voice Guidance (Optional)
          </label>
          <Textarea
            id="voice-guidance"
            className="min-h-[96px] rounded-2xl border-[#3b2a22]/55 bg-white/[0.035] p-4 text-sm leading-relaxed text-[#e5e2e1] focus-visible:ring-[#ffb595]/40"
            placeholder="Concepts the tutor could probe, misconceptions to look for, reasoning students should explain… The tutor uses this as guidance and skips anything the student has already shown."
            value={guidance}
            maxLength={4000}
            onChange={(event) => onGuidanceChange(event.target.value)}
          />
        </div>
      )}
    </div>
  )
}

function getDescendantIds(tags, tagId) {
  const children = tags.filter((tag) => tag.parent_id === tagId)
  return children.flatMap((child) => [child.id, ...getDescendantIds(tags, child.id)])
}

function isTaxonomyTag(tag) {
  return tag && tag.layer >= 1 && tag.layer <= 3 && tag.tag_kind !== "microskill"
}

function selectedLayer3TagCount(selectedIds = [], tags = []) {
  const selectedSet = new Set((selectedIds || []).map((id) => Number(id)).filter(Number.isFinite))
  return tags.filter((tag) => selectedSet.has(Number(tag.id)) && Number(tag.layer) === 3 && isTaxonomyTag(tag)).length
}

function hasTikzVisualMissingAltDescription(visuals = []) {
  return (visuals || []).some((visual) => (
    visualHasContent(visual) && !String(visual?.alt_description || "").trim()
  ))
}

function hasEmptySvgVisual(visuals = []) {
  return (visuals || []).some((visual) => isSvgVisual(visual) && !visual?.svg)
}

function selectedTaxonomyCoversLayers(selectedIds = [], tags = [], requiredLayers = [1, 2]) {
  const selectedSet = new Set(selectedIds)
  const layers = new Set(
    tags
      .filter((tag) => selectedSet.has(tag.id) && isTaxonomyTag(tag))
      .map((tag) => tag.layer)
  )
  return requiredLayers.every((layer) => layers.has(layer))
}

function normalizeSolutionsForState(solutions = [], legacyRequirements = [], legacySampleSolution = "") {
  const rows = Array.isArray(solutions) && solutions.length
    ? solutions
    : [{
        ...emptySolution(),
        sample_solution: legacySampleSolution || "",
        tag_requirements: legacyRequirements || [],
      }]

  const normalized = rows.map((solution, index) => {
    return {
      id: solution.id || createId(),
      name: solution.name || (index === 0 ? "Main Solution" : ""),
      is_preferred: Boolean(solution.is_preferred),
      sample_solution: solution.sample_solution || "",
    }
  })

  if (!normalized.some((solution) => solution.is_preferred) && normalized[0]) {
    normalized[0].is_preferred = true
  }

  let preferredSeen = false
  return normalized.map((solution) => {
    if (solution.is_preferred && !preferredSeen) {
      preferredSeen = true
      return solution
    }
    return { ...solution, is_preferred: false }
  })
}

function solutionsPayload(solutions = []) {
  const normalized = normalizeSolutionsForState(solutions)
  return normalized.map((solution) => ({
    id: solution.id,
    name: solution.name,
    is_preferred: Boolean(solution.is_preferred),
    sample_solution: solution.sample_solution || "",
  }))
}

function SolutionSamplePathwaysEditor({ solutions, onChange, visuals = [] }) {
  const displayedSolutions = useMemo(
    () => normalizeSolutionsForState(solutions),
    [solutions]
  )
  const [openId, setOpenId] = useState(displayedSolutions[0]?.id || "")
  const activeOpenId = displayedSolutions.some((solution) => solution.id === openId)
    ? openId
    : displayedSolutions[0]?.id || ""

  function updateSolution(solutionId, patch) {
    onChange(displayedSolutions.map((solution) =>
      solution.id === solutionId ? { ...solution, ...patch } : solution
    ))
  }

  function setPreferred(solutionId) {
    onChange(displayedSolutions.map((solution) => ({
      ...solution,
      is_preferred: solution.id === solutionId,
    })))
  }

  function addSolution() {
    const next = emptySolution("", false)
    onChange([...displayedSolutions, next])
    setOpenId(next.id)
  }

  function deleteSolution(solutionId) {
    if (displayedSolutions.length <= 1) return
    const next = displayedSolutions.filter((solution) => solution.id !== solutionId)
    if (!next.some((solution) => solution.is_preferred) && next[0]) {
      next[0] = { ...next[0], is_preferred: true }
    }
    onChange(next)
    setOpenId(next[0]?.id || "")
  }

  return (
    <div className="grid gap-3">
      <div className="flex items-center justify-between gap-3">
        <SectionTitle>Sample Solution Pathways</SectionTitle>
        <Button
          className="h-8 rounded-[6px] border border-[#3b2a22]/55 bg-transparent px-3 text-[13px] text-[#9a8880] hover:border-[#5a3d2e]/70 hover:bg-transparent hover:text-[#dba476]"
          type="button"
          variant="outline"
          onClick={addSolution}
        >
          <Plus className="size-4" />
          Add alternate solution
        </Button>
      </div>

      {displayedSolutions.map((solution, index) => {
        const hasName = Boolean(String(solution.name || "").trim())
        const isOpen = activeOpenId === solution.id
        return (
          <div
            className="overflow-hidden rounded-[8px] border border-[#3b2a22]/55 bg-[#181410]"
            key={solution.id}
          >
            <div
              role="button"
              tabIndex={0}
              aria-expanded={isOpen}
              className="flex w-full cursor-pointer list-none items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[#181410]"
              onClick={() => setOpenId(isOpen ? "" : solution.id)}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget) return
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault()
                  setOpenId(isOpen ? "" : solution.id)
                }
              }}
            >
              <div className="flex min-w-0 flex-1 items-center gap-2 sm:gap-3">
                <span
                  className={cn(
                    "size-2.5 shrink-0 rounded-full",
                    hasName ? "bg-[#342a24]" : "bg-red-400/80"
                  )}
                  title={hasName ? "Solution named" : "Solution name required"}
                />
                <Input
                  className={cn(
                    "h-8 min-w-[200px] max-w-[360px] rounded-[4px] border-[#3b2a22]/55 bg-white/[0.035] text-sm text-[#e5e2e1]",
                    !hasName && "border-red-400/50"
                  )}
                  placeholder="Solution name e.g. Integration by Parts"
                  value={solution.name}
                  onClick={(event) => event.stopPropagation()}
                  onChange={(event) => updateSolution(solution.id, { name: event.target.value })}
                />
              </div>
              <div className="flex shrink-0 items-center gap-1.5 pr-1 sm:gap-2">
                <span
                  role="button"
                  tabIndex={0}
                  title="Preferred — shown if solution is ambiguous"
                  className={cn(
                    "size-4 rounded-full border border-[#4a3428] transition-colors",
                    solution.is_preferred ? "bg-[#d49a71]" : "bg-[#342a24] hover:bg-[#5a3d2e]"
                  )}
                  onClick={(event) => {
                    event.stopPropagation()
                    setPreferred(solution.id)
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault()
                      event.stopPropagation()
                      setPreferred(solution.id)
                    }
                  }}
                />
                <Button
                  className="rounded-full"
                  size="sm"
                  type="button"
                  variant="destructive"
                  disabled={displayedSolutions.length <= 1}
                  onClick={(event) => {
                    event.stopPropagation()
                    deleteSolution(solution.id)
                  }}
                >
                  <Trash2 className="size-4" />
                </Button>
                <ChevronDown className={cn("size-4 shrink-0 text-[#a28c83] transition-transform", isOpen && "rotate-180")} />
              </div>
            </div>

            {isOpen && (
              <div className="grid gap-3 border-t border-[#3b2a22]/55 p-4">
                <SampleSolutionEditor
                  compact={index > 0}
                  value={solution.sample_solution || ""}
                  onChange={(value) => updateSolution(solution.id, { sample_solution: value })}
                  showAnswerMetadata={false}
                  visuals={diagramsFor(solution.sample_solution, visuals, solution.is_preferred)}
                />
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

/** Changes the text of the preferred solution, where a diagram's line is placed. */
function editPreferredSolution(solutions, change) {
  return normalizeSolutionsForState(solutions).map((solution) => (
    solution.is_preferred ? { ...solution, sample_solution: change(solution.sample_solution) } : solution
  ))
}

function criteriaSummary(marks, rows) {
  const { written, needed, problem } = criteriaStatus(marks, rows)
  return problem ? `${written}/${needed} written` : "ready"
}

/** Diagrams of the answers: every one drawn, every one described. */
function answerVisualProblem(source, where) {
  const visuals = [...(source.solution_visuals || []), ...(source.marking_criteria || []).map((row) => row.visual).filter(Boolean)]
  if ((source.solution_visuals || []).some((visual) => !visualHasContent(visual))) return `Draw every solution diagram${where}, or remove it.`
  return hasTikzVisualMissingAltDescription(visuals) ? `Add an alt description for every diagram in the solution and marking criteria${where}.` : ""
}

function normalizeOptionLetters(options = []) {
  return options.map((option, index) => ({
    ...option,
    letter: String.fromCharCode(65 + index),
  }))
}

function McqOptionsEditor({
  options,
  correctOption,
  onOptionsChange,
  onCorrectOptionChange,
  shuffleOptions,
  onShuffleOptionsChange,
  subjectId = null,
  questionId = null,
}) {
  const normalized = normalizeOptionLetters(options)
  const [opened, setOpened] = useState({})
  const radioName = useId()

  function updateOption(index, patch) {
    const next = [...normalized]
    next[index] = { ...next[index], ...patch }
    onOptionsChange(next)
  }

  function deleteOption(index) {
    const removed = normalized[index]
    const next = normalizeOptionLetters(normalized.filter((_, itemIndex) => itemIndex !== index))
    onOptionsChange(next)
    if (removed?.letter === correctOption) {
      onCorrectOptionChange("")
    } else if (correctOption > removed?.letter) {
      // The options after the deleted one move up a letter, and so does the correct one.
      onCorrectOptionChange(String.fromCharCode(correctOption.charCodeAt(0) - 1))
    }
  }

  const answered = normalized.some((option) => option.letter === correctOption)

  return (
    <div className="grid gap-4">
      <p
        className={cn("rounded-[6px] border px-3 py-2 text-[13px]", answered ? "border-emerald-400/25 text-emerald-200" : "border-amber-400/35 text-amber-200")}
        role="status"
      >
        {answered ? `Correct answer: option ${correctOption}` : "No correct answer chosen. Select one option below."}
      </p>
      <div aria-label="Correct answer" className="grid gap-3" role="radiogroup">
        {normalized.map((option, index) => {
          const selected = option.letter === correctOption
          const key = option.id || option.letter
          const visuals = option.tikz_visuals || []
          const diagramsOpen = visuals.length > 0 && Boolean(opened[key])
          return (
            <div
              className={cn("grid grid-cols-1 gap-2 rounded-[8px] border p-3", selected ? "border-emerald-400/45 bg-emerald-500/[0.06]" : "border-[#3b2a22]/55")}
              key={key}
            >
              <div className="flex items-center justify-between gap-2">
                <label className="flex min-h-9 min-w-0 cursor-pointer flex-wrap items-center gap-x-2.5 whitespace-nowrap text-[13px]">
                  <input
                    checked={selected}
                    className="size-[18px] accent-emerald-400"
                    name={`${radioName}-correct`}
                    type="radio"
                    onChange={() => onCorrectOptionChange(option.letter)}
                  />
                  <span className="font-semibold text-[#e0d8d0]">Option {option.letter}</span>
                  <span className={selected ? "font-semibold text-emerald-200" : "text-[#8c8178]"}>{selected ? "Correct answer" : "Mark as correct"}</span>
                </label>
                <Button
                  className="size-9 rounded-full p-0"
                  disabled={normalized.length <= 2}
                  type="button"
                  variant="ghost"
                  onClick={() => deleteOption(index)}
                  aria-label={`Delete option ${option.letter}`}
                  title={`Delete option ${option.letter}`}
                >
                  <Trash2 className="size-4" />
                </Button>
              </div>
              <RichTextArea
                className="min-h-[58px] p-3 text-sm text-[#e0d8d0]"
                toolbarHint={`Option ${option.letter}`}
                value={option.text || ""}
                onValueChange={(value) => updateOption(index, { text: value })}
                placeholder={visuals.length ? `Text for option ${option.letter} (optional)` : `Option ${option.letter}`}
              />
              <div className="grid min-w-0 gap-3">
                <button
                  aria-expanded={diagramsOpen}
                  className="flex min-h-8 w-fit items-center gap-1.5 text-[12px] text-[#8c8178] transition-colors hover:text-[#dba476]"
                  type="button"
                  onClick={() => {
                    if (!visuals.length) updateOption(index, { tikz_visuals: [emptyTikzVisual()] })
                    setOpened((current) => ({ ...current, [key]: !diagramsOpen }))
                  }}
                >
                  {visuals.length
                    ? <ChevronDown className={cn("size-3.5 transition-transform", diagramsOpen && "rotate-180")} />
                    : <Plus className="size-3.5" />}
                  {visuals.length
                    ? `${visuals.length === 1 ? "Diagram" : `${visuals.length} diagrams`} in option ${option.letter}`
                    : `Use a diagram for option ${option.letter}`}
                </button>
                {diagramsOpen && (
                  <TikzVisualsEditor
                    visuals={visuals}
                    onChange={(value) => updateOption(index, { tikz_visuals: value })}
                    subjectId={subjectId}
                    questionId={questionId}
                  />
                )}
              </div>
            </div>
          )
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#3b2a22]/55 pt-4">
        <Button
          className="h-8 w-fit rounded-[6px] border border-[#3b2a22]/55 bg-transparent px-3 text-[13px] text-[#9a8880] hover:border-[#5a3d2e]/70 hover:text-[#dba476]"
          type="button"
          variant="outline"
          onClick={() => onOptionsChange(normalizeOptionLetters([...normalized, emptyMcqOption(normalized.length)]))}
        >
          <Plus className="size-4" />
          Add option
        </Button>
        <label className="inline-flex items-center gap-2 text-[13px] tracking-[0.02em] text-[#6f6258]">
          <input
            checked={shuffleOptions}
            className="size-4 accent-[#c8864a]"
            type="checkbox"
            onChange={(event) => onShuffleOptionsChange(event.target.checked)}
          />
          Shuffle options when displaying to students
        </label>
      </div>
    </div>
  )
}


export function QuestionEditor({
  initialData = null,
  subjects = [],
  lockedSubject = null,
  taggingMode = "full",
  submitLabel = "Create Question",
  statusLabels = {
    loading: "Submitting question...",
    success: "Question submitted",
    error: "Failed to submit",
  },
  onSubmit,
  onDelete = null,
  deleting = false,
  errors,
  status,
  onClearErrors,
  hidePreview = false,
  onDraftChange = null,
}) {
  const [subject, setSubject] = useState("")
  const [subjectId, setSubjectId] = useState("")
  const [marks, setMarks] = useState("1")
  const [questionType, setQuestionType] = useState("saq")
  const [level, setLevel] = useState("exam_practice")
  const [questionText, setQuestionText] = useState("")
  const [sampleSolution, setSampleSolution] = useState("")
  const [answerType, setAnswerType] = useState("proof")
  const [answerModes, setAnswerModes] = useState(["proof"])
  const [answerValue, setAnswerValue] = useState("")
  const [tikzCode, setTikzCode] = useState("")
  const [diagramSvg, setDiagramSvg] = useState("")
  const [tikzVisuals, setTikzVisuals] = useState([])
  const [importSource, setImportSource] = useState("")
  const [parts, setParts] = useState([])
  const [attachments, setAttachments] = useState([])
  const [solutions, setSolutions] = useState([])
  const [tagIds, setTagIds] = useState([])
  const [microSkillIds, setMicroSkillIds] = useState([])
  const [voiceEnabled, setVoiceEnabled] = useState(false)
  const [voiceGuidance, setVoiceGuidance] = useState("")
  const [aiTagging, setAiTagging] = useState(null)
  const [suggestionsApplied, setSuggestionsApplied] = useState(false)
  const [useTagMarking, setUseTagMarking] = useState(true)
  const [rootMarkingCriteria, setRootMarkingCriteria] = useState(() => syncCriteria(1))
  const [solutionVisuals, setSolutionVisuals] = useState([])
  const [mcqOptions, setMcqOptions] = useState(defaultMcqOptions)
  const [correctOption, setCorrectOption] = useState("")
  const [shuffleOptions, setShuffleOptions] = useState(false)
  const [explanation, setExplanation] = useState("")
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [validationMessage, setValidationMessage] = useState("")
  const preMcqMarksRef = useRef("1")
  const lastDraftPayloadRef = useRef("")

  const showTagging = taggingMode !== "hidden"
  const isMcq = questionType === "mcq"
  const questionTypeLocked = Boolean(initialData?.id)

  const resolvedSubject = useMemo(() => {
    if (lockedSubject) return lockedSubject
    return subjects.find((s) => String(s.id) === String(subjectId))
  }, [lockedSubject, subjects, subjectId])

  const isMathSubject = useMemo(
    () => subjectIsMathematics(resolvedSubject),
    [resolvedSubject]
  )

  const tagsUrl = subjectId
    ? `/api/questions/tags/?subject_id=${subjectId}`
    : "/api/questions/tags/"
  const { data: tags = [] } = useSWR(tagsUrl, fetcher)
  const { data: microSkills = [] } = useSWR(
    taggingMode === "full" && subjectId ? `/api/questions/micro-skills/?subject_id=${subjectId}` : null,
    fetcher
  )
  const selectedTags = tags.filter((tag) => tagIds.includes(tag.id))
  const sourcePlaceholder = `e.g. HSC ${subject || lockedSubject?.name || "Chemistry"} 2025`

  const effectiveMarks = isMcq
    ? 1
    : parts.length
    ? Number(marks) || parts.reduce((total, part) => total + (Number(part.marks) || 0), 0)
    : Number(marks) || 1
  const partMarksTotal = parts.reduce((total, part) => total + (Number(part.marks) || 0), 0)

  useEffect(() => {
    if (!initialData) return
    // A (re)loaded question must be reported again even if nothing changed, because the parent
    // clears its draft whenever it reloads (otherwise e.g. Publish stays disabled until an edit).
    lastDraftPayloadRef.current = ""

    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSubject(initialData.subject || "")
    setSubjectId(initialData.subject_id ? String(initialData.subject_id) : "")
    setMarks(String(initialData.marks || "1"))
    setQuestionType(initialData.question_type === "mcq" ? "mcq" : "saq")
    setLevel(initialData.level || "exam_practice")
    setQuestionText(initialData.question_text || "")
    setSampleSolution(initialData.sample_solution || "")
    const initialAnswerModes = normalizeAnswerModes(
      initialData.answer_modes || [],
      initialData.answer_type || "proof",
      subjectIsMathematics({ name: initialData.subject || "" })
    )
    setAnswerModes(initialAnswerModes)
    setAnswerType(legacyAnswerTypeFromModes(initialAnswerModes))
    setAnswerValue(initialData.answer_value || "")
    const incomingTikzVisuals = initialData.stem_tikz_visuals?.length
      ? initialData.stem_tikz_visuals
      : initialData.tikz_visuals?.length
        ? initialData.tikz_visuals
        : initialData.tikz_code
          ? [{
              id: "legacy-tikz",
              name: "Visual 1",
              code: initialData.tikz_code || "",
              svg: initialData.diagram_svg || "",
            }]
          : []
    setTikzCode("")
    setDiagramSvg("")
    setTikzVisuals(incomingTikzVisuals)
    setImportSource(initialData.import_source || "")
    setParts(
      (initialData.question_type === "mcq" ? [] : initialData.parts || []).map((part, index) => ({
        id: part.id || createId(),
        label: part.label || String.fromCharCode(97 + index),
        lead_text: part.lead_text || "",
        text: part.text || "",
        marks: Number(part.marks || 1),
        sample_solution: part.sample_solution || "",
        answer_modes: normalizeAnswerModes(
          part.answer_modes || [],
          part.answer_type || "proof",
          subjectIsMathematics({ name: initialData.subject || "" })
        ),
        answer_type: legacyAnswerTypeFromModes(normalizeAnswerModes(
          part.answer_modes || [],
          part.answer_type || "proof",
          subjectIsMathematics({ name: initialData.subject || "" })
        )),
        answer_value: part.answer_value || "",
        use_tag_marking: part.use_tag_marking !== false,
        tag_ids: part.tag_ids || [],
        solutions: normalizeSolutionsForState(part.solutions || [], part.tag_requirements || [], part.sample_solution || ""),
        attachments: part.attachments || [],
        tikz_visuals: part.tikz_visuals || [],
        solution_visuals: part.solution_visuals || [],
        marking_criteria: syncCriteria(part.marks || 1, part.marking_criteria || []),
        hints: [],
      }))
    )
    setAttachments(initialData.attachments || [])
    setSolutions(normalizeSolutionsForState(initialData.solutions || [], initialData.tag_requirements || [], initialData.sample_solution || ""))
    setTagIds(initialData.tag_ids || [])
    setMicroSkillIds(initialData.micro_skill_ids || [])
    setVoiceEnabled(Boolean(initialData.voice_enabled))
    setVoiceGuidance(initialData.voice_guidance || "")
    setAiTagging(initialData.ai_tagging || null)
    setSuggestionsApplied(false)
    setUseTagMarking(initialData.use_tag_marking !== false)
    setRootMarkingCriteria(syncCriteria(initialData.marks || 1, initialData.marking_criteria || []))
    setSolutionVisuals(initialData.solution_visuals || [])
    setMcqOptions(
      initialData.mcq_options?.length
        ? normalizeOptionLetters(initialData.mcq_options)
        : defaultMcqOptions()
    )
    setCorrectOption(initialData.correct_option || "")
    setShuffleOptions(Boolean(initialData.shuffle_options))
    setExplanation(initialData.explanation || "")
  }, [initialData])

  useEffect(() => {
    if (!lockedSubject) return

    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSubject(lockedSubject.name || "")
    setSubjectId(lockedSubject.id ? String(lockedSubject.id) : "")
  }, [lockedSubject])

  useEffect(() => {
    if (initialData) return
    const defaults = defaultAnswerModes(isMathSubject)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setAnswerModes(defaults)
    setAnswerType(legacyAnswerTypeFromModes(defaults))
    setAnswerValue((value) => hasProceduralMode(defaults) ? value : "")
  }, [initialData, isMathSubject])

  function hasAnyTags() {
    return Boolean(tagIds.length || microSkillIds.length || parts.some((part) => (part.tag_ids || []).length))
  }

  function applySuggestions(job) {
    if (!job?.suggestions?.paths && !job?.suggestions?.micro_skills) return
    const labels = parts.map((part, index) => part.label || String.fromCharCode(97 + index))
    const selection = selectionFromSuggestions(job, tags, isMcq ? [] : labels)
    setTagIds(selection.questionIds)
    setParts((current) => current.map((part, index) => ({
      ...part,
      tag_ids: selection.partIds[index] || [],
      tag_requirements: (selection.partIds[index] || []).map((id) => ({ tag_id: id })),
    })))
    setMicroSkillIds(selection.microSkillIds)
    setSuggestionsApplied(true)
  }

  // Moderation: a question with AI suggestions and no tags yet opens with the suggestions
  // pre-filled (once per question, after the taxonomy has loaded). They are only saved —
  // and only become approved tags — when the coordinator saves.
  const prefilledForRef = useRef(null)
  useEffect(() => {
    if (taggingMode !== "full" || !initialData?.id || !tags.length) return
    if (prefilledForRef.current === initialData.id) return
    prefilledForRef.current = initialData.id
    const job = initialData.ai_tagging
    const untagged = !(initialData.tag_ids || []).length
      && !(initialData.micro_skill_ids || []).length
      && !(initialData.parts || []).some((part) => (part.tag_ids || []).length)
    if (untagged && !job?.reviewed_at && (job?.status === "ready" || job?.status === "needs_review")) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      applySuggestions(job)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taggingMode, initialData, tags])

  function updateQuestionType(value) {
    if (value === questionType) return
    if (value === "mcq") {
      preMcqMarksRef.current = marks || "1"
      setMarks("1")
    } else if (questionType === "mcq") {
      const restored = preMcqMarksRef.current || "1"
      setMarks(restored)
      setRootMarkingCriteria((prev) => syncCriteria(restored, prev))
    }
    setQuestionType(value)
    if (validationMessage) setValidationMessage("")
  }

  function updatePart(index, change) {
    setParts((current) => current.map((part, position) => (position === index ? { ...part, ...change(part) } : part)))
    if (validationMessage) setValidationMessage("")
  }

  function payload() {
    const includeSolutionPathways = taggingMode === "full" && !isMcq
    const preferredRootSolution = normalizeSolutionsForState(solutions).find((solution) => solution.is_preferred) || normalizeSolutionsForState(solutions)[0]
    return {
      subject,
      subject_id: subjectId ? Number(subjectId) : null,
      marks: effectiveMarks,
      question_type: questionType,
      level,
      question_text: questionText,
      latex: "",
      graph: "",
      tikz_code: tikzCode,
      diagram_svg: diagramSvg,
      tikz_visuals: tikzVisuals,
      stem_tikz_visuals: tikzVisuals,
      hints: [],
      parts: isMcq ? [] : parts.map((part) => ({
        label: part.label,
        lead_text: part.lead_text || "",
        text: part.text,
        marks: Number(part.marks) || 1,
        sample_solution: includeSolutionPathways
          ? (normalizeSolutionsForState(part.solutions || []).find((solution) => solution.is_preferred) || normalizeSolutionsForState(part.solutions || [])[0])?.sample_solution || ""
          : part.sample_solution || "",
        answer_modes: normalizeAnswerModes(part.answer_modes || [], part.answer_type || "proof", isMathSubject),
        answer_type: legacyAnswerTypeFromModes(normalizeAnswerModes(part.answer_modes || [], part.answer_type || "proof", isMathSubject)),
        answer_value: hasProceduralMode(normalizeAnswerModes(part.answer_modes || [], part.answer_type || "proof", isMathSubject)) ? part.answer_value || "" : "",
        use_tag_marking: part.use_tag_marking !== false,
        tag_ids: part.tag_ids || [],
        tag_requirements: (part.tag_ids || []).map((id) => ({ tag_id: id })),
        solutions: includeSolutionPathways ? solutionsPayload(part.solutions || []) : [],
        attachments: part.attachments || [],
        tikz_visuals: part.tikz_visuals || [],
        solution_visuals: part.solution_visuals || [],
        marking_criteria: criteriaPayload(part.marking_criteria),
        hints: [],
      })),
      attachments,
      marking_criteria: isMcq || parts.length ? [] : criteriaPayload(rootMarkingCriteria),
      solution_visuals: !isMcq && parts.length ? [] : solutionVisuals,
      sample_solution: isMcq || parts.length ? "" : includeSolutionPathways ? preferredRootSolution?.sample_solution || "" : sampleSolution,
      answer_modes: isMcq || parts.length ? [] : normalizeAnswerModes(answerModes, answerType, isMathSubject),
      answer_type: isMcq || parts.length ? "proof" : legacyAnswerTypeFromModes(normalizeAnswerModes(answerModes, answerType, isMathSubject)),
      answer_value: !isMcq && !parts.length && hasProceduralMode(normalizeAnswerModes(answerModes, answerType, isMathSubject)) ? answerValue : "",
      marking_enabled: !isMcq,
      use_tag_marking: useTagMarking,
      mcq_options: isMcq ? normalizeOptionLetters(mcqOptions) : [],
      correct_option: isMcq ? correctOption : "",
      shuffle_options: isMcq ? shuffleOptions : false,
      explanation: isMcq ? explanation : "",
      tag_ids: tagIds,
      micro_skill_ids: microSkillIds,
      voice_enabled: voiceEnabled,
      voice_guidance: voiceGuidance,
      tag_requirements: isMcq || parts.length ? [] : (tagIds || []).map((id) => ({ tag_id: id })),
      solutions: includeSolutionPathways && parts.length === 0 ? solutionsPayload(solutions) : [],
      import_source: importSource,
    }
  }

  function handleSubmit(e) {
    e.preventDefault()
    const message = validateQuestionDraft()
    setValidationMessage(message)
    if (message) return
    onSubmit(payload())
  }

  function validateQuestionDraft() {
    if (!subjectId && !subject.trim()) return "Subject is required."
    if (!isMcq && (!Number(marks) || Number(marks) < 1)) return "Marks are required."
    if (!importSource.trim()) return "Source is required."
    if (!questionText.trim() && (isMcq || !parts.length)) return "Question text is required."
    if (showTagging && !selectedTaxonomyCoversLayers(tagIds, tags, [1, 2])) {
      return "Select at least one Layer 1 topic and Layer 2 subtopic."
    }
    if (hasEmptySvgVisual(tikzVisuals)) {
      return "Generate every SVG visual from its image, or remove it."
    }
    if (hasTikzVisualMissingAltDescription(tikzVisuals)) {
      return "Add an alt description for every visual."
    }

    if (isMcq) {
      const filledOptions = normalizeOptionLetters(mcqOptions).filter(optionHasContent)
      if (filledOptions.length < 2) return "Add at least two multiple choice options."
      if (!correctOption || !filledOptions.some((option) => option.letter === correctOption)) {
        return "Select the correct multiple choice answer."
      }
      const optionWithEmptySvg = normalizeOptionLetters(mcqOptions).find((option) => hasEmptySvgVisual(option.tikz_visuals))
      if (optionWithEmptySvg) return `Generate the SVG visual in option ${optionWithEmptySvg.letter} from its image, or remove it.`
      const optionWithoutAlt = normalizeOptionLetters(mcqOptions).find((option) => hasTikzVisualMissingAltDescription(option.tikz_visuals))
      if (optionWithoutAlt) return `Add an alt description for the diagram in option ${optionWithoutAlt.letter}.`
      return answerVisualProblem({ solution_visuals: solutionVisuals }, "") || missingAnswers()
    }

    if (parts.length) {
      const partMissingDiagramDescription = parts.find((part) =>
        hasTikzVisualMissingAltDescription(part.tikz_visuals || [])
      )
      if (partMissingDiagramDescription) {
        return `Add an alt description for every visual in part (${partMissingDiagramDescription.label || "?"}).`
      }
      const partWithEmptySvg = parts.find((part) => hasEmptySvgVisual(part.tikz_visuals || []))
      if (partWithEmptySvg) {
        return `Generate every SVG visual in part (${partWithEmptySvg.label || "?"}) from its image, or remove it.`
      }
    }

    if (parts.length) {
      const missingPart = parts.find((part) => !String(part.text || "").trim())
      if (missingPart) return `Question text is required for part (${missingPart.label || "?"}).`
    }

    const answered = parts.length
      ? parts.map((part) => answerVisualProblem(part, ` of part (${part.label || "?"})`)).find(Boolean)
      : answerVisualProblem({ solution_visuals: solutionVisuals, marking_criteria: rootMarkingCriteria }, "")
    return answered || missingAnswers()
  }

  /** New and complete questions need their answers. An older one without them can still be corrected. */
  function missingAnswers() {
    return initialData?.id && initialData.incomplete?.length ? "" : answersMissing(payload())
  }

  useEffect(() => {
    if (!onDraftChange) return
    const nextPayload = payload()
    const nextPayloadKey = JSON.stringify(nextPayload)
    if (lastDraftPayloadRef.current === nextPayloadKey) return
    lastDraftPayloadRef.current = nextPayloadKey
    onDraftChange(nextPayload)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialData, subject, subjectId, marks, questionType, level, questionText, sampleSolution, answerType, answerModes, answerValue, tikzCode, diagramSvg, tikzVisuals, importSource, parts, attachments, tagIds, microSkillIds, voiceEnabled, voiceGuidance, solutions, tags, rootMarkingCriteria, solutionVisuals, useTagMarking, mcqOptions, correctOption, shuffleOptions, explanation])

  return (
    <div className={cn("grid gap-8", !hidePreview && "lg:grid-cols-2")}>
      <div className="flex min-w-0 flex-col gap-6">
        <Card
          className={cn(
            "w-full rounded-3xl border-[#3b2a22]/55 bg-[#1b1713] text-[#e5e2e1] shadow-[0_0_0_1px_rgba(255,255,255,0.03),0_24px_64px_rgba(0,0,0,0.35)] transition-colors",
            errors?.question_text && "border-destructive shadow-destructive/20"
          )}
        >
          <CardHeader className="border-b border-[#3b2a22]/55 pb-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <CardTitle className="min-w-0 flex-1 font-serif text-[26px] font-medium tracking-[-0.01em] text-[#f0ebe4]">
                {submitLabel === "Save Changes" ? "Edit Question" : "Create Question"}
              </CardTitle>

              <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                {submitLabel === "Save Changes" && initialData?.moderation_status ? (
                  <ModerationStatusBadge status={initialData.moderation_status} />
                ) : null}
                {questionTypeLocked ? <QuestionTypeBadge questionType={questionType} /> : null}

                {onDelete && (
                <div className="flex items-center gap-2">
                  {!confirmDelete ? (
                    <Button
                      className="rounded-full"
                      type="button"
                      variant="destructive"
                      onClick={() => setConfirmDelete(true)}
                    >
                      Delete Question
                    </Button>
                  ) : (
                    <>
                      <Button
                        className="rounded-full"
                        type="button"
                        variant="outline"
                        onClick={() => setConfirmDelete(false)}
                      >
                        Cancel
                      </Button>
                      <Button
                        className="rounded-full"
                        disabled={deleting}
                        type="button"
                        variant="destructive"
                        onClick={onDelete}
                      >
                        {deleting ? "Deleting..." : "Confirm Delete"}
                      </Button>
                    </>
                  )}
                </div>
                )}
              </div>
            </div>
          </CardHeader>

          <CardContent className="relative flex flex-col gap-6">
            <form className="flex flex-col gap-6" onSubmit={handleSubmit}>
              <FieldGroup className="flex flex-col gap-6">
                {!questionTypeLocked && (
                  <QuestionTypeSwitch
                    value={questionType}
                    onChange={(value) => {
                      updateQuestionType(value)
                      setValidationMessage("")
                    }}
                  />
                )}

                <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_112px]">
                  <Field>
                    <FieldLabel className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#7a6d63]">Subject</FieldLabel>
                    {lockedSubject ? (
                      <Input
                        className="rounded-full border-[#3b2a22]/55 bg-white/[0.035] text-[#a28c83]"
                        disabled
                        value={lockedSubject.name}
                      />
                    ) : subjects.length > 0 ? (
                      <select
                        className="h-10 w-full rounded-full border border-[#3b2a22]/55 bg-white/[0.035] py-2 pl-4 pr-10 text-[#e5e2e1] outline-none focus:border-[#ffb595]/40"
                        value={subjectId}
                        onChange={(e) => {
                          const value = e.target.value
                          setSubjectId(value)
                          const found = subjects.find((s) => String(s.id) === value)
                          setSubject(found?.name || "")
                          if (validationMessage) setValidationMessage("")
                        }}
                      >
                        <option value="">Select subject</option>
                        {subjects.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <Input
                        className="rounded-full border-[#3b2a22]/55 bg-white/[0.035] text-[#a28c83]"
                        value={subject}
                        onChange={(e) => {
                          setSubject(e.target.value)
                          if (validationMessage) setValidationMessage("")
                        }}
                      />
                    )}
                  </Field>

                  <Field>
                    <FieldLabel className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#7a6d63]">
                      {!isMcq && parts.length ? "Total Marks" : "Marks"}
                    </FieldLabel>
                    <Input
                      className={cn(
                        "h-10 rounded-full border-[#3b2a22]/55 bg-white/[0.035] px-2 text-center text-sm text-[#e5e2e1] [appearance:textfield] focus-visible:ring-[#ffb595]/40 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none",
                        isMcq && "pointer-events-none cursor-not-allowed opacity-50"
                      )}
                      disabled={isMcq}
                      min="1"
                      type="number"
                      value={isMcq ? "1" : marks}
                      onChange={(e) => {
                        const v = e.target.value
                        setMarks(v)
                        if (!isMcq && !parts.length) {
                          setRootMarkingCriteria((prev) =>
                            Number(v) >= 1 ? syncCriteria(v, prev) : prev
                          )
                        }
                        if (validationMessage) setValidationMessage("")
                      }}
                    />
                    {!isMcq && parts.length > 0 && partMarksTotal !== Number(marks) && (
                      <p className="mt-2 text-xs text-amber-200">
                        Parts currently add to {partMarksTotal} marks.
                      </p>
                    )}
                  </Field>
                </div>

                <Field>
                  <FieldLabel className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#7a6d63]">Source</FieldLabel>
                  <Input
                    className="rounded-full border-[#3b2a22]/55 bg-white/[0.035] text-[#e5e2e1] focus-visible:ring-[#ffb595]/40"
                    placeholder={sourcePlaceholder}
                    value={importSource}
                    onChange={(event) => {
                      setImportSource(event.target.value)
                      if (validationMessage) setValidationMessage("")
                    }}
                  />
                </Field>

                <Field>
                  <FieldLabel className="text-[11px] font-semibold uppercase tracking-[0.22em] text-[#6d5d50]">
                    Level
                  </FieldLabel>
                  <LevelSegmentedControl
                    value={level}
                    onChange={(value) => {
                      setLevel(value)
                      if (validationMessage) setValidationMessage("")
                    }}
                  />
                </Field>

                <Field>
                  <FieldLabel className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#7a6d63]">
                    {!isMcq && parts.length ? "Question Stem / Background" : "Question"}
                  </FieldLabel>
                  <RichTextArea
                    className={cn(
                      "min-h-[200px] px-4 py-3 text-[15px] leading-relaxed text-[#e0d8d0]",
                      errors?.question_text && "border-destructive focus-visible:ring-destructive"
                    )}
                    value={questionText}
                    onValueChange={(value) => {
                      setQuestionText(value)
                      if (validationMessage) setValidationMessage("")
                    }}
                    onAfterChange={() => {
                      if (errors?.question_text && onClearErrors) onClearErrors()
                    }}
                  />
                  {errors?.question_text?.[0]?.message && (
                    <p className="mt-2 text-sm text-destructive">
                      {errors.question_text[0].message}
                    </p>
                  )}
                </Field>

                <DropdownSection
                  title="Visuals (TikZ & SVG)"
                  summary={`${tikzVisuals.filter(visualHasContent).length} added`}
                >
                  <TikzVisualsEditor
                    visuals={tikzVisuals}
                    onChange={setTikzVisuals}
                    subjectId={subjectId ? Number(subjectId) : null}
                    questionId={initialData?.id || null}
                  />
                </DropdownSection>

                {isMcq && (
                  <div className="grid gap-4">
                    <DropdownSection
                      title="Multiple Choice Options"
                      summary={`${normalizeOptionLetters(mcqOptions).filter(optionHasContent).length} added`}
                      defaultOpen
                    >
                      <McqOptionsEditor
                        options={mcqOptions}
                        correctOption={correctOption}
                        onOptionsChange={(value) => {
                          setMcqOptions(value)
                          if (validationMessage) setValidationMessage("")
                        }}
                        onCorrectOptionChange={(value) => {
                          setCorrectOption(value)
                          if (validationMessage) setValidationMessage("")
                        }}
                        shuffleOptions={shuffleOptions}
                        onShuffleOptionsChange={setShuffleOptions}
                        subjectId={subjectId ? Number(subjectId) : null}
                        questionId={initialData?.id || null}
                      />
                    </DropdownSection>
                    <DropdownSection
                      title="Explanation"
                      summary={isBlankSolution(explanation) ? "required" : "ready"}
                    >
                      <SampleSolutionEditor
                        value={explanation}
                        onChange={(value) => {
                          setExplanation(value)
                          if (validationMessage) setValidationMessage("")
                        }}
                        showAnswerMetadata={false}
                        visuals={solutionVisuals}
                      />
                    </DropdownSection>
                    <DropdownSection
                      title="Explanation Diagrams"
                      summary={`${solutionVisuals.filter(visualHasContent).length} added`}
                    >
                      <SolutionDiagrams
                        questionId={initialData?.id || null}
                        subjectId={subjectId ? Number(subjectId) : null}
                        text={explanation}
                        visuals={solutionVisuals}
                        onChange={setSolutionVisuals}
                        onTextChange={setExplanation}
                      />
                    </DropdownSection>
                  </div>
                )}

                {!isMcq && (
                <div className="grid gap-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <SectionTitle>Parts</SectionTitle>
                   <Button
  className="h-8 rounded-[6px] border border-[#3b2a22]/55 bg-transparent px-3 text-[13px] text-[#9a8880] hover:bg-transparent hover:border-[#5a3d2e]/70 hover:text-[#dba476]"
  type="button"
  variant="outline"
  onClick={() => setParts([...parts, emptyPart(parts.length, defaultAnswerModes(isMathSubject))])}
>
  <Plus className="size-4" />
  Add Part
</Button>
                  </div>

                  {parts.map((part, index) => (
                    <details
                      className="group overflow-hidden rounded-[8px] border border-[#3b2a22]/55 bg-[#181410]"
                      key={part.id}
                    >
                      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 transition-colors hover:bg-[#181410] [&::-webkit-details-marker]:hidden">
                        <div className="flex min-w-0 flex-1 items-center gap-2 sm:gap-3">
                          <Input
                            className="h-8 w-14 shrink-0 rounded-[4px] border-[#3b2a22]/55 bg-white/[0.035] px-1 text-center text-sm text-[#e5e2e1]"
                            value={part.label}
                            onClick={(event) => event.stopPropagation()}
                            onChange={(event) => {
                              const next = [...parts]
                              next[index] = { ...part, label: event.target.value }
                              setParts(next)
                            }}
                          />
                          <span className="min-w-0 truncate text-sm font-semibold text-[#e5e2e1]">
                            {part.text || `Part ${index + 1}`}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5 pr-1 sm:gap-2">
                          <Input
                            className="h-8 w-11 rounded-full border-[#3b2a22]/55 bg-white/[0.035] px-1 text-center text-sm text-[#e5e2e1] [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                            min="1"
                            type="number"
                            value={part.marks}
                            onClick={(event) => event.stopPropagation()}
                            onBlur={() => {
                              if (part.marks === "" || Number(part.marks) < 1) {
                                setParts((prev) => {
                                  const next = [...prev]
                                  const current = next[index]
                                  if (!current) return prev
                                  next[index] = {
                                    ...current,
                                    marks: 1,
                                    marking_criteria: syncCriteria(1, current.marking_criteria),
                                  }
                                  return next
                                })
                              }
                            }}
                            onChange={(event) => {
                              const rawValue = event.target.value
                              setParts((prev) => {
                                const next = [...prev]
                                const current = next[index]
                                if (!current) return prev
                                const nextMarks = rawValue === "" ? "" : Math.max(1, Number(rawValue) || 1)
                                next[index] = {
                                  ...current,
                                  marks: nextMarks,
                                  marking_criteria:
                                    nextMarks === ""
                                      ? current.marking_criteria || []
                                      : syncCriteria(nextMarks, current.marking_criteria),
                                }
                                return next
                              })
                            }}
                          />
                          <span className="hidden text-xs text-[#a28c83] sm:inline">marks</span>
                          <Button
                            className="rounded-full"
                            size="sm"
                            type="button"
                            variant="destructive"
                            onClick={(event) => {
                              event.stopPropagation()
                              setParts(parts.filter((_, i) => i !== index))
                            }}
                          >
                            <Trash2 className="size-4" />
                          </Button>
                          <ChevronDown className="size-4 shrink-0 text-[#a28c83] transition-transform group-open:rotate-180" />
                        </div>
                      </summary>

                      <div className="grid gap-4 border-t border-[#3b2a22]/55 p-4">
                        {Boolean(part.lead_text || part.label?.endsWith("(i)")) && (
                          <Field>
                            <FieldLabel className="mb-2 text-[11px] font-semibold uppercase tracking-[0.16em] text-[#7a6d63]">
                              Text Above This Part
                            </FieldLabel>
                            <RichTextArea
                              className="min-h-[80px] px-4 py-3 text-[15px] leading-relaxed text-[#e0d8d0]"
                              value={part.lead_text || ""}
                              onValueChange={(value) => {
                                const next = [...parts]
                                next[index] = { ...part, lead_text: value }
                                setParts(next)
                              }}
                            />
                          </Field>
                        )}
                        <Field>
                          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                            <FieldLabel className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#7a6d63]">Question Text</FieldLabel>
                          </div>
                          <RichTextArea
                            className="min-h-[110px] px-4 py-3 text-[15px] leading-relaxed text-[#e0d8d0]"
                            value={part.text}
                            onValueChange={(value) => {
                              const next = [...parts]
                              next[index] = { ...part, text: value }
                              setParts(next)
                              if (validationMessage) setValidationMessage("")
                            }}
                          />
                        </Field>

                        <DropdownSection
                          title="Visuals (TikZ & SVG)"
                          summary={`${part.tikz_visuals?.filter(visualHasContent)?.length || 0} added`}
                        >
                          <TikzVisualsEditor
                            subjectId={subjectId ? Number(subjectId) : null}
                            questionId={initialData?.id || null}
                            visuals={part.tikz_visuals || []}
                            onChange={(value) => {
                              const next = [...parts]
                              next[index] = { ...part, tikz_visuals: value }
                              setParts(next)
                            }}
                          />
                        </DropdownSection>

                        <DropdownSection
                          title="Sample Solution"
                          summary={`${normalizeSolutionsForState(part.solutions || []).filter((solution) => String(solution.sample_solution || "").trim()).length}/${normalizeSolutionsForState(part.solutions || []).length} ready`}
                          defaultOpen={!normalizeSolutionsForState(part.solutions || []).some((solution) => String(solution.sample_solution || "").trim())}
                        >
                          {taggingMode === "full" ? (
                            <div className="grid gap-3">
                              <SolutionSamplePathwaysEditor
                                solutions={part.solutions || []}
                                visuals={part.solution_visuals}
                                onChange={(value) => {
                                  const next = [...parts]
                                  next[index] = { ...part, solutions: value }
                                  setParts(next)
                                  if (validationMessage) setValidationMessage("")
                                }}
                              />
                              <AnswerMetadataFields
                                answerModes={normalizeAnswerModes(part.answer_modes || [], part.answer_type || "proof", isMathSubject)}
                                answerType={part.answer_type || "proof"}
                                answerValue={part.answer_value || ""}
                                isMathSubject={isMathSubject}
                                onAnswerModesChange={(value) => {
                                  const modes = normalizeAnswerModes(value, legacyAnswerTypeFromModes(value), isMathSubject)
                                  const next = [...parts]
                                  next[index] = {
                                    ...part,
                                    answer_modes: modes,
                                    answer_type: legacyAnswerTypeFromModes(modes),
                                    answer_value: hasProceduralMode(modes) ? part.answer_value || "" : "",
                                  }
                                  setParts(next)
                                }}
                                onAnswerValueChange={(value) => {
                                  const next = [...parts]
                                  next[index] = { ...part, answer_value: value }
                                  setParts(next)
                                }}
                              />
                            </div>
                          ) : (
                            <SampleSolutionEditor
                              compact
                              value={part.sample_solution || ""}
                              visuals={part.solution_visuals}
                              onChange={(value) => {
                                const next = [...parts]
                                next[index] = { ...part, sample_solution: value }
                                setParts(next)
                                if (validationMessage) setValidationMessage("")
                              }}
                              answerType={part.answer_type || "proof"}
                              answerModes={normalizeAnswerModes(part.answer_modes || [], part.answer_type || "proof", isMathSubject)}
                              answerValue={part.answer_value || ""}
                              isMathSubject={isMathSubject}
                              onAnswerModesChange={(value) => {
                                const modes = normalizeAnswerModes(value, legacyAnswerTypeFromModes(value), isMathSubject)
                                const next = [...parts]
                                next[index] = {
                                  ...part,
                                  answer_modes: modes,
                                  answer_type: legacyAnswerTypeFromModes(modes),
                                  answer_value: hasProceduralMode(modes) ? part.answer_value || "" : "",
                                }
                                setParts(next)
                              }}
                              onAnswerValueChange={(value) => {
                                const next = [...parts]
                                next[index] = { ...part, answer_value: value }
                                setParts(next)
                              }}
                            />
                          )}
                        </DropdownSection>

                        <DropdownSection
                          title="Solution Diagrams"
                          summary={`${(part.solution_visuals || []).filter(visualHasContent).length} added`}
                        >
                          <SolutionDiagrams
                            questionId={initialData?.id || null}
                            subjectId={subjectId ? Number(subjectId) : null}
                            text={taggingMode === "full" ? preferredSolutionText(part) : part.sample_solution}
                            visuals={part.solution_visuals || []}
                            onChange={(value) => updatePart(index, () => ({ solution_visuals: value }))}
                            onTextChange={(change) => updatePart(index, (current) => (
                              taggingMode === "full"
                                ? { solutions: editPreferredSolution(current.solutions, change) }
                                : { sample_solution: change(current.sample_solution) }
                            ))}
                          />
                        </DropdownSection>

                        <DropdownSection
                          title="Marking Criteria"
                          summary={criteriaSummary(part.marks, part.marking_criteria)}
                          defaultOpen={Boolean(criteriaStatus(part.marks, part.marking_criteria).problem)}
                        >
                          <MarkingCriteriaEditor
                            marks={part.marks}
                            questionId={initialData?.id || null}
                            rows={part.marking_criteria || []}
                            subjectId={subjectId ? Number(subjectId) : null}
                            onChange={(rows) => updatePart(index, () => ({ marking_criteria: rows }))}
                          />
                        </DropdownSection>

                        {showTagging && taggingMode === "full" && (
                          <label className="flex items-center gap-3 rounded-[6px] border border-[#3b2a22]/55 bg-[#15110f] p-3 text-sm text-[#9b8f84]">
                            <input
                              type="checkbox"
                              checked={part.use_tag_marking !== false}
                              onChange={(event) => {
                                const next = [...parts]
                                next[index] = { ...part, use_tag_marking: event.target.checked }
                                setParts(next)
                              }}
                              className="size-4 accent-[#c8864a]"
                            />
                            <span>
                              Use direct marking
                              <span className="ml-2 text-xs text-[#6f6861]">
                                (uncheck for criteria marking)
                              </span>
                            </span>
                          </label>
                        )}

                        {showTagging && (
                          <p className="text-xs text-[#8c8178]">
                            Concepts for this part: {selectedLayer3TagCount(part.tag_ids || [], tags)} selected — assign them in Tags below.
                          </p>
                        )}

                      </div>
                    </details>
                  ))}
                </div>
                )}

                {!isMcq && parts.length === 0 && (
                  <div className="grid gap-4">
                    <DropdownSection
                      title="Sample Solution"
                      summary={taggingMode === "full"
                        ? `${normalizeSolutionsForState(solutions).filter((solution) => String(solution.sample_solution || "").trim()).length}/${normalizeSolutionsForState(solutions).length} ready`
                        : sampleSolution.trim() ? "ready" : "required"}
                      defaultOpen={taggingMode === "full"
                        ? !normalizeSolutionsForState(solutions).some((solution) => String(solution.sample_solution || "").trim())
                        : !sampleSolution.trim()}
                    >
                      {taggingMode === "full" ? (
                        <div className="grid gap-3">
                          <SolutionSamplePathwaysEditor
                            solutions={solutions}
                            visuals={solutionVisuals}
                            onChange={(value) => {
                              setSolutions(value)
                              if (validationMessage) setValidationMessage("")
                            }}
                          />
                          <AnswerMetadataFields
                            answerModes={answerModes}
                            answerType={answerType}
                            answerValue={answerValue}
                            isMathSubject={isMathSubject}
                            onAnswerModesChange={(value) => {
                              const modes = normalizeAnswerModes(value, legacyAnswerTypeFromModes(value), isMathSubject)
                              setAnswerModes(modes)
                              setAnswerType(legacyAnswerTypeFromModes(modes))
                              if (!hasProceduralMode(modes)) setAnswerValue("")
                            }}
                            onAnswerValueChange={setAnswerValue}
                          />
                        </div>
                      ) : (
                        <SampleSolutionEditor
                          value={sampleSolution}
                          visuals={solutionVisuals}
                          onChange={(value) => {
                            setSampleSolution(value)
                            if (validationMessage) setValidationMessage("")
                          }}
                          answerType={answerType}
                          answerModes={answerModes}
                          answerValue={answerValue}
                          isMathSubject={isMathSubject}
                          onAnswerModesChange={(value) => {
                            const modes = normalizeAnswerModes(value, legacyAnswerTypeFromModes(value), isMathSubject)
                            setAnswerModes(modes)
                            setAnswerType(legacyAnswerTypeFromModes(modes))
                            if (!hasProceduralMode(modes)) setAnswerValue("")
                          }}
                          onAnswerValueChange={setAnswerValue}
                        />
                      )}
                    </DropdownSection>
                    <DropdownSection
                      title="Solution Diagrams"
                      summary={`${solutionVisuals.filter(visualHasContent).length} added`}
                    >
                      <SolutionDiagrams
                        questionId={initialData?.id || null}
                        subjectId={subjectId ? Number(subjectId) : null}
                        text={taggingMode === "full" ? preferredSolutionText({ solutions }) : sampleSolution}
                        visuals={solutionVisuals}
                        onChange={setSolutionVisuals}
                        onTextChange={(change) => (
                          taggingMode === "full" ? setSolutions((current) => editPreferredSolution(current, change)) : setSampleSolution(change)
                        )}
                      />
                    </DropdownSection>
                    <DropdownSection
                      title="Marking Criteria"
                      summary={criteriaSummary(marks, rootMarkingCriteria)}
                      defaultOpen
                    >
                      <MarkingCriteriaEditor
                        marks={marks}
                        questionId={initialData?.id || null}
                        rows={rootMarkingCriteria}
                        subjectId={subjectId ? Number(subjectId) : null}
                        onChange={(rows) => {
                          setRootMarkingCriteria(rows)
                          if (validationMessage) setValidationMessage("")
                        }}
                      />
                    </DropdownSection>
                  </div>
                )}

                <VoiceModeFields
                  enabled={voiceEnabled}
                  guidance={voiceGuidance}
                  onEnabledChange={setVoiceEnabled}
                  onGuidanceChange={setVoiceGuidance}
                />

                {showTagging && (
                <Field>
                  <FieldLabel className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#7a6d63]">Tags</FieldLabel>
                  {initialData?.id && (
                    <div className="mb-3">
                      <AiTaggingStatus
                        questionId={initialData.id}
                        aiTagging={aiTagging}
                        applied={suggestionsApplied}
                        onUpdated={(next) => {
                          setAiTagging(next)
                          if (!hasAnyTags()) applySuggestions(next)
                        }}
                        onApply={() => applySuggestions(aiTagging)}
                      />
                      {suggestionsApplied && (
                        <p className="mt-2 text-xs text-sky-200/80">
                          AI suggestions are pre-filled below. Review them, then save — nothing is approved until you do.
                        </p>
                      )}
                    </div>
                  )}
                  <TaggingWorkspace
                    tags={tags}
                    questionTagIds={tagIds}
                    onQuestionTagIdsChange={(value) => {
                      setTagIds(value)
                      if (validationMessage) setValidationMessage("")
                    }}
                    parts={isMcq ? [] : parts}
                    onPartTagIdsChange={(partIndex, value) => {
                      setParts((current) => current.map((item, itemIndex) => (
                        itemIndex === partIndex
                          ? { ...item, tag_ids: value, tag_requirements: value.map((id) => ({ tag_id: id })) }
                          : item
                      )))
                    }}
                    microSkills={microSkills}
                    microSkillIds={microSkillIds}
                    onMicroSkillIdsChange={setMicroSkillIds}
                    aiTagging={aiTagging}
                  />
                </Field>
                )}

                {showTagging && taggingMode === "full" && !isMcq && parts.length === 0 && (
                  <label className="mt-4 flex items-center gap-3 rounded-2xl border border-[#3b2a22]/55 bg-[#181410] p-4 text-sm text-[#9b8f84]">
                    <input
                      id="use_tag_marking"
                      type="checkbox"
                      checked={useTagMarking ?? true}
                      onChange={(event) => setUseTagMarking(event.target.checked)}
                      className="size-4 accent-[#c8864a]"
                    />
                    <span>
                      Use direct marking
                      <span className="ml-2 text-xs text-[#6f6861]">
                        (uncheck for criteria marking)
                      </span>
                    </span>
                  </label>
                )}

                {validationMessage && (
                  <p className="rounded-[4px] border border-[#7c573a]/50 bg-[#1b1713] px-4 py-3 text-[13px] tracking-[0.02em] text-[#dba476]">
                    {validationMessage}
                  </p>
                )}

                {errorLines(errors, { except: ["question_text"] }).length > 0 && (
                  // Server-side problems not shown next to a field stay visible until the next save.
                  <div role="alert" className="rounded-[4px] border border-red-500/25 bg-red-500/10 px-4 py-3 text-[13px] leading-relaxed text-red-200">
                    {errorLines(errors, { except: ["question_text"] }).map((text) => (
                      <p key={text}>{text}</p>
                    ))}
                  </div>
                )}

                <Button
                  className="h-11 rounded-[6px] border border-[#7c573a]/55 bg-[#1e1511] text-[14px] font-semibold tracking-[0.04em] text-[#dba476] shadow-[0_2px_12px_rgba(0,0,0,0.25)] transition-all duration-300 hover:border-[#c8864a]/65 hover:bg-[#261a12] hover:text-[#f0c99e] active:scale-[0.997]"
                  type="submit"
                >
                  {submitLabel}
                </Button>
              </FieldGroup>
            </form>

            <div
              className={cn(
                "overflow-hidden rounded-xl border transition-all duration-700 ease-[cubic-bezier(0.22,1,0.36,1)]",
                status === "idle" && "max-h-0 border-transparent px-0 py-0 opacity-0",
                status === "loading" && "mt-2 max-h-24 border-white/10 bg-white/5 px-4 py-3 text-white/80 opacity-100",
                status === "success" && "mt-2 max-h-24 border-emerald-500/20 bg-emerald-500/10 px-4 py-3 text-emerald-200 opacity-100",
                status === "error" && "mt-2 max-h-24 border-red-500/20 bg-red-500/10 px-4 py-3 text-red-200 opacity-100"
              )}
            >
              <div className="flex items-center gap-2">
                <div
                  className={cn(
                    "size-2 shrink-0 rounded-full",
                    status === "loading" && "animate-pulse bg-white/70",
                    status === "success" && "bg-emerald-400",
                    status === "error" && "bg-red-400"
                  )}
                />
                <span>
                  {status === "loading" && statusLabels.loading}
                  {status === "success" && statusLabels.success}
                  {status === "error" && statusLabels.error}
                </span>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      {!hidePreview && (
        <div className="grid min-w-0 content-start gap-6">
        <PreviewPanel
          attachments={attachments}
          hints={[]}
          markingCriteria={!isMcq && parts.length === 0 ? rootMarkingCriteria : []}
          marks={effectiveMarks}
          parts={isMcq ? [] : parts}
          questionText={questionText}
          importSource={importSource}
          subject={subject}
          tags={selectedTags}
          diagramSvg={diagramSvg}
          tikzCode={tikzCode}
          tikzVisuals={tikzVisuals}
          stemTikzVisuals={tikzVisuals}
          questionType={questionType}
          mcqOptions={normalizeOptionLetters(mcqOptions)}
          correctOption={correctOption}
        />
        <AnswerPreview getQuestion={payload} />
        </div>
      )}
    </div>
  )
}
