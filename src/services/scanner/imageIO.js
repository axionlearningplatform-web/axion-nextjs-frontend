// imageIO.js — browser glue for the scanner: load photos, detect, render pages.
// All processing stays on the device (canvas + the pure modules), no network.

import { detectDocument, greyFromRGBA } from "./detect"
import { buildPdf } from "./pdf"
import { enhanceForReading, greyToRGBA, outputSize, plainGrey, rotateQuarter, warpPerspective } from "./warp"

// Source photos are kept at up to this size: enough detail for a sharp page at
// the reader's budget (~1330x1880) even when the page fills only part of the frame.
export const SOURCE_MAX_SIDE = 3000
const RESULT_QUALITY = 0.9

function makeCanvas(width, height) {
  const canvas = document.createElement("canvas")
  canvas.width = width
  canvas.height = height
  return canvas
}

function fitSize(width, height, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(width, height))
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

/** Draw any image source onto a canvas no larger than maxSide. */
export function drawToCanvas(source, sourceWidth, sourceHeight, maxSide = SOURCE_MAX_SIDE) {
  const { width, height } = fitSize(sourceWidth, sourceHeight, maxSide)
  const canvas = makeCanvas(width, height)
  const ctx = canvas.getContext("2d")
  ctx.imageSmoothingQuality = "high"
  ctx.drawImage(source, 0, 0, width, height)
  return canvas
}

/** Load a photo File/Blob into a canvas, applying the camera's EXIF rotation. */
export async function loadImageToCanvas(blob, maxSide = SOURCE_MAX_SIDE) {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" })
      const canvas = drawToCanvas(bitmap, bitmap.width, bitmap.height, maxSide)
      bitmap.close?.()
      return canvas
    } catch {
      // Fall through to <img>, which some browsers decode more formats with.
    }
  }
  const url = URL.createObjectURL(blob)
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error("This photo could not be opened."))
      el.src = url
    })
    return drawToCanvas(img, img.naturalWidth, img.naturalHeight, maxSide)
  } finally {
    URL.revokeObjectURL(url)
  }
}

export function canvasToBlob(canvas, type = "image/jpeg", quality = RESULT_QUALITY) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("Could not save the scan."))), type, quality)
  })
}

/** Greyscale pixels of a canvas as Float32 (for detection). */
export function canvasGrey(canvas) {
  const { width, height } = canvas
  const rgba = canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, width, height).data
  return { data: greyFromRGBA(rgba, width, height), width, height }
}

/** Detect the page in a canvas. Returns { quad, found, score } in canvas pixels. */
export function detectInCanvas(canvas, options) {
  return detectDocument(canvasGrey(canvas), options)
}

/**
 * Straighten + clean the page: perspective warp of the quad, greyscale filter,
 * rotation. Returns { blob, width, height } (JPEG sized for the reader).
 * filter: "scan" (shadow-free, high contrast; best for reading) | "grey".
 */
export async function renderPage(sourceCanvas, quad, { filter = "scan", rotation = 0 } = {}) {
  const grey = canvasGrey(sourceCanvas)
  const source = Uint8Array.from(grey.data)
  const size = outputSize(quad)
  const flat = warpPerspective(source, grey.width, grey.height, quad, size.width, size.height)
  const filtered = filter === "grey" ? plainGrey(flat) : enhanceForReading(flat, size.width, size.height)
  const turned = rotateQuarter(filtered, size.width, size.height, rotation)
  const canvas = makeCanvas(turned.width, turned.height)
  canvas.getContext("2d").putImageData(new ImageData(greyToRGBA(turned.data), turned.width, turned.height), 0, 0)
  const blob = await canvasToBlob(canvas)
  return { blob, width: turned.width, height: turned.height }
}

/** Scanned pages → one PDF Blob (pages in order). */
export async function pagesToPdf(pages) {
  const parts = []
  for (const page of pages) {
    parts.push({ jpeg: new Uint8Array(await page.resultBlob.arrayBuffer()), width: page.width, height: page.height })
  }
  return new Blob([buildPdf(parts)], { type: "application/pdf" })
}

/** Let the browser paint (e.g. a "Processing…" state) before heavy work. */
export function nextFrame() {
  return new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)))
}
