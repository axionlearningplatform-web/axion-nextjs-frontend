"use client"

import { useState } from "react"
import { ChevronDown, Plus, Trash2 } from "lucide-react"

import { DiagramAssistant } from "@/components/diagram/DiagramAssistant"
import { SvgSourcePreview } from "@/components/diagram/SvgSourcePreview"
import { SvgVisualEditor } from "@/components/diagram/SvgVisualEditor"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { uniqueSvgIds } from "@/lib/svgIds"
import { cn, createId } from "@/lib/utils"

export const emptyTikzVisual = (index = 0) => ({
  id: createId(),
  name: `Visual ${index + 1}`,
  code: "",
  svg: "",
  alt_description: "",
})

// Image → SVG visual: `scene` (the model's structured diagram) + `svg` (rendered in the browser,
// sanitised by the server before it is stored). No TikZ code.
const emptySvgVisual = (index = 0) => ({
  id: createId(),
  kind: "svg",
  name: `Visual ${index + 1}`,
  code: "",
  svg: "",
  scene: null,
  alt_description: "",
})

export const isSvgVisual = (visual) => visual?.kind === "svg"
export const visualHasContent = (visual) => Boolean(String(visual?.code || "").trim() || (isSvgVisual(visual) && visual?.svg))

export function TikzVisualsEditor({ visuals, onChange, subjectId = null, questionId = null, max = Infinity }) {
  const normalized = Array.isArray(visuals) ? visuals : []
  // "Clear editor" on an SVG visual remounts its editor, so its undo history starts fresh too.
  const [clears, setClears] = useState({})

  function updateVisual(index, updates) {
    const next = [...normalized]
    next[index] = { ...next[index], ...updates }
    onChange(next)
  }

  return (
    <div className="grid grid-cols-1 gap-3">
      {normalized.length < max && <div className="flex flex-wrap gap-2">
        <Button
          className="w-fit rounded-full border-[#3b2a22]/55 bg-white/[0.035] text-[#dac1b7] hover:bg-[#211913]"
          type="button"
          variant="outline"
          onClick={() => onChange([...normalized, emptyTikzVisual(normalized.length)])}
        >
          <Plus className="size-4" />
          Add TikZ Visual
        </Button>
        <Button
          className="w-fit rounded-full border-[#3b2a22]/55 bg-white/[0.035] text-[#dac1b7] hover:bg-[#211913]"
          type="button"
          variant="outline"
          onClick={() => onChange([...normalized, emptySvgVisual(normalized.length)])}
        >
          <Plus className="size-4" />
          Add SVG Visual (from image)
        </Button>
      </div>}

      {normalized.length === 0 && (
        <p className="rounded-2xl border border-[#3b2a22]/55 bg-[#181410] px-4 py-3 text-sm text-[#a28c83]">
          No visuals added.
        </p>
      )}

      {normalized.map((visual, index) => (
        <details
          className="group overflow-hidden rounded-2xl border border-[#3b2a22]/55 bg-[#181410]"
          key={visual.id || index}
          open={index === normalized.length - 1}
        >
          <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 [&::-webkit-details-marker]:hidden">
            <span className="min-w-0 truncate text-sm font-semibold text-[#e5e2e1]">
              {visual.name || `Visual ${index + 1}`}
            </span>
            <span className="flex items-center gap-2 text-xs text-[#a28c83]">
              {isSvgVisual(visual)
                ? (visual.svg ? "SVG · ready" : "SVG · not generated")
                : (visual.code?.trim() ? "TikZ · code added" : "TikZ · empty")}
              <ChevronDown className="size-4 transition-transform group-open:rotate-180" />
            </span>
          </summary>
          <div className="grid grid-cols-1 gap-3 border-t border-[#3b2a22]/55 p-4">
            {isSvgVisual(visual) ? (visual.scene || !visual.svg) && (
              <SvgVisualEditor
                key={`${visual.id}:${clears[visual.id] || 0}`}
                visual={visual}
                subjectId={subjectId}
                onApply={(patch) => updateVisual(index, patch)}
              />
            ) : (
              <DiagramAssistant
                visual={visual}
                subjectId={subjectId}
                questionId={questionId}
                onApply={(patch) => updateVisual(index, patch)}
              />
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Input
                className="h-9 min-w-[180px] flex-1 rounded-full border-[#3b2a22]/55 bg-white/[0.035] text-sm text-[#e5e2e1]"
                placeholder={`Visual ${index + 1}`}
                value={visual.name || ""}
                onChange={(event) => updateVisual(index, { name: event.target.value })}
              />
              <Button
                className="rounded-full border-[#3b2a22]/55 bg-white/[0.035] text-xs text-[#dac1b7] hover:bg-[#211913]"
                size="sm"
                type="button"
                variant="outline"
                onClick={() => {
                  if (isSvgVisual(visual)) setClears((current) => ({ ...current, [visual.id]: (current[visual.id] || 0) + 1 }))
                  updateVisual(
                    index,
                    isSvgVisual(visual)
                      ? { svg: "", scene: null, original_scene: null, alt_description: "" }
                      : { code: "", svg: "", alt_description: "", ai_spec: null }
                  )
                }}
              >
                Clear editor
              </Button>
              <Button
                className="rounded-full"
                size="sm"
                type="button"
                variant="destructive"
                onClick={() => onChange(normalized.filter((_, itemIndex) => itemIndex !== index))}
              >
                <Trash2 className="size-4" />
              </Button>
            </div>
            {isSvgVisual(visual) && !visual.scene && (
              // SVG source (written by the AI or pasted) has no scene to edit. The server sanitises it on save.
              <details>
                <summary className="cursor-pointer text-[12px] text-[#8c8178] hover:text-[#dba476]">SVG code</summary>
                <Textarea
                  aria-label="SVG code"
                  className="mt-2 min-h-[140px] rounded-[10px] border-[#3b2a22]/55 bg-white/[0.035] p-4 font-mono text-[13px] text-[#e5e2e1]"
                  spellCheck={false}
                  placeholder={'Or paste SVG code here, e.g. <svg viewBox="0 0 200 120"> ...'}
                  value={visual.svg || ""}
                  onChange={(event) => updateVisual(index, { svg: event.target.value })}
                />
              </details>
            )}
            {visual.svg && isSvgVisual(visual) && !visual.scene && <SvgSourcePreview alt={visual.alt_description} svg={visual.svg} />}
            {visual.svg && !isSvgVisual(visual) ? (
              <div
                className="flex justify-center rounded-2xl border border-[#3b2a22]/55 bg-[#16130f] p-3 [&_svg]:h-auto [&_svg]:max-h-[260px] [&_svg]:max-w-full"
                aria-label="Rendered diagram"
                dangerouslySetInnerHTML={{ __html: uniqueSvgIds(visual.svg) }}
              />
            ) : null}
            {!isSvgVisual(visual) && (
            <details className="group/code" open={Boolean(visual.code?.trim()) && !visual.ai_spec}>
              <summary className="cursor-pointer list-none text-[12px] text-[#8c8178] hover:text-[#dba476] [&::-webkit-details-marker]:hidden">
                <ChevronDown className="mr-1 inline size-3.5 transition-transform group-open/code:rotate-180" />
                TikZ code (optional, for advanced edits)
              </summary>
              <Textarea
                className="mt-2 min-h-[180px] rounded-3xl border-[#3b2a22]/55 bg-white/[0.035] p-5 font-mono text-[13px] leading-relaxed text-[#e5e2e1] focus-visible:ring-[#ffb595]/40"
                placeholder="Paste TikZ code here, e.g. \\begin{tikzpicture} ..."
                spellCheck={false}
                value={visual.code || ""}
                onChange={(event) => updateVisual(index, { code: event.target.value, svg: "" })}
              />
            </details>
            )}
            <div className="grid gap-2">
              <label className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#7a6d63]">
                Alt description {visualHasContent(visual) ? <span className="text-[#d58a64]">*</span> : null}
              </label>
              <Textarea
                className="min-h-[86px] rounded-2xl border-[#3b2a22]/55 bg-white/[0.035] p-4 text-sm leading-relaxed text-[#e5e2e1] focus-visible:ring-[#ffb595]/40"
                placeholder="Describe the diagram for marking, e.g. structural formula CH3-C(CH3)(Cl)-CH(OH)-C(=O)-O-CH2-CH3."
                value={visual.alt_description || ""}
                onChange={(event) => updateVisual(index, { alt_description: event.target.value })}
              />
              {visualHasContent(visual) && !visual.alt_description?.trim() ? (
                <p className="text-xs text-[#d58a64]">
                  Required for every diagram. This is sent to the marker as diagram context.
                </p>
              ) : null}
            </div>
          </div>
        </details>
      ))}
    </div>
  )
}
