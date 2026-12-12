/**
 * Worked solutions and marking criteria: the same storage and rules as the server
 * (services/solutions/content.py, questions/completeness.py). The server checks them again.
 *
 * A diagram in a solution is a line [[diagram:ID]] in its text, naming one of `solution_visuals`.
 */

import { hasVisualContent, optionHasContent } from "./questionText.js"

const MARKER = /[ \t]*\[\[diagram:([A-Za-z0-9_-]{1,80})\]\][ \t]*/g

export const diagramMarker = (id) => `[[diagram:${id}]]`

export function placedDiagrams(text) {
  return [...String(text || "").matchAll(MARKER)].map((match) => match[1])
}

/** Adds the diagram's line at the end of the text. The teacher moves the line to where it belongs. */
export function placeDiagram(text, id) {
  const body = String(text || "").trimEnd()
  return `${body}${body ? "\n\n" : ""}${diagramMarker(id)}\n`
}

export function removeDiagram(text, id) {
  return String(text || "").replace(MARKER, (line, found) => (found === id ? "" : line)).replace(/\n{3,}/g, "\n\n")
}

/** Early imports stored the word "solution" where a solution belongs. */
export function isBlankSolution(text) {
  const plain = String(text || "").replace(MARKER, "").trim()
  return !plain || plain.toLowerCase() === "solution"
}

/** [{text} | {visual}] in reading order. A diagram that is placed nowhere comes last, so it is never lost. */
export function solutionBlocks(text, visuals = []) {
  if (isBlankSolution(text) && !(visuals || []).some(hasVisualContent)) return []
  const source = String(text || "")
  const byId = new Map((visuals || []).map((visual) => [String(visual.id), visual]))
  const blocks = []
  let position = 0
  const addText = (value) => { if (value.trim()) blocks.push({ text: value.trim() }) }
  for (const match of source.matchAll(MARKER)) {
    addText(source.slice(position, match.index))
    position = match.index + match[0].length
    const visual = byId.get(match[1])
    if (visual) blocks.push({ visual })
    byId.delete(match[1])
  }
  addText(source.slice(position))
  for (const visual of byId.values()) if (hasVisualContent(visual)) blocks.push({ visual })
  return blocks
}

// ── marking criteria ─────────────────────────────────────────────────────────

export const emptyCriterion = () => ({ mark: 1, marks: 1, text: "", accept: "", visual: null })

export function criterionMarks(row) {
  const value = Number(row?.marks ?? 1)
  return Number.isFinite(value) ? value : 0
}

const round = (value) => Math.round(value * 10000) / 10000
export const criteriaTotal = (rows) => round((rows || []).reduce((sum, row) => sum + criterionMarks(row), 0))
const isBlankRow = (row) => !String(row?.text || "").trim() && !String(row?.accept || "").trim() && !hasVisualContent(row?.visual)

/** Rows in order, with one empty row added for every mark that has none. Never drops anything written. */
export function syncCriteria(marks, existing = []) {
  const allocated = Number(marks) || 0
  const rows = (existing || []).map((row) => ({ ...emptyCriterion(), ...row, marks: row?.marks ?? 1 }))
  while (criteriaTotal(rows) + 1 <= allocated && rows.length < 100) rows.push(emptyCriterion())
  while (rows.length && criteriaTotal(rows) > allocated && isBlankRow(rows[rows.length - 1])) rows.pop()
  return rows.map((row, index) => ({ ...row, mark: index + 1 }))
}

/** What is saved. Untouched empty rows are not criteria. */
export function criteriaPayload(rows) {
  return (rows || []).every(isBlankRow) ? [] : rows.map((row, index) => ({
    mark: index + 1, marks: criterionMarks(row), text: row.text || "", accept: row.accept || "",
    visual: hasVisualContent(row.visual) ? row.visual : null,
  }))
}

export const marksLabel = (value) => `${value} ${Number(value) === 1 ? "mark" : "marks"}`

/** {written, needed, problem}: `problem` is "" when every mark has a criterion. */
export function criteriaStatus(marks, rows = []) {
  const allocated = Number(marks) || 0
  const written = (rows || []).filter((row) => String(row?.text || "").trim())
  const total = criteriaTotal(rows)
  let problem = ""
  if ((rows || []).some((row) => criterionMarks(row) <= 0 || criterionMarks(row) > 1)) problem = "Every criterion is worth 1 mark or a fraction of one. Split larger ones."
  else if (total !== allocated) problem = `The criteria add up to ${marksLabel(total)}, but ${marksLabel(allocated)} ${allocated === 1 ? "is" : "are"} allocated.`
  else if (written.length < (rows || []).length) problem = `${(rows || []).length - written.length} of ${(rows || []).length} still ${(rows || []).length - written.length === 1 ? "needs" : "need"} its wording.`
  return { written: written.length, needed: (rows || []).length, problem }
}

// ── completeness ─────────────────────────────────────────────────────────────

export function preferredSolutionText(source) {
  const pathways = source?.solutions || []
  const preferred = pathways.find((solution) => solution.is_preferred) || pathways[0]
  return preferred?.sample_solution || source?.sample_solution || ""
}

function answerProblem(source, where) {
  const text = preferredSolutionText(source)
  if (isBlankSolution(text)) return `${where}: write a sample solution.`
  const known = new Set((source.solution_visuals || []).map((visual) => String(visual.id)))
  if (placedDiagrams(text).some((id) => !known.has(id))) return `${where}: the solution places a diagram that does not exist. Remove its [[diagram:...]] line.`
  const rows = source.marking_criteria || []
  if (!rows.length) return `${where}: write marking criteria for ${marksLabel(Number(source.marks) || 0)}.`
  const { problem } = criteriaStatus(source.marks, rows)
  return problem ? `${where}: ${problem}` : ""
}

/** The first thing missing before this question payload may enter moderation or be published, or "". */
export function answersMissing(question) {
  if (question.question_type === "mcq") {
    const letters = (question.mcq_options || []).filter(optionHasContent).map((option, index) => option.letter || String.fromCharCode(65 + index))
    if (!letters.includes(question.correct_option)) return "Choose the correct answer."
    return isBlankSolution(question.explanation) ? "Write an explanation of why the correct answer is right." : ""
  }
  const parts = question.parts || []
  if (!parts.length) return answerProblem(question, "Question")
  const total = parts.reduce((sum, part) => sum + (Number(part.marks) || 0), 0)
  if (total !== Number(question.marks)) return `The parts add up to ${marksLabel(total)}, but the question is worth ${marksLabel(Number(question.marks) || 0)}.`
  return parts.map((part) => answerProblem(part, `Part ${part.label || "?"}`)).find(Boolean) || ""
}

/** What an alternative pathway shows: only the diagrams its own text places. The preferred one also shows unplaced ones. */
export function diagramsFor(text, visuals = [], preferred = true) {
  const placed = new Set(placedDiagrams(text))
  return preferred ? visuals || [] : (visuals || []).filter((visual) => placed.has(String(visual.id)))
}

/** When options were shuffled for the student, "option B" in the explanation must name the letter they see. */
export function relabelOptions(text, options = []) {
  const shown = new Map((options || []).map((option) => [option.answer_letter || option.letter, option.display_letter || option.letter]))
  if ([...shown].every(([from, to]) => from === to)) return String(text || "")
  return String(text || "").replace(/\b[Oo]ptions?\s+(?:\\textbf\{)?[A-Z](?![A-Za-z])(?:(?:\s*,\s*(?:and\s+|or\s+)?|\s+and\s+|\s+or\s+)[A-Z](?![A-Za-z]))*/g, (found) => (
    found.replace(/(?<![A-Za-z\\])[A-Z](?![A-Za-z])/g, (letter) => shown.get(letter) || letter)
  ))
}
