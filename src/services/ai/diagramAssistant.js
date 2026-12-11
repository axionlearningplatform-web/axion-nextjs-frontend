// The diagram assistant (question creation and moderation). Everything runs on the server, as a
// background job the browser polls, so slow models never time out:
// the cloud model writes TikZ, the backend compiles it, repairs compile errors (max 3) and, when
// a reference image is attached, checks the render against it once. Only code that compiled is
// returned, so a failure never replaces the teacher's current diagram.

const POLL_INTERVAL_MS = 2000
const POLL_LIMIT_MS = 7 * 60 * 1000 // the server gives up after 5 minutes

export class DiagramAssistantError extends Error {
  constructor(message, code = "failed") {
    super(message)
    this.code = code
  }
}

/**
 * @returns {Promise<{code: string, svg: string, context: object, attempts: number, reviewNotes: string[], usage: object}>}
 */
export async function runDiagramInstruction({ subjectId, questionId = null, instruction, image = null, currentCode = "", context = null, complexImage = false, onStatus = () => {}, signal }) {
  onStatus("Starting…")
  let response
  try {
    response = await fetch("/api/questions/tikz/assist", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subject_id: subjectId, question_id: questionId, instruction, image, current_code: currentCode, context, complex_image: Boolean(complexImage) }),
      signal,
    })
  } catch (error) {
    if (error?.name === "AbortError") throw new DiagramAssistantError("Cancelled.", "cancelled")
    throw new DiagramAssistantError("Could not reach the diagram assistant.")
  }
  let job = await response.json().catch(() => ({}))
  if (!response.ok || !job.id) {
    throw new DiagramAssistantError(job.detail || `The diagram assistant returned HTTP ${response.status}.`)
  }

  job = await waitForDiagramJob(job, { onStatus, signal })
  const result = job.result || {}
  return {
    code: result.code,
    svg: result.svg,
    context: result.context,
    attempts: result.attempts,
    reviewNotes: result.review_notes || [],
    usage: result.usage,
  }
}

/** Polls a server diagram job until it finishes; returns the finished job or throws DiagramAssistantError. */
export async function waitForDiagramJob(job, { onStatus = () => {}, signal } = {}) {
  // The work runs as a background job on the server: poll until it finishes (no request timeout).
  const startedAt = Date.now()
  while (job.status === "running") {
    if (job.message) onStatus(job.message)
    if (Date.now() - startedAt > POLL_LIMIT_MS) {
      throw new DiagramAssistantError("The diagram assistant is taking too long. Your previous diagram is unchanged.", "timeout")
    }
    await wait(POLL_INTERVAL_MS, signal)
    try {
      const poll = await fetch(`/api/questions/tikz/assist/${job.id}`, { credentials: "include", cache: "no-store", signal })
      if (poll.ok) job = await poll.json()
      else if (poll.status === 404) throw new DiagramAssistantError("The diagram job was lost. Your previous diagram is unchanged.")
      // other errors (e.g. a brief network blip): keep polling
    } catch (error) {
      if (error instanceof DiagramAssistantError) throw error
      if (error?.name === "AbortError") throw new DiagramAssistantError("Cancelled.", "cancelled")
    }
  }

  if (job.status === "failed") {
    throw new DiagramAssistantError(job.error || "The diagram assistant failed. Your previous diagram is unchanged.", job.error_code || "failed")
  }
  return job
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DiagramAssistantError("Cancelled.", "cancelled"))
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener("abort", () => {
      clearTimeout(timer)
      reject(new DiagramAssistantError("Cancelled.", "cancelled"))
    }, { once: true })
  })
}
