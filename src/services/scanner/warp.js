// warp.js — straighten the selected page and clean it up for reading.
//
// Pure functions on greyscale Uint8 buffers (testable in Node):
//   outputSize     page size from the quad (snaps to A4 when close), capped at the
//                  vision reader's high-detail budget so nothing is wasted
//   warpPerspective  perspective-correct the quad into a flat rectangle
//                  (homography + bilinear sampling)
//   enhanceForReading  greyscale "scan" look: removes shadows and uneven light by
//                  dividing by an estimate of the paper brightness, then sets
//                  paper to white and darkens faint pencil strokes
//   plainGrey      greyscale with gentle auto-levels only
//   rotateQuarter  rotate by 90° steps

// Same limits as the backend reader (services/vision/transcribe.py).
export const PATCH = 32
export const PATCH_BUDGET = 2500
export const MAX_SIDE = 2048
const A4 = Math.SQRT2

function patches(w, h) {
  return Math.ceil(w / PATCH) * Math.ceil(h / PATCH)
}

/** Largest size (same aspect) within the reader's high-detail budget; never enlarges. */
export function fitToBudget(width, height) {
  let scale = Math.min(1, MAX_SIDE / Math.max(width, height), Math.sqrt((PATCH_BUDGET * PATCH * PATCH) / (width * height)))
  let w = Math.max(1, Math.floor(width * scale))
  let h = Math.max(1, Math.floor(height * scale))
  while (patches(w, h) > PATCH_BUDGET) {
    scale *= 0.99
    w = Math.max(1, Math.floor(width * scale))
    h = Math.max(1, Math.floor(height * scale))
  }
  return { width: w, height: h }
}

const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y)

/** Output size for a quad [tl, tr, br, bl] in source pixels. */
export function outputSize(quad) {
  let width = Math.max(dist(quad[0], quad[1]), dist(quad[3], quad[2]))
  let height = Math.max(dist(quad[0], quad[3]), dist(quad[1], quad[2]))
  // Perspective shortens the far side; most school pages are A4, so snap when close.
  const ratio = height / width
  if (Math.abs(ratio / A4 - 1) < 0.08) height = width * A4
  else if (Math.abs(ratio * A4 - 1) < 0.08) width = height * A4
  return fitToBudget(Math.max(1, Math.round(width)), Math.max(1, Math.round(height)))
}

/** Solve the 8x8 system for the homography mapping each `from` point to `to`. */
export function homography(from, to) {
  const A = []
  const b = []
  for (let i = 0; i < 4; i++) {
    const { x, y } = from[i]
    const { x: u, y: v } = to[i]
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y])
    b.push(u)
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y])
    b.push(v)
  }
  // Gaussian elimination with partial pivoting.
  for (let col = 0; col < 8; col++) {
    let pivot = col
    for (let r = col + 1; r < 8; r++) if (Math.abs(A[r][col]) > Math.abs(A[pivot][col])) pivot = r
    ;[A[col], A[pivot]] = [A[pivot], A[col]]
    ;[b[col], b[pivot]] = [b[pivot], b[col]]
    const p = A[col][col]
    if (Math.abs(p) < 1e-12) throw new Error("Degenerate page corners")
    for (let r = col + 1; r < 8; r++) {
      const f = A[r][col] / p
      for (let c = col; c < 8; c++) A[r][c] -= f * A[col][c]
      b[r] -= f * b[col]
    }
  }
  const h = new Array(8)
  for (let r = 7; r >= 0; r--) {
    let s = b[r]
    for (let c = r + 1; c < 8; c++) s -= A[r][c] * h[c]
    h[r] = s / A[r][r]
  }
  return [...h, 1]
}

/**
 * Warp the quad region of a greyscale source (Uint8Array, sw x sh) into a
 * width x height rectangle. Returns Uint8ClampedArray (greyscale).
 */
export function warpPerspective(src, sw, sh, quad, width, height) {
  // Map output pixels back to the source (inverse mapping, no holes).
  const H = homography(
    [{ x: 0, y: 0 }, { x: width, y: 0 }, { x: width, y: height }, { x: 0, y: height }],
    quad
  )
  const out = new Uint8ClampedArray(width * height)
  for (let y = 0; y < height; y++) {
    const oy = y + 0.5
    for (let x = 0; x < width; x++) {
      const ox = x + 0.5
      const w = H[6] * ox + H[7] * oy + H[8]
      const fx = (H[0] * ox + H[1] * oy + H[2]) / w - 0.5
      const fy = (H[3] * ox + H[4] * oy + H[5]) / w - 0.5
      const x0 = Math.max(0, Math.min(sw - 1, Math.floor(fx)))
      const y0 = Math.max(0, Math.min(sh - 1, Math.floor(fy)))
      const x1 = Math.min(sw - 1, x0 + 1)
      const y1 = Math.min(sh - 1, y0 + 1)
      const ax = Math.max(0, Math.min(1, fx - x0))
      const ay = Math.max(0, Math.min(1, fy - y0))
      const top = src[y0 * sw + x0] * (1 - ax) + src[y0 * sw + x1] * ax
      const bottom = src[y1 * sw + x0] * (1 - ax) + src[y1 * sw + x1] * ax
      out[y * width + x] = top * (1 - ay) + bottom * ay
    }
  }
  return out
}

function histogramPercentile(values, p, bins = 1024, max = 1.25) {
  const hist = new Uint32Array(bins)
  for (let i = 0; i < values.length; i++) {
    hist[Math.max(0, Math.min(bins - 1, Math.floor((values[i] / max) * (bins - 1))))]++
  }
  const target = p * values.length
  let acc = 0
  for (let i = 0; i < bins; i++) {
    acc += hist[i]
    if (acc >= target) return (i / (bins - 1)) * max
  }
  return max
}

/** Estimate paper brightness: block maximum (removes ink), widened, then smoothed. */
function paperBackground(grey, width, height, block) {
  const bw = Math.ceil(width / block)
  const bh = Math.ceil(height / block)
  const small = new Float32Array(bw * bh)
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      let m = 0
      const yEnd = Math.min(height, (by + 1) * block)
      const xEnd = Math.min(width, (bx + 1) * block)
      for (let y = by * block; y < yEnd; y++) {
        for (let x = bx * block; x < xEnd; x++) if (grey[y * width + x] > m) m = grey[y * width + x]
      }
      small[by * bw + bx] = m
    }
  }
  // 3x3 maximum removes thicker strokes, then two 3x3 box blurs smooth the lighting.
  const grow = new Float32Array(small.length)
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      let m = 0
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const yy = Math.min(bh - 1, Math.max(0, y + dy))
          const xx = Math.min(bw - 1, Math.max(0, x + dx))
          m = Math.max(m, small[yy * bw + xx])
        }
      }
      grow[y * bw + x] = m
    }
  }
  let cur = grow
  for (let pass = 0; pass < 2; pass++) {
    const next = new Float32Array(cur.length)
    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < bw; x++) {
        let s = 0
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            s += cur[Math.min(bh - 1, Math.max(0, y + dy)) * bw + Math.min(bw - 1, Math.max(0, x + dx))]
          }
        }
        next[y * bw + x] = s / 9
      }
    }
    cur = next
  }
  return { data: cur, bw, bh }
}

/**
 * Greyscale scan look tuned for handwriting recognition: flat white paper,
 * no shadows, dark strokes. Input/output: greyscale Uint8 buffers.
 */
export function enhanceForReading(grey, width, height) {
  const block = Math.max(8, Math.round(Math.max(width, height) / 96))
  const bg = paperBackground(grey, width, height, block)
  const ratio = new Float32Array(width * height)
  for (let y = 0; y < height; y++) {
    const gy = Math.max(0, Math.min(bg.bh - 1, (y + 0.5) / block - 0.5))
    const y0 = Math.floor(gy)
    const y1 = Math.min(bg.bh - 1, y0 + 1)
    const ay = gy - y0
    for (let x = 0; x < width; x++) {
      const gx = Math.max(0, Math.min(bg.bw - 1, (x + 0.5) / block - 0.5))
      const x0 = Math.floor(gx)
      const x1 = Math.min(bg.bw - 1, x0 + 1)
      const ax = gx - x0
      const b =
        (bg.data[y0 * bg.bw + x0] * (1 - ax) + bg.data[y0 * bg.bw + x1] * ax) * (1 - ay) +
        (bg.data[y1 * bg.bw + x0] * (1 - ax) + bg.data[y1 * bg.bw + x1] * ax) * ay
      ratio[y * width + x] = grey[y * width + x] / Math.max(24, b)
    }
  }
  const black = histogramPercentile(ratio, 0.004)
  const white = Math.max(black + 0.15, 0.9)
  const out = new Uint8ClampedArray(width * height)
  for (let i = 0; i < out.length; i++) {
    const t = (ratio[i] - black) / (white - black)
    // Paper → pure white; gamma > 1 darkens faint pencil without touching the paper.
    out[i] = t >= 1 ? 255 : t <= 0 ? 0 : 255 * Math.pow(t, 1.6)
  }
  return out
}

/** Greyscale with gentle auto-levels (no shadow removal). */
export function plainGrey(grey) {
  const values = new Float32Array(grey.length)
  for (let i = 0; i < grey.length; i++) values[i] = grey[i] / 255
  const lo = histogramPercentile(values, 0.005, 1024, 1)
  const hi = Math.max(lo + 0.2, histogramPercentile(values, 0.995, 1024, 1))
  const out = new Uint8ClampedArray(grey.length)
  for (let i = 0; i < grey.length; i++) out[i] = (255 * (values[i] - lo)) / (hi - lo)
  return out
}

/** Rotate a greyscale buffer by quarterTurns × 90° clockwise. */
export function rotateQuarter(data, width, height, quarterTurns) {
  const turns = ((quarterTurns % 4) + 4) % 4
  if (!turns) return { data, width, height }
  const w2 = turns % 2 ? height : width
  const h2 = turns % 2 ? width : height
  const out = new Uint8ClampedArray(data.length)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let nx
      let ny
      if (turns === 1) { nx = height - 1 - y; ny = x }
      else if (turns === 2) { nx = width - 1 - x; ny = height - 1 - y }
      else { nx = y; ny = width - 1 - x }
      out[ny * w2 + nx] = data[y * width + x]
    }
  }
  return { data: out, width: w2, height: h2 }
}

/** Greyscale buffer → RGBA (for canvas putImageData). */
export function greyToRGBA(grey) {
  const rgba = new Uint8ClampedArray(grey.length * 4)
  for (let i = 0, j = 0; i < grey.length; i++, j += 4) {
    rgba[j] = rgba[j + 1] = rgba[j + 2] = grey[i]
    rgba[j + 3] = 255
  }
  return rgba
}
