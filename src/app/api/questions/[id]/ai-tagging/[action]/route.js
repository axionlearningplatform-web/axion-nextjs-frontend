// POST /api/questions/[id]/ai-tagging/run — start (or, with {retry: true}, retry) AI tag
// suggestions on the server. The model runs on the backend; poll GET .../ai-tagging for the result.

import { NextResponse } from "next/server"

import { DJANGO_API_ENDPOINT } from "@/config/defaults"
import ApiProxy from "../../../../proxy"

export const dynamic = "force-dynamic"

export async function POST(request, context) {
  const params = await context.params
  if (params.action !== "run") return NextResponse.json({ detail: "Not found." }, { status: 404 })
  const body = await request.json().catch(() => ({}))
  const response = await ApiProxy.post(
    `${DJANGO_API_ENDPOINT}/questions/${params.id}/ai-tagging/run/`,
    { retry: Boolean(body.retry) },
    true,
  )
  return NextResponse.json(response.data, { status: response.status, headers: { "Cache-Control": "no-store" } })
}
