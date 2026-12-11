"use client"

// Tags admin: Micro-Skill Attributes. Independent of the Layer 1 -> 2 -> 3 hierarchy:
// no parent, no layer, usable on any question of the subject (or every subject, if shared).

import { useState } from "react"
import useSWR from "swr"
import { Loader2, Pencil, Plus, Trash2 } from "lucide-react"

import fetcher from "@/lib/fetcher"

const API = "/api/questions/micro-skills/"

export function MicroSkillManager({ subject }) {
  const url = subject ? `${API}?subject_id=${subject.id}` : null
  const { data: skills = [], mutate, isLoading } = useSWR(url, fetcher)
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [editing, setEditing] = useState(null) // { id, name, description }
  const [message, setMessage] = useState("")
  const [busy, setBusy] = useState(false)

  async function send(path, method, body) {
    setBusy(true)
    setMessage("")
    try {
      const response = await fetch(path, {
        method,
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) {
        setMessage(data.detail || "Could not save that micro-skill.")
        return false
      }
      await mutate()
      return true
    } finally {
      setBusy(false)
    }
  }

  async function create(event) {
    event.preventDefault()
    if (!name.trim()) return
    if (await send(API, "POST", { subject_id: subject.id, name: name.trim(), description: description.trim() })) {
      setName("")
      setDescription("")
    }
  }

  return (
    <article className="rounded-3xl border border-[#3b2a22]/55 bg-[#1b1713] p-4 shadow-2xl shadow-black/15">
      <div className="rounded-2xl border border-white/[0.055] bg-white/[0.025] p-4">
        <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-[#c8864a]/60">Independent attributes</p>
        <h2 className="mt-2 font-serif text-[24px] font-semibold text-[#eee9e4]">Micro-Skills</h2>
        <p className="mt-2 max-w-3xl text-xs leading-5 text-[#8c8178]">
          Transferable techniques (equation rearrangement, graph interpretation, evaluating unfamiliar data…). They sit
          outside the Layer 1–3 hierarchy, so one micro-skill can apply to questions from any topic.
        </p>
      </div>

      <form onSubmit={create} className="mt-4 grid gap-2 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto]">
        <input
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="New micro-skill"
          aria-label="Micro-skill name"
          className="h-10 rounded-full border border-[#3b2a22]/55 bg-white/[0.035] px-4 text-sm text-[#e5e2e1] outline-none focus:border-[#ffb595]/40"
        />
        <input
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          placeholder="Short definition (helps the AI suggest it accurately)"
          aria-label="Micro-skill description"
          className="h-10 rounded-full border border-[#3b2a22]/55 bg-white/[0.035] px-4 text-sm text-[#e5e2e1] outline-none focus:border-[#ffb595]/40"
        />
        <button
          type="submit"
          disabled={busy || !name.trim()}
          className="inline-flex h-10 items-center justify-center gap-2 rounded-full border border-[#7c573a]/55 px-4 text-sm text-[#dba476] hover:bg-[#261a12] disabled:opacity-50"
        >
          <Plus className="size-4" /> Add
        </button>
      </form>
      {message && <p className="mt-2 text-xs text-red-200">{message}</p>}

      <ul className="mt-4 grid gap-2 md:grid-cols-2 xl:grid-cols-3">
        {isLoading && (
          <li className="flex items-center gap-2 text-sm text-[#8c8178]">
            <Loader2 className="size-4 animate-spin" /> Loading micro-skills
          </li>
        )}
        {!isLoading && skills.length === 0 && <li className="text-sm text-[#8c8178]">No micro-skills yet.</li>}
        {skills.map((skill) =>
          editing?.id === skill.id ? (
            <li key={skill.id} className="grid gap-2 rounded-2xl border border-[#7c573a]/45 bg-[#181410] p-3">
              <input
                value={editing.name}
                onChange={(event) => setEditing({ ...editing, name: event.target.value })}
                aria-label="Name"
                className="h-9 rounded-full border border-[#3b2a22]/55 bg-white/[0.035] px-3 text-sm text-[#e5e2e1] outline-none"
              />
              <textarea
                value={editing.description}
                onChange={(event) => setEditing({ ...editing, description: event.target.value })}
                aria-label="Description"
                rows={2}
                className="rounded-xl border border-[#3b2a22]/55 bg-white/[0.035] px-3 py-2 text-sm text-[#e5e2e1] outline-none"
              />
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    if (await send(`${API}${skill.id}/`, "PATCH", { name: editing.name, description: editing.description })) setEditing(null)
                  }}
                  className="rounded-full border border-[#7c573a]/55 px-3 py-1 text-xs text-[#dba476]"
                >
                  Save
                </button>
                <button type="button" onClick={() => setEditing(null)} className="rounded-full px-3 py-1 text-xs text-[#8c8178]">
                  Cancel
                </button>
              </div>
            </li>
          ) : (
            <li key={skill.id} className="flex items-start gap-2 rounded-2xl border border-[#3b2a22]/55 bg-[#181410] p-3">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-[#e5e2e1]">
                  {skill.name}
                  {skill.subject_id == null && <span className="ml-2 text-[10px] font-normal text-[#8c8178]">shared</span>}
                </p>
                {skill.description && <p className="mt-1 text-xs leading-5 text-[#8c8178]">{skill.description}</p>}
                <p className="mt-1 text-[11px] text-[#6f6258]">
                  {skill.question_count} question{skill.question_count === 1 ? "" : "s"}
                </p>
              </div>
              {skill.subject_id != null && (
                <>
                  <button
                    type="button"
                    onClick={() => setEditing({ id: skill.id, name: skill.name, description: skill.description || "" })}
                    className="rounded-full p-1.5 text-[#8c8178] hover:text-[#dba476]"
                    aria-label={`Edit ${skill.name}`}
                  >
                    <Pencil className="size-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      if (window.confirm(`Delete "${skill.name}"? It is removed from ${skill.question_count} question(s).`)) {
                        send(`${API}${skill.id}/`, "DELETE")
                      }
                    }}
                    className="rounded-full p-1.5 text-[#8c8178] hover:text-red-200"
                    aria-label={`Delete ${skill.name}`}
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                </>
              )}
            </li>
          )
        )}
      </ul>
    </article>
  )
}
