// SVG visuals (image → SVG): clean up a photo/scan of a diagram in the browser before the model sees it.
// Deterministic canvas work only (no AI). Each step is applied only when the image needs it:
//  1. downscale for analysis (long side ≤ 1600 px)
//  2. estimate the paper colour from the image border
//  3. shadow / uneven-lighting flattening (photos only): divide by a coarse local-paper estimate,
//     falling back to the global paper colour where a cell is mostly ink or shading
//  4. white balance (paper → white) and a levels stretch, keeping meaningful colours
//  5. crop to the diagram's content with a small margin
// Output: a JPEG data URL (long side ≤ 1280 px) plus sizes so the scene keeps the original aspect ratio.

const ANALYSIS_MAX = 1600
const OUTPUT_MAX = 1280

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const image = new Image()
    image.onload = () => resolve({ image, url })
    image.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error("This image could not be opened."))
    }
    image.src = url
  })
}

const luminance = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b

function median(values) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

function percentile(sortedValues, p) {
  if (!sortedValues.length) return 0
  return sortedValues[Math.min(sortedValues.length - 1, Math.max(0, Math.floor(p * sortedValues.length)))]
}

/** Paper colour = median of the outer 3% border. */
function estimatePaper(data, width, height) {
  const band = Math.max(2, Math.round(Math.min(width, height) * 0.03))
  const rs = [], gs = [], bs = []
  const step = Math.max(1, Math.floor((width + height) / 400))
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      if (x >= band && x < width - band && y >= band && y < height - band) continue
      const i = (y * width + x) * 4
      rs.push(data[i]); gs.push(data[i + 1]); bs.push(data[i + 2])
    }
  }
  const paper = [median(rs), median(gs), median(bs)]
  const lum = rs.map((r, k) => luminance(r, gs[k], bs[k]))
  const mean = lum.reduce((a, b) => a + b, 0) / Math.max(1, lum.length)
  const spread = Math.sqrt(lum.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, lum.length))
  return { paper, paperLum: luminance(...paper), borderSpread: spread }
}

/** Coarse local-paper map: 90th-percentile brightness per cell, so ink doesn't count as background. */
function localPaperMap(data, width, height, paperLum) {
  const cells = 12
  const cw = Math.ceil(width / cells), ch = Math.ceil(height / cells)
  const grid = new Float32Array(cells * cells)
  for (let cy = 0; cy < cells; cy++) {
    for (let cx = 0; cx < cells; cx++) {
      const values = []
      for (let y = cy * ch; y < Math.min(height, (cy + 1) * ch); y += 2) {
        for (let x = cx * cw; x < Math.min(width, (cx + 1) * cw); x += 2) {
          const i = (y * width + x) * 4
          values.push(luminance(data[i], data[i + 1], data[i + 2]))
        }
      }
      values.sort((a, b) => a - b)
      const local = percentile(values, 0.9)
      // A cell that is mostly ink/fill (much darker than paper) keeps the global estimate,
      // so shaded regions are not washed out.
      grid[cy * cells + cx] = local > paperLum * 0.55 ? local : paperLum
    }
  }
  return (x, y) => {
    const gx = Math.min(cells - 1.001, Math.max(0, x / cw - 0.5))
    const gy = Math.min(cells - 1.001, Math.max(0, y / ch - 0.5))
    const x0 = Math.floor(gx), y0 = Math.floor(gy), tx = gx - x0, ty = gy - y0
    const x1 = Math.min(cells - 1, x0 + 1), y1 = Math.min(cells - 1, y0 + 1)
    const a = grid[y0 * cells + x0], b = grid[y0 * cells + x1], c = grid[y1 * cells + x0], d = grid[y1 * cells + x1]
    return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty
  }
}

/** Bounding box of "ink" (pixels clearly different from white), ignoring sparse specks. */
function contentBox(data, width, height) {
  const isInk = (i) => {
    const r = data[i], g = data[i + 1], b = data[i + 2]
    return luminance(r, g, b) < 200 || Math.max(r, g, b) - Math.min(r, g, b) > 60
  }
  const rows = new Uint32Array(height), cols = new Uint32Array(width)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (isInk((y * width + x) * 4)) { rows[y]++; cols[x]++ }
    }
  }
  const minRow = Math.max(2, width * 0.004), minCol = Math.max(2, height * 0.004)
  let top = 0, bottom = height - 1, left = 0, right = width - 1
  while (top < bottom && rows[top] < minRow) top++
  while (bottom > top && rows[bottom] < minRow) bottom--
  while (left < right && cols[left] < minCol) left++
  while (right > left && cols[right] < minCol) right--
  if (right - left < width * 0.1 || bottom - top < height * 0.1) return null // nothing sensible: keep all
  const pad = Math.round(Math.max(right - left, bottom - top) * 0.04)
  return {
    x: Math.max(0, left - pad),
    y: Math.max(0, top - pad),
    w: Math.min(width, right + pad + 1) - Math.max(0, left - pad),
    h: Math.min(height, bottom + pad + 1) - Math.max(0, top - pad),
  }
}

/**
 * @returns {Promise<{dataUrl: string, width: number, height: number, original: {width: number, height: number}, steps: string[], previewUrl: string}>}
 */
export async function preprocessDiagramImage(file) {
  if (!file?.type?.startsWith("image/")) throw new Error("Choose a PNG, JPEG or WebP image.")
  const { image, url } = await loadImage(file)
  try {
    const original = { width: image.naturalWidth, height: image.naturalHeight }
    const scale = Math.min(1, ANALYSIS_MAX / Math.max(original.width, original.height))
    const width = Math.max(1, Math.round(original.width * scale))
    const height = Math.max(1, Math.round(original.height * scale))
    const canvas = document.createElement("canvas")
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext("2d", { willReadFrequently: true })
    ctx.fillStyle = "#ffffff" // transparent PNGs → white paper
    ctx.fillRect(0, 0, width, height)
    ctx.drawImage(image, 0, 0, width, height)
    const frame = ctx.getImageData(0, 0, width, height)
    const data = frame.data
    const steps = []

    const { paper, paperLum, borderSpread } = estimatePaper(data, width, height)
    const lightPaper = paperLum > 120
    const darkPaper = paperLum < 90 // e.g. a screenshot of a dark-mode diagram or a blackboard

    if (darkPaper) {
      // Invert lightness only (keeps hues), so the model always sees dark-on-light.
      for (let i = 0; i < data.length; i += 4) {
        data[i] = 255 - data[i]; data[i + 1] = 255 - data[i + 1]; data[i + 2] = 255 - data[i + 2]
      }
      steps.push("dark background inverted to light")
    } else if (lightPaper) {
      const isPhoto = borderSpread > 6 || paperLum < 235
      const local = isPhoto ? localPaperMap(data, width, height, paperLum) : null
      if (isPhoto) steps.push("shadows and uneven lighting flattened")
      // White balance: scale each channel so the paper becomes white (removes yellow/blue casts).
      const gain = paper.map((c) => (c > 40 ? Math.min(2.2, 255 / c) : 1))
      if (gain.some((g) => Math.abs(g - 1) > 0.03)) steps.push("paper colour cast removed")
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = (y * width + x) * 4
          const shade = local ? Math.min(1.6, paperLum / Math.max(1, local(x, y))) : 1
          for (let c = 0; c < 3; c++) data[i + c] = Math.min(255, data[i + c] * gain[c] * shade)
        }
      }
    }

    // Levels: darkest ink → black, paper → white (contrast for faint pencil/blurry scans).
    const lums = []
    for (let i = 0; i < data.length; i += 16) lums.push(luminance(data[i], data[i + 1], data[i + 2]))
    lums.sort((a, b) => a - b)
    const black = percentile(lums, 0.01), white = Math.max(black + 40, percentile(lums, 0.6))
    if (black > 25 || white < 235) {
      const range = white - black
      for (let i = 0; i < data.length; i += 4) {
        for (let c = 0; c < 3; c++) data[i + c] = Math.max(0, Math.min(255, ((data[i + c] - black) / range) * 255))
      }
      steps.push("contrast normalised")
    }
    ctx.putImageData(frame, 0, 0)

    const box = contentBox(data, width, height) || { x: 0, y: 0, w: width, h: height }
    if (box.w < width * 0.95 || box.h < height * 0.95) steps.push("cropped to the diagram")

    const outScale = Math.min(1, OUTPUT_MAX / Math.max(box.w, box.h))
    const out = document.createElement("canvas")
    out.width = Math.max(1, Math.round(box.w * outScale))
    out.height = Math.max(1, Math.round(box.h * outScale))
    const outCtx = out.getContext("2d")
    outCtx.fillStyle = "#ffffff"
    outCtx.fillRect(0, 0, out.width, out.height)
    outCtx.imageSmoothingQuality = "high"
    outCtx.drawImage(canvas, box.x, box.y, box.w, box.h, 0, 0, out.width, out.height)
    const dataUrl = out.toDataURL("image/jpeg", 0.92)
    return { dataUrl, previewUrl: dataUrl, width: out.width, height: out.height, original, steps }
  } finally {
    URL.revokeObjectURL(url)
  }
}
