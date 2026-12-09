// POST /api/questions/[id]/voice/turn/stream — chat-mode tutor turn, streamed.
// Passes Django's NDJSON lines straight through ({"type":"sentence"} ... {"type":"final"})
// so the browser can start speaking the first sentence while the rest is written.

import { DJANGO_API_ENDPOINT } from "@/config/defaults"
import { getToken } from "@/lib/auth"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

export async function POST(request, context) {
  let body
  try {
    body = await request.json()
  } catch {
    return Response.json({ detail: "Invalid request." }, { status: 400 })
  }
  const params = await context.params
  const headers = { "Content-Type": "application/json", Accept: "application/x-ndjson" }
  const token = await getToken()
  if (token) headers.Authorization = `Bearer ${token}`

  let upstream
  try {
    upstream = await fetch(`${DJANGO_API_ENDPOINT}/questions/${params.id}/voice/turn/stream/`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      cache: "no-store",
      signal: request.signal, // a dropped draft reply stops on the server too
    })
  } catch {
    if (request.signal.aborted) return new Response(null, { status: 499 })
    return Response.json({ detail: "Could not reach the server for the tutor's reply." }, { status: 502 })
  }
  const type = upstream.headers.get("content-type") || ""
  if (!upstream.ok || !type.includes("ndjson") || !upstream.body) {
    const text = await upstream.text()
    let data = {}
    try {
      data = text ? JSON.parse(text) : {}
    } catch {
      data = { detail: "The tutor could not reply." }
    }
    return Response.json(data, { status: upstream.ok ? 502 : upstream.status })
  }
  return new Response(upstream.body, {
    status: 200,
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Content-Encoding": "none", // never gzip-buffer the stream
      "X-Accel-Buffering": "no",
    },
  })
}
