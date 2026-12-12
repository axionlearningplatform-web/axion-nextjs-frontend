"use client"

import { Fragment, useEffect, useRef, useState } from "react"
import { ArrowDown, ArrowUp, Check, MoreHorizontal, Pencil, Plus, Scissors, Trash2 } from "lucide-react"

import { LatexSegmentPreview } from "@/components/questionEditor/LatexSegmentPreview"
import { TikzInlinePreview } from "@/components/questionEditor/previewPanel"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { plural } from "@/lib/bookletImport"
import * as edit from "@/lib/importEdit"
import { cn } from "@/lib/utils"

const SMALL = "inline-flex h-9 items-center gap-1.5 rounded-[6px] border border-[#5a3d2e]/70 px-3 text-[13px] text-[#cfc4b9] transition-colors hover:border-[#dba476]/70 hover:text-[#f0ebe4] disabled:opacity-35"
const ICON = "inline-flex size-9 items-center justify-center rounded-[6px] text-[#8f8378] transition-colors hover:bg-white/[0.05] hover:text-[#dba476] disabled:pointer-events-none disabled:opacity-25"
const SELECT = "h-9 max-w-full rounded-[6px] border border-[#5a3d2e]/70 bg-[#171410] px-2 text-[13px] text-[#cfc4b9]"
const MENU = "min-w-60 rounded-[8px] border border-[#3b2a22] bg-[#1b1713] p-1 text-[#e5e2e1]"
const MENU_ITEM = "min-h-9 cursor-pointer rounded-[6px] px-3 text-[13px]"

function TextEditor({ label, draft, onDraft, onDone, onCancel, onSplit, onList }) {
  const ref = useRef(null)
  const [note, setNote] = useState("")

  useEffect(() => {
    const area = ref.current
    area?.focus({ preventScroll: true })
    area?.setSelectionRange(area.value.length, area.value.length)
  }, [])

  return (
    <div className="grid gap-2 rounded-[8px] border border-[#dba476]/45 bg-[#12100d] p-3">
      <Textarea
        aria-label={`Text of ${label}`}
        className="field-sizing-content max-h-[60vh] min-h-20 resize-y rounded-[6px] border-[#3b2a22]/55 bg-black/25 font-mono text-[14px] leading-6 text-[#e5e2e1]"
        ref={ref}
        value={draft}
        onChange={(event) => { setNote(""); onDraft(event.target.value) }}
        onKeyDown={(event) => {
          if (event.key === "Escape") { event.preventDefault(); onCancel() }
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); onDone() }
        }}
      />
      {draft.trim() && (
        <div className="border-l-2 border-[#3b2a22] pl-3"><LatexSegmentPreview className="text-[16px]" value={draft} /></div>
      )}
      {note && <p className="text-[12px] text-amber-100" role="alert">{note}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button className={cn(SMALL, "border-[#dba476]/60 text-[#f0ebe4]")} type="button" onClick={onDone}><Check className="size-3.5" />Done</button>
        <button className={cn(SMALL, "border-transparent")} type="button" onClick={onCancel}>Cancel</button>
        {onSplit && (
          <button
            className={SMALL}
            title="Everything after the cursor becomes a new part"
            type="button"
            // Keeps the cursor where it is.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              if (!onSplit(ref.current.selectionStart)) setNote("Put the cursor where the new part starts, outside any maths, then press this again.")
            }}
          >
            <Scissors className="size-3.5" />New part from cursor
          </button>
        )}
        {onList && <button className={SMALL} type="button" onClick={onList}>Turn the list into parts</button>}
      </div>
    </div>
  )
}

function Marks({ label, value, onCommit }) {
  const [typed, setTyped] = useState(null)
  function commit() {
    if (typed !== null && String(value ?? "") !== typed.trim()) onCommit(typed)
    setTyped(null)
  }
  return (
    <label className="flex shrink-0 items-center gap-2 text-[12px] text-[#8f8378]">
      <Input
        aria-label={`Marks for ${label}`}
        className={cn("h-9 w-14 rounded-[4px] text-center text-[14px] text-[#f0ebe4]", value || typed ? "border-[#3b2a22]/70 bg-white/[0.035]" : "border-amber-400/40 bg-amber-400/10")}
        inputMode="numeric"
        value={typed ?? value ?? ""}
        onBlur={commit}
        onChange={(event) => setTyped(event.target.value.replace(/\D/g, "").slice(0, 3))}
        onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur() }}
      />
      marks
    </label>
  )
}

/**
 * One question, changed in place: it looks like the read view, and every text, mark and part can be
 * changed where it stands. Each change is saved at once and can be undone from the bar at the bottom.
 */
export function EditQuestion({ question, decisions, targets, next, onArrange, onDone }) {
  const [open, setOpen] = useState(null) // {place, text}: the one text being typed; place "new" = a part not added yet
  const [moving, setMoving] = useState(null)
  const typing = useRef(null)

  // The question as it is now, with whatever is still being typed.
  function latest(draft = typing.current) {
    const settled = edit.settle(question, decisions)
    if (!draft) return settled
    const text = draft.text.trim()
    if (draft.place === "new" || draft.place === "newOption") {
      if (!text) return settled
      return { ...settled, ...(draft.place === "new" ? edit.addPart(settled, text) : edit.addOption(settled, text)).next[0] }
    }
    if (text === edit.contentAt(settled, draft.place).text.trim()) return settled
    return edit.setText(settled, draft.place, text).next[0]
  }

  function write(value) {
    typing.current = value
    setOpen(value)
  }

  /** Every action first keeps the text being typed, so nothing is lost by pressing another button. */
  function run(operation, ...args) {
    const result = operation(latest(), ...args)
    if (!result) return false
    write(null)
    setMoving(null)
    onArrange(result)
    return true
  }

  function finishText() {
    const draft = typing.current
    if (!draft) return
    const text = draft.text.trim()
    const before = draft.place.startsWith("new") ? "" : edit.contentAt(question, draft.place).text.trim()
    if (text === before) return write(null)
    const result = { replace: [question.id], next: [latest()], message: draft.place.startsWith("new") ? "Added." : "Text changed." }
    write(null)
    onArrange(result)
  }

  function start(place) {
    if (typing.current?.place === place) return
    finishText()
    write({ place, text: place.startsWith("new") ? "" : edit.contentAt(question, place).text })
  }

  // Closing the question keeps what was typed.
  const finish = useRef(finishText)
  useEffect(() => { finish.current = finishText })
  useEffect(() => () => finish.current(), [])

  const single = !question.parts.length
  const all = edit.places(question)

  const block = (place) => {
    const content = edit.contentAt(question, place)
    const label = edit.placeLabel(question, place)
    const draft = open?.place === place ? open.text : null
    const sub = place.includes(".")
    return (
      <div className="min-w-0">
        {draft !== null ? (
          <TextEditor
            draft={draft}
            label={label}
            onCancel={() => write(null)}
            onDone={finishText}
            onDraft={(text) => write({ place, text })}
            onList={!sub && !place.startsWith("o") && question.type === "saq" && edit.numberedList(draft) ? () => run(edit.listToParts, place) : null}
            onSplit={question.type === "saq" ? (cursor) => {
              const text = typing.current.text
              const result = edit.splitText(latest(null), place, text, cursor)
              if (!result) return false
              write(null)
              onArrange(result)
              return true
            } : null}
          />
        ) : (
          <button
            aria-label={`Edit ${label}`}
            className="group/text -mx-2 flex w-[calc(100%+1rem)] cursor-text items-start gap-2 rounded-[6px] px-2 py-1 text-left transition-colors hover:bg-white/[0.04]"
            type="button"
            onClick={() => start(place)}
          >
            {content.text
              ? <span className="block min-w-0 flex-1"><LatexSegmentPreview className="text-[16px]" value={content.text} /></span>
              : <span className="text-[14px] italic text-[#7a6d63]">{place === "stem" && !single ? "Add a shared stem" : "Add text"}</span>}
            <Pencil aria-hidden className="mt-1.5 size-3.5 shrink-0 text-[#7a6d63] opacity-60 group-hover/text:text-[#dba476] group-hover/text:opacity-100" />
          </button>
        )}
        {content.diagrams.map((diagram) => (
          <div className="my-3 rounded-[8px] border border-[#3b2a22]/55 bg-[#100d0b] p-3" key={`${diagram.id}-${diagram.code.length}`}>
            <TikzInlinePreview code={diagram.code} server />
            <label className="mt-2 flex flex-wrap items-center gap-2 text-[12px] text-[#8f8378]">
              Diagram belongs to
              <select className={SELECT} value={place} onChange={(event) => run(edit.moveDiagram, place, diagram.id, event.target.value)}>
                {all.map((option) => <option key={option} value={option}>{edit.placeLabel(question, option)}</option>)}
                <option value="remove">Remove it</option>
              </select>
            </label>
          </div>
        ))}
      </div>
    )
  }

  const controls = (place, index, count) => {
    const sub = place.includes(".")
    const label = edit.placeLabel(question, place)
    const row = edit.contentAt(question, place)
    const above = index > 0 && (sub ? question.parts[Number(place.split(".")[0])].subparts : question.parts)[index - 1]
    const flat = above && !above.subparts?.length && !row.subparts?.length
    return (
      <div className="flex shrink-0 items-center">
        <button aria-label={`Move ${label} up`} className={ICON} disabled={index === 0} type="button" onClick={() => run(edit.shift, place, -1)}><ArrowUp className="size-4" /></button>
        <button aria-label={`Move ${label} down`} className={ICON} disabled={index === count - 1} type="button" onClick={() => run(edit.shift, place, 1)}><ArrowDown className="size-4" /></button>
        <DropdownMenu>
          <DropdownMenuTrigger aria-label={`More for ${label}`} className={ICON}><MoreHorizontal className="size-4" /></DropdownMenuTrigger>
          <DropdownMenuContent align="end" className={MENU}>
            {(question.parts.length > 1 || sub) && <DropdownMenuItem className={MENU_ITEM} onClick={() => run(edit.takeOut, place)}>Make it its own question</DropdownMenuItem>}
            {targets.length > 0 && <DropdownMenuItem className={MENU_ITEM} onClick={() => setMoving(place)}>Move to another question</DropdownMenuItem>}
            {flat && <DropdownMenuItem className={MENU_ITEM} onClick={() => run(edit.mergeUp, place)}>Merge into the one above</DropdownMenuItem>}
            {!sub && index > 0 && !row.subparts.length && <DropdownMenuItem className={MENU_ITEM} onClick={() => run(edit.nest, index)}>Make it a subpart of the one above</DropdownMenuItem>}
            {!sub && row.subparts.length > 0 && <DropdownMenuItem className={MENU_ITEM} onClick={() => run(edit.unnest, index)}>Turn its subparts into parts</DropdownMenuItem>}
            <DropdownMenuItem className={cn(MENU_ITEM, "text-red-200")} onClick={() => run(edit.remove, place)}>Remove</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    )
  }

  const row = (place, index, count) => {
    const content = edit.contentAt(question, place)
    const sub = place.includes(".")
    const label = edit.placeLabel(question, place)
    return (
      <section className={cn("grid grid-cols-[2.25rem_minmax(0,1fr)] gap-2", sub && "ml-4 sm:ml-9")}>
        <span className="pt-1 font-serif text-[16px] text-[#8f8982]">({content.label})</span>
        <div className="flex min-w-0 flex-wrap items-start justify-end gap-x-3 gap-y-1">
          <div className="min-w-0 flex-1 basis-60">{block(place)}</div>
          <div className="flex items-center gap-1">
            {!content.subparts?.length && <Marks label={label} value={content.marks} onCommit={(value) => run(edit.setMarks, place, value)} />}
            {controls(place, index, count)}
          </div>
          {moving === place && (
            <label className="flex w-full flex-wrap items-center gap-2 text-[13px] text-[#b5a89d]">
              Move {label} to
              <select
                autoFocus
                className={cn(SELECT, "min-w-0 flex-1")}
                defaultValue=""
                onChange={(event) => {
                  const target = targets.find((item) => item.question.id === event.target.value)
                  if (target) run(edit.moveTo, place, edit.settle(target.question, target.decisions))
                }}
              >
                <option disabled value="">Choose a question</option>
                {targets.map((target) => <option key={target.question.id} value={target.question.id}>{target.label}</option>)}
              </select>
              <button className={cn(SMALL, "border-transparent")} type="button" onClick={() => setMoving(null)}>Cancel</button>
            </label>
          )}
        </div>
      </section>
    )
  }

  return (
    <div className="grid min-w-0 gap-4 border-t border-[#dba476]/35 px-4 py-5 sm:px-6">
      <div className="flex flex-wrap items-center gap-2">
        {question.parts.length > 1 && (
          <button className={SMALL} type="button" onClick={() => run(edit.splitAll)}>
            <Scissors className="size-3.5" />Split into {plural(question.parts.length, "question")}
          </button>
        )}
        {next && question.type === "saq" && (
          <button className={SMALL} type="button" onClick={() => run(edit.joinQuestions, edit.settle(next.question, next.decisions))}>
            Join with question {next.question.number}
          </button>
        )}
        <button className={cn(SMALL, "ml-auto border-[#dba476]/60 text-[#f0ebe4]")} type="button" onClick={onDone}><Check className="size-3.5" />Done editing</button>
      </div>

      <div className="flex flex-wrap items-start justify-end gap-x-3 gap-y-1">
        <div className="min-w-0 flex-1 basis-60">{block("stem")}</div>
        {single && question.type === "saq" && <Marks label="this question" value={question.question_marks} onCommit={(value) => run(edit.setMarks, "stem", value)} />}
      </div>

      {question.parts.map((part, i) => (
        <Fragment key={i}>
          {i > 0 && (
            <button
              aria-label={`Split here: (${part.label}) and everything after it become a new question`}
              className="group/cut -my-1 flex h-8 w-full items-center gap-3 text-[12px] text-[#7a6d63] transition-colors hover:text-[#dba476] focus-visible:text-[#dba476]"
              type="button"
              onClick={() => run(edit.splitAfter, i - 1)}
            >
              <span className="h-px flex-1 bg-[#3b2a22]/60 group-hover/cut:bg-[#dba476]/50" />
              <Scissors className="size-3.5" />Split here
              <span className="h-px flex-1 bg-[#3b2a22]/60 group-hover/cut:bg-[#dba476]/50" />
            </button>
          )}
          {row(`${i}`, i, question.parts.length)}
          {part.subparts.map((_, j) => <Fragment key={j}>{row(`${i}.${j}`, j, part.subparts.length)}</Fragment>)}
        </Fragment>
      ))}

      {question.options?.map((option, i) => (
        <div className="flex min-w-0 items-start gap-3" key={i}>
          <button
            aria-label={`Option ${option.letter} is correct`}
            aria-pressed={question.correct_options.includes(option.letter)}
            className={cn("mt-0.5 size-9 shrink-0 rounded-full border text-[14px] font-semibold", question.correct_options.includes(option.letter) ? "border-emerald-300/60 bg-emerald-500/10 text-emerald-200" : "border-[#3c322b] text-[#8f8982]")}
            type="button"
            onClick={() => run(edit.setCorrect, option.letter)}
          >
            {option.letter}
          </button>
          <div className="min-w-0 flex-1">{block(`o${i}`)}</div>
          <button aria-label={`Remove option ${option.letter}`} className={ICON} type="button" onClick={() => run(edit.remove, `o${i}`)}><Trash2 className="size-4" /></button>
        </div>
      ))}

      {open?.place.startsWith("new") ? (
        <TextEditor
          draft={open.text}
          label="the new part"
          onCancel={() => write(null)}
          onDone={finishText}
          onDraft={(text) => write({ ...open, text })}
        />
      ) : (question.type === "saq" || question.options.length < 10) && (
        <button className={cn(SMALL, "w-fit border-dashed")} type="button" onClick={() => start(question.type === "saq" ? "new" : "newOption")}>
          <Plus className="size-3.5" />Add {question.type === "saq" ? "a part" : "an option"}
        </button>
      )}
    </div>
  )
}
