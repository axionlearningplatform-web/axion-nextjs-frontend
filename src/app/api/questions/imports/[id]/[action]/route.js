import { NextResponse } from "next/server"

import { DJANGO_API_ENDPOINT } from "@/config/defaults"
import ApiProxy from "../../../../proxy"

// submit: creates one question. suggest: asks the AI where one unclear text belongs.
// arrange: splits, joins or changes questions before they are sent.
// generate: queues AI answers. solution: reads, or saves the teacher's version of, one answer.
const POSTS = new Set(["submit", "suggest", "generate", "solution", "arrange"])
// solutions: the state of every answer, and the tokens used
const GETS = new Set(["solutions"])

export const maxDuration = 130

const target = (id, action) => `${DJANGO_API_ENDPOINT}/questions/imports/${encodeURIComponent(id)}/${action}/`
const notFound = () => NextResponse.json({ detail: "Not found." }, { status: 404 })

export async function GET(_request, context) {
  const { id, action } = await context.params
  if (!GETS.has(action)) return notFound()
  const response = await ApiProxy.get(target(id, action), true)
  return NextResponse.json(response.data, { status: response.status, headers: { "Cache-Control": "no-store" } })
}

export async function POST(request, context) {
  const { id, action } = await context.params
  if (!POSTS.has(action)) return notFound()
  const response = await ApiProxy.post(target(id, action), await request.json(), true)
  return NextResponse.json(response.data, { status: response.status })
}
