// SVG visuals (image → SVG): talks to the backend job (DeepSeek via DeepInfra, server-side only).

import { DiagramAssistantError, waitForDiagramJob } from "@/services/ai/diagramAssistant"

async function runSceneJob(body, { onStatus = () => {}, signal } = {}) {
  let response
  try {
    response = await fetch("/api/questions/svg/scene", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    })
  } catch (error) {
    if (error?.name === "AbortError") throw new DiagramAssistantError("Cancelled.", "cancelled")
    throw new DiagramAssistantError("Could not reach the server.")
  }
  const job = await response.json().catch(() => ({}))
  if (!response.ok || !job.id) throw new DiagramAssistantError(job.detail || `The server returned HTTP ${response.status}.`)
  const done = await waitForDiagramJob(job, { onStatus, signal })
  return done.result || {}
}

/**
 * Whole-scene jobs (generate from an image, visual check against the image, free-form edit).
 * @param {{subjectId: number, mode: "generate"|"refine"|"edit", image?: string, render?: string, scene?: object,
 *          instruction?: string, width?: number, height?: number, onStatus?: Function, signal?: AbortSignal}} options
 * @returns {Promise<{scene: object, usage: object}>}
 */
export async function requestScene({ subjectId, mode, image = null, render = null, scene = null, instruction = "", width, height, onStatus, signal }) {
  const result = await runSceneJob(
    { subject_id: subjectId, mode, image, render, scene, instruction, width, height },
    { onStatus, signal },
  )
  if (!result.scene) throw new DiagramAssistantError("The model returned no diagram.", "bad_output")
  return { scene: result.scene, usage: result.usage || null }
}

/**
 * "Ask AI to improve" (diagram editor): sends the CURRENT scene, a PNG of how it renders now, the
 * instruction and optionally the original image. Returns a patch (operations on stable ids) tied to
 * `baseRevision`; the editor validates it against the live scene and previews it before applying.
 * @returns {Promise<{patch: {summary: string, operations: object[], base_revision: number}, usage: object}>}
 */
export async function requestImprove({ subjectId, scene, render, image = null, instruction, baseRevision, width, height, onStatus, signal }) {
  const result = await runSceneJob(
    { subject_id: subjectId, mode: "improve", scene, render, image, instruction, base_revision: baseRevision, width, height },
    { onStatus, signal },
  )
  if (!result.patch || !Array.isArray(result.patch.operations)) {
    throw new DiagramAssistantError("The model returned no usable changes.", "bad_output")
  }
  return { patch: result.patch, usage: result.usage || null }
}
