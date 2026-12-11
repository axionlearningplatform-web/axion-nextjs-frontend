// GET /api/questions/tikz/assist/[jobId] — progress / result of a diagram-assistant job.

import { NextResponse } from "next/server"

import { DJANGO_API_ENDPOINT } from "@/config/defaults"
import ApiProxy from "../../../../proxy"

export const dynamic = "force-dynamic"

export async function GET(request, context) {
  const { jobId } = await context.params
  const response = await ApiProxy.get(`${DJANGO_API_ENDPOINT}/questions/tikz/assist/${encodeURIComponent(jobId)}/`, true)
  return NextResponse.json(response.data, { status: response.status, headers: { "Cache-Control": "no-store" } })
}
