// POST /api/ink/recognize — read canvas strokes with MyScript Cloud (iink REST).
//
// The browser sends its stroke data here; this server route signs the request
// with the MyScript keys (which never reach the browser) and forwards it.
// One MyScript request is used per non-empty page.
//
// Env (.env.local):
//   MYSCRIPT_APPLICATION_KEY=...
//   MYSCRIPT_HMAC_KEY=...
//   MYSCRIPT_HOST=https://cloud.myscript.com   (optional)

import crypto from "node:crypto"
import { NextResponse } from "next/server"

import { DJANGO_API_ENDPOINT } from "@/config/defaults"
import ApiProxy from "../../proxy"

const HOST = process.env.MYSCRIPT_HOST || "https://cloud.myscript.com"
const RECOGNIZE_URL = `${HOST.replace(/\/$/, "")}/api/v4.0/iink/recognize`
// Canvas page units are CSS pixels at 820 wide; 1 CSS px ≈ 0.2646 mm.
const MM_PER_UNIT = 0.2646
const MAX_PAGES = 10

function toMyScriptStrokes(strokes) {
  return (strokes || [])
    .filter((s) => s && s.tool !== "pixel-eraser" && s.tool !== "stroke-eraser")
    .map((s, index) => {
      const points = (s.points || []).filter((p) => Number.isFinite(p?.x) && Number.isFinite(p?.y))
      if (!points.length) return null
      const t0 = Number.isFinite(points[0].timestamp) ? points[0].timestamp : 0
      const stroke = {
        id: String(s.id || index),
        x: points.map((p) => Math.round(p.x * 100) / 100),
        y: points.map((p) => Math.round(p.y * 100) / 100),
      }
      if (points.every((p) => Number.isFinite(p.timestamp))) {
        stroke.t = points.map((p) => Math.round(p.timestamp - t0))
      }
      if (points.every((p) => Number.isFinite(p.pressure))) {
        stroke.p = points.map((p) => Math.min(0.99, Math.max(0.01, p.pressure)))
      }
      return stroke
    })
    .filter(Boolean)
}

function rawContentRequest(strokes) {
  return {
    scaleX: MM_PER_UNIT,
    scaleY: MM_PER_UNIT,
    contentType: "Raw Content",
    configuration: {
      lang: "en_US",
      "raw-content": {
        recognition: { types: ["text", "math"] },
        classification: { types: ["text", "math", "shape", "decoration", "drawing"] },
      },
      export: {
        jiix: {
          "bounding-box": false,
          strokes: false,
          ranges: false,
          text: { characters: false, words: false },
        },
      },
    },
    strokes,
  }
}

async function recognisePage(strokes, applicationKey, hmacKey) {
  // Sign exactly the bytes we send: HMAC-SHA512, key = applicationKey + hmacKey.
  const body = JSON.stringify(rawContentRequest(strokes))
  const hmac = crypto.createHmac("sha512", applicationKey + hmacKey).update(body).digest("hex")
  const response = await fetch(RECOGNIZE_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/vnd.myscript.jiix,application/json",
      applicationKey,
      hmac,
    },
    body,
    cache: "no-store",
  })
  const text = await response.text()
  let data = null
  try {
    data = JSON.parse(text)
  } catch {
    data = { raw: text }
  }
  if (!response.ok) {
    const error = new Error(data?.message || `MyScript returned HTTP ${response.status}`)
    error.status = response.status
    error.code = data?.code
    throw error
  }
  return data
}

/** Turn a JIIX Raw Content result into display blocks: text with $math$, or math. */
function blocksFromJiix(jiix) {
  const elements = Array.isArray(jiix?.elements) ? jiix.elements : []
  const blocks = elements
    .filter((el) => el?.type === "Text" || el?.type === "Math")
    .map((el) => ({
      type: el.type === "Math" ? "math" : "text",
      label: String(el.label ?? ""),
    }))
    .filter((block) => block.label.trim())
  if (!blocks.length && typeof jiix?.label === "string" && jiix.label.trim()) {
    blocks.push({ type: "text", label: jiix.label })
  }
  return blocks
}

/**
 * The one transcript the marking model receives. MyScript labels already wrap
 * maths in $...$ (e.g. "the answer $x = 3$", "$2x + 1 = 5$"), so blocks are
 * used exactly as returned, one per line, in writing order. Nothing else from
 * the JIIX (lines, spans, positions) is sent.
 */
function transcriptFromPages(pages) {
  const written = pages.filter((page) => page.blocks?.length)
  return written
    .map((page) => {
      const body = page.blocks.map((block) => block.label.trim()).join("\n")
      return written.length > 1 ? `[Page ${page.index + 1}]\n${body}` : body
    })
    .join("\n\n")
    .trim()
}

export async function POST(request) {
  // Only signed-in users may spend MyScript requests: Django checks the token.
  const me = await ApiProxy.get(`${DJANGO_API_ENDPOINT}/auth/me`, true)
  if (me.status !== 200) {
    return NextResponse.json({ detail: "Please log in." }, { status: 401 })
  }

  const applicationKey = process.env.MYSCRIPT_APPLICATION_KEY
  const hmacKey = process.env.MYSCRIPT_HMAC_KEY
  if (!applicationKey || !hmacKey) {
    return NextResponse.json(
      { code: "not.configured", detail: "MyScript keys are not set (MYSCRIPT_APPLICATION_KEY / MYSCRIPT_HMAC_KEY)." },
      { status: 503 }
    )
  }

  let payload
  try {
    payload = await request.json()
  } catch {
    return NextResponse.json({ detail: "Invalid JSON." }, { status: 400 })
  }

  const pages = Array.isArray(payload?.pages) ? payload.pages.slice(0, MAX_PAGES) : []
  const started = Date.now()
  const results = []
  let requests = 0
  try {
    for (let index = 0; index < pages.length; index++) {
      const strokes = toMyScriptStrokes(pages[index]?.strokes)
      if (!strokes.length) {
        results.push({ index, blocks: [], empty: true })
        continue
      }
      requests += 1
      const jiix = await recognisePage(strokes, applicationKey, hmacKey)
      results.push({ index, blocks: blocksFromJiix(jiix) })
    }
  } catch (error) {
    return NextResponse.json(
      { code: error.code || "myscript.error", detail: error.message },
      // Always 502 so a MyScript 401 (bad keys) is not mistaken for a logged-out user.
      { status: 502 }
    )
  }

  return NextResponse.json({
    pages: results,
    transcript: transcriptFromPages(results),
    requests,
    ms: Date.now() - started,
  })
}
