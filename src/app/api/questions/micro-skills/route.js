// /api/questions/micro-skills — Micro-Skill Attributes (independent of the Layer 1-3 hierarchy).

import { NextResponse } from "next/server"

import { DJANGO_API_ENDPOINT } from "@/config/defaults"
import ApiProxy from "../../proxy"

const URL_BASE = `${DJANGO_API_ENDPOINT}/questions/micro-skills/`

export async function GET(request) {
  const { search } = new URL(request.url)
  const response = await ApiProxy.get(`${URL_BASE}${search}`, true)
  return NextResponse.json(response.data, { status: response.status })
}

export async function POST(request) {
  const response = await ApiProxy.post(URL_BASE, await request.json(), true)
  return NextResponse.json(response.data, { status: response.status })
}
