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

/** What the teacher must settle before an answer can be written. The correct option is worked out with the answer. */
export function openPoints(question, decisions) {
  return openNeeds(question, decisions).filter((need) => need.kind !== "correct_option")
}

/** Is an answer being written? */
export const isPending = (job) => ["queued", "generating", "validating"].includes(job?.status)

/** The solution and marking criteria (or explanation): missing | running | ready | needs_review | outdated | failed | mismatch */
export function answerState(decisions, job) {
  if (!job) return "missing"
  if (isPending(job)) return "running"
  // The question was edited after its answer was written. A teacher's own answer is theirs to check, not to overwrite.
  if (job.outdated) return job.manual ? "needs_review" : "outdated"
  if (job.status === "ready" && decisions?.correct_option && job.correct_option && decisions.correct_option !== job.correct_option) return "mismatch"
  return job.status
}

const ANSWER_LABELS = { missing: "NOT WRITTEN", running: "IN PROGRESS", ready: "READY", needs_review: "NEEDS REVIEW", failed: "FAILED", mismatch: "NEEDS REVIEW", outdated: "QUESTION CHANGED" }

export function answerLabel(question, state) {
  return `${question.type === "mcq" ? "AI EXPLANATION" : "AI SOLUTION + MARKING"}: ${ANSWER_LABELS[state]}`
}

/** blocked | imported | needs_decision | ready: the question itself, without its answer */
export function questionState(question, decisions, entryId) {
  if (entryId) return "imported"
  const open = openPoints(question, decisions)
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
