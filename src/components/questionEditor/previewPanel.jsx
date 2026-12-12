//Preview Editor
"use client"

import { memo, useEffect, useMemo, useState } from "react"

import {
  Card,
  CardContent,
} from "@/components/ui/card"
import { hasVisualContent, optionsGridClass, partLabel, partVisuals } from "@/lib/questionText"
import { uniqueSvgIds } from "@/lib/svgIds"
import { cn } from "@/lib/utils"
import { LatexSegmentPreview } from "@/components/questionEditor/LatexSegmentPreview"

const TIKZ_PREVIEW_URL = `/api/questions/tikz/preview/`

function AttachmentPreview({ attachment }) {
  if (!attachment?.data_url) return null

  return (
    <figure className="mx-auto my-5 max-w-full overflow-hidden rounded-[6px] border border-[#3c2c24] bg-[#14110e]">
      {attachment.mime_type?.startsWith("image/") && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          alt={attachment.caption || attachment.name || "Question attachment"}
          className="mx-auto max-h-[260px] w-full object-contain"
          src={attachment.data_url}
        />
      )}
      {(attachment.caption || attachment.name) && (
        <figcaption className="border-t border-[#3c2c24] px-4 py-2 text-[11px] text-[#6f6258]">
          {attachment.caption || attachment.name}
        </figcaption>
      )}
    </figure>
  )
}

function DiagramSvg({ svg }) {
  if (!svg) return null

  return (
    <figure className="mx-auto my-6 flex w-full max-w-full justify-center overflow-x-auto">
      <div
        className="flex w-full min-w-0 justify-center text-center [&_svg]:!mx-auto [&_svg]:!block [&_svg]:h-auto [&_svg]:max-h-[320px] [&_svg]:max-w-full [&_svg]:shrink-0"
        dangerouslySetInnerHTML={{ __html: uniqueSvgIds(svg) }}
      />
    </figure>
  )
}

function TikzPreviewStatus({ children }) {
  return (
    <div className="my-6 flex min-h-[92px] w-full items-center justify-center rounded-[8px] border border-[#3c2c24] bg-[#15100d] px-5 py-5 text-center text-[15px] font-medium text-[#c99f7d] shadow-inner shadow-black/20">
      <span className="mr-2.5 size-1.5 animate-pulse rounded-full bg-[#c8864a]" />
      {children}
    </div>
  )
}

function useDebouncedValue(value, delay = 650) {
  const [debounced, setDebounced] = useState(value)

  useEffect(() => {
    const timeout = window.setTimeout(() => setDebounced(value), delay)
    return () => window.clearTimeout(timeout)
  }, [value, delay])

  return debounced
}

function tikzSource(code) {
  const source = String(code || "").trim()
  if (!source) return ""
  if (source.includes("\\documentclass") || source.includes("\\begin{tikzpicture}")) {
    return source
  }
  if (source.includes("\\begin{axis}")) {
    return `\\begin{tikzpicture}\n${source}\n\\end{tikzpicture}`
  }
  return `\\begin{tikzpicture}\n${source}\n\\end{tikzpicture}`
}

// Diagrams already drawn, by code: the same one shown again (edited, split or copied questions) appears at once.
const drawn = new Map()
const drawing = new Map()
const DRAWN_LIMIT = 300

function drawOnServer(code) {
  if (drawn.has(code)) return Promise.resolve(drawn.get(code))
  if (drawing.has(code)) return drawing.get(code)
  const job = fetch(TIKZ_PREVIEW_URL, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tikz_code: code }),
  }).then(async (response) => {
    const data = await response.json().catch(() => ({}))
    if (!response.ok) {
      const error = new Error(data.latex_error || data.detail || "TikZ backend preview failed.")
      error.generatedTex = data.generated_tex || ""
      error.compilerOutput = data.compiler_output || ""
      throw error
    }
    if (data.svg) {
      if (drawn.size >= DRAWN_LIMIT) drawn.delete(drawn.keys().next().value)
      drawn.set(code, data.svg)
    }
    return data.svg || ""
  }).finally(() => drawing.delete(code))
  drawing.set(code, job)
  return job
}

/** `server`: skip the in-browser renderer and show exactly what the server will save. */
export function TikzInlinePreview({ code, server = false }) {
  const debouncedCode = useDebouncedValue(code, 650)
  const browserCode = useMemo(() => tikzSource(debouncedCode), [debouncedCode])
  const [renderStatus, setRenderStatus] = useState({ code: "", failed: false })
  const [backendPreview, setBackendPreview] = useState(() => ({
    code: server && drawn.has(code) ? tikzSource(code) : "",
    status: server && drawn.has(code) ? "success" : "idle",
    svg: (server && drawn.get(code)) || "",
    error: "",
    generatedTex: "",
    compilerOutput: "",
  }))
  const renderFailed = server || (renderStatus.code === browserCode && renderStatus.failed)
  const browserSucceeded = Boolean(browserCode) &&
    renderStatus.code === browserCode &&
    !renderStatus.failed
  const browserPending = Boolean(browserCode) && renderStatus.code !== browserCode

  const srcDoc = useMemo(() => {
    const escapedCode = browserCode.replace(/<\/script/gi, "<\\/script")
    return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <link rel="stylesheet" href="https://tikzjax.com/v1/fonts.css" />
    <script src="https://tikzjax.com/v1/tikzjax.js"></script>
    <style>
      html, body { margin: 0; width: 100%; min-height: 100%; background: transparent; color: #eee9e4; }
      body { display: flex; align-items: center; justify-content: center; padding: 16px; box-sizing: border-box; overflow: hidden; }
      svg { display: block; margin-left: auto; margin-right: auto; max-width: 100%; height: auto; }
    </style>
  </head>
  <body>
    <script type="text/tikz">${escapedCode}</script>
    <script>
      window.setTimeout(function () {
        window.parent.postMessage({
          type: "axion-tikz-render",
          code: ${JSON.stringify(browserCode)},
          ok: Boolean(document.querySelector("svg"))
        }, "*");
      }, 1600);
    </script>
  </body>
</html>`
  }, [browserCode])

  useEffect(() => {
    function onMessage(event) {
      // Every diagram on the page posts here: only react to this one's.
      if (event.data?.type !== "axion-tikz-render" || event.data.code !== browserCode) return
      setRenderStatus({ code: browserCode, failed: !event.data.ok })
    }

    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [browserCode])

  useEffect(() => {
    if (!renderFailed || !debouncedCode?.trim()) return
    let current = true
    const timeout = window.setTimeout(() => {
      if (!drawn.has(debouncedCode)) setBackendPreview({
        code: browserCode,
        status: "loading",
        svg: "",
        error: "",
        generatedTex: "",
        compilerOutput: "",
      })

      drawOnServer(debouncedCode)
        .then((svg) => {
          if (!current) return
          setBackendPreview({
            code: browserCode,
            status: "success",
            svg,
            error: "",
            generatedTex: "",
            compilerOutput: "",
          })
        })
        .catch((error) => {
          if (!current) return
          setBackendPreview({
            code: browserCode,
            status: "error",
            svg: "",
            error: error.message || "TikZ could not render.",
            generatedTex: error.generatedTex || "",
            compilerOutput: error.compilerOutput || "",
          })
        })
    }, 0)

    return () => {
      window.clearTimeout(timeout)
      current = false
    }
  }, [browserCode, debouncedCode, renderFailed])

  if (!browserCode) return null

  if (backendPreview.code === browserCode && backendPreview.status === "success" && backendPreview.svg) {
    return <DiagramSvg svg={backendPreview.svg} />
  }

  if (renderFailed && backendPreview.code === browserCode) {
    if (backendPreview.status === "loading") {
      return <TikzPreviewStatus>Compiling TikZ preview...</TikzPreviewStatus>
    }

    if (backendPreview.status === "error") {
      return (
        <div className="my-6 rounded-[8px] border border-amber-400/20 bg-amber-400/10 px-4 py-3 text-sm text-amber-100">
          <p className="font-semibold">TikZ could not render.</p>
          <p className="mt-1 text-amber-100/75">
            {server ? "The TikZ has an error." : "Browser preview failed, and backend compilation returned an error."}
          </p>
          <pre className="mt-3 max-h-40 overflow-auto whitespace-pre-wrap rounded-md bg-black/20 p-3 text-[11px] text-amber-50/80">
            {backendPreview.error}
          </pre>
          {backendPreview.compilerOutput && (
            <details className="mt-3 rounded-md border border-amber-200/15 bg-black/10 p-3">
              <summary className="cursor-pointer text-xs font-semibold text-amber-50/85">
                Compiler output
              </summary>
              <pre className="mt-2 max-h-52 overflow-auto whitespace-pre-wrap text-[11px] text-amber-50/75">
                {backendPreview.compilerOutput}
              </pre>
            </details>
          )}
          {backendPreview.generatedTex && (
            <details className="mt-3 rounded-md border border-amber-200/15 bg-black/10 p-3">
              <summary className="cursor-pointer text-xs font-semibold text-amber-50/85">
                Generated TeX
              </summary>
              <pre className="mt-2 max-h-52 overflow-auto whitespace-pre-wrap text-[11px] text-amber-50/75">
                {backendPreview.generatedTex}
              </pre>
            </details>
          )}
        </div>
      )
    }
  }

  return (
    <figure className="relative mx-auto my-6 flex w-full max-w-full justify-center overflow-hidden">
      {(browserPending || renderFailed) && (
        <TikzPreviewStatus>
          {renderFailed ? "Compiling TikZ preview..." : "Preparing TikZ preview..."}
        </TikzPreviewStatus>
      )}
      {!server && <iframe
        className={cn(
          "mx-auto h-[300px] w-full bg-transparent",
          !browserSucceeded && "pointer-events-none absolute inset-0 h-px w-px opacity-0"
        )}
        sandbox="allow-scripts"
        srcDoc={srcDoc}
        title="TikZ inline preview"
      />}
    </figure>
  )
}

function Visuals({ visuals }) {
  return (visuals || []).map((visual, index) => (
    visual.svg ? (
      <DiagramSvg svg={visual.svg} key={visual.id || index} />
    ) : visual.kind === "svg" ? null : (
      <TikzInlinePreview code={visual.code} key={visual.id || index} />
    )
  ))
}

function MarkdownBlock({ children }) {
  return (
    <div className="axion-question-math prose prose-invert max-w-none overflow-hidden break-words font-serif text-[17px] leading-[1.7] text-[#eee9e4]">
      <LatexSegmentPreview value={children} />
    </div>
  )
}

function questionTypeLabel(questionType) {
  return String(questionType || "saq").toLowerCase() === "mcq" ? "MCQ" : "SAQ"
}

function omitDeleted(items) {
  return (items || []).filter((item) => !item?.deleted)
}

function PreviewPanelBase({
  subject,
  marks,
  questionText,
  hints = [],
  parts = [],
  attachments = [],
  importSource = "",
  tags = [],
  headerAction = null,
  diagramSvg = "",
  tikzCode = "",
  tikzVisuals = [],
  stemTikzVisuals = null,
  questionType = "saq",
  mcqOptions = [],
  correctOption = "",
}) {
  const rootAttachments = useMemo(() => omitDeleted(attachments), [attachments])
  const rootHints = useMemo(() => omitDeleted(hints), [hints])
  const visibleParts = useMemo(
    () =>
      omitDeleted(parts).map((part) => ({
        ...part,
        hints: omitDeleted(part.hints),
        attachments: omitDeleted(part.attachments),
      })),
    [parts]
  )
  const hasParts = visibleParts.length > 0
  const isMcq = String(questionType || "saq").toLowerCase() === "mcq"
  const stemVisuals = stemTikzVisuals || tikzVisuals || []
  const hasHint = rootHints.some((hint) => hint.text) ||
    visibleParts.some((part) => (part.hints || []).some((hint) => hint.text))
  const displayQuestionText = questionText?.trim()
    ? (/^Q\)\./i.test(questionText.trim()) ? questionText : `Q). ${questionText}`)
    : ""

  return (
    <Card className="min-w-0 self-start w-full overflow-hidden rounded-[12px] border-[#4c3427]/60 bg-[#0d0d0b] text-[#e8e4dc] shadow-2xl shadow-black/25">
      <CardContent className="min-w-0 p-0">
        <div className="relative border-b border-[#3b2a22]/55 px-5 py-5">
          {headerAction && (
            <div className="absolute left-4 top-4 z-10">
              {headerAction}
            </div>
          )}
          <p className="text-center font-serif text-[23px] font-medium leading-none tracking-[0.01em] text-[#cfc4b9]">
            Live Preview
          </p>
          <div className="mt-6 flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex flex-wrap gap-2">
              <span className="rounded-[2px] border border-[#3c2c24] bg-[#120f0d] px-3 py-2 text-[10px] font-semibold uppercase tracking-[0.12em] text-[#7f746b]">
                {subject || "Subject"}
              </span>
              <span className="rounded-[2px] border border-[#8b5e42]/55 bg-[#d49a71]/10 px-3 py-2 text-[10px] font-semibold uppercase tracking-[0.12em] text-[#dba476]">
                {questionTypeLabel(questionType)}
              </span>
              {tags.map((tag) => (
                <span
                  className="rounded-[2px] border border-[#8b5e42]/55 bg-[#d49a71]/10 px-3 py-2 text-[10px] font-semibold uppercase tracking-[0.12em] text-[#dba476]"
                  key={tag.id || tag.name}
                >
                  {tag.name}
                </span>
              ))}
            </div>
            <div className="flex items-center gap-4 text-[12px] tracking-[0.04em] text-[#8f8378]">
              <span>{marks || 0} marks</span>
              <span className="text-[#51483f]">·</span>
              <span className="inline-flex items-center gap-2">
                <span className="size-1.5 rounded-full bg-[#c8864a]" />
                0:00
              </span>
            </div>
          </div>
        </div>

        <div className="relative px-5 py-7">
          {importSource && (
            <div className="absolute right-5 top-7 max-w-[88px] text-right text-[13px] tracking-[0.04em] text-[#6e6259]/85 transition-[opacity,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]">
              <p className="break-words">{importSource}</p>
            </div>
          )}
          <div className="min-w-0">
            {displayQuestionText ? (
              <div className={cn(
                "flex items-start gap-3 transition-[padding] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]",
                importSource && "sm:pr-10 md:pr-14"
              )}>
                <MarkdownBlock>{displayQuestionText}</MarkdownBlock>
                {hasHint && (
                  <span className="mt-1 inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[#3c322b] bg-[#17110e] px-2.5 py-1 text-[10px] font-medium tracking-[0.04em] text-[#6f6258]">
                    hint
                  </span>
                )}
              </div>
            ) : !hasParts && (
              <p className="font-serif text-[17px] italic text-[#5f554d]">
                Your question will appear here.
              </p>
            )}

            {rootAttachments.map((attachment) => (
              <AttachmentPreview attachment={attachment} key={attachment.id || attachment.name} />
            ))}

            <DiagramSvg svg={diagramSvg} />
            {!diagramSvg && <TikzInlinePreview code={tikzCode} />}
            <Visuals visuals={stemVisuals} />

            {isMcq && (
              <div className={cn("mt-7 grid gap-2", optionsGridClass(mcqOptions))}>
                {(mcqOptions || []).map((option, index) => {
                  const letter = option.letter || String.fromCharCode(65 + index)
                  const selected = correctOption && letter === correctOption
                  return (
                    <div
                      className={cn(
                        "flex min-w-0 items-start gap-3 rounded-[8px] border px-3 py-3 text-[#cfc4b9]",
                        selected
                          ? "border-emerald-400/35 bg-emerald-500/10 text-emerald-100"
                          : "border-[#3c2c24] bg-[#171410]"
                      )}
                      key={option.id || letter}
                    >
                      <span
                        className={cn(
                          "mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-full border text-[11px] font-semibold",
                          selected
                            ? "border-emerald-300/60 text-emerald-200"
                            : "border-[#3c322b] text-[#6f6258]"
                        )}
                      >
                        {letter}
                      </span>
                      <div className="min-w-0 flex-1">
                        {(option.text || !option.tikz_visuals?.some(hasVisualContent)) && (
                          <MarkdownBlock>{option.text || `Option ${letter}`}</MarkdownBlock>
                        )}
                        <Visuals visuals={option.tikz_visuals} />
                      </div>
                    </div>
                  )
                })}
              </div>
            )}

            {!isMcq && hasParts && (
              <div className="mt-8 grid gap-6">
                {visibleParts.map((part, index) => (
                  <section
                    className="grid gap-3 md:grid-cols-[minmax(30px,auto)_1fr]"
                    key={part.id || part.label || index}
                  >
                    <span className="font-serif text-[16px] text-[#8f8982]">
                      {partLabel(part.label, index)}
                    </span>
                    <div>
                      {part.lead_text && <div className="mb-4"><MarkdownBlock>{part.lead_text}</MarkdownBlock></div>}
                      <Visuals visuals={partVisuals(part).lead} />
                      <MarkdownBlock>{part.text}</MarkdownBlock>
                      <p className="mt-1.5 text-[13px] tracking-[0.04em] text-[#5f554d]">
                        {part.marks || 1} marks
                      </p>
                      {(part.attachments || []).map((attachment) => (
                        <AttachmentPreview
                          attachment={attachment}
                          key={attachment.id || attachment.name}
                        />
                      ))}
                      <Visuals visuals={partVisuals(part).own} />
                    </div>
                  </section>
                ))}
              </div>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  )
}

export const PreviewPanel = memo(PreviewPanelBase)
