// GET /api/questions/[id]/ai-tagging — the question's AI tag suggestion job (status + suggestions).

import { NextResponse } from "next/server"

import { DJANGO_API_ENDPOINT } from "@/config/defaults"
import ApiProxy from "../../../proxy"

export const dynamic = "force-dynamic"

export async function GET(request, context) {
  const params = await context.params
  const response = await ApiProxy.get(`${DJANGO_API_ENDPOINT}/questions/${params.id}/ai-tagging/`, true)
  return NextResponse.json(response.data, { status: response.status, headers: { "Cache-Control": "no-store" } })
}
