// POST /api/questions/[id]/voice/speech/session — chat mode, the tutor's voice.
// Django mints a short-lived OpenAI client secret (gpt-realtime-2.1-mini, voice and
// read-aloud instructions locked in); the browser opens one Realtime connection with it.
// Returns { client_secret, expires_at, url, model }.

import { NextResponse } from "next/server"

import { DJANGO_API_ENDPOINT } from "@/config/defaults"
import ApiProxy from "../../../../../proxy"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 30

export async function POST(request, context) {
  const params = await context.params
  const response = await ApiProxy.post(`${DJANGO_API_ENDPOINT}/questions/${params.id}/voice/speech/session/`, {}, true)
  return NextResponse.json(response.data, { status: response.status, headers: { "Cache-Control": "no-store" } })
}
