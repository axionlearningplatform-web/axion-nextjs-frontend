// POST /api/questions/[id]/voice/turn — one "teach it back" tutor turn.
// Body: { mode: "chat" | "live", history: [{ role: "student" | "tutor", text }] }
// Returns { status: "continue" | "resolved" | "wrap_up", reply, turn, max_turns }.

import { NextResponse } from "next/server"

import { DJANGO_API_ENDPOINT } from "@/config/defaults"
import ApiProxy from "../../../../proxy"

export const runtime = "nodejs"
export const maxDuration = 60

export async function POST(request, context) {
  let body
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ detail: "Invalid request." }, { status: 400 })
  }
  const params = await context.params
  const response = await ApiProxy.post(`${DJANGO_API_ENDPOINT}/questions/${params.id}/voice/turn/`, body, true)
  return NextResponse.json(response.data, { status: response.status })
}
