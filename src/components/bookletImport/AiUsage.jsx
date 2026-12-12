import { plural } from "@/lib/bookletImport"

const count = (value) => Number(value || 0).toLocaleString("en-AU")
const money = (value) => `US$${Number(value || 0).toFixed(value >= 1 ? 2 : 4)}`

/** What the AI answers of this import have used: every call, also repairs and retries. */
export function AiUsage({ usage }) {
  if (!usage) return null
  const numbers = [
    ["Total tokens", count(usage.total_tokens)],
    ["Input", count(usage.input_tokens)],
    ["Input read from cache", count(usage.cached_tokens)],
    ["Output", count(usage.output_tokens)],
    ["Cost", money(usage.cost)],
    ...(usage.questions ? [["Average per question", money(usage.cost / usage.questions)]] : []),
  ]
  return (
    <section aria-labelledby="ai-usage" className="border-t border-[#3b2a22]/55 pt-6">
      <h2 className="text-[16px] font-semibold text-[#d8cfc6]" id="ai-usage">AI use for these answers</h2>
      <dl className="mt-4 flex flex-wrap gap-x-8 gap-y-4">
        {numbers.map(([label, value]) => (
          <div key={label}>
            <dd className="text-[18px] font-medium tabular-nums text-[#f0ebe4]">{value}</dd>
            <dt className="mt-1 text-[12px] text-[#8f8378]">{label}</dt>
          </div>
        ))}
      </dl>
      <p className="mt-4 max-w-[70ch] text-[13px] text-[#8f8378]">
        {usage.calls
          ? `${plural(usage.questions, "question")} and ${plural(usage.calls, "request")} to ${usage.model}, including repairs and retries.`
          : "No tokens used yet."}
        {usage.unmetered_calls > 0 && ` ${plural(usage.unmetered_calls, "request")} came back without complete usage numbers, so the real totals are higher.`}
      </p>
    </section>
  )
}
