import { NextResponse } from "next/server"

import { DJANGO_API_ENDPOINT } from "@/config/defaults"
import ApiProxy from "../../../proxy"

// GET /api/questions/imports/[id]: the saved preview of one import.
export async function GET(_request, context) {
  const { id } = await context.params
  const response = await ApiProxy.get(`${DJANGO_API_ENDPOINT}/questions/imports/${encodeURIComponent(id)}/`, true)
  return NextResponse.json(response.data, { status: response.status, headers: { "Cache-Control": "no-store" } })
}
