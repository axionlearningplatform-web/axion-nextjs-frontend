"use client"

import { groupDispositions, lineRange, plural } from "@/lib/bookletImport"
import { cn } from "@/lib/utils"

function Group({ group, tone }) {
  return (
    <details className={cn("rounded-[6px] border px-4", tone)}>
      <summary className="cursor-pointer py-3 text-[13px]">
        <span className="font-semibold">{plural(group.rows.length, group.what, group.rows.length === 1 ? group.what : `× ${group.what}`)}</span>
        <span className="ml-2 opacity-75">{group.reason}</span>
      </summary>
      <ul className="grid gap-2 pb-3 text-[12px] opacity-85">
        {group.rows.map((row, index) => (
          <li key={`${row.path}-${row.start_line}-${index}`}>
            {row.path}, {lineRange(row)}
            {row.diagrams ? `, ${plural(row.diagrams, "diagram")}` : ""}
            {row.excerpt && <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded bg-black/30 p-2 text-[11px]">{row.excerpt}</pre>}
          </li>
        ))}
      </ul>
    </details>
  )
}

/** Everything in the ZIP that did not become a question, and why. */
export function ImportReport({ batch }) {
  const attention = groupDispositions(batch.dispositions.filter((row) => row.disposition === "needs_review" || row.disposition === "failed"))
  const rest = groupDispositions(batch.dispositions.filter((row) => row.disposition === "excluded" || row.disposition === "empty"))
  return (
    <div className="grid gap-4">
      {batch.warnings.map((warning) => (
        <p className="rounded-[6px] border border-amber-400/25 bg-amber-400/[0.06] px-4 py-3 text-[13px] text-amber-100" key={warning.message}>{warning.message}</p>
      ))}
      {attention.length > 0 && (
        <section className="grid gap-2">
          <h2 className="text-[15px] font-semibold text-amber-100">Check these: they were found but not imported</h2>
          {attention.map((group) => <Group group={group} key={`${group.what}-${group.reason}`} tone="border-amber-400/25 bg-amber-400/[0.06] text-amber-100" />)}
        </section>
      )}
      <details className="rounded-[8px] border border-[#3b2a22]/55 px-4">
        <summary className="cursor-pointer py-3 text-[14px] text-[#b5a89d]">What was left out, and why</summary>
        <div className="grid gap-2 pb-4">
          {rest.map((group) => <Group group={group} key={`${group.disposition}-${group.what}-${group.reason}`} tone="border-[#3b2a22]/55 text-[#b5a89d]" />)}
        </div>
      </details>
    </div>
  )
}
