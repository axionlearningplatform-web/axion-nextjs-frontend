"use client"

import ReactMarkdown from "react-markdown"
import rehypeKatex from "rehype-katex"
import remarkMath from "remark-math"

import { BOOKLET_MACROS, formatQuestionText } from "@/lib/questionText"
import { cn } from "@/lib/utils"

function prepareMarkdown(value) {
  return String(value || "")
    .replace(/\r\n?/g, "\n")
    .replace(/\\textbf\{([^{}]*)\}/g, "**$1**")
    .replace(/\\textit\{([^{}]*)\}/g, "*$1*")
    .replace(/\\\[((?:.|\n)*?)\\\]/g, (_, expression) => `$$\n${expression.trim()}\n$$`)
    .replace(/\\\((.+?)\\\)/g, (_, expression) => `$${expression.trim()}$`)
    .split("\n")
    .map((line) => {
      const trimmedRight = line.replace(/\s+$/g, "")
      return trimmedRight.replace(
        /^(\s*)\*\*(\d+)\.\s+(.+?)\*\*$/,
        "$1$2. **$3**"
      )
    })
    .join("\n")
    .replace(/(?<!\n)\n(?!\n)/g, "  \n")
}

function latexFirstPrepare(value) {
  const raw = String(value || "")
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes("$$")) return raw
  if (trimmed.startsWith("\\begin") && !trimmed.startsWith("$")) {
    return `\n$$\n${trimmed}\n$$\n`
  }
  return raw
}

export function MarkdownMath({ children, className }) {
  const markdown = prepareMarkdown(latexFirstPrepare(formatQuestionText(children, { markdown: true })))

  return (
    <div className={cn("axion-question-math prose prose-invert max-w-none text-[#eee9e4]", className)}>
      <ReactMarkdown
        remarkPlugins={[remarkMath]}
        rehypePlugins={[[rehypeKatex, { macros: BOOKLET_MACROS, strict: "ignore" }]]}
        components={{
          p: ({ children: nodeChildren }) => (
            <p className="my-4 first:mt-0 last:mb-0">{nodeChildren}</p>
          ),
          ol: ({ children: nodeChildren }) => (
            <ol className="my-5 list-outside list-decimal space-y-1.5 pl-6">
              {nodeChildren}
            </ol>
          ),
          ul: ({ children: nodeChildren }) => (
            <ul className="my-5 list-outside list-disc space-y-1.5 pl-6">
              {nodeChildren}
            </ul>
          ),
          li: ({ children: nodeChildren }) => (
            <li className="pl-1 marker:text-[#8f8982]">{nodeChildren}</li>
          ),
          strong: ({ children: nodeChildren }) => (
            <strong className="font-semibold text-[#f3ede6]">{nodeChildren}</strong>
          ),
          em: ({ children: nodeChildren }) => (
            <em className="italic text-[#efe4da]">{nodeChildren}</em>
          ),
          code: ({ children: nodeChildren }) => (
            <code className="whitespace-pre-wrap break-words">{nodeChildren}</code>
          ),
        }}
      >
        {markdown}
      </ReactMarkdown>
    </div>
  )
}
