// POST /api/questions/svg/scene — SVG visuals (image → SVG). Starts a DeepSeek job on the backend
// (API key stays server-side). Returns {id, status}; poll GET /api/questions/tikz/assist/[jobId].

import { NextResponse } from "next/server"

import { DJANGO_API_ENDPOINT } from "@/config/defaults"
import ApiProxy from "../../../proxy"

export const dynamic = "force-dynamic"

export async function POST(request) {
  const body = await request.text()
  if (body.length > 14 * 1024 * 1024) {
    return NextResponse.json({ detail: "The image is too large." }, { status: 413 })
  }
  let upstream
  try {
    upstream = await fetch(`${DJANGO_API_ENDPOINT}/questions/svg/scene/`, {
      method: "POST",
      headers: await ApiProxy.getHeaders(true),
      body,
    })
  } catch {
    return NextResponse.json({ detail: "Cannot reach the API server." }, { status: 502 })
  }
  const data = await upstream.json().catch(() => ({ detail: `The server returned HTTP ${upstream.status}.` }))
  return NextResponse.json(data, { status: upstream.status, headers: { "Cache-Control": "no-store" } })
}
