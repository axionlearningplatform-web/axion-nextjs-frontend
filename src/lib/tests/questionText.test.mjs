import assert from "node:assert/strict"
import test from "node:test"

import katex from "katex"

import { KATEX_RENDER_OPTIONS } from "../questionFieldLatex.js"
import { parseLatexPreviewSegments } from "../latexSegmentParser.js"
import { BOOKLET_MACROS, formatQuestionText, optionHasContent, optionsGridClass, partLabel, partVisuals, splitMath } from "../questionText.js"

test("part labels", () => {
  assert.equal(partLabel("a"), "(a)")
  assert.equal(partLabel("b(ii)"), "(b)(ii)")
  assert.equal(partLabel("", 2), "(c)")
  assert.deepEqual(partVisuals({ tikz_visuals: [{ id: 1, placement: "lead" }, { id: 2 }] }), {
    lead: [{ id: 1, placement: "lead" }],
    own: [{ id: 2 }],
  })
})

test("a multiple choice option is text, a diagram, or both", () => {
  assert.equal(optionHasContent({ text: " " }), false)
  assert.equal(optionHasContent({ text: "", tikz_visuals: [{ code: " ", svg: "" }] }), false)
  assert.equal(optionHasContent({ text: "$1$" }), true)
  assert.equal(optionHasContent({ text: "", tikz_visuals: [{ code: "\\draw;" }] }), true)
  assert.equal(optionHasContent({ tikz_visuals: [{ kind: "svg", svg: "<svg/>" }] }), true)
  assert.equal(optionsGridClass([{ text: "a" }, { text: "b", tikz_visuals: [] }]), "")
  assert.equal(optionsGridClass([{ text: "a" }, { tikz_visuals: [{ svg: "<svg/>" }] }]), "sm:grid-cols-2")
})

test("maths is never touched", () => {
  const maths = ["$x~y \\\\ z$", "$$a -- b$$", "\\[a\\par b\\]", "\\begin{align*} a &= b \\\\ c &= d \\end{align*}"]
  for (const value of maths) assert.equal(formatQuestionText(value), value)
  assert.deepEqual(splitMath("\\$3 and $x$").map((p) => p.math), [false, true])
  assert.equal(splitMath("cost \\$3 to \\$5").length, 1)
})

test("text-mode LaTeX reads as text", () => {
  assert.equal(formatQuestionText("One\\par two\\\\[2pt]three~four"), "One\n\ntwo\nthree four")
  assert.equal(formatQuestionText("``Quote'' 1--2 \\ldots"), "“Quote” 1–2 …")
  assert.equal(formatQuestionText("Plain text - and $x--1$"), "Plain text - and $x--1$")
})

test("lists and tables", () => {
  assert.equal(
    formatQuestionText("Do:\n\\begin{enumerate}\n\\item $x$\n\\item y\n\\begin{itemize}\\item z\\end{itemize}\n\\end{enumerate}").trim(),
    "Do:\n\n1. $x$\n2. y\n\n- z"
  )
  const table = formatQuestionText("\\begin{tabular}{|c|c|}\\hline A & $x^2$ \\\\ \\hline 1 & 50\\% \\\\ \\hline\\end{tabular}").trim()
  assert.match(table, /^\$\$.*\$\$$/)
  katex.renderToString(table.slice(2, -2), { throwOnError: true })
})

test("display maths gets its own block for markdown", () => {
  assert.equal(formatQuestionText("Let $$x=1$$ now", { markdown: true }), "Let \n\n$$\nx=1\n$$\n\n now")
})

test("escaped characters in the editor preview", () => {
  const segments = parseLatexPreviewSegments("Save 50\\% of \\$3 when $x=\\$1$ and \\textbf{now}")
  assert.deepEqual(segments.map((s) => [s.type, s.value]), [
    ["text", "Save 50\\% of \\$3 when "], ["inline", "x=\\$1"], ["text", " and "], ["inline", "\\textbf{now}"],
  ])
})

test("booklet macros render", () => {
  const uses = { "\\vect": 1, "\\bugvect": 1, "\\vech": 1, "\\vecmag": 1, "\\CIS": 1, "\\asin": 1, "\\acos": 1, "\\atan": 1, "\\proj": 2, "\\perpp": 2, "\\vectwo": 2, "\\nPr": 2, "\\nCr": 2, "\\vecthree": 3 }
  for (const name of Object.keys(BOOKLET_MACROS)) {
    katex.renderToString(`${name}${"{a}".repeat(uses[name] || 0)}`, { ...KATEX_RENDER_OPTIONS, throwOnError: true })
  }
})
