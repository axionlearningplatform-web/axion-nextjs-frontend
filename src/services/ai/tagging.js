// AI tag suggestions. They run on the server (a cheap cloud model) and start by themselves when a
// question is submitted; the browser only watches the job, or asks for an explicit retry.

const POLL_MS = 2500
const GIVE_UP_MS = 4 * 60 * 1000
const KICK_PENDING_AFTER_MS = 8000 // a job still pending (e.g. the server restarted) is started explicitly

async function getJob(questionId, signal) {
  const response = await fetch(`/api/questions/${questionId}/ai-tagging`, { credentials: "include", cache: "no-store", signal })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data.detail || "Could not read the tagging status.")
  return data.ai_tagging
}

async function startRun(questionId, retry, signal) {
  const response = await fetch(`/api/questions/${questionId}/ai-tagging/run`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ retry }),
    signal,
  })
  const data = await response.json().catch(() => ({}))
  return { ok: response.ok, status: response.status, data }
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener("abort", () => {
      clearTimeout(timer)
      reject(new DOMException("Aborted", "AbortError"))
    }, { once: true })
  })

/**
 * Follow (or, with retry, restart) one question's tagging job until it settles.
 * Resolves to { state: "done" | "failed" | "skipped", aiTagging, message? }.
 */
export async function runQuestionTagging(questionId, { retry = false, onStatus = () => {}, signal } = {}) {
  if (retry) {
    const started = await startRun(questionId, true, signal)
    if (!started.ok && started.status !== 409) {
      return { state: "failed", message: started.data.detail || "Could not start tagging." }
    }
  }
  const began = Date.now()
  let kicked = retry
  while (Date.now() - began < GIVE_UP_MS) {
    const job = await getJob(questionId, signal)
    if (!job) return { state: "skipped", message: "No tagging job for this question." }
    if (job.status === "ready" || job.status === "needs_review") return { state: "done", aiTagging: job }
    if (job.status === "failed") return { state: "failed", aiTagging: job, message: job.error || "AI tagging failed." }
    if (job.status === "pending" && !kicked && Date.now() - began > KICK_PENDING_AFTER_MS) {
      kicked = true
      await startRun(questionId, false, signal)
    }
    onStatus(job.status === "processing" ? "Suggesting curriculum tags…" : "Queued for tag suggestions…")
    await sleep(POLL_MS, signal)
  }
  return { state: "failed", message: "Tag suggestions are taking unusually long. Check again in moderation." }
}
