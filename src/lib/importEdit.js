/**
 * Changing scraped questions: split, join, move and rewrite. Pure functions, no React.
 *
 * An operation takes questions and returns { replace: [ids], next: [questions], message, without? }:
 * the questions in `replace` make way for `next`. `without` is the same operation leaving the shared
 * stem out. The server checks and stores the result (services/ace_import/arrange.py).
 *
 * Places in a question: "stem", "0" (first part), "0.1" (its second subpart), "o2" (third option).
 */

import { EMPTY_DECISIONS, plural } from "./bookletImport.js"

const ROMAN = [[10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]]

export function letter(number) {
  let text = ""
  for (let rest = number; rest > 0; rest = Math.floor((rest - 1) / 26)) text = String.fromCharCode(97 + ((rest - 1) % 26)) + text
  return text
}

export function roman(number) {
  let text = ""
  let rest = number
  for (const [value, symbol] of ROMAN) while (rest >= value) { text += symbol; rest -= value }
  return text
}

// Not crypto.randomUUID: it does not exist on plain-http addresses such as an iPad on the local network.
export function newId() {
  const random = () => Math.random().toString(36).slice(2, 10).padEnd(8, "0")
  return `q-${random()}${random()}`
}

const blank = () => ({ text: "", diagrams: [] })
const isEmpty = (content) => !content.text.trim() && !content.diagrams.length
const joinText = (...texts) => texts.map((text) => text.trim()).filter(Boolean).join("\n\n")
const join = (a, b) => ({ text: joinText(a.text, b.text), diagrams: [...a.diagrams, ...b.diagrams] })
const addMarks = (a, b) => (a && b ? a + b : null)
const typed = (value) => {
  const marks = Number(value)
  return Number.isInteger(marks) && marks > 0 && marks < 1000 ? marks : null
}

/** The text and diagrams at a place. */
export function contentAt(question, place) {
  if (place === "stem") return question.stem
  if (place.startsWith("o")) return question.options[Number(place.slice(1))]
  const [part, sub] = place.split(".").map(Number)
  return sub === undefined ? question.parts[part] : question.parts[part].subparts[sub]
}

export function placeLabel(question, place) {
  if (place === "stem") return question.parts.length ? "Shared stem" : "Question"
  if (place.startsWith("o")) return `Option ${question.options[Number(place.slice(1))].letter}`
  const [part, sub] = place.split(".").map(Number)
  return sub === undefined ? `(${letter(part + 1)})` : `(${letter(part + 1)})(${roman(sub + 1)})`
}

export function places(question) {
  return [
    "stem",
    ...question.parts.flatMap((part, i) => [`${i}`, ...part.subparts.map((_, j) => `${i}.${j}`)]),
    ...(question.options || []).map((_, i) => `o${i}`),
  ]
}

/** Labels, diagram ids and open points after a change. The server works them out again in the same way. */
export function tidy(question) {
  let count = 0
  const number = (content) => content.diagrams.map((diagram) => ({ ...diagram, id: `tikz-${(count += 1)}` }))
  const next = { ...question, edited: true, fragments: [], errors: [] }
  next.stem = { ...next.stem, diagrams: number(next.stem) }
  next.parts = next.parts.map((part, i) => ({
    ...part, label: letter(i + 1), diagrams: number(part),
    subparts: part.subparts.map((sub, j) => ({ ...sub, label: roman(j + 1), diagrams: number(sub) })),
  }))
  next.options = next.options && next.options.map((option) => ({ ...option, diagrams: number(option) }))
  if (next.parts.length) next.question_marks = null
  next.needs = needsOf(next)
  return next
}

function needsOf(question) {
  const needs = []
  const add = (kind, key, message, line = null) => needs.push({ id: `${kind}:${key}`, kind, key, message, line })
  question.warnings.forEach((warning, index) => {
    if (warning.severity === "review") add("check", `${warning.code}-${index + 1}`, warning.message, warning.line)
  })
  if (question.type === "mcq") {
    if (!question.stem.text) add("blocked", "stem", "This multiple choice question has no text.")
    if (question.options.length < 2) add("blocked", "options", "This multiple choice question has fewer than two options.")
    question.options.filter(isEmpty).forEach((option) => add("blocked", `option-${option.letter}`, `Option ${option.letter} is empty.`))
    if (question.correct_options.length !== 1) add("correct_option", "correct_option", "The file does not mark the correct answer. Choose it.")
    return needs
  }
  const row = (content, label, shown) => {
    if (!content.text) add("blocked", `text-${label}`, `Part ${shown} has no text.`)
    if (!content.marks) add("marks", label, `Part ${shown} has no marks.`)
  }
  for (const part of question.parts) {
    if (!part.subparts.length) row(part, part.label, `(${part.label})`)
    for (const sub of part.subparts) row(sub, `${part.label}(${sub.label})`, `(${part.label})(${sub.label})`)
  }
  if (!question.parts.length) {
    if (!question.stem.text) add("blocked", "text", "This question has no text.")
    if (!question.question_marks) add("marks", "question", "This question has no marks.")
  }
  return needs
}

/** The question with the teacher's decisions written into it, as a copy that operations may change. */
export function settle(question, decisions = EMPTY_DECISIONS) {
  const next = structuredClone(question)
  const { marks = {}, placements = {}, alts = {}, acknowledged = [] } = decisions || EMPTY_DECISIONS
  const visit = (content) => content.diagrams.forEach((diagram) => {
    if (alts[diagram.id]?.trim()) diagram.alt = alts[diagram.id].trim()
  })
  ;[next.stem, ...next.parts.flatMap((part) => [part, ...part.subparts]), ...(next.options || []), ...next.fragments].forEach(visit)

  next.question_marks = next.question_marks || typed(marks.question)
  for (const part of next.parts) {
    for (const sub of part.subparts) sub.marks = sub.marks || typed(marks[`${part.label}(${sub.label})`])
    const inside = part.subparts.reduce((sum, sub) => sum + (sub.marks || 0), 0)
    if (!part.subparts.length) part.marks = part.marks || typed(marks[part.label])
    else if (part.marks === inside || !question.parts.find((p) => p.label === part.label).subparts.some((sub) => sub.marks)) part.marks = null
  }
  if (next.type === "mcq" && !next.correct_options.length && decisions?.correct_option) next.correct_options = [decisions.correct_option]

  // Loose text goes where the teacher put it. If they have not yet, it becomes a part of its own: visible, and never guessed.
  const find = (label) => {
    const [, part, sub] = /^([a-z]+)(?:\(([a-z]+)\))?$/.exec(label || "") || []
    const i = next.parts.findIndex((p) => p.label === part)
    return [i, sub ? next.parts[i]?.subparts.findIndex((s) => s.label === sub) : undefined]
  }
  for (const fragment of [...next.fragments].reverse()) {
    const choice = placements[fragment.id]
    const own = { text: fragment.text, diagrams: fragment.diagrams }
    const [i, j] = find(choice === "next" ? fragment.next : fragment.previous)
    if (choice === "exclude") continue
    if (choice === "stem" || i < 0) next.stem = join(next.stem, own)
    else if (choice === "previous" || choice === "next") {
      const target = j === undefined ? next.parts[i] : next.parts[i].subparts[j]
      Object.assign(target, choice === "previous" ? join(target, own) : join(own, target))
    } else {
      const lines = { start_line: fragment.line, end_line: fragment.line }
      if (j === undefined) next.parts.splice(i + 1, 0, { ...own, ...lines, marks: null, subparts: [] })
      else next.parts[i].subparts.splice(j + 1, 0, { ...own, ...lines, marks: null })
    }
  }
  next.fragments = []
  next.dismissed = acknowledged
  next.warnings = [
    ...next.warnings
      .filter((warning, index) => !acknowledged.includes(`check:${warning.code}-${index + 1}`))
      .map((warning) => ({ ...warning, severity: warning.severity === "error" ? "review" : warning.severity })),
    ...(next.errors || []).map((error) => ({ ...error, severity: "review" })),
  ]
  next.from = [question.id]
  next.root = question.root || question.id
  return next
}

/** What the server needs to know about a changed question. */
export function toItem({ id, from, root, type, stem, parts, options, correct_options, question_marks, dismissed }) {
  return { id, from, root, type, stem, parts, options, correct_options, question_marks, dismissed: dismissed || [] }
}

// ── splitting ────────────────────────────────────────────────────────────────

/** A question made of some parts of another. One part needs no "(a)": it becomes the question itself. */
function withParts(question, stem, parts) {
  if (parts.length !== 1) return { ...question, stem, parts }
  const [part] = parts
  const own = join(stem, part)
  return part.subparts.length
    ? withParts(question, own, part.subparts.map((sub) => ({ ...sub, subparts: [] })))
    : { ...question, stem: own, parts: [], question_marks: part.marks }
}

const REFERS_BACK = /\bhence\b|\bparts?\s*\(?(?:[a-h]|i{1,3}|iv|v)\)?(?![A-Za-z])|\bprevious\s+(?:part|question|answer)|\byour\s+answer\b|\babove\b/i

/** Does the text lean on another part, as in "Hence" or "use part (a)"? */
export const refersBack = (text) => REFERS_BACK.test(text || "")

function readAgain(parts) {
  const count = parts.filter((part) => [part, ...part.subparts].some((content) => refersBack(content.text))).length
  return count ? ` ${count === 1 ? "One" : count} of the separated parts may refer to another part, so read ${count === 1 ? "it" : "them"} again.` : ""
}

/** Runs an operation with the shared stem, and offers the version without it. */
function stemmed(question, run) {
  const result = run(true)
  if (!isEmpty(question.stem)) result.without = run(false)
  return result
}

const stemNote = (question, withStem, where) => (isEmpty(question.stem) ? "" : withStem ? ` The shared stem was copied to ${where}.` : " The shared stem was left out.")

export function splitAll(question) {
  return stemmed(question, (withStem) => ({
    replace: [question.id],
    next: question.parts.map((part, i) => tidy({
      ...withParts(question, withStem ? question.stem : blank(), [part]), id: i ? newId() : question.id,
    })),
    message: `Split into ${plural(question.parts.length, "question")}.${stemNote(question, withStem, "each")}${readAgain(question.parts.slice(1))}`,
  }))
}

/** Two questions: everything up to part `index`, and everything after it. */
export function splitAfter(question, index) {
  const after = question.parts.slice(index + 1)
  return stemmed(question, (withStem) => ({
    replace: [question.id],
    next: [
      tidy(withParts(question, question.stem, question.parts.slice(0, index + 1))),
      tidy({ ...withParts(question, withStem ? question.stem : blank(), after), id: newId() }),
    ],
    message: `Split into 2 questions.${stemNote(question, withStem, "the second")}${readAgain(after)}`,
  }))
}

/** [what is left of the question, the piece as a part, the text that introduces it] */
function detach(question, place) {
  const [i, j] = place.split(".").map(Number)
  const part = question.parts[i]
  if (j === undefined) return [question.parts.filter((_, at) => at !== i), part, question.stem]
  const subparts = part.subparts.filter((_, at) => at !== j)
  const left = question.parts.flatMap((row, at) => (at !== i ? [row] : subparts.length ? [{ ...row, subparts }] : []))
  return [left, { ...part.subparts[j], subparts: [] }, join(question.stem, part)]
}

const rest = (question, left) => (left.length ? tidy(withParts(question, question.stem, left)) : null)

export function takeOut(question, place) {
  const [left, piece, intro] = detach(question, place)
  return stemmed({ stem: intro }, (withStem) => ({
    replace: [question.id],
    next: [rest(question, left), tidy({ ...withParts(question, withStem ? intro : blank(), [piece]), id: newId() })].filter(Boolean),
    message: `${placeLabel(question, place)} is now its own question.${stemNote({ stem: intro }, withStem, "it")}${readAgain([piece])}`,
  }))
}

// ── joining and moving ───────────────────────────────────────────────────────

/** A question without parts as a question with one, so that more can be added. */
function asParts(question) {
  if (question.parts.length) return question
  const lines = { start_line: question.start_line, end_line: question.end_line }
  return { ...question, stem: blank(), parts: [{ ...question.stem, ...lines, marks: question.question_marks, subparts: [] }], question_marks: null }
}

const sameDiagrams = (a, b) => a.length === b.length && a.every((diagram, i) => diagram.code === b[i].code)

/** Paragraphs both texts start with: the stem of two questions that were split before. */
function sharedStart(a, b) {
  const [left, right] = [a.text.split(/\n{2,}/), b.text.split(/\n{2,}/)]
  let count = 0
  while (count < Math.min(left.length, right.length) - 1 && left[count] === right[count]) count += 1
  if (!count) return null
  const cut = (content, paragraphs, diagrams) => ({ text: paragraphs.slice(count).join("\n\n"), diagrams: content.diagrams.slice(diagrams) })
  let diagrams = 0
  while (diagrams < Math.min(a.diagrams.length, b.diagrams.length) && a.diagrams[diagrams].code === b.diagrams[diagrams].code) diagrams += 1
  return { stem: { text: left.slice(0, count).join("\n\n"), diagrams: a.diagrams.slice(0, diagrams) }, a: cut(a, left, diagrams), b: cut(b, right, diagrams) }
}

/** The second question's parts, with a stem the first does not share kept above them. */
function partsFor(stem, question) {
  if (isEmpty(question.stem) || (question.stem.text === stem.text && sameDiagrams(question.stem.diagrams, stem.diagrams))) return question.parts
  if (question.parts.every((part) => !part.subparts.length)) {
    const lines = { start_line: question.start_line, end_line: question.end_line }
    return [{ ...question.stem, ...lines, marks: null, subparts: question.parts.map(({ subparts, ...part }) => part) }]
  }
  return question.parts.map((part, i) => (i ? part : { ...part, ...join(question.stem, part) }))
}

export function joinQuestions(first, second) {
  const shared = !first.parts.length && !second.parts.length && sharedStart(first.stem, second.stem)
  const one = asParts(shared ? { ...first, stem: shared.a } : first)
  const stem = shared ? shared.stem : one.stem
  // A part of `first` that lost its stem belongs with it again.
  let added
  if (shared) added = asParts({ ...second, stem: shared.b }).parts
  else if (!second.parts.length && stem.text && second.stem.text.startsWith(`${stem.text}\n\n`) && sameDiagrams(second.stem.diagrams.slice(0, stem.diagrams.length), stem.diagrams)) {
    added = asParts({ ...second, stem: { text: second.stem.text.slice(stem.text.length).trim(), diagrams: second.stem.diagrams.slice(stem.diagrams.length) } }).parts
  } else added = second.parts.length ? partsFor(stem, second) : asParts(second).parts
  return {
    replace: [first.id, second.id],
    next: [tidy({
      ...one, stem, parts: [...one.parts, ...added], from: [first.id, second.id], warnings: [...first.warnings, ...second.warnings],
      dismissed: [],
    })],
    message: `Question ${second.number} was joined to question ${first.number}.`,
  }
}

export function moveTo(question, place, target) {
  const [left, piece, intro] = detach(question, place)
  const goal = asParts(target)
  const known = intro.text === goal.stem.text && sameDiagrams(intro.diagrams, goal.stem.diagrams)
  return stemmed({ stem: known ? blank() : intro }, (withStem) => {
    const moved = withStem && !known ? { ...piece, ...join(intro, piece) } : piece
    return {
      replace: left.length ? [question.id, target.id] : [target.id, question.id],
      next: [rest(question, left), tidy({ ...goal, parts: [...goal.parts, moved], from: [target.id, question.id] })].filter(Boolean),
      message: `${placeLabel(question, place)} moved to the end of question ${target.number}.${known ? "" : stemNote({ stem: intro }, withStem, "it")}${readAgain([piece])}`,
    }
  })
}

// ── inside one question ──────────────────────────────────────────────────────

const change = (question, fields, message) => ({ replace: [question.id], next: [tidy({ ...question, ...fields })], message })

/** Replaces the list `place` sits in: the parts, the subparts of one part, or the options. */
function inList(question, place, update) {
  if (place.startsWith("o")) return { options: update(question.options, Number(place.slice(1))).map((option, i) => ({ ...option, letter: letter(i + 1).toUpperCase() })) }
  const [i, j] = place.split(".").map(Number)
  if (j === undefined) return { parts: update(question.parts, i) }
  return { parts: question.parts.map((part, at) => (at === i ? { ...part, subparts: update(part.subparts, j) } : part)) }
}

const put = (question, place, fields) => (place === "stem"
  ? { stem: { ...question.stem, ...fields } }
  : inList(question, place, (rows, at) => rows.map((row, index) => (index === at ? { ...row, ...fields } : row))))

export const setText = (question, place, text) => change(question, put(question, place, { text: text.trim() }), "Text changed.")

export const setMarks = (question, place, value) => change(
  question, place === "stem" ? { question_marks: typed(value) } : put(question, place, { marks: typed(value) }), "Marks changed."
)

export function shift(question, place, step) {
  return change(question, inList(question, place, (rows, at) => {
    const next = [...rows]
    ;[next[at], next[at + step]] = [next[at + step], next[at]]
    return next
  }), `${placeLabel(question, place)} moved ${step < 0 ? "up" : "down"}.`)
}

export function remove(question, place) {
  const message = `${placeLabel(question, place)} was removed.`
  if (place.startsWith("o")) {
    const { options } = inList(question, place, (rows, at) => rows.filter((_, index) => index !== at))
    const gone = question.options[Number(place.slice(1))].letter
    const correct = question.options.filter((option) => option.letter !== gone).findIndex((option) => question.correct_options.includes(option.letter))
    return change(question, { options, correct_options: correct < 0 ? [] : [options[correct].letter] }, message)
  }
  const [left] = detach(question, place)
  const next = left.length ? rest(question, left) : tidy({ ...question, parts: [], question_marks: null })
  return { replace: [question.id], next: [next], message }
}

/** Two neighbouring parts that are really one. */
export function mergeUp(question, place) {
  return change(question, inList(question, place, (rows, at) => rows.flatMap((row, index) => {
    if (index === at) return []
    return index === at - 1 ? [{ ...row, ...join(row, rows[at]), marks: addMarks(row.marks, rows[at].marks) }] : [row]
  })), `${placeLabel(question, place)} was merged into the part above.`)
}

/** (a), (b) -> (a)(i), (a)(ii) */
export function nest(question, index) {
  const [above, part] = [question.parts[index - 1], question.parts[index]]
  const strip = ({ subparts, ...row }) => row
  const grouped = above.subparts.length
    ? { ...above, subparts: [...above.subparts, strip(part)] }
    : { ...strip(above), ...blank(), marks: null, subparts: [strip(above), strip(part)] }
  return change(question, { parts: question.parts.flatMap((row, at) => (at === index ? [] : at === index - 1 ? [grouped] : [row])) },
    `(${letter(index + 1)}) is now a subpart of (${letter(index)}).`)
}

/** (a)(i), (a)(ii) -> (a), (b). Their introduction stays with the first. */
export function unnest(question, index) {
  const { subparts, ...part } = question.parts[index]
  const rows = subparts.map((sub, i) => ({ ...sub, ...(i ? {} : join(part, sub)), subparts: [] }))
  return change(question, { parts: question.parts.flatMap((row, at) => (at === index ? rows : [row])) }, "The subparts are now parts.")
}

export function addPart(question, text) {
  const goal = asParts(question)
  const lines = { start_line: question.start_line, end_line: question.end_line }
  return change(goal, { parts: [...goal.parts, { ...blank(), ...lines, text: text.trim(), marks: null, subparts: [] }] }, `(${letter(goal.parts.length + 1)}) was added.`)
}

export const addOption = (question, text) => change(
  question, { options: [...question.options, { ...blank(), text: text.trim(), letter: letter(question.options.length + 1).toUpperCase() }] }, "An option was added."
)

export const setCorrect = (question, option) => change(question, { correct_options: [option] }, `Option ${option} is marked as correct.`)

export function moveDiagram(question, from, id, to) {
  const source = contentAt(question, from)
  const diagram = source.diagrams.find((item) => item.id === id)
  const without = { ...question, ...put(question, from, { diagrams: source.diagrams.filter((item) => item !== diagram) }) }
  if (to === "remove") return change(without, {}, "The diagram was removed.")
  return change(without, put(without, to, { diagrams: [...contentAt(without, to).diagrams, diagram] }), `The diagram moved to ${placeLabel(question, to)}.`)
}

// ── one text that holds several parts ────────────────────────────────────────

/** Is this point between words, rather than inside maths, braces or an environment? */
export function isWhole(text) {
  const plain = text.replace(/\\[\\${}%]/g, "")
  const count = (pattern) => (plain.match(pattern) || []).length
  return count(/\$/g) % 2 === 0 && count(/\{/g) === count(/\}/g) && count(/\\begin\{/g) === count(/\\end\{/g)
    && count(/\\\(/g) === count(/\\\)/g) && count(/\\\[/g) === count(/\\\]/g)
}

/** New parts (or subparts, under a part) made from text that was all in one place. `marks` = of the text that stays. */
function insertParts(question, place, before, texts) {
  const lines = { start_line: question.start_line, end_line: question.end_line }
  const rows = texts.map((text) => ({ ...blank(), ...lines, text, marks: null, subparts: [] }))
  if (place === "stem") {
    if (!question.parts.length) rows[0].marks = rows.length === 1 || !before ? question.question_marks : null
    // Nothing is left to share: its diagrams belong to the first part.
    if (!before) rows[0].diagrams = question.stem.diagrams
    return { stem: before ? { ...question.stem, text: before } : blank(), parts: [...rows, ...question.parts], question_marks: null }
  }
  const [i, j] = place.split(".").map(Number)
  if (j === undefined && question.parts[i].subparts.length) {
    const part = question.parts[i]
    return { parts: question.parts.map((row, at) => (at === i ? { ...part, text: before, subparts: [...rows, ...part.subparts] } : row)) }
  }
  return inList(question, place, (list, at) => list.flatMap((row, index) => (index === at ? [{ ...row, text: before }, ...rows] : [row])))
}

/** Everything after the cursor becomes a new part. null = the cursor is not at a usable point. */
export function splitText(question, place, text, cursor) {
  const [before, after] = [text.slice(0, cursor).trim(), text.slice(cursor).trim()]
  if (!after || !isWhole(text.slice(0, cursor)) || (!before && place !== "stem")) return null
  return change(question, insertParts(question, place, before, [after]), "The text was split into parts.")
}

/** {before, items} of the first numbered list in a text, or null. */
export function numberedList(text) {
  const start = /\\begin\{enumerate\}(?:\s*\[[^\]]*\])?/.exec(text || "")
  if (!start) return null
  const token = /\\(begin|end)\{[^{}]*\}|\\item(?![A-Za-z])(?:\s*\[[^\]]*\])?/g
  token.lastIndex = start.index + start[0].length
  const items = []
  let depth = 1
  let from = null
  for (let match = token.exec(text); match; match = token.exec(text)) {
    const closing = match[1] === "end"
    if (match[1]) depth += closing ? -1 : 1
    if ((closing && depth === 0) || (!match[1] && depth === 1)) {
      if (from !== null) items.push(text.slice(from, match.index).trim())
      from = match.index + match[0].length
    }
    if (depth === 0) {
      const after = text.slice(from).trim()
      if (items.length < 2 || items.some((item) => !item)) return null
      if (after) items[items.length - 1] = joinText(items[items.length - 1], after)
      return { before: text.slice(0, start.index).trim(), items }
    }
  }
  return null
}

/** A list typed inside the text becomes real parts, which can then be split, moved and marked. */
export function listToParts(question, place) {
  const list = numberedList(contentAt(question, place).text)
  const [i, j] = place === "stem" ? [] : place.split(".").map(Number)
  if (!list || j !== undefined) return null
  const message = `The list is now ${plural(list.items.length, place === "stem" ? "part" : "subpart")}. Each needs its marks.`
  if (place === "stem") {
    const { question_marks, ...plain } = question
    return change(question, insertParts({ ...plain, question_marks: null }, "stem", list.before, list.items), message)
  }
  const part = question.parts[i]
  const lines = { start_line: part.start_line, end_line: part.end_line }
  const subparts = list.items.map((text) => ({ ...blank(), ...lines, text, marks: null }))
  return change(question, { parts: question.parts.map((row, at) => (at === i ? { ...part, text: list.before, marks: null, subparts: [...subparts, ...part.subparts] } : row)) }, message)
}

// ── the list of questions ────────────────────────────────────────────────────

/** The list right after a change, before the server has answered. */
export function replaceQuestions(questions, replace, next) {
  const at = questions.findIndex((question) => replace.includes(question.id))
  const waiting = new Map(next.map((question) => [question.id, question]))
  const result = []
  // A question that stays keeps its place; a new one follows the one before it.
  const flush = (id) => {
    let index = next.findIndex((question) => question.id === id)
    do {
      result.push(next[index])
      waiting.delete(next[index].id)
      index += 1
    } while (index < next.length && !replace.includes(next[index].id))
  }
  questions.forEach((question, index) => {
    if (!replace.includes(question.id)) result.push(question)
    else if (waiting.has(question.id)) flush(question.id)
    if (index === at) while (waiting.size && !replace.includes([...waiting.keys()][0])) flush([...waiting.keys()][0])
  })

  const groups = new Map()
  for (const question of result) {
    const root = question.root || question.id
    groups.set(root, [...(groups.get(root) || []), question.id])
  }
  return result.map((question) => {
    if (!question.edited) return question
    const group = groups.get(question.root || question.id)
    const base = String(question.number).split(".")[0]
    const number = group.length > 1 ? `${base}.${group.indexOf(question.id) + 1}` : base
    return String(question.number) === number ? question : { ...question, number }
  })
}
