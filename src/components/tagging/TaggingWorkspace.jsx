"use client"

// Moderation tagging: the whole curriculum selection visible at once.
//
//   Selected paths   every L1 > L2 > L3 path, with its target (whole question / part) and
//                    whether the AI suggested it or a person chose it; one click to remove.
//   Browse           an always-visible tree (expand/collapse, no hover menus) with search.
//                    Ticking an objective assigns it to the chosen target and brings its
//                    real parents with it, so every path stays valid.
//   Micro-skills     a separate, flat section: they are not part of the hierarchy.

import { useMemo, useState } from "react"
import { Check, ChevronRight, Plus, Search, Sparkles, X } from "lucide-react"

import { partLabel } from "@/lib/questionText"
import { cn } from "@/lib/utils"

const Q = "q" // the whole question (question-level tags)

function indexTags(tags) {
  const byId = new Map()
  const children = new Map()
  for (const tag of tags || []) {
    if (!(tag.layer >= 1 && tag.layer <= 3) || tag.tag_kind === "microskill") continue
    byId.set(tag.id, tag)
  }
  for (const tag of byId.values()) {
    const key = tag.parent_id && byId.has(tag.parent_id) ? tag.parent_id : null
    if (!children.has(key)) children.set(key, [])
    children.get(key).push(tag)
  }
  for (const list of children.values()) list.sort((a, b) => a.name.localeCompare(b.name))
  return { byId, children }
}

function ancestorsOf(id, byId) {
  const chain = []
  let current = byId.get(id)
  const seen = new Set([id])
  while (current?.parent_id && byId.has(current.parent_id) && !seen.has(current.parent_id)) {
    seen.add(current.parent_id)
    chain.unshift(current.parent_id)
    current = byId.get(current.parent_id)
  }
  return chain
}

function descendantsOf(id, children) {
  const out = []
  for (const child of children.get(id) || []) out.push(child.id, ...descendantsOf(child.id, children))
  return out
}

/** Key for "this tag assigned to this target", e.g. "14:q" or "14:b". */
const keyOf = (tagId, target) => `${tagId}:${target || Q}`

/** Suggestions -> lookups used to mark AI-chosen selections. */
export function suggestionIndex(aiTagging) {
  const paths = aiTagging?.suggestions?.paths || []
  const byKey = new Map()
  for (const path of paths) byKey.set(keyOf(path.tag_id, path.part), path)
  const skills = new Map((aiTagging?.suggestions?.micro_skills || []).map((skill) => [skill.id, skill]))
  return { byKey, skills, paths }
}

/** Turn AI suggestions into an editor selection (used to prefill moderation). */
export function selectionFromSuggestions(aiTagging, tags, partLabels = []) {
  const { byId } = indexTags(tags)
  const questionIds = new Set()
  const partIds = partLabels.map(() => new Set())
  for (const path of aiTagging?.suggestions?.paths || []) {
    if (!byId.has(path.tag_id)) continue
    for (const ancestor of ancestorsOf(path.tag_id, byId)) questionIds.add(ancestor)
    const partIndex = path.part ? partLabels.indexOf(path.part) : -1
    if (partIndex >= 0 && byId.get(path.tag_id).layer === 3) partIds[partIndex].add(path.tag_id)
    else questionIds.add(path.tag_id)
  }
  return {
    questionIds: [...questionIds],
    partIds: partIds.map((set) => [...set]),
    microSkillIds: (aiTagging?.suggestions?.micro_skills || []).map((skill) => skill.id),
  }
}

function Origin({ suggestion }) {
  if (!suggestion) {
    return (
      <span className="rounded-full border border-[#3b2a22]/70 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-[#8c8178]">
        Manual
      </span>
    )
  }
  const percent = Math.round((suggestion.confidence ?? 0) * 100)
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.08em]",
        percent < 55 ? "border-amber-400/40 text-amber-200" : "border-sky-400/35 text-sky-200"
      )}
      title={suggestion.reason || "Suggested by AI"}
    >
      <Sparkles className="size-3" aria-hidden />
      AI {percent}%
    </span>
  )
}

function TargetPicker({ targets, value, onChange }) {
  if (targets.length <= 1) return null
  return (
    <div className="flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label="Assign objectives to">
      <span className="mr-1 text-[11px] text-[#8c8178]">Tick objectives for:</span>
      {targets.map((target) => (
        <button
          key={target.value}
          type="button"
          role="radio"
          aria-checked={value === target.value}
          onClick={() => onChange(target.value)}
          className={cn(
            "rounded-full border px-2.5 py-1 text-[12px] font-medium transition-colors",
            value === target.value
              ? "border-[#ffb595]/60 bg-[#4a2f26] text-[#ffb595]"
              : "border-[#3b2a22]/55 bg-white/[0.035] text-[#9a8880] hover:text-[#dba476]"
          )}
        >
          {target.label}
        </button>
      ))}
    </div>
  )
}

export function TaggingWorkspace({
  tags = [],
  questionTagIds = [],
  onQuestionTagIdsChange,
  parts = [], // [{ label, tag_ids }]
  onPartTagIdsChange, // (index, ids) => void
  microSkills = [],
  microSkillIds = [],
  onMicroSkillIdsChange,
  aiTagging = null,
}) {
  const { byId, children } = useMemo(() => indexTags(tags), [tags])
  const suggestions = useMemo(() => suggestionIndex(aiTagging), [aiTagging])
  const [expanded, setExpanded] = useState(() => new Set())
  const [search, setSearch] = useState("")
  const [skillSearch, setSkillSearch] = useState("")
  const partLabels = parts.map((part, index) => part.label || String.fromCharCode(97 + index))
  const targets = [{ value: Q, label: "Whole question" }, ...partLabels.map((label) => ({ value: label, label: `Part ${partLabel(label)}` }))]
  const [target, setTarget] = useState(Q)
  const activeTarget = targets.some((item) => item.value === target) ? target : Q

  const questionSet = useMemo(() => new Set((questionTagIds || []).map(Number)), [questionTagIds])
  const partSets = useMemo(() => parts.map((part) => new Set((part.tag_ids || []).map(Number))), [parts])

  // Every assignment: { tagId, target }
  const assignments = []
  for (const id of questionSet) if (byId.has(id)) assignments.push({ tagId: id, target: Q })
  partSets.forEach((set, index) => {
    for (const id of set) if (byId.has(id)) assignments.push({ tagId: id, target: partLabels[index] })
  })

  // Paths to show: deepest selections only (an L1 that only exists as an ancestor is not its own row).
  const ancestorIds = new Set()
  for (const { tagId } of assignments) for (const ancestor of ancestorsOf(tagId, byId)) ancestorIds.add(ancestor)
  const pathRows = assignments
      .filter(({ tagId, target: t }) => t !== Q || !ancestorIds.has(tagId))
      .map(({ tagId, target: t }) => ({
        tagId,
        target: t,
        chain: [...ancestorsOf(tagId, byId), tagId].map((id) => byId.get(id)),
        suggestion: suggestions.byKey.get(keyOf(tagId, t === Q ? null : t)) || null,
      }))
      .sort((a, b) => a.chain.map((tag) => tag.name).join("›").localeCompare(b.chain.map((tag) => tag.name).join("›")))

  const unappliedSuggestions = suggestions.paths.filter((path) => {
    if (!byId.has(path.tag_id)) return false
    if (!path.part) return !questionSet.has(path.tag_id)
    const index = partLabels.indexOf(path.part)
    return index < 0 ? !questionSet.has(path.tag_id) : !partSets[index]?.has(path.tag_id)
  })

  function setQuestion(next) {
    onQuestionTagIdsChange?.([...next])
  }

  function addAssignment(tagId, t) {
    const tag = byId.get(tagId)
    if (!tag) return
    const nextQuestion = new Set(questionSet)
    for (const ancestor of ancestorsOf(tagId, byId)) nextQuestion.add(ancestor)
    const partIndex = t === Q ? -1 : partLabels.indexOf(t)
    if (partIndex >= 0 && tag.layer === 3) {
      const nextPart = new Set(partSets[partIndex])
      nextPart.add(tagId)
      onPartTagIdsChange?.(partIndex, [...nextPart])
    } else {
      nextQuestion.add(tagId)
    }
    setQuestion(nextQuestion)
  }

  function removeAssignment(tagId, t) {
    const partIndex = t === Q ? -1 : partLabels.indexOf(t)
    if (partIndex >= 0) {
      const nextPart = new Set(partSets[partIndex])
      nextPart.delete(tagId)
      onPartTagIdsChange?.(partIndex, [...nextPart])
      return
    }
    // Removing a question-level tag removes the whole branch below it, everywhere.
    const drop = new Set([tagId, ...descendantsOf(tagId, children)])
    setQuestion([...questionSet].filter((id) => !drop.has(id)))
    partSets.forEach((set, index) => {
      if ([...set].some((id) => drop.has(id))) onPartTagIdsChange?.(index, [...set].filter((id) => !drop.has(id)))
    })
  }

  function isAssigned(tagId, t) {
    if (t === Q) return questionSet.has(tagId)
    const index = partLabels.indexOf(t)
    return index >= 0 && partSets[index].has(tagId)
  }

  function toggle(tag) {
    // L1/L2 always live at question level; L3 goes to the chosen target.
    const t = tag.layer === 3 ? activeTarget : Q
    if (isAssigned(tag.id, t)) removeAssignment(tag.id, t)
    else addAssignment(tag.id, t)
  }

  function toggleExpanded(id) {
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const query = search.trim().toLowerCase()
  const searchResults = query
    ? [...byId.values()]
        .filter((tag) => `${tag.name} ${tag.description || ""}`.toLowerCase().includes(query))
        .sort((a, b) => a.layer - b.layer || a.name.localeCompare(b.name))
        .slice(0, 60)
    : []

  function renderRow(tag, depth) {
    const kids = children.get(tag.id) || []
    const isOpen = expanded.has(tag.id) || kids.some((kid) => questionSet.has(kid.id))
    const t = tag.layer === 3 ? activeTarget : Q
    const checked = isAssigned(tag.id, t)
    const elsewhere = tag.layer === 3
      ? targets.filter((item) => item.value !== t && isAssigned(tag.id, item.value)).map((item) => (item.value === Q ? "Q" : item.value))
      : []
    const partial = !checked && descendantsOf(tag.id, children).some((id) => questionSet.has(id) || partSets.some((set) => set.has(id)))
    const suggestion = suggestions.byKey.get(keyOf(tag.id, t === Q ? null : t))
    return (
      <li key={tag.id}>
        <div
          className={cn(
            "group flex items-center gap-2 rounded-[6px] py-1 pr-2 transition-colors hover:bg-white/[0.03]",
            checked && "bg-[#4a2f26]/40"
          )}
          style={{ paddingLeft: `${depth * 18 + 4}px` }}
        >
          {kids.length ? (
            <button
              type="button"
              onClick={() => toggleExpanded(tag.id)}
              className="rounded p-0.5 text-[#8c8178] hover:text-[#dba476]"
              aria-label={isOpen ? `Collapse ${tag.name}` : `Expand ${tag.name}`}
              aria-expanded={isOpen}
            >
              <ChevronRight className={cn("size-4 transition-transform", isOpen && "rotate-90")} />
            </button>
          ) : (
            <span className="w-5" />
          )}
          <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              className="size-4 shrink-0 accent-[#c8864a]"
              checked={checked}
              ref={(element) => {
                if (element) element.indeterminate = partial
              }}
              onChange={() => toggle(tag)}
            />
            <span className="shrink-0 text-[10px] font-semibold text-[#6f6258]">L{tag.layer}</span>
            <span className={cn("min-w-0 truncate text-[13px]", checked ? "text-[#ffd8c4]" : "text-[#c4b5a8]")} title={tag.description || tag.name}>
              {tag.name}
            </span>
          </label>
          {elsewhere.length > 0 && (
            <span className="shrink-0 text-[10px] text-[#a28c83]" title="Also assigned to">
              also {elsewhere.join(", ")}
            </span>
          )}
          {suggestion && !checked && (
            <span className="inline-flex shrink-0 items-center gap-1 text-[10px] text-sky-200/80" title={suggestion.reason}>
              <Sparkles className="size-3" aria-hidden /> suggested
            </span>
          )}
        </div>
        {kids.length > 0 && isOpen && (
          <ul>
            {kids.map((kid) => renderRow(kid, depth + 1))}
          </ul>
        )}
      </li>
    )
  }

  const skillSet = new Set((microSkillIds || []).map(Number))
  const skillQuery = skillSearch.trim().toLowerCase()
  const visibleSkills = microSkills.filter((skill) => !skillQuery || skill.name.toLowerCase().includes(skillQuery))
  const roots = children.get(null) || []

  return (
    <div className="grid gap-4">
      {/* ---------------------------------------------------- selected paths */}
      <section className="rounded-2xl border border-[#3b2a22]/55 bg-[#181410] p-3" aria-label="Selected curriculum paths">
        <div className="mb-2 flex items-center justify-between gap-2">
          <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-[#8c8178]">
            Selected curriculum paths · {pathRows.length}
          </p>
        </div>
        {pathRows.length === 0 && <p className="text-sm text-[#a28c83]">No curriculum tags yet. Tick objectives below.</p>}
        <ul className="grid gap-1.5">
          {pathRows.map((row) => (
            <li
              key={`${row.tagId}:${row.target}`}
              className="flex flex-wrap items-center gap-2 rounded-[8px] border border-[#3b2a22]/55 bg-white/[0.025] px-3 py-2"
            >
              <span className="min-w-0 flex-1 text-[13px] leading-snug text-[#e5e2e1]">
                {row.chain.map((tag, index) => (
                  <span key={tag.id}>
                    {index > 0 && <span className="px-1 text-[#6f6258]">›</span>}
                    <span className={index === row.chain.length - 1 ? "font-semibold text-[#ffd8c4]" : "text-[#a28c83]"}>{tag.name}</span>
                  </span>
                ))}
                {row.chain.at(-1)?.layer < 3 && (
                  <span className="ml-2 text-[11px] text-amber-200/80">(no Layer 3 objective)</span>
                )}
              </span>
              <span className="rounded-full bg-white/[0.05] px-2 py-0.5 text-[11px] text-[#c4b5a8]">
                {row.target === Q ? "Whole question" : `Part (${row.target})`}
              </span>
              <Origin suggestion={row.suggestion} />
              <button
                type="button"
                onClick={() => removeAssignment(row.tagId, row.target)}
                className="rounded-full p-1 text-[#8c8178] hover:bg-red-500/10 hover:text-red-200"
                aria-label={`Remove ${row.chain.at(-1)?.name}`}
              >
                <X className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
        {unappliedSuggestions.length > 0 && (
          <div className="mt-3 border-t border-[#3b2a22]/55 pt-3">
            <p className="mb-2 text-[11px] text-[#8c8178]">AI suggestions not currently selected</p>
            <div className="flex flex-wrap gap-2">
              {unappliedSuggestions.map((path) => (
                <button
                  key={keyOf(path.tag_id, path.part)}
                  type="button"
                  onClick={() => addAssignment(path.tag_id, path.part && partLabels.includes(path.part) ? path.part : Q)}
                  className="inline-flex items-center gap-1.5 rounded-full border border-dashed border-sky-400/35 px-2.5 py-1 text-[12px] text-sky-100/90 hover:bg-sky-500/10"
                  title={path.reason}
                >
                  <Plus className="size-3" />
                  {byId.get(path.tag_id)?.name}
                  {path.part ? ` · (${path.part})` : ""}
                  <span className="text-sky-200/60">{Math.round((path.confidence || 0) * 100)}%</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* ---------------------------------------------------- browse / search */}
      <section className="rounded-2xl border border-[#3b2a22]/55 bg-[#181410] p-3" aria-label="Curriculum tags">
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-[#8c8178]" />
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search all topics, domains and objectives"
              className="h-9 w-full rounded-full border border-[#3b2a22]/55 bg-white/[0.035] pl-9 pr-3 text-[13px] text-[#e5e2e1] outline-none focus:border-[#ffb595]/40"
              aria-label="Search curriculum tags"
            />
          </div>
          <TargetPicker targets={targets} value={activeTarget} onChange={setTarget} />
        </div>

        {query ? (
          <ul className="grid max-h-[360px] gap-1 overflow-y-auto pr-1">
            {searchResults.length === 0 && <li className="px-2 text-sm text-[#a28c83]">No tags match “{search}”.</li>}
            {searchResults.map((tag) => {
              const t = tag.layer === 3 ? activeTarget : Q
              const checked = isAssigned(tag.id, t)
              return (
                <li key={tag.id}>
                  <label className="flex cursor-pointer items-center gap-2 rounded-[6px] px-2 py-1.5 hover:bg-white/[0.03]">
                    <input type="checkbox" className="size-4 accent-[#c8864a]" checked={checked} onChange={() => toggle(tag)} />
                    <span className="text-[10px] font-semibold text-[#6f6258]">L{tag.layer}</span>
                    <span className="min-w-0 text-[13px] text-[#c4b5a8]">
                      <span className="text-[#6f6258]">
                        {ancestorsOf(tag.id, byId).map((id) => `${byId.get(id).name} › `).join("")}
                      </span>
                      <span className={checked ? "text-[#ffd8c4]" : ""}>{tag.name}</span>
                    </span>
                  </label>
                </li>
              )
            })}
          </ul>
        ) : (
          <ul className="max-h-[420px] overflow-y-auto pr-1">
            {roots.length === 0 && <li className="px-2 text-sm text-[#a28c83]">Create Layer 1 tags in the Tags admin section.</li>}
            {roots.map((tag) => renderRow(tag, 0))}
          </ul>
        )}
      </section>

      {/* ---------------------------------------------------- micro-skills */}
      <section className="rounded-2xl border border-[#3b2a22]/55 bg-[#181410] p-3" aria-label="Micro-skill attributes">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-[#8c8178]">
            Micro-skills · independent of the hierarchy · {skillSet.size} selected
          </p>
          {microSkills.length > 12 && (
            <input
              type="search"
              value={skillSearch}
              onChange={(event) => setSkillSearch(event.target.value)}
              placeholder="Filter micro-skills"
              className="h-8 w-48 rounded-full border border-[#3b2a22]/55 bg-white/[0.035] px-3 text-[12px] text-[#e5e2e1] outline-none"
              aria-label="Filter micro-skills"
            />
          )}
        </div>
        {microSkills.length === 0 && (
          <p className="text-sm text-[#a28c83]">No micro-skills yet. Add them in the Tags admin section.</p>
        )}
        <div className="flex flex-wrap gap-2">
          {visibleSkills.map((skill) => {
            const selected = skillSet.has(skill.id)
            const suggestion = suggestions.skills.get(skill.id)
            return (
              <button
                key={skill.id}
                type="button"
                aria-pressed={selected}
                onClick={() =>
                  onMicroSkillIdsChange?.(selected ? [...skillSet].filter((id) => id !== skill.id) : [...skillSet, skill.id])
                }
                title={suggestion?.reason || skill.description || skill.name}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[12px] font-medium transition-colors",
                  selected
                    ? "border-[#ffb595]/60 bg-[#4a2f26] text-[#ffb595]"
                    : suggestion
                      ? "border-dashed border-sky-400/40 text-sky-100/90 hover:bg-sky-500/10"
                      : "border-[#3b2a22]/55 bg-white/[0.035] text-[#9a8880] hover:text-[#dba476]"
                )}
              >
                {selected ? <Check className="size-3" /> : suggestion ? <Sparkles className="size-3" /> : null}
                {skill.name}
                {skill.subject_id == null && <span className="text-[10px] text-[#6f6258]">shared</span>}
                {suggestion && <span className="text-[10px] opacity-70">AI {Math.round((suggestion.confidence || 0) * 100)}%</span>}
              </button>
            )
          })}
        </div>
      </section>
    </div>
  )
}
