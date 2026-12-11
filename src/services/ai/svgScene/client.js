// SVG visuals (image → SVG): talks to the backend job (DeepSeek via DeepInfra, server-side only).

import { DiagramAssistantError, waitForDiagramJob } from "@/services/ai/diagramAssistant"

/**
 * @param {{subjectId: number, mode: "generate"|"refine"|"edit", image?: string, render?: string, scene?: object,
 *          instruction?: string, width?: number, height?: number, onStatus?: Function, signal?: AbortSignal}} options
 * @returns {Promise<{scene: object, usage: object}>}
 */
export async function requestScene({ subjectId, mode, image = null, render = null, scene = null, instruction = "", width, height, onStatus = () => {}, signal }) {
  let response
  try {
    response = await fetch("/api/questions/svg/scene", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subject_id: subjectId, mode, image, render, scene, instruction, width, height }),
      signal,
    })
  } catch (error) {
    if (error?.name === "AbortError") throw new DiagramAssistantError("Cancelled.", "cancelled")
    throw new DiagramAssistantError("Could not reach the server.")
  }
  const job = await response.json().catch(() => ({}))
  if (!response.ok || !job.id) throw new DiagramAssistantError(job.detail || `The server returned HTTP ${response.status}.`)
  const done = await waitForDiagramJob(job, { onStatus, signal })
  const result = done.result || {}
  if (!result.scene) throw new DiagramAssistantError("The model returned no diagram.", "bad_output")
  return { scene: result.scene, usage: result.usage || null }
}
