// POST /api/questions/[id]/voice/live/session — GPT-Live WebRTC setup.
// Body: { sdp } (the browser's offer). Django creates the session with the
// OpenAI key (never sent to the browser) and returns { session_id, sdp, max_seconds }.

import { NextResponse } from "next/server"

import { DJANGO_API_ENDPOINT } from "@/config/defaults"
import ApiProxy from "../../../../../proxy"

export const runtime = "nodejs"
export const maxDuration = 30

export async function POST(request, context) {
  let body
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ detail: "Invalid connection offer." }, { status: 400 })
  }
  const params = await context.params
  const response = await ApiProxy.post(
    `${DJANGO_API_ENDPOINT}/questions/${params.id}/voice/live/session/`,
    { sdp: typeof body?.sdp === "string" ? body.sdp : "" },
    true
  )
  return NextResponse.json(response.data, { status: response.status })
}
