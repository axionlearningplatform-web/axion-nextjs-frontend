// POST /api/questions/[id]/voice/speech/usage — chat mode: the tutor voice's Realtime
// token usage for a conversation, so Django prints its cost in the terminal.

import { NextResponse } from "next/server"

import { DJANGO_API_ENDPOINT } from "@/config/defaults"
import ApiProxy from "../../../../../proxy"

export const runtime = "nodejs"

export async function POST(request, context) {
  let body
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ detail: "Invalid request." }, { status: 400 })
  }
  const params = await context.params
  const response = await ApiProxy.post(`${DJANGO_API_ENDPOINT}/questions/${params.id}/voice/speech/usage/`, body, true)
  return NextResponse.json(response.data, { status: response.status })
}
