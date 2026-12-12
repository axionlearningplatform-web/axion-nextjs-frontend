import { NextResponse } from "next/server"

import { DJANGO_API_ENDPOINT } from "@/config/defaults"
import ApiProxy from "../../../../proxy"

const ACTIONS = new Set(["submit", "suggest"])

export const maxDuration = 130

// POST /api/questions/imports/[id]/submit  creates one question
// POST /api/questions/imports/[id]/suggest asks the AI where one unclear text belongs
export async function POST(request, context) {
  const { id, action } = await context.params
  if (!ACTIONS.has(action)) return NextResponse.json({ detail: "Not found." }, { status: 404 })
  const url = `${DJANGO_API_ENDPOINT}/questions/imports/${encodeURIComponent(id)}/${action}/`
  const response = await ApiProxy.post(url, await request.json(), true)
  return NextResponse.json(response.data, { status: response.status })
}
