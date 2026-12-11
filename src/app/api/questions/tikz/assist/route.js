// POST /api/questions/tikz/assist — starts a diagram-assistant job on the backend (DeepInfra;
// the API key never reaches the browser). Returns {id, status}; poll GET .../assist/[jobId].
// The work runs in the background on the server, so slow models never hit a request timeout.

import { NextResponse } from "next/server"

import { DJANGO_API_ENDPOINT } from "@/config/defaults"
import ApiProxy from "../../../proxy"

export const dynamic = "force-dynamic"

export async function POST(request) {
  const body = await request.text()
  if (body.length > 9 * 1024 * 1024) {
    return NextResponse.json({ detail: "The reference image is too large." }, { status: 413 })
  }
  let upstream
  try {
    upstream = await fetch(`${DJANGO_API_ENDPOINT}/questions/tikz/assist/`, {
      method: "POST",
      headers: await ApiProxy.getHeaders(true),
      body,
    })
  } catch {
    return NextResponse.json({ detail: "Cannot reach the API server." }, { status: 502 })
  }
  const data = await upstream.json().catch(() => ({ detail: `The diagram assistant returned HTTP ${upstream.status}.` }))
  return NextResponse.json(data, { status: upstream.status, headers: { "Cache-Control": "no-store" } })
}
