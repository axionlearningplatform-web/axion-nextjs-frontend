import { NextResponse } from "next/server"

import { DJANGO_API_ENDPOINT } from "@/config/defaults"
import ApiProxy from "../../../proxy"

const URL_BASE = `${DJANGO_API_ENDPOINT}/questions/micro-skills/`

export async function PATCH(request, context) {
  const params = await context.params
  const response = await ApiProxy.patch(`${URL_BASE}${params.id}/`, await request.json(), true)
  return NextResponse.json(response.data, { status: response.status })
}

export async function DELETE(request, context) {
  const params = await context.params
  const response = await ApiProxy.delete(`${URL_BASE}${params.id}/`, true)
  return NextResponse.json(response.data, { status: response.status })
}
