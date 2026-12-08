"use client"

import { useCallback, useMemo, useState } from "react"
import { useParams } from "next/navigation"
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FileText,
  FileUp,
  LinkIcon,
  ListChecks,
  Maximize2,
  Minimize2,
  Search,
  SkipForward,
  X,
} from "lucide-react"
import useSWR from "swr"

import { PreviewPanel } from "@/components/questionEditor/previewPanel"
import { QuestionEditor } from "@/components/question-editor"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Field, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import fetcher from "@/lib/fetcher"
import { cn, createId } from "@/lib/utils"

const IMPORT_PARSE_URL = "/api/questions/import/parse/"
const QUESTIONS_API_URL = "/api/questions/"
const SUBJECTS_API_URL = "/api/subjects/"
const MAX_IMPORT_FILE_MB = 20
const MAX_IMPORT_FILE_BYTES = MAX_IMPORT_FILE_MB * 1024 * 1024

const REVIEW_STATUSES = {
  pending: "Pending",
  accepted: "Accepted",
  rejected: "Rejected",
  skipped: "Skipped",
  error: "Needs attention",
}

const STATUS_STYLES = {
  pending: "border-orange-400/25 bg-orange-400/10 text-orange-100",
  accepted: "border-emerald-400/25 bg-emerald-400/10 text-emerald-100",
  rejected: "border-red-400/25 bg-red-400/10 text-red-100",
  skipped: "border-[#a28c83]/25 bg-[#a28c83]/10 text-[#dac1b7]",
  error: "border-red-400/25 bg-red-400/10 text-red-100",
}

const STATUS_DOTS = {
  pending: "bg-orange-300",
  accepted: "bg-emerald-300",
  rejected: "bg-red-300",
  skipped: "bg-[#a28c83]",
  error: "bg-red-300",
}

function candidateToQuestion(candidate, subject) {
  return {
    subject: subject?.name || candidate.detected_subject || "",
    subject_id: subject?.id || null,
    marks: candidate.marks || 1,
    question_text: candidate.question_text || "",
    latex: "",
    graph: "",
    tikz_code: candidate.tikz_code || "",
    diagram_svg: candidate.diagram_svg || "",
    tikz_visuals: candidate.tikz_visuals || [],
    sample_solution: candidate.sample_solution || "",
    hints: [],
    parts: candidate.parts || [],
    attachments: candidate.attachments || [],
    marking_criteria: [],
    tag_ids: candidate.tag_ids || [],
    import_source: candidate.import_source || "",
  }
}

function emptyQuestionDraft(subject, importSource = "") {
  return {
    subject: subject?.name || "",
    subject_id: subject?.id || null,
    marks: 1,
    question_text: "",
    latex: "",
    graph: "",
    tikz_code: "",
    diagram_svg: "",
    tikz_visuals: [],
    sample_solution: "",
    hints: [],
    parts: [],
    attachments: [],
    marking_criteria: [],
    tag_ids: [],
    import_source: importSource,
  }
}

function draftToCandidate(draft, sourceMetadata = {}) {
  return {
    temporary_id: `manual-${createId()}`,
    question_text: draft.question_text || "Untitled question",
    latex: "",
    tikz_code: draft.tikz_code || "",
    diagram_svg: draft.diagram_svg || "",
    tikz_visuals: draft.tikz_visuals || [],
    sample_solution: draft.sample_solution || "",
    marks: draft.marks || 1,
    detected_subject: draft.subject || "",
    confidence: 1,
    needs_manual_graph: false,
    needs_manual_table: false,
    needs_manual_visual: false,
    import_notes: "Manually added during review.",
    source_metadata: sourceMetadata,
    parts: draft.parts || [],
    attachments: draft.attachments || [],
    marking_criteria: [],
    import_source: draft.import_source || "",
    draft,
    review_status: "pending",
    save_error: "",
  }
}

function manualFlags(candidate) {
  return [
    candidate?.needs_manual_graph && "Graph",
    candidate?.needs_manual_table && "Table",
    candidate?.needs_manual_visual && "Visual",
  ].filter(Boolean)
}

function formatDebugCost(value) {
  const number = Number(value || 0)
  if (!Number.isFinite(number)) return "$0.000000"
  return `$${number.toFixed(6)}`
}

function formatDebugNumber(value) {
  return new Intl.NumberFormat().format(Number(value || 0))
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = String(reader.result || "")
      resolve(result.split(",")[1] || "")
    }
    reader.onerror = reject
    reader.readAsDataURL(file)
  })
}

function parsePageSectionsText(value) {
  return String(value || "")
    .split(/[\n;]+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, index) => {
      const rangeMatch = line.match(/(\d+)\s*(?:-|–|—|to)\s*(\d+)|\b(\d+)\b/i)
      if (!rangeMatch) return null

      const startPage = Number(rangeMatch[1] || rangeMatch[3])
      const endPage = Number(rangeMatch[2] || rangeMatch[3])
      if (!Number.isFinite(startPage) || !Number.isFinite(endPage)) return null

      let questionType = "auto"
      if (/\b(mcq|multiple\s*choice)\b/i.test(line)) {
        questionType = "mcq"
      } else if (/\b(saq|short\s*answer|free\s*response|written)\b/i.test(line)) {
        questionType = "saq"
      }

      return {
        start_page: Math.min(startPage, endPage),
        end_page: Math.max(startPage, endPage),
        question_type: questionType,
        label: line || `Section ${index + 1}`,
      }
    })
    .filter(Boolean)
}

function parseErrorMessage(data) {
  if (!data) return "Import parsing failed."

  if (typeof data.detail === "string") return data.detail
  if (Array.isArray(data.detail)) {
    return data.detail
      .map((item) => item.msg || item.message || JSON.stringify(item))
      .join(" ")
  }
  if (typeof data.message === "string") {
    return data.raw
      ? `${data.message}: ${String(data.raw).slice(0, 700)}`
      : data.message
  }
  if (typeof data.error === "string") return data.error
  if (data.raw) return String(data.raw).slice(0, 500)

  return JSON.stringify(data).slice(0, 500)
}

function flattenSaveErrors(data) {
  if (!data) return "Could not save this question."
  if (typeof data === "string") return data
  if (typeof data.detail === "string") return data.detail
  if (Array.isArray(data.detail)) {
    return data.detail
      .map((item) => {
        const location = Array.isArray(item.loc) ? item.loc.join(".") : ""
        const message = item.msg || item.message || JSON.stringify(item)
        return location ? `${location}: ${message}` : message
      })
      .join(" ")
  }

  const fieldMessages = Object.entries(data)
    .flatMap(([field, value]) => {
      if (Array.isArray(value)) {
        return value.map((item) => {
          const message = item?.message || item?.msg || String(item)
          return `${field}: ${message}`
        })
      }
      if (typeof value === "string") return `${field}: ${value}`
      return []
    })

  return fieldMessages.length
    ? fieldMessages.join(" ")
    : "Could not save this question. Please check the required fields and try again."
}

export default function QuestionImportPage() {
  const params = useParams()
  const [sourceMode, setSourceMode] = useState("paste")
  const [pastedContent, setPastedContent] = useState("")
  const [importInstructions, setImportInstructions] = useState("")
  const [importSource, setImportSource] = useState("")
  const [sourceUrl, setSourceUrl] = useState("")
  const [file, setFile] = useState(null)
  const [pageSectionsText, setPageSectionsText] = useState("")
  const [sourceCollapsed, setSourceCollapsed] = useState(false)
  const [candidates, setCandidates] = useState([])
  const [candidateSearch, setCandidateSearch] = useState("")
  const [parseMetadata, setParseMetadata] = useState(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const [editorInitialData, setEditorInitialData] = useState(null)
  const [draft, setDraft] = useState(null)
  const [status, setStatus] = useState("idle")
  const [parseError, setParseError] = useState("")
  const [saveErrors, setSaveErrors] = useState({})
  const [previewExpanded, setPreviewExpanded] = useState(false)

  const { data: subjects = [], isLoading: subjectsLoading } = useSWR(
    SUBJECTS_API_URL,
    fetcher
  )
  const lockedSubject = subjects.find(
    (subject) => subject.slug === params?.slug
  )

  const activeCandidate = candidates[activeIndex] || null
  const activeQuestion = editorInitialData
  const sourcePlaceholder = `e.g. HSC ${lockedSubject?.name || "Chemistry"} 2025`

  const counts = useMemo(
    () =>
      candidates.reduce(
        (summary, candidate) => ({
          ...summary,
          [candidate.review_status]: (summary[candidate.review_status] || 0) + 1,
        }),
        {}
      ),
    [candidates]
  )

  const activeFlags = manualFlags(activeCandidate)
  const filteredCandidates = useMemo(
    () =>
      candidates
        .map((candidate, index) => ({ candidate, index }))
        .filter(({ candidate, index }) => {
          const query = candidateSearch.trim().toLowerCase()
          if (!query) return true

          return (
            String(index + 1).includes(query) ||
            candidate.question_text.toLowerCase().includes(query) ||
            REVIEW_STATUSES[candidate.review_status].toLowerCase().includes(query)
          )
        }),
    [candidateSearch, candidates]
  )

  const selectCandidate = useCallback((index, candidate = candidates[index]) => {
    setActiveIndex(index)
    setDraft(
      candidate
        ? candidate.draft || candidateToQuestion(candidate, lockedSubject)
        : null
    )
    setEditorInitialData(
      candidate
        ? candidate.draft || candidateToQuestion(candidate, lockedSubject)
        : null
    )
    setSaveErrors({})
  }, [candidates, lockedSubject])

  const updateDraft = useCallback((nextDraft) => {
    const nextDraftKey = JSON.stringify(nextDraft || {})
    setDraft((currentDraft) =>
      JSON.stringify(currentDraft || {}) === nextDraftKey ? currentDraft : nextDraft
    )
    setCandidates((items) => {
      const activeItem = items[activeIndex]
      if (!activeItem || JSON.stringify(activeItem.draft || {}) === nextDraftKey) return items

      return items.map((item, index) =>
        index === activeIndex
          ? {
              ...item,
              draft: nextDraft,
            }
          : item
      )
    })
  }, [activeIndex])

  const updateActiveCandidate = useCallback((updates) => {
    setCandidates((items) =>
      items.map((item, index) =>
        index === activeIndex
          ? {
              ...item,
              ...updates,
            }
          : item
      )
    )
  }, [activeIndex])

  const updateCandidateAt = useCallback((targetIndex, updates) => {
    setCandidates((items) =>
      items.map((item, index) =>
        index === targetIndex
          ? {
              ...item,
              ...updates,
            }
          : item
      )
    )
  }, [])

  const addManualQuestion = useCallback(() => {
    const manualDraft = emptyQuestionDraft(lockedSubject, importSource)
    const candidate = draftToCandidate(manualDraft, { parser: "manual-review-add" })
    setCandidates((items) => {
      const next = [...items, candidate]
      setActiveIndex(next.length - 1)
      return next
    })
    setDraft(manualDraft)
    setEditorInitialData(manualDraft)
    setSaveErrors({})
  }, [importSource, lockedSubject])

  const branchPartToQuestion = useCallback((part, partIndex) => {
    if (!draft) return

    const nextParts = (draft.parts || []).filter((_, index) => index !== partIndex)
    const nextDraft = {
      ...draft,
      marks: nextParts.length
        ? nextParts.reduce((total, item) => total + (Number(item.marks) || 0), 0)
        : draft.marks,
      parts: nextParts,
    }
    updateDraft(nextDraft)
    setEditorInitialData(nextDraft)

    const branchedDraft = {
      ...emptyQuestionDraft(lockedSubject, draft.import_source || importSource),
      marks: part.marks || 1,
      question_text: part.text || "",
      sample_solution: part.sample_solution || "",
      hints: [],
      attachments: part.attachments || [],
      marking_criteria: [],
      tag_ids: draft.tag_ids || [],
    }
    const candidate = draftToCandidate(branchedDraft, {
      parser: "manual-branch-part",
      branched_from: activeCandidate?.temporary_id || "",
      part_label: part.label || "",
    })

    setCandidates((items) => {
      const insertAt = activeIndex + 1
      return [
        ...items.slice(0, insertAt),
        candidate,
        ...items.slice(insertAt),
      ]
    })
  }, [activeCandidate, activeIndex, draft, importSource, lockedSubject, updateDraft])

  const parseImportSource = async () => {
    setStatus("parsing")
    setParseError("")
    setSaveErrors({})
    setParseMetadata(null)

    const payload = {
      source_type: sourceMode,
      parser_mode: "pipeline",
      import_instructions: importInstructions,
      import_source: importSource,
      content: sourceMode === "paste" ? pastedContent : "",
      url: sourceMode === "url" ? sourceUrl : "",
      subject_id: lockedSubject?.id || null,
    }

    if (sourceMode === "file" && file) {
      if (file.size > MAX_IMPORT_FILE_BYTES) {
        setParseError(
          `This file is too large for the current importer. Please use a PDF under ${MAX_IMPORT_FILE_MB}MB or split the source.`
        )
        setStatus("idle")
        return
      }

      payload.filename = file.name
      payload.file_base64 = await readFileAsBase64(file)
      payload.page_sections = parsePageSectionsText(pageSectionsText)
    }

    let response
    let data

    try {
      response = await fetch(IMPORT_PARSE_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      })
      data = await response.json()
    } catch (error) {
      setParseError(`Import request failed before the backend could parse it: ${String(error)}`)
      setStatus("idle")
      return
    }

    if (!response.ok) {
      setParseError(parseErrorMessage(data))
      setStatus("idle")
      return
    }

    const parsedCandidates = data.candidates.map((candidate) => ({
        ...candidate,
        review_status: "pending",
        save_error: "",
      }))

    setCandidates(parsedCandidates)
    setParseMetadata(data.source_metadata || null)
    setActiveIndex(0)
    const firstDraft = parsedCandidates[0]
      ? candidateToQuestion(parsedCandidates[0], lockedSubject)
      : null
    setDraft(firstDraft)
    setEditorInitialData(firstDraft)
    setSourceCollapsed(Boolean(data.candidates.length))
    setStatus("idle")
  }

  const saveDraft = async (payload, targetIndex = activeIndex) => {
    const existingId = candidates[targetIndex]?.saved_id
    const response = await fetch(
      existingId ? `/api/questions/${existingId}/` : QUESTIONS_API_URL,
      {
        method: existingId ? "PATCH" : "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      }
    )
    let data
    try {
      data = await response.json()
    } catch {
      data = { detail: "Backend returned an unreadable response while saving." }
    }

    if (!response.ok) {
      const saveMessage = flattenSaveErrors(data)
      setSaveErrors(data)
      updateCandidateAt(targetIndex, {
        review_status: "error",
        save_error: saveMessage,
      })
      return false
    }

    setSaveErrors({})
    updateCandidateAt(targetIndex, {
      review_status: "accepted",
      saved_id: data.id || existingId,
      save_error: "",
      draft: payload,
    })
    return true
  }

  const acceptCurrent = async (payload) => {
    setStatus("saving")
    const saved = await saveDraft(payload)
    setStatus("idle")

    if (saved && !activeCandidate?.saved_id && activeIndex < candidates.length - 1) {
      selectCandidate(activeIndex + 1)
    }
  }

  const markCurrent = (reviewStatus) => {
    updateActiveCandidate({
      review_status: reviewStatus,
      save_error: "",
    })

    if (activeIndex < candidates.length - 1) {
      selectCandidate(activeIndex + 1)
    }
  }

  const acceptAllPending = async () => {
    setStatus("saving")

    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index]
      if (candidate.review_status !== "pending") continue

      selectCandidate(index, candidate)
      const payload =
        index === activeIndex && draft
          ? draft
          : candidateToQuestion(candidate, lockedSubject)
      const saved = await saveDraft(payload, index)

      if (!saved) break
    }

    setStatus("idle")
  }

  const rejectAllPending = () => {
    setCandidates((items) =>
      items.map((candidate) =>
        candidate.review_status === "pending"
          ? {
              ...candidate,
              review_status: "rejected",
            }
          : candidate
      )
    )
  }

  const removeCurrentCandidate = () => {
    if (!activeCandidate) return

    const nextCandidates = candidates.filter((_, index) => index !== activeIndex)
    const nextIndex = Math.min(activeIndex, Math.max(nextCandidates.length - 1, 0))
    const nextCandidate = nextCandidates[nextIndex]

    setCandidates(nextCandidates)
    setActiveIndex(nextIndex)
    setDraft(
      nextCandidate
        ? nextCandidate.draft || candidateToQuestion(nextCandidate, lockedSubject)
        : null
    )
    setEditorInitialData(
      nextCandidate
        ? nextCandidate.draft || candidateToQuestion(nextCandidate, lockedSubject)
        : null
    )
    setSaveErrors({})
  }

  if (subjectsLoading) {
    return <div className="p-10 text-[#dac1b7]">Loading importer...</div>
  }

  if (!lockedSubject) {
    return <div className="p-10 text-[#ffb4ab]">Subject not available for this user.</div>
  }

  return (
    <main className="min-h-[calc(100vh-64px)] overflow-x-hidden bg-[#16130f] px-6 py-8">
      <div className="mx-auto flex w-full max-w-[1680px] flex-col gap-6">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="text-sm font-semibold uppercase tracking-[0.24em] text-[#ffb595]">
              {lockedSubject.name}
            </p>
            <h1 className="mt-2 font-serif text-[32px] font-medium tracking-[-0.01em] text-[#f0ebe4]">
              Question Import Review
            </h1>
          </div>
          {candidates.length > 0 && (
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                className="h-9 rounded-[6px] border border-[#7c573a]/55 bg-[#1e1511] px-4 text-[12px] font-semibold uppercase tracking-[0.04em] text-[#dba476] hover:border-[#c8864a]/65 hover:bg-[#261a12] hover:text-[#f0c99e]"
                disabled={status === "saving"}
                onClick={acceptAllPending}
              >
                <ListChecks className="size-4" />
                Accept Pending
              </Button>
              <Button
                type="button"
                variant="outline"
                className="h-9 rounded-[6px] border border-[#3b2a22]/55 bg-transparent px-4 text-[12px] font-semibold uppercase tracking-[0.04em] text-[#6f6258] hover:border-[#5a3d2e]/60 hover:text-[#9a8880]"
                onClick={rejectAllPending}
              >
                Reject Pending
              </Button>
            </div>
          )}
        </div>

        <Card className="rounded-2xl border-[#3b2a22]/55 bg-[#1b1713] text-[#e5e2e1] shadow-[0_0_0_1px_rgba(255,255,255,0.02),0_20px_50px_rgba(0,0,0,0.3)]">
          <CardHeader className="flex flex-row items-center justify-between gap-4">
            <div>
              <CardTitle className="font-serif text-[22px] font-medium text-[#d8cfc6]">Import Source</CardTitle>
              {candidates.length > 0 && (
                <p className="mt-1 text-[12px] tracking-[0.02em] text-[#6f6258]">
                  Parsed {candidates.length} candidate questions with the scraper pipeline.
                </p>
              )}
              {parseMetadata?.parser_mode && (
                <p className="mt-1 text-[12px] tracking-[0.02em] text-[#6f6258]">
                  Parser: {parseMetadata.parser_mode}
                  {parseMetadata.llm_model ? ` · ${parseMetadata.llm_model}` : ""}
                </p>
              )}
              {parseMetadata?.scraper_cost_debug && (
                <div className="mt-3 max-w-3xl rounded-[6px] border border-[#3b2a22]/55 bg-black/20 p-3 font-mono text-[11px] leading-relaxed text-[#9f938b]">
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-[#d8cfc6]">
                    <span>cost {formatDebugCost(parseMetadata.scraper_cost_debug.total_estimated_cost_usd)}</span>
                    <span>input {formatDebugNumber(parseMetadata.scraper_cost_debug.input_tokens)}</span>
                    <span>output {formatDebugNumber(parseMetadata.scraper_cost_debug.output_tokens)}</span>
                    <span>cached {formatDebugNumber(parseMetadata.scraper_cost_debug.cached_input_tokens)}</span>
                    <span>total {formatDebugNumber(parseMetadata.scraper_cost_debug.total_tokens)}</span>
                    <span>pages {formatDebugNumber(parseMetadata.pages_processed)}/{formatDebugNumber(parseMetadata.pages_total)}</span>
                    <span>discarded {formatDebugNumber(parseMetadata.pages_discarded)}</span>
                    <span>sections {formatDebugNumber(parseMetadata.page_sections?.length)}</span>
                  </div>
                  <div className="mt-2 grid gap-1">
                    {(parseMetadata.scraper_cost_debug.calls || []).map((call, index) => (
                      <div key={`${call.operation || "call"}-${index}`} className="truncate">
                        {index + 1}. {call.provider}/{call.operation} · {call.model} · {call.status === "failed" ? "FAILED · " : ""}in {formatDebugNumber(call.input_tokens)} · out {formatDebugNumber(call.output_tokens)} · cached {formatDebugNumber(call.cached_input_tokens)} · total {formatDebugNumber(call.total_tokens)} · img {formatDebugNumber(call.image_count)} · {formatDebugCost(call.estimated_cost_usd)}{call.error ? ` · ${call.error}` : ""}
                      </div>
                    ))}
                  </div>
                  {parseMetadata.ai_fallbacks?.length > 0 && (
                    <div className="mt-2 border-t border-[#3b2a22]/55 pt-2 text-amber-200/90">
                      <div>fallbacks</div>
                      {parseMetadata.ai_fallbacks.map((fallback, index) => (
                        <div key={`${fallback.stage || "fallback"}-${index}`} className="truncate">
                          {index + 1}. {fallback.stage}{fallback.page ? ` p${fallback.page}` : ""} · {fallback.reason}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
            {candidates.length > 0 && (
              <button
                type="button"
                className="flex h-8 items-center gap-2 rounded-[6px] border border-[#3b2a22]/55 bg-transparent px-4 text-[12px] font-semibold tracking-[0.04em] text-[#6f6258] transition-colors hover:border-[#5a3d2e]/60 hover:text-[#9a8880]"
                onClick={() => setSourceCollapsed((value) => !value)}
              >
                <ChevronDown
                  className={cn(
                    "size-4 transition-transform",
                    sourceCollapsed && "-rotate-90"
                  )}
                />
                {sourceCollapsed ? "Show Source" : "Hide Source"}
              </button>
            )}
          </CardHeader>
          {!sourceCollapsed && (
            <CardContent className="grid gap-5">
              <div className="flex w-fit flex-wrap gap-1 rounded-[8px] border border-[#3b2a22]/55 bg-[#181410] p-1">
                {[
                  ["paste", FileText, "Pasted Text"],
                  ["file", FileUp, "File / PDF"],
                  ["url", LinkIcon, "URL"],
                ].map(([mode, Icon, label]) => (
                  <button
                    key={mode}
                    type="button"
                    className={cn(
                      "flex h-9 shrink-0 items-center gap-2 rounded-[6px] border border-transparent px-4 text-left text-[12px] font-semibold tracking-[0.04em] transition-colors",
                      candidates.length > 0 && "cursor-not-allowed opacity-45",
                      sourceMode === mode
                        ? "border-[#7c573a]/55 bg-[#2a1f1a] text-[#dba476]"
                        : "bg-transparent text-[#77716b] hover:text-[#a28c83]"
                    )}
                    disabled={candidates.length > 0}
                    onClick={() => setSourceMode(mode)}
                  >
                    <Icon className="size-3.5" />
                    {label}
                  </button>
                ))}
              </div>

              <div className="grid gap-4">
                <div>
                  <Field>
                    <FieldLabel className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#7a6d63]">Source</FieldLabel>
                    <Input
                      className="h-10 rounded-[6px] border border-[#3b2a22]/55 bg-white/[0.035] px-4 text-[14px] text-[#e5e2e1] placeholder:text-[#4f4945] focus-visible:border-[#7c573a]/60 focus-visible:ring-0"
                      disabled={candidates.length > 0}
                      placeholder={sourcePlaceholder}
                      value={importSource}
                      onChange={(event) => setImportSource(event.target.value)}
                    />
                  </Field>

                  {sourceMode === "paste" && (
                    <Field className="mt-4">
                      <FieldLabel className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#7a6d63]">Content</FieldLabel>
                      <Textarea
                        className="min-h-[150px] rounded-[8px] border border-[#3b2a22]/55 bg-white/[0.035] p-4 text-[14px] leading-relaxed text-[#e5e2e1] placeholder:italic placeholder:text-[#4f4945] focus-visible:border-[#7c573a]/60 focus-visible:ring-0"
                        disabled={candidates.length > 0}
                        placeholder="Paste numbered questions, LaTeX source, or exported document text."
                        value={pastedContent}
                        onChange={(event) => setPastedContent(event.target.value)}
                      />
                    </Field>
                  )}

                  {sourceMode === "file" && (
                    <div className="mt-4 grid gap-4">
                      <Field>
                        <FieldLabel className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#7a6d63]">File</FieldLabel>
                        <Input
                          type="file"
                          accept=".pdf,.tex,.txt,.md,.docx,application/pdf"
                          className="h-10 rounded-[6px] border border-[#3b2a22]/55 bg-white/[0.035] px-4 text-[14px] text-[#e5e2e1] file:text-[#dba476] focus-visible:border-[#7c573a]/60 focus-visible:ring-0"
                          disabled={candidates.length > 0}
                          onChange={(event) => setFile(event.target.files?.[0] || null)}
                        />
                      </Field>
                      <Field>
                        <FieldLabel className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#7a6d63]">Page Sections</FieldLabel>
                        <Textarea
                          className="min-h-[92px] rounded-[8px] border border-[#3b2a22]/55 bg-white/[0.035] p-4 font-mono text-[13px] leading-relaxed text-[#e5e2e1] placeholder:text-[#4f4945] focus-visible:border-[#7c573a]/60 focus-visible:ring-0"
                          disabled={candidates.length > 0}
                          placeholder={"1-3 mcq\n4-5 saq\n9-13 saq"}
                          value={pageSectionsText}
                          onChange={(event) => setPageSectionsText(event.target.value)}
                        />
                      </Field>
                    </div>
                  )}

                  {sourceMode === "url" && (
                    <Field className="mt-4">
                      <FieldLabel className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#7a6d63]">URL</FieldLabel>
                      <Input
                        className="h-10 rounded-[6px] border border-[#3b2a22]/55 bg-white/[0.035] px-4 text-[14px] text-[#e5e2e1] placeholder:text-[#4f4945] focus-visible:border-[#7c573a]/60 focus-visible:ring-0"
                        disabled={candidates.length > 0}
                        placeholder="https://..."
                        value={sourceUrl}
                        onChange={(event) => setSourceUrl(event.target.value)}
                      />
                    </Field>
                  )}

                  {parseError && (
                    <p className="mt-3 rounded-xl border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm text-red-200">
                      {parseError}
                    </p>
                  )}

                  <Field className="mt-4">
                    <FieldLabel className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#7a6d63]">Parsing Notes</FieldLabel>
                    <Textarea
                      className="min-h-[84px] rounded-[8px] border border-[#3b2a22]/55 bg-white/[0.035] p-4 text-[14px] leading-relaxed text-[#e5e2e1] placeholder:italic placeholder:text-[#4f4945] focus-visible:border-[#7c573a]/60 focus-visible:ring-0"
                      disabled={candidates.length > 0}
                      placeholder="Optional: e.g. questions start at page 3, ignore solutions, use marks in right margin, split by Exercise 2A."
                      value={importInstructions}
                      onChange={(event) => setImportInstructions(event.target.value)}
                    />
                  </Field>

                  <Button
                    type="button"
                    className="ml-auto mt-4 h-10 w-fit rounded-[6px] border border-[#7c573a]/55 bg-[#1e1511] px-6 text-[13px] font-semibold uppercase tracking-[0.04em] text-[#dba476] transition-colors hover:border-[#c8864a]/65 hover:bg-[#261a12] hover:text-[#f0c99e] disabled:opacity-40"
                    disabled
                    onClick={parseImportSource}
                  >
                    Scraper Paused
                  </Button>
                </div>
              </div>
            </CardContent>
          )}
          {parseMetadata?.answer_matching_warning && (
            <div className="mx-6 mb-6 rounded-2xl border border-amber-400/25 bg-amber-400/10 px-4 py-3 text-sm text-amber-100">
              Answer matching warning: {parseMetadata.answer_matching_warning}
            </div>
          )}
        </Card>

        {candidates.length > 0 && (
          <div
            className={cn(
              "grid min-w-0 gap-6 transition-all duration-500 ease-[cubic-bezier(0.22,1,0.36,1)]",
              previewExpanded
                ? "xl:grid-cols-[minmax(0,0px)_minmax(380px,0.82fr)_minmax(620px,1.18fr)]"
                : "xl:grid-cols-[minmax(260px,320px)_minmax(0,1fr)_minmax(320px,420px)]"
            )}
          >
            <Card
              className={cn(
                "min-w-0 self-start overflow-hidden rounded-2xl border-[#3b2a22]/55 bg-[#1b1713] text-[#e5e2e1] transition-all duration-500 ease-[cubic-bezier(0.22,1,0.36,1)]",
                previewExpanded && "xl:pointer-events-none xl:max-w-0 xl:-translate-x-4 xl:scale-[0.98] xl:opacity-0"
              )}
            >
              <CardHeader>
                <CardTitle className="font-serif text-[20px] font-medium text-[#d8cfc6]">Review Queue</CardTitle>
                <p className="text-[12px] tracking-[0.02em] text-[#77716b]">
                  {counts.pending || 0} pending · {counts.accepted || 0} accepted · {counts.rejected || 0} rejected
                </p>
                <div className="mt-3 flex items-center gap-2">
                  <div className="relative min-w-0 flex-1">
                    <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-[#a28c83]" />
                    <Input
                      className="h-10 rounded-[6px] border border-[#3b2a22]/55 bg-white/[0.035] px-4 pl-9 text-[14px] text-[#e5e2e1] placeholder:text-[#4f4945] focus-visible:border-[#7c573a]/60 focus-visible:ring-0"
                      placeholder="Search candidates"
                      value={candidateSearch}
                      onChange={(event) => setCandidateSearch(event.target.value)}
                    />
                  </div>
                  <Button
                    className="size-8 shrink-0 rounded-[4px] border border-[#3b2a22]/55 bg-transparent p-0 text-base leading-none text-[#6f6258] hover:border-[#5a3d2e]/60 hover:text-[#dba476]"
                    type="button"
                    variant="outline"
                    onClick={addManualQuestion}
                    title="Add question"
                  >
                    +
                  </Button>
                  <Button
                    className="size-8 shrink-0 rounded-[4px] border border-red-400/15 bg-red-400/5 p-0 text-sm leading-none text-red-300/50 hover:bg-red-400/10 hover:text-red-200"
                    disabled={!activeCandidate}
                    type="button"
                    variant="outline"
                    onClick={removeCurrentCandidate}
                    title="Remove current question"
                  >
                    ×
                  </Button>
                </div>
              </CardHeader>
              <CardContent className="grid max-h-[720px] gap-2 overflow-x-hidden overflow-y-auto pr-1">
                {filteredCandidates.map(({ candidate, index }) => (
                  <button
                    key={candidate.temporary_id}
                    type="button"
                    className={cn(
                      "w-full min-w-0 rounded-[6px] border p-3 text-left transition-colors duration-100",
                      index === activeIndex
                        ? "border-[#7c573a]/55 bg-[#211913]"
                        : "border-[#3b2a22]/40 bg-[#181410] hover:bg-[#211913]"
                    )}
                    onClick={() => selectCandidate(index, candidate)}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[13px] font-semibold text-[#c4b5a8]">
                        <span
                          className={cn(
                            "mr-2 inline-block size-2.5 rounded-full align-middle",
                            STATUS_DOTS[candidate.review_status]
                          )}
                        />
                        Question {index + 1}
                      </span>
                      <span
                        className={cn(
                          "rounded-full border px-2 py-1 text-[11px]",
                          STATUS_STYLES[candidate.review_status]
                        )}
                      >
                        {REVIEW_STATUSES[candidate.review_status]}
                      </span>
                    </div>
                    <p className="mt-2 line-clamp-3 text-[12px] leading-relaxed text-[#77716b]">
                      {candidate.question_text.slice(0, 260)}
                    </p>
                    <p className="mt-2 text-[11px] tracking-[0.02em] text-[#6f6258]">
                      {Math.round(candidate.confidence * 100)}% parser confidence
                    </p>
                  </button>
                ))}
                {filteredCandidates.length === 0 && (
                  <div className="rounded-xl border border-[#3b2a22]/40 bg-[#181410] p-4 text-sm text-[#a28c83]">
                    No candidates match that search.
                  </div>
                )}
              </CardContent>
            </Card>

            <section className="flex min-w-0 flex-col gap-4 transition-all duration-500 ease-[cubic-bezier(0.22,1,0.36,1)]">
              <div className="flex min-h-[76px] flex-wrap items-center justify-between gap-3 rounded-[8px] border border-[#3b2a22]/55 bg-[#1b1713] px-5 py-4">
                <div>
                  <p className="text-[13px] font-semibold tracking-[0.02em] text-[#c4b5a8]">
                    Candidate {activeIndex + 1} of {candidates.length}
                  </p>
                  {activeFlags.length > 0 && (
                    <div className="mt-3 flex flex-wrap gap-2">
                      {activeFlags.map((flag) => (
                        <span
                          key={flag}
                          className="inline-flex items-center gap-1 rounded-full border border-amber-400/25 bg-amber-400/10 px-2 py-1 text-xs text-amber-100"
                        >
                          <AlertTriangle className="size-3" />
                          Manual {flag}
                        </span>
                      ))}
                    </div>
                  )}
                  {activeCandidate?.save_error && (
                    <p className="mt-3 max-w-2xl rounded-[4px] border border-red-500/20 bg-[#1a0b0b] px-3 py-2 text-[12px] text-red-300">
                      {activeCandidate.save_error}
                    </p>
                  )}
                  {activeCandidate?.import_notes && (
                    <p className="mt-2 max-w-2xl text-[12px] tracking-[0.01em] text-[#6f6258]">
                      {activeCandidate.import_notes}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    className="h-8 rounded-[4px] border border-[#3b2a22]/55 bg-transparent px-3 text-[12px] tracking-[0.04em] text-[#6f6258] hover:border-[#5a3d2e]/60 hover:text-[#9a8880]"
                    disabled={activeIndex === 0}
                    onClick={() => selectCandidate(activeIndex - 1)}
                  >
                    <ChevronLeft className="size-4" />
                    Previous
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className="h-8 rounded-[4px] border border-[#3b2a22]/55 bg-transparent px-3 text-[12px] tracking-[0.04em] text-[#6f6258] hover:border-[#5a3d2e]/60 hover:text-[#9a8880]"
                    disabled={activeIndex >= candidates.length - 1}
                    onClick={() => selectCandidate(activeIndex + 1)}
                  >
                    Next
                    <ChevronRight className="size-4" />
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className="h-8 rounded-[4px] border border-[#3b2a22]/55 bg-transparent px-3 text-[12px] tracking-[0.04em] text-[#6f6258] hover:border-[#5a3d2e]/60 hover:text-[#9a8880]"
                    onClick={() => markCurrent("skipped")}
                  >
                    <SkipForward className="size-4" />
                    Skip
                  </Button>
                  <Button
                    type="button"
                    variant="destructive"
                    className="h-8 rounded-[4px] border border-red-400/20 bg-red-500/8 px-3 text-[12px] tracking-[0.04em] text-red-300 hover:bg-red-500/14"
                    onClick={() => markCurrent("rejected")}
                  >
                    <X className="size-4" />
                    Reject
                  </Button>
                  <Button
                    type="button"
                    className="h-8 rounded-[4px] border border-[#7c573a]/55 bg-[#1e1511] px-4 text-[12px] font-semibold uppercase tracking-[0.04em] text-[#dba476] hover:border-[#c8864a]/65 hover:bg-[#261a12] hover:text-[#f0c99e] disabled:opacity-40"
                    disabled={status === "saving" || !draft}
                    onClick={() => acceptCurrent(draft)}
                  >
                    <Check className="size-4" />
                    {status === "saving" ? "Saving..." : activeCandidate?.saved_id ? "Save Changes" : "Accept & Save"}
                  </Button>
                </div>
              </div>

              {activeQuestion && (
                <QuestionEditor
                  key={activeCandidate.temporary_id}
                  initialData={activeQuestion}
                  lockedSubject={lockedSubject}
                  taggingMode="hidden"
                  submitLabel={activeCandidate?.saved_id ? "Save Changes" : "Accept & Save"}
                  statusLabels={{
                    loading: "Saving question...",
                    success: "Question saved",
                    error: "Question needs attention",
                  }}
                  onSubmit={acceptCurrent}
                  errors={saveErrors}
                  status={status === "saving" ? "loading" : "idle"}
                  onClearErrors={() => setSaveErrors({})}
                  hidePreview
                  onDraftChange={updateDraft}
                  onBranchPart={branchPartToQuestion}
                />
              )}
            </section>

            <section className="min-w-0 self-start transition-all duration-500 ease-[cubic-bezier(0.22,1,0.36,1)]">
              <PreviewPanel
                subject={draft?.subject || lockedSubject.name}
                marks={draft?.marks || activeCandidate?.marks || 1}
                questionText={draft?.question_text || activeCandidate?.question_text || ""}
                hints={[]}
                parts={draft?.parts || activeCandidate?.parts || []}
                attachments={draft?.attachments || activeCandidate?.attachments || []}
                markingCriteria={[]}
                importSource={draft?.import_source || activeCandidate?.import_source || ""}
                tags={[]}
                diagramSvg={draft?.diagram_svg || activeCandidate?.diagram_svg || ""}
                tikzCode={draft?.tikz_code || activeCandidate?.tikz_code || ""}
                tikzVisuals={draft?.tikz_visuals || activeCandidate?.tikz_visuals || []}
                headerAction={
                  <Button
                    type="button"
                    variant="outline"
                    className="size-8 rounded-full border-[#3b2a22]/55 bg-[#181410]/90 p-0 text-[#dac1b7] shadow-lg shadow-black/20 transition-colors hover:bg-[#211913]"
                    onClick={() => setPreviewExpanded((expanded) => !expanded)}
                    aria-label={previewExpanded ? "Compact preview" : "Expand preview"}
                    title={previewExpanded ? "Compact preview" : "Expand preview"}
                  >
                    {previewExpanded ? (
                      <Minimize2 className="size-3.5" />
                    ) : (
                      <Maximize2 className="size-3.5" />
                    )}
                  </Button>
                }
              />
            </section>
          </div>
        )}
      </div>
    </main>
  )
}
