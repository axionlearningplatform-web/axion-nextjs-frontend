import assert from "node:assert/strict"
import test from "node:test"

import * as edit from "../importEdit.js"

const d = (code) => ({ id: "x", code })
const part = (text, marks = 1, subparts = [], diagrams = []) => ({ text, marks, diagrams, subparts, start_line: 1, end_line: 1 })
const question = (stem, parts, extra = {}) => {
  const q = {
    id: "p#1", number: 3, type: "saq", stem: { text: stem, diagrams: [] }, parts, options: null, correct_options: [], question_marks: null,
    fragments: [], warnings: [], errors: [], start_line: 1, end_line: 9, ...extra,
  }
  q.parts.forEach((p, i) => { p.label = edit.letter(i + 1); p.subparts.forEach((s, j) => { s.label = edit.roman(j + 1) }) })
  return edit.settle(q)
}
const texts = (q) => [q.stem.text, ...q.parts.map((p) => (p.subparts.length ? [p.text, ...p.subparts.map((s) => s.text)] : p.text))]

test("splitting every part gives standalone questions with the stem", () => {
  const q = question("Sketch.", [part("A", 1), part("Hence B", 2), part("C", null, [part("i", 1), part("ii", 2)])])
  q.stem.diagrams = [d("stem")]
  q.parts[0].diagrams = [d("own")]
  const result = edit.splitAll(q)
  assert.deepEqual(result.next.map(texts), [["Sketch.\n\nA"], ["Sketch.\n\nHence B"], ["Sketch.\n\nC", "i", "ii"]])
  assert.deepEqual(result.next.map((n) => n.question_marks), [1, 2, null])
  assert.deepEqual(result.next[0].stem.diagrams.map((x) => [x.id, x.code]), [["tikz-1", "stem"], ["tikz-2", "own"]])
  assert.equal(result.next[0].id, "p#1")
  assert.equal(new Set(result.next.map((n) => n.id)).size, 3)
  assert.match(result.message, /3 questions.*copied to each.*One of the separated parts may refer/)
  assert.deepEqual(result.without.next.map((n) => n.stem.text), ["A", "Hence B", "C"])
  assert.equal(edit.splitAll(question("", [part("A"), part("B")])).without, undefined)
})

test("splitting at a point, and taking one part out", () => {
  const q = question("S", [part("A"), part("B"), part("C")])
  assert.deepEqual(edit.splitAfter(q, 0).next.map(texts), [["S\n\nA"], ["S", "B", "C"]])
  assert.deepEqual(edit.takeOut(q, "1").next.map(texts), [["S", "A", "C"], ["S\n\nB"]])
  const deep = question("S", [part("lead", null, [part("i"), part("ii")]), part("B")])
  assert.deepEqual(edit.takeOut(deep, "0.1").next.map(texts), [["S", ["lead", "i"], "B"], ["S\n\nlead\n\nii"]])
  assert.deepEqual(texts(q), ["S", "A", "B", "C"]) // the input is never changed
})

test("joining undoes a split, and keeps a different stem", () => {
  const [a, b] = edit.splitAll(question("S", [part("A", 1), part("B", 2)])).next
  const joined = edit.joinQuestions(a, b).next[0]
  assert.deepEqual([texts(joined), joined.parts.map((p) => p.marks)], [["S", "A", "B"], [1, 2]])
  const third = { ...edit.splitAll(question("S", [part("C"), part("D")])).next[0], id: "q-third" }
  assert.deepEqual(texts(edit.joinQuestions(joined, third).next[0]), ["S", "A", "B", "C"])
  const other = question("T", [part("C"), part("D")], { id: "p#2" })
  const all = edit.joinQuestions(joined, other)
  assert.deepEqual(texts(all.next[0]), ["S", "A", "B", ["T", "C", "D"]])
  assert.deepEqual(all.next[0].from, ["p#1", "p#2"])
})

test("moving a part to another question brings its stem, unless it is the same", () => {
  const q = question("S", [part("A"), part("B"), part("C")])
  const result = edit.moveTo(q, "1", question("T", [part("X")], { id: "p#2" }))
  assert.deepEqual(result.next.map(texts), [["S", "A", "C"], ["T", "X", "S\n\nB"]])
  assert.deepEqual(result.without.next.map(texts)[1], ["T", "X", "B"])
  assert.deepEqual(texts(edit.moveTo(q, "1", question("S", [part("X"), part("Y")], { id: "p#2" })).next[1]), ["S", "X", "Y", "B"])
  const lone = edit.moveTo(question("", [part("Only")]), "0", question("T", [part("X")], { id: "p#2" }))
  assert.deepEqual(lone.next.map((n) => n.id), ["p#2"])
})

test("changes inside a question", () => {
  const q = question("S", [part("A", 1), part("B", 2), part("C", 3)])
  const one = (result) => result.next[0]
  assert.deepEqual(texts(one(edit.shift(q, "2", -1))), ["S", "A", "C", "B"])
  assert.deepEqual(texts(one(edit.remove(q, "0"))), ["S", "B", "C"])
  const merged = one(edit.mergeUp(q, "1"))
  assert.deepEqual([texts(merged), merged.parts[0].marks], [["S", "A\n\nB", "C"], 3])
  const nested = one(edit.nest(q, 1))
  assert.deepEqual(texts(nested), ["S", ["", "A", "B"], "C"])
  assert.deepEqual(texts(one(edit.unnest(nested, 0))), ["S", "A", "B", "C"])
  const added = one(edit.addPart(question("Plain", [], { question_marks: 4 }), "New"))
  assert.deepEqual([texts(added), added.parts.map((p) => p.marks)], [["", "Plain", "New"], [4, null]])
  assert.deepEqual(added.needs.map((n) => n.id), ["marks:b"])
  const alone = one(edit.remove(one(edit.remove(q, "0")), "0"))
  assert.deepEqual([texts(alone), alone.question_marks], [["S\n\nC"], 3])
})

test("diagrams can be moved and removed", () => {
  const q = edit.tidy(question("S", [part("A", 1, [], [d("one")]), part("B")]))
  const moved = edit.moveDiagram(q, "0", "tikz-1", "1").next[0]
  assert.deepEqual(moved.parts.map((p) => p.diagrams.map((x) => x.code)), [[], ["one"]])
  assert.equal(edit.moveDiagram(q, "0", "tikz-1", "remove").next[0].parts[0].diagrams.length, 0)
})

test("text that holds several parts", () => {
  const q = question("Solve. Then $x+1$ draw it.", [], { question_marks: 3 })
  const text = q.stem.text
  const result = edit.splitText(q, "stem", text, text.indexOf("Then")).next[0]
  assert.deepEqual([texts(result), result.parts[0].marks], [["Solve.", "Then $x+1$ draw it."], 3])
  assert.equal(edit.splitText(q, "stem", text, text.indexOf("+")), null)
  assert.equal(edit.splitText(q, "stem", text, text.length), null)
  const again = edit.splitText(result, "0", result.parts[0].text, result.parts[0].text.indexOf("draw")).next[0]
  assert.deepEqual([texts(again), again.parts.map((p) => p.marks)], [["Solve.", "Then $x+1$", "draw it."], [3, null]])

  const list = "Find:\n\\begin{enumerate}[(a)]\n\\item one\n\\item[b)] two \\begin{itemize}\\item in\\end{itemize}\n\\end{enumerate} Show working."
  const made = edit.listToParts(question(list, [], { question_marks: 4 }), "stem").next[0]
  assert.deepEqual(texts(made), ["Find:", "one", "two \\begin{itemize}\\item in\\end{itemize}\n\nShow working."])
  assert.equal(made.needs.length, 2)
  assert.equal(edit.numberedList("\\begin{itemize}\\item a\\item b\\end{itemize}"), null)
  assert.equal(edit.numberedList("\\begin{enumerate}\\item a\\item b"), null)
})

test("decisions are written into the question before it changes", () => {
  const raw = {
    id: "p#1", number: 1, type: "saq", stem: { text: "S", diagrams: [{ id: "tikz-1", code: "c" }] }, question_marks: null, options: null, correct_options: [],
    parts: [{ ...part("A", null), label: "a" }, { ...part("B", 5, [{ ...part("i", 2), label: "i" }, { ...part("ii", 3), label: "ii" }]), label: "b" }],
    fragments: [{ id: "fragment-1", text: "Loose", diagrams: [], previous: "a", next: "b", line: 4 }],
    warnings: [{ code: "x", severity: "review", message: "m", line: 1 }, { code: "y", severity: "error", message: "n", line: 1 }], errors: [],
  }
  const done = edit.settle(raw, { marks: { a: "2" }, placements: { "fragment-1": "next" }, alts: { "tikz-1": " Alt " }, acknowledged: ["check:x-1"] })
  assert.deepEqual(texts(done), ["S", "A", ["Loose\n\nB", "i", "ii"]])
  assert.deepEqual([done.parts[0].marks, done.parts[1].marks, done.stem.diagrams[0].alt], [2, null, "Alt"])
  assert.deepEqual(done.warnings.map((w) => [w.code, w.severity]), [["y", "review"]])
  // Undecided text is never dropped or guessed: it stands on its own until the teacher deals with it.
  assert.deepEqual(texts(edit.settle(raw)), ["S", "A", "Loose", ["B", "i", "ii"]])
  assert.equal(raw.parts[0].marks, null)
})

test("multiple choice options", () => {
  const option = (letter) => ({ letter, text: letter.toLowerCase(), diagrams: [] })
  const q = question("Pick", [], { type: "mcq", options: ["A", "B", "C"].map(option), correct_options: ["C"] })
  const fewer = edit.remove(q, "o0").next[0]
  assert.deepEqual([fewer.options.map((o) => o.letter + o.text), fewer.correct_options], [["Ab", "Bc"], ["B"]])
  assert.deepEqual(edit.remove(q, "o2").next[0].correct_options, [])
  assert.equal(edit.addOption(q, "new").next[0].options[3].letter, "D")
})

test("the list keeps its order and booklet numbers", () => {
  const list = [1, 2, 3].map((number) => ({ id: `p#${number}`, number }))
  const piece = (id, root = "p#2", number = 2) => ({ id, root, number, edited: true })
  const split = edit.replaceQuestions(list, ["p#2"], [piece("p#2"), piece("q-a"), piece("q-b")])
  assert.deepEqual(split.map((q) => [q.id, String(q.number)]), [["p#1", "1"], ["p#2", "2.1"], ["q-a", "2.2"], ["q-b", "2.3"], ["p#3", "3"]])
  const twice = edit.replaceQuestions(split, ["p#2"], [piece("p#2"), piece("q-c")])
  assert.deepEqual(twice.map((q) => q.id), ["p#1", "p#2", "q-c", "q-a", "q-b", "p#3"])
  assert.deepEqual(edit.replaceQuestions(split, ["p#2", "q-a", "q-b"], [list[1]]), list)
  const moved = edit.replaceQuestions(list, ["p#1", "p#3"], [piece("p#1", "p#1", 1), piece("p#3", "p#3", 3)])
  assert.deepEqual(moved.map((q) => q.id), ["p#1", "p#2", "p#3"])
})

test("references to other parts are noticed", () => {
  for (const text of ["Hence find $x$", "Use part (a) to", "your answer", "using parts a and b"]) assert.ok(edit.refersBack(text), text)
  for (const text of ["Sketch $y=x$", "a particle moves", "part of the graph"]) assert.ok(!edit.refersBack(text), text)
})
