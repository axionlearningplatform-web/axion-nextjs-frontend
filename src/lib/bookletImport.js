/**
 * Booklet import: which questions are settled, given the teacher's decisions.
 * The server checks the same rules again (services/ace_import/mapping.py) before creating anything.
 */

export const EMPTY_DECISIONS = { marks: {}, placements: {}, alts: {}, acknowledged: [], correct_option: "" }

export function isSettled(need, decisions = EMPTY_DECISIONS) {
  switch (need.kind) {
    case "marks": {
      const marks = Number(decisions.marks?.[need.key])
      return Number.isInteger(marks) && marks > 0 && marks < 1000
    }
    case "placement":
      return Boolean(decisions.placements?.[need.key])
    case "check":
      return Boolean(decisions.acknowledged?.includes(need.id))
    case "correct_option":
      return Boolean(decisions.correct_option)
    default:
      return false // blocked: cannot be settled in the preview
  }
}

export function openNeeds(question, decisions) {
  return (question.needs || []).filter((need) => !isSettled(need, decisions))
}

/** blocked | imported | needs_decision | ready */
export function questionState(question, decisions, entryId) {
  if (entryId) return "imported"
  const open = openNeeds(question, decisions)
  if (open.some((need) => need.kind === "blocked")) return "blocked"
  return open.length ? "needs_decision" : "ready"
}

export function totalMarks(question, decisions = EMPTY_DECISIONS) {
  if (question.type === "mcq") return 1
  const typed = (key) => Number(decisions.marks?.[key]) || 0
  if (!question.parts.length) return question.question_marks || typed("question")
  return question.parts.reduce((total, part) => {
    if (!part.subparts.length) return total + (part.marks || typed(part.label))
    const subparts = part.subparts.reduce((sum, sub) => sum + (sub.marks || typed(`${part.label}(${sub.label})`)), 0)
    const separate = part.marks && part.subparts.some((sub) => sub.marks) && part.marks !== subparts
    return total + subparts + (separate ? part.marks : 0)
  }, 0)
}

export function plural(count, one, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`
}

/** Groups equal report rows: [{what, reason, disposition, rows}]. */
export function groupDispositions(rows) {
  const groups = new Map()
  for (const row of rows || []) {
    const key = `${row.disposition}|${row.what}|${row.reason}`
    if (!groups.has(key)) groups.set(key, { ...row, rows: [] })
    groups.get(key).rows.push(row)
  }
  return [...groups.values()]
}

export function lineRange({ start_line: start, end_line: end }) {
  return start === end ? `line ${start}` : `lines ${start} to ${end}`
}
