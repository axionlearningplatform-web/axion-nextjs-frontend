// GET /api/questions/voice/config — Voice tab settings from the Django .env
// (VOICE_MODE chat | live, max speech seconds, max turns, live limits).

import { NextResponse } from "next/server"

import { DJANGO_API_ENDPOINT } from "@/config/defaults"
import ApiProxy from "../../../proxy"

export const dynamic = "force-dynamic"

export async function GET() {
  const response = await ApiProxy.get(`${DJANGO_API_ENDPOINT}/questions/voice/config/`, true)
  return NextResponse.json(response.data, { status: response.status })
}
