"use client"

import { useRef, useState } from "react"
import { FileArchive, Loader2, X } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"

const MAX_MB = 25

export function ImportForm({ subject, onDone }) {
  const inputRef = useRef(null)
  const [file, setFile] = useState(null)
  const [source, setSource] = useState("")
  const [busy, setBusy] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [error, setError] = useState("")

  function choose(next) {
    if (!next) return
    if (!/\.zip$/i.test(next.name)) return setError("Choose the booklet’s ZIP file.")
    if (next.size > MAX_MB * 1024 * 1024) return setError(`This ZIP is larger than ${MAX_MB} MB.`)
    setError("")
    setFile(next)
  }

  async function submit(event) {
    event.preventDefault()
    if (!file || !source.trim() || busy) return
    setBusy(true)
    setError("")
    const body = new FormData()
    body.append("subject_id", String(subject.id))
    body.append("source", source.trim())
    body.append("file", file)
    try {
      const response = await fetch("/api/questions/imports/", { method: "POST", body, credentials: "include" })
      const data = await response.json().catch(() => ({}))
      if (response.ok) onDone(data)
      else setError(data.detail || "This booklet could not be read.")
    } catch {
      setError("The upload did not reach the server. Check your connection and try again.")
    }
    setBusy(false)
  }

  return (
    <form className="grid gap-6" onSubmit={submit}>
      <div>
        <p className="mb-2 text-[13px] text-[#b5a89d]">Booklet ZIP</p>
        <input
          accept=".zip,application/zip"
          className="sr-only"
          id="booklet-zip"
          ref={inputRef}
          type="file"
          onChange={(event) => {
            choose(event.target.files?.[0])
            event.target.value = ""
          }}
        />
        {file ? (
          <div className="flex items-center gap-3 rounded-[8px] border border-[#3b2a22]/55 bg-[#181410] px-4 py-3">
            <FileArchive className="size-5 shrink-0 text-[#dba476]" />
            <span className="min-w-0 flex-1 truncate text-[14px] text-[#e5e2e1]">{file.name}</span>
            <button
              aria-label="Remove file"
              className="flex size-9 items-center justify-center rounded-[6px] text-[#8f8378] hover:text-[#e5e2e1]"
              disabled={busy}
              type="button"
              onClick={() => setFile(null)}
            >
              <X className="size-4" />
            </button>
          </div>
        ) : (
          <button
            className={cn(
              "flex w-full flex-col items-center gap-2 rounded-[8px] border border-dashed px-4 py-12 text-[14px] transition-colors",
              dragging ? "border-[#dba476] bg-[#d49a71]/10 text-[#e5e2e1]" : "border-[#5a3d2e]/70 text-[#9a8880] hover:border-[#dba476]/60 hover:text-[#d8cfc6]"
            )}
            type="button"
            onClick={() => inputRef.current?.click()}
            onDragLeave={() => setDragging(false)}
            onDragOver={(event) => {
              event.preventDefault()
              setDragging(true)
            }}
            onDrop={(event) => {
              event.preventDefault()
              setDragging(false)
              choose(event.dataTransfer.files?.[0])
            }}
          >
            <FileArchive className="size-6" />
            Drop the ZIP here, or click to choose it
          </button>
        )}
      </div>

      <label className="block">
        <span className="mb-2 block text-[13px] text-[#b5a89d]">Source</span>
        <Input
          className="h-11 rounded-[6px] border-[#3b2a22]/55 bg-white/[0.035] px-4 text-[14px] text-[#e5e2e1]"
          disabled={busy}
          maxLength={1000}
          placeholder="e.g. ACE Maths Year 10 Term 1 Week 6"
          value={source}
          onChange={(event) => setSource(event.target.value)}
        />
        <span className="mt-2 block text-[12px] text-[#7a6d63]">Saved on every question from this booklet.</span>
      </label>

      {error && <p className="rounded-[6px] border border-red-400/25 bg-red-400/10 px-4 py-3 text-[13px] text-red-100" role="alert">{error}</p>}

      <Button
        className="h-11 w-fit rounded-[6px] bg-[#d49a71] px-6 text-[14px] font-semibold text-[#1b120c] hover:bg-[#e0ab85]"
        disabled={!file || !source.trim() || busy}
        type="submit"
      >
        {busy && <Loader2 className="size-4 animate-spin" />}
        {busy ? "Reading booklet…" : "Read booklet"}
      </Button>
    </form>
  )
}
