"use client"

import { useRef } from "react"
import { Bold, Italic } from "lucide-react"

import { Textarea } from "@/components/ui/textarea"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"

function EditorToolbarButton({
  onClick,
  label,
  shortcut,
  children,
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        type="button"
        className="inline-flex h-7 min-w-7 items-center justify-center rounded-[4px] px-1.5 text-[#6f6258] transition-colors hover:bg-[#1b1713] hover:text-[#dba476]"
        onClick={onClick}
      >
        {children}
      </TooltipTrigger>

      <TooltipContent
        side="top"
        className="rounded-xl border-[#3b2a22] bg-[#171310] text-[#e5e2e1]"
      >
        <div className="flex items-center gap-3">
          <span>{label}</span>

          {shortcut && (
            <kbd className="rounded-md border border-[#4a3a30] bg-[#211913] px-2 py-0.5 text-[11px] text-[#ffb595]">
              {shortcut}
            </kbd>
          )}
        </div>
      </TooltipContent>
    </Tooltip>
  )
}

export function RichTextArea({ value, onValueChange, className, onAfterChange, toolbarHint, ...props }) {
  const textareaRef = useRef(null)

  function applyWrap({ before, after = before, fallback, block = false }) {
    const textarea = textareaRef.current
    if (!textarea) return

    const start = textarea.selectionStart ?? value.length
    const end = textarea.selectionEnd ?? value.length
    const selected = value.slice(start, end)
    let next = value
    let cursorStart = start
    let cursorEnd = end

    if (
      selected &&
      value.slice(start - before.length, start) === before &&
      value.slice(end, end + after.length) === after
    ) {
      next = `${value.slice(0, start - before.length)}${selected}${value.slice(end + after.length)}`
      cursorStart = start - before.length
      cursorEnd = cursorStart + selected.length
    } else if (selected.startsWith(before) && selected.endsWith(after)) {
      const unwrapped = selected.slice(before.length, selected.length - after.length)
      next = `${value.slice(0, start)}${unwrapped}${value.slice(end)}`
      cursorStart = start
      cursorEnd = start + unwrapped.length
    } else {
      const insert = selected.length ? selected : fallback
      const opening = block && start > 0 && value[start - 1] !== "\n" ? `\n\n${before}` : before
      const closing = block && value[end] && value[end] !== "\n" ? `${after}\n\n` : after
      next = `${value.slice(0, start)}${opening}${insert}${closing}${value.slice(end)}`
      cursorStart = start + opening.length
      cursorEnd = cursorStart + insert.length
    }

    onValueChange(next)
    onAfterChange?.()

    requestAnimationFrame(() => {
      textarea.focus()
      textarea.setSelectionRange(cursorStart, cursorEnd)
    })
  }

  function applyRawInsert(insert, cursorOffsetFromEnd = 0) {
    const textarea = textareaRef.current
    if (!textarea) return
    const start = textarea.selectionStart ?? value.length
    const end = textarea.selectionEnd ?? value.length
    const next = value.slice(0, start) + insert + value.slice(end)
    onValueChange(next)
    onAfterChange?.()
    const pos = start + insert.length - cursorOffsetFromEnd
    requestAnimationFrame(() => {
      textarea.focus()
      textarea.setSelectionRange(pos, pos)
    })
  }

  function handleKeyDown(event) {
    const isMac = navigator.platform.toUpperCase().includes("MAC")
    const modifier = isMac ? event.metaKey : event.ctrlKey

    if (modifier && event.key.toLowerCase() === "b") {
      event.preventDefault()
      applyWrap({
        before: "\\textbf{",
        after: "}",
        fallback: "text",
      })
      return
    }

    if (modifier && event.key.toLowerCase() === "i") {
      event.preventDefault()
      applyWrap({
        before: "\\textit{",
        after: "}",
        fallback: "text",
      })
      return
    }

    if (event.key === "Tab") {
      const textarea = textareaRef.current
      if (!textarea) return

      const cursor = textarea.selectionStart
      const before = value.slice(0, cursor)

      const snippets = {
        align: `\\begin{align*}
x &= y \\\\
x + 1 &= 2
\\end{align*}`,

        cases: `\\begin{cases}

\\end{cases}`,

        tikz: `\\begin{tikzpicture}

\\end{tikzpicture}`,

        matrix: `\\begin{bmatrix}

\\end{bmatrix}`,
      }

      for (const key of Object.keys(snippets)) {
        if (before.endsWith(key)) {
          event.preventDefault()
          const replacement = snippets[key]
          const next = value.slice(0, cursor - key.length) + replacement + value.slice(cursor)
          onValueChange(next)
          onAfterChange?.()
          requestAnimationFrame(() => {
            textarea.focus()
            const nl = replacement.indexOf("\n\n")
            const position = cursor - key.length + (nl >= 0 ? nl + 1 : replacement.length)
            textarea.setSelectionRange(position, position)
          })
          return
        }
      }
    }
  }

  return (
    <div className="overflow-hidden rounded-[10px] border border-[#3b2a22]/55 bg-white/[0.035] transition-colors duration-150 focus-within:border-[#7c573a]/55 focus-within:ring-0">
      <TooltipProvider delayDuration={180}>
        <div className="flex flex-wrap items-center gap-0.5 border-b border-[#3b2a22]/55 bg-[#181410]/60 px-3 py-2">
          <EditorToolbarButton
            label="Bold"
            shortcut="⌘B"
            onClick={() =>
              applyWrap({
                before: "\\textbf{",
                after: "}",
                fallback: "text",
              })
            }
          >
            <Bold className="size-4" />
          </EditorToolbarButton>
          <EditorToolbarButton
            label="Italic"
            shortcut="⌘I"
            onClick={() =>
              applyWrap({
                before: "\\textit{",
                after: "}",
                fallback: "text",
              })
            }
          >
            <Italic className="size-4" />
          </EditorToolbarButton>
          <span className="mx-1 h-4 w-px bg-[#3b2a22]/60" />
          <EditorToolbarButton
            label="Align"
            shortcut="align+Tab"
            onClick={() =>
              applyWrap({
                before: "\\begin{align*}\n",
                after: "\n\\end{align*}",
                fallback: "x &= y",
                block: true,
              })
            }
          >
            <span className="font-serif text-[12px]">align</span>
          </EditorToolbarButton>
          <EditorToolbarButton
            label="Fraction"
            onClick={() => applyRawInsert("\\frac{}{}", 3)}
          >
            <span className="font-serif text-[12px]">a/b</span>
          </EditorToolbarButton>
          <EditorToolbarButton label="Sqrt" onClick={() => applyRawInsert("\\sqrt{}", 1)}>
            <span className="font-serif text-[12px]">√</span>
          </EditorToolbarButton>
          <EditorToolbarButton label="Superscript" onClick={() => applyRawInsert("^{}")}>
            <span className="font-serif text-[11px]">xⁿ</span>
          </EditorToolbarButton>
          <EditorToolbarButton label="Subscript" onClick={() => applyRawInsert("_{}")}>
            <span className="font-serif text-[11px]">xₙ</span>
          </EditorToolbarButton>
          <span className="mx-1 h-4 w-px bg-[#3b2a22]/60" />
          <EditorToolbarButton label="Sum" onClick={() => applyRawInsert("\\sum ")}>
            <span className="font-serif text-[12px]">∑</span>
          </EditorToolbarButton>
          <EditorToolbarButton label="Integral" onClick={() => applyRawInsert("\\int ")}>
            <span className="font-serif text-[12px]">∫</span>
          </EditorToolbarButton>
          <span className="mx-1 h-4 w-px bg-[#3b2a22]/60" />
          <EditorToolbarButton
            label="Cases"
            onClick={() =>
              applyWrap({
                before: "\\begin{cases}\n",
                after: "\n\\end{cases}",
                fallback: "x & x<0\\\\\n0 & \\text{otherwise}",
                block: true,
              })
            }
          >
            <span className="font-serif text-[11px]">{`{`}</span>
          </EditorToolbarButton>
          <EditorToolbarButton
            label="Matrix"
            onClick={() =>
              applyWrap({
                before: "\\begin{bmatrix}\n",
                after: "\n\\end{bmatrix}",
                fallback: "a & b\\\\\nc & d",
                block: true,
              })
            }
          >
            <span className="font-serif text-[11px]">[]</span>
          </EditorToolbarButton>
          <EditorToolbarButton
            label="Colour"
            onClick={() => applyRawInsert("\\textcolor{red}{}", 1)}
          >
            <span className="font-serif text-[11px]">RGB</span>
          </EditorToolbarButton>
          <EditorToolbarButton label="Boxed" onClick={() => applyRawInsert("\\boxed{}", 1)}>
            <span className="font-serif text-[11px]">▢</span>
          </EditorToolbarButton>
          <EditorToolbarButton label="Greek θ" onClick={() => applyRawInsert("\\theta")}>
            <span className="font-serif text-[11px]">θ</span>
          </EditorToolbarButton>
          <span className="ml-auto min-w-0 text-[10px] tracking-[0.04em] text-[#6f6258]">
            {toolbarHint || "LaTeX-first · preview wraps math"}
          </span>
        </div>
        <Textarea
          ref={textareaRef}
          onKeyDown={handleKeyDown}
          className={cn(
            "rounded-none border-0 bg-transparent px-4 py-3 text-[15px] leading-relaxed text-[#e0d8d0] placeholder:italic placeholder:text-[#4f4945] focus-visible:ring-0",
            className
          )}
          value={value}
          onChange={(event) => {
            onValueChange(event.target.value)
            onAfterChange?.()
          }}
          {...props}
        />
      </TooltipProvider>
    </div>
  )
}
