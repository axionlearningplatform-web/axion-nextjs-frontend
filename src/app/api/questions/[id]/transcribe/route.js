// POST /api/questions/[id]/transcribe — Photo tab uploads (photos / PDFs).
//
// Forwards the files to Django, which reads them with the VISION_MODEL and
// returns a transcript (words as text, maths in $...$). The practice page then
// marks that transcript through /mark/, the same way as MyScript canvas reads.

import { NextResponse } from "next/server"

import { DJANGO_API_ENDPOINT } from "@/config/defaults"
import { getToken } from "@/lib/auth"

const DJANGO_API_QUESTIONS_URL = `${DJANGO_API_ENDPOINT}/questions/`

export const runtime = "nodejs"
export const maxDuration = 120

export async function POST(request, context) {
  let formData
  try {
    formData = await request.formData()
  } catch (error) {
    return NextResponse.json(
      { detail: "Could not read the uploaded files.", message: String(error) },
      { status: 400 }
    )
  }

  try {
    const params = await context.params
    const headers = { Accept: "application/json" }
    const token = await getToken()
    if (token) headers.Authorization = `Bearer ${token}`

    const response = await fetch(`${DJANGO_API_QUESTIONS_URL}${params.id}/transcribe/`, {
      method: "POST",
      headers,
      body: formData,
    })
    const text = await response.text()
    let data = {}
    try {
      data = text ? JSON.parse(text) : {}
    } catch {
      data = { detail: "Backend returned a non-JSON response." }
    }
    return NextResponse.json(data, { status: response.status })
  } catch (error) {
    console.error("[transcribe route]", error)
    return NextResponse.json({ detail: "Could not reach the server to read your work." }, { status: 502 })
  }
}
