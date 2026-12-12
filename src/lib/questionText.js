/**
 * Display-only helpers for question text and parts, shared by the editor preview, the booklet
 * import and the student pages. Stored LaTeX is never changed.
 */

/** KaTeX macros from the ACE Maths booklets. */
export const BOOKLET_MACROS = {
  "\\vect": "\\utilde{#1}",
  "\\bugvect": "\\utilde{#1}",
  "\\vech": "\\overrightharpoon{#1}",
  "\\vecmag": "\\left|\\overrightharpoon{#1}\\right|",
  "\\proj": "\\text{proj}_{\\utilde{#2}}\\,\\utilde{#1}",
  "\\perpp": "\\text{perp}_{\\utilde{#2}}\\,\\utilde{#1}",
  "\\ihat": "\\utilde{i}",
  "\\jhat": "\\utilde{j}",
  "\\khat": "\\utilde{k}",
  "\\vectwo": "\\begin{pmatrix}#1\\\\#2\\end{pmatrix}",
  "\\vecthree": "\\begin{pmatrix}#1\\\\#2\\\\#3\\end{pmatrix}",
  "\\CIS": "\\cos #1 + i\\sin #1",
  "\\cis": "\\operatorname{cis}",
  "\\Arg": "\\operatorname{Arg}",
  "\\nPr": "{}^{#1}\\!P_{#2}",
  "\\nCr": "{}^{#1}\\!C_{#2}",
  "\\asin": "\\sin^{-1}\\left(#1\\right)",
  "\\acos": "\\cos^{-1}\\left(#1\\right)",
  "\\atan": "\\tan^{-1}\\left(#1\\right)",
}

/** "a" -> "(a)", "a(i)" -> "(a)(i)". */
export function partLabel(label, index = 0) {
  const text = String(label || "").trim() || String.fromCharCode(97 + index)
  const open = text.indexOf("(")
  return open > 0 ? `(${text.slice(0, open)})${text.slice(open)}` : `(${text})`
}

/** Diagrams that belong to a part's lead text, and those of the part itself. */
export function partVisuals(part) {
  const visuals = part?.tikz_visuals || []
  return {
    lead: visuals.filter((visual) => visual?.placement === "lead"),
    own: visuals.filter((visual) => visual?.placement !== "lead"),
  }
}

/** A diagram with something to show: TikZ code, or a generated SVG. */
export function hasVisualContent(visual) {
  return Boolean(String(visual?.code || "").trim() || visual?.svg)
}

/** A multiple choice option may be text, a diagram, or both. */
export function optionHasContent(option) {
  return Boolean(String(option?.text || "").trim()) || (option?.tikz_visuals || []).some(hasVisualContent)
}

/** Diagram options sit two to a row on wide screens: A, B over C, D. */
export function optionsGridClass(options) {
  return (options || []).some((option) => (option?.tikz_visuals || []).some(hasVisualContent)) ? "sm:grid-cols-2" : ""
}

const MATH_ENV = "(?:align|gather|equation|eqnarray|multline|alignat|flalign)\\*?|aligned|gathered|split|cases|array|[pbvBV]?matrix|smallmatrix"
const MATH = new RegExp(
  [
    "\\$\\$[\\s\\S]*?\\$\\$",
    "\\\\\\[[\\s\\S]*?\\\\\\]",
    "\\\\\\([\\s\\S]*?\\\\\\)",
    "(?<!\\\\)\\$(?:\\\\[\\s\\S]|[^$\\\\])*\\$",
    `\\\\begin\\{(${MATH_ENV})\\}[\\s\\S]*?\\\\end\\{\\1\\}`,
  ].join("|"),
  "g"
)

/** [{math: bool, text}] in order. An escaped \$ never opens maths. */
export function splitMath(value) {
  const source = String(value || "")
  const out = []
  let position = 0
  for (const match of source.matchAll(MATH)) {
    if (match.index > position) out.push({ math: false, text: source.slice(position, match.index) })
    out.push({ math: true, text: match[0] })
    position = match.index + match[0].length
  }
  if (position < source.length) out.push({ math: false, text: source.slice(position) })
  return out
}

function tableToArray(columns, body) {
  const spec = columns.replace(/[pmbX]\{[^{}]*\}|X/g, "l").replace(/[^lcr|]/g, "") || "l"
  const rows = body
    .split(/\\\\(?:\[[^\]]*\])?/)
    .map((row) => {
      const lines = row.match(/\\hline|\\(?:top|mid|bottom)rule/g) || []
      const cells = row.replace(/\\hline|\\(?:top|mid|bottom)rule/g, "").trim()
      const text = cells ? cells.split(/(?<!\\)&/).map((cell) => `\\text{${cell.trim()}}`).join(" & ") : ""
      return `${lines.map(() => "\\hline ").join("")}${text}`
    })
  return `$$\\begin{array}{${spec}}${rows.join(" \\\\ ").replace(/ \\\\ $/, "")}\\end{array}$$`
}

/** Lists and tables span maths, so they are handled before the text is split. */
function convertBlocks(source) {
  let text = source.replace(
    /\\begin\{tabular\*?\}(?:\[[^\]]*\])?\{((?:[^{}]|\{[^{}]*\})*)\}([\s\S]*?)\\end\{tabular\*?\}/g,
    (_, columns, body) => `\n\n${tableToArray(columns, body)}\n\n`
  )
  const list = /\\begin\{(enumerate|itemize)\}(?:\[[^\]]*\])?((?:(?!\\begin\{(?:enumerate|itemize)\})[\s\S])*?)\\end\{\1\}/
  for (let guard = 0; guard < 20 && list.test(text); guard += 1) {
    text = text.replace(list, (_, kind, body) => {
      let number = 0
      const items = body
        .split(/\\item(?![A-Za-z])\s*/)
        .slice(1)
        .map((item) => {
          const label = item.match(/^\[([^\]]*)\]\s*/)
          number += 1
          const marker = label ? `${label[1]} ` : kind === "enumerate" ? `${number}. ` : "- "
          return `${marker}${item.slice(label ? label[0].length : 0).trim()}`
        })
      return `\n\n${items.join("\n")}\n\n`
    })
  }
  return text
}

function convertText(text) {
  return text
    .replace(/\\(?:begin|end)\{(?:center|flushleft|flushright|quote|quotation)\}/g, "\n\n")
    .replace(/\\par(?![A-Za-z])[ \t]*/g, "\n\n")
    .replace(/\\newline(?![A-Za-z])[ \t]*/g, "\n")
    .replace(/\\\\\*?(?:\[[^\]\n]*\])?[ \t]*\n?/g, "\n")
    .replace(/\\q?quad(?![A-Za-z])[ \t]*/g, " ")
    .replace(/\\(?:ldots|dots|textellipsis)(?![A-Za-z])(?:\{\})?/g, "…")
    .replace(/\\emph\{/g, "\\textit{")
    .replace(/(?<!\\)~/g, " ")
    .replace(/(?<!`)``(?!`)/g, "“")
    .replace(/''/g, "”")
    .replace(/(?<=\w) ?--- ?(?=\w)/g, "—")
    .replace(/(?<=[\w)$])--(?=[\w($])/g, "–")
}

/** Text-mode LaTeX (paragraphs, line breaks, lists, tables, quotes) -> plain text around untouched maths. */
export function formatQuestionText(value, { markdown = false } = {}) {
  const source = String(value ?? "").replace(/\r\n?/g, "\n")
  if (!/[\\~`']|--|\$\$/.test(source)) return source
  return splitMath(convertBlocks(source))
    .map(({ math, text }) => {
      if (!math) return convertText(text)
      if (!markdown) return text
      const display = text.match(/^(?:\$\$([\s\S]*)\$\$|\\\[([\s\S]*)\\\])$/)
      if (display) return `\n\n$$\n${(display[1] ?? display[2]).trim()}\n$$\n\n`
      return text.startsWith("\\begin") ? `\n\n$$\n${text}\n$$\n\n` : text
    })
    .join("")
    .replace(/\n{3,}/g, "\n\n")
}
