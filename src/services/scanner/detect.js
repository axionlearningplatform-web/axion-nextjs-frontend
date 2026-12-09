// detect.js — find the page outline in a photo (no libraries, no network).
//
// Pure functions on single-channel images { data, width, height } so they can
// be unit-tested in Node. Pipeline:
//   1. greyscale + downscale (~512px) + blur
//   2. several candidate outlines:
//        A. bright-paper region (Otsu threshold → largest blob → convex hull)
//        B. edge-enclosed region (strong gradients → region not reachable from
//           the photo border → largest blob → convex hull)
//      each hull → the largest-area 4-corner polygon on it
//   3. score every candidate by "edge support": how strong the image gradient
//      is along all four sides (a real page edge has contrast all the way
//      round); geometry sanity checks reject slivers and twisted shapes
//   4. refine the winner at higher resolution: each side is re-fitted as a
//      straight line through the strongest nearby edge points, and corners are
//      the intersections of those lines (sub-pixel, like CamScanner)
//
// Corners are always returned in order: top-left, top-right, bottom-right,
// bottom-left, in the input image's pixel coordinates.

// ─────────────────────────────────────────────────────────────────────────────
// Basic image operations
// ─────────────────────────────────────────────────────────────────────────────
export function greyFromRGBA(rgba, width, height) {
  const out = new Float32Array(width * height)
  for (let i = 0, j = 0; i < out.length; i++, j += 4) {
    out[i] = 0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2]
  }
  return out
}

/** Area-average downscale so the longest side is at most maxSide. */
export function downscale(img, maxSide) {
  const { data, width, height } = img
  const scale = Math.min(1, maxSide / Math.max(width, height))
  if (scale === 1) return { data: Float32Array.from(data), width, height, scale: 1 }
  const w = Math.max(1, Math.round(width * scale))
  const h = Math.max(1, Math.round(height * scale))
  const out = new Float32Array(w * h)
  const fx = width / w
  const fy = height / h
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * fy)
    const y1 = Math.max(y0 + 1, Math.floor((y + 1) * fy))
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * fx)
      const x1 = Math.max(x0 + 1, Math.floor((x + 1) * fx))
      let sum = 0
      for (let yy = y0; yy < y1; yy++) {
        const row = yy * width
        for (let xx = x0; xx < x1; xx++) sum += data[row + xx]
      }
      out[y * w + x] = sum / ((y1 - y0) * (x1 - x0))
    }
  }
  return { data: out, width: w, height: h, scale: w / width }
}

function boxBlur1D(src, dst, width, height, r, horizontal) {
  const len = horizontal ? width : height
  const lines = horizontal ? height : width
  const step = horizontal ? 1 : width
  for (let line = 0; line < lines; line++) {
    const base = horizontal ? line * width : line
    let acc = 0
    for (let k = -r; k <= r; k++) acc += src[base + Math.min(len - 1, Math.max(0, k)) * step]
    for (let i = 0; i < len; i++) {
      dst[base + i * step] = acc / (2 * r + 1)
      const add = Math.min(len - 1, i + r + 1)
      const sub = Math.max(0, i - r)
      acc += src[base + add * step] - src[base + sub * step]
    }
  }
}

/** Approximate Gaussian blur: three separable box passes. */
export function blur(img, r = 1, passes = 3) {
  const { width, height } = img
  let a = Float32Array.from(img.data)
  let b = new Float32Array(a.length)
  for (let p = 0; p < passes; p++) {
    boxBlur1D(a, b, width, height, r, true)
    boxBlur1D(b, a, width, height, r, false)
  }
  return { data: a, width, height }
}

/** Sobel gradient magnitude (and, with withComponents, the x/y components). */
export function sobel(img, { withComponents = false } = {}) {
  const { data, width: w, height: h } = img
  const out = new Float32Array(w * h)
  const outX = withComponents ? new Float32Array(w * h) : null
  const outY = withComponents ? new Float32Array(w * h) : null
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x
      const gx =
        -data[i - w - 1] - 2 * data[i - 1] - data[i + w - 1] +
        data[i - w + 1] + 2 * data[i + 1] + data[i + w + 1]
      const gy =
        -data[i - w - 1] - 2 * data[i - w] - data[i - w + 1] +
        data[i + w - 1] + 2 * data[i + w] + data[i + w + 1]
      out[i] = Math.hypot(gx, gy)
      if (withComponents) {
        outX[i] = gx
        outY[i] = gy
      }
    }
  }
  return { data: out, gx: outX, gy: outY, width: w, height: h }
}

export function percentile(values, p) {
  // Subsample for speed; exact order statistics are not needed here.
  const step = Math.max(1, Math.floor(values.length / 20000))
  const sample = []
  for (let i = 0; i < values.length; i += step) sample.push(values[i])
  sample.sort((a, b) => a - b)
  return sample[Math.min(sample.length - 1, Math.floor(p * sample.length))] || 0
}

function otsu(values) {
  const hist = new Float64Array(256)
  for (let i = 0; i < values.length; i++) hist[Math.max(0, Math.min(255, values[i] | 0))]++
  const total = values.length
  let sumAll = 0
  for (let i = 0; i < 256; i++) sumAll += i * hist[i]
  let sumB = 0
  let wB = 0
  let best = 0
  let threshold = 127
  for (let t = 0; t < 256; t++) {
    wB += hist[t]
    if (!wB) continue
    const wF = total - wB
    if (!wF) break
    sumB += t * hist[t]
    const mB = sumB / wB
    const mF = (sumAll - sumB) / wF
    const between = wB * wF * (mB - mF) * (mB - mF)
    if (between > best) {
      best = between
      threshold = t
    }
  }
  return threshold
}

// ─────────────────────────────────────────────────────────────────────────────
// Regions → hull → quadrilateral
// ─────────────────────────────────────────────────────────────────────────────
/** Largest 4-connected component of mask (Uint8Array of 0/1); returns its boundary points. */
function largestComponent(mask, w, h) {
  const labels = new Int32Array(w * h)
  const queue = new Int32Array(w * h)
  let bestLabel = 0
  let bestSize = 0
  let label = 0
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || labels[start]) continue
    label++
    let head = 0
    let tail = 0
    queue[tail++] = start
    labels[start] = label
    while (head < tail) {
      const i = queue[head++]
      const x = i % w
      const y = (i / w) | 0
      if (x > 0 && mask[i - 1] && !labels[i - 1]) { labels[i - 1] = label; queue[tail++] = i - 1 }
      if (x < w - 1 && mask[i + 1] && !labels[i + 1]) { labels[i + 1] = label; queue[tail++] = i + 1 }
      if (y > 0 && mask[i - w] && !labels[i - w]) { labels[i - w] = label; queue[tail++] = i - w }
      if (y < h - 1 && mask[i + w] && !labels[i + w]) { labels[i + w] = label; queue[tail++] = i + w }
    }
    if (tail > bestSize) {
      bestSize = tail
      bestLabel = label
    }
  }
  if (!bestLabel) return null
  // Extreme points per row and column are enough for the convex hull.
  const points = []
  for (let y = 0; y < h; y++) {
    let minX = -1
    let maxX = -1
    for (let x = 0; x < w; x++) {
      if (labels[y * w + x] === bestLabel) {
        if (minX < 0) minX = x
        maxX = x
      }
    }
    if (minX >= 0) points.push({ x: minX, y }, { x: maxX, y })
  }
  for (let x = 0; x < w; x++) {
    let minY = -1
    let maxY = -1
    for (let y = 0; y < h; y++) {
      if (labels[y * w + x] === bestLabel) {
        if (minY < 0) minY = y
        maxY = y
      }
    }
    if (minY >= 0) points.push({ x, y: minY }, { x, y: maxY })
  }
  return { size: bestSize, points }
}

function cross(o, a, b) {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)
}

export function convexHull(points) {
  const pts = [...points].sort((a, b) => a.x - b.x || a.y - b.y)
  if (pts.length < 3) return pts
  const lower = []
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop()
    lower.push(p)
  }
  const upper = []
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i]
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop()
    upper.push(p)
  }
  upper.pop()
  lower.pop()
  return lower.concat(upper)
}

function triangleArea(a, b, c) {
  return Math.abs(cross(a, b, c)) / 2
}

/** Largest-area quadrilateral whose corners are hull vertices (O(n³), n ≤ 90). */
function maxAreaQuad(hull) {
  let h = hull
  if (h.length > 90) {
    const step = h.length / 90
    h = Array.from({ length: 90 }, (_, i) => hull[Math.floor(i * step)])
  }
  const n = h.length
  if (n < 4) return null
  let best = null
  let bestArea = -1
  for (let i = 0; i < n; i++) {
    for (let k = i + 2; k < n; k++) {
      if (k - i > n - 2) continue
      let a1 = -1
      let j1 = -1
      for (let j = i + 1; j < k; j++) {
        const a = triangleArea(h[i], h[j], h[k])
        if (a > a1) { a1 = a; j1 = j }
      }
      let a2 = -1
      let l2 = -1
      for (let l = k + 1; l < i + n; l++) {
        const a = triangleArea(h[k], h[l % n], h[i])
        if (a > a2) { a2 = a; l2 = l % n }
      }
      if (a1 + a2 > bestArea) {
        bestArea = a1 + a2
        best = [h[i], h[j1], h[k], h[l2]]
      }
    }
  }
  return best
}

/** Order 4 points as top-left, top-right, bottom-right, bottom-left. */
export function orderQuad(points) {
  const cx = points.reduce((s, p) => s + p.x, 0) / 4
  const cy = points.reduce((s, p) => s + p.y, 0) / 4
  const sorted = [...points].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx))
  let start = 0
  for (let i = 1; i < 4; i++) {
    if (sorted[i].x + sorted[i].y < sorted[start].x + sorted[start].y) start = i
  }
  return [0, 1, 2, 3].map((i) => ({ x: sorted[(start + i) % 4].x, y: sorted[(start + i) % 4].y }))
}

export function quadArea(q) {
  let a = 0
  for (let i = 0; i < 4; i++) {
    const p = q[i]
    const r = q[(i + 1) % 4]
    a += p.x * r.y - r.x * p.y
  }
  return Math.abs(a) / 2
}

/** Convex, non-degenerate, every interior angle between 25° and 155°. */
export function isValidQuad(q) {
  if (!q || q.length !== 4) return false
  let sign = 0
  for (let i = 0; i < 4; i++) {
    const c = cross(q[i], q[(i + 1) % 4], q[(i + 2) % 4])
    if (Math.abs(c) < 1e-6) return false
    const s = Math.sign(c)
    if (sign && s !== sign) return false
    sign = s
  }
  for (let i = 0; i < 4; i++) {
    const p = q[(i + 3) % 4]
    const c = q[i]
    const n = q[(i + 1) % 4]
    const v1x = p.x - c.x
    const v1y = p.y - c.y
    const v2x = n.x - c.x
    const v2y = n.y - c.y
    const cos = (v1x * v2x + v1y * v2y) / (Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y) || 1)
    const angle = (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI
    if (angle < 25 || angle > 155) return false
  }
  return true
}

// ─────────────────────────────────────────────────────────────────────────────
// Scoring and refinement
// ─────────────────────────────────────────────────────────────────────────────
function sampleGrad(grad, x, y) {
  const xi = Math.round(x)
  const yi = Math.round(y)
  if (xi < 0 || yi < 0 || xi >= grad.width || yi >= grad.height) return 0
  return grad.data[yi * grad.width + xi]
}

/**
 * Edge strength in the "page" direction only: paper is brighter than what is
 * around it, so across a real page edge the image gets brighter going inward
 * (along the inward normal nx, ny). Text blocks and shadows inside the page
 * get darker inward and score zero, which stops them being picked as the page.
 */
function sampleInward(grad, x, y, nx, ny) {
  if (!grad.gx) return sampleGrad(grad, x, y)
  const xi = Math.round(x)
  const yi = Math.round(y)
  if (xi < 0 || yi < 0 || xi >= grad.width || yi >= grad.height) return 0
  const i = yi * grad.width + xi
  return Math.max(0, grad.gx[i] * nx + grad.gy[i] * ny)
}

/** Mean of the strongest gradient near each sampled point on the four sides, per side. */
function sideSupport(quad, grad, reference) {
  const sides = []
  for (let s = 0; s < 4; s++) {
    const a = quad[s]
    const b = quad[(s + 1) % 4]
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1
    const nx = -(b.y - a.y) / len
    const ny = (b.x - a.x) / len
    const samples = 32
    let total = 0
    for (let k = 1; k < samples; k++) {
      const t = k / samples
      const x = a.x + (b.x - a.x) * t
      const y = a.y + (b.y - a.y) * t
      let best = 0
      for (let d = -2; d <= 2; d++) best = Math.max(best, sampleInward(grad, x + nx * d, y + ny * d, nx, ny))
      total += Math.min(1, best / reference)
    }
    sides.push(total / (samples - 1))
  }
  return sides
}

/**
 * Per side: is it paper just inside and something else (the desk) a little way
 * outside? A text line's edge has paper on both sides at that distance, so it
 * scores ~0 even though its edge is sharp. Sides on the photo border, where
 * there is no "outside" to look at, get a neutral 0.7.
 */
function sideContrast(quad, img) {
  const { data, width: w, height: h } = img
  const at = (x, y) => {
    const xi = Math.round(x)
    const yi = Math.round(y)
    return xi < 0 || yi < 0 || xi >= w || yi >= h ? null : data[yi * w + xi]
  }
  const band = Math.max(4, Math.round(Math.hypot(w, h) * 0.012))
  const result = []
  for (let s = 0; s < 4; s++) {
    const a = quad[s]
    const b = quad[(s + 1) % 4]
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1
    const nx = -(b.y - a.y) / len
    const ny = (b.x - a.x) / len
    let inSum = 0
    let outSum = 0
    let inN = 0
    let outN = 0
    for (let k = 2; k < 24; k++) {
      const t = k / 25
      const x = a.x + (b.x - a.x) * t
      const y = a.y + (b.y - a.y) * t
      for (let d = 2; d <= band; d += 2) {
        const vin = at(x + nx * d, y + ny * d)
        if (vin !== null) { inSum += vin; inN++ }
        const vout = at(x - nx * (d + band), y - ny * (d + band))
        if (vout !== null) { outSum += vout; outN++ }
      }
    }
    if (outN < inN * 0.3 || !inN) {
      result.push(0.7)
      continue
    }
    const inside = inSum / inN
    const outside = outSum / outN
    result.push(Math.max(0, Math.min(1, (inside - outside) / Math.max(12, inside * 0.12))))
  }
  return result
}

function scoreQuad(quad, grad, reference, img = null) {
  if (!isValidQuad(quad)) return -1
  const areaFraction = quadArea(quad) / (grad.width * grad.height)
  if (areaFraction < 0.12) return -1
  const sides = sideSupport(quad, grad, reference)
  // The weakest side matters: a real page has an edge all the way round.
  let support = 0.5 * Math.min(...sides) + 0.5 * (sides.reduce((s, v) => s + v, 0) / 4)
  if (img) {
    const contrast = sideContrast(quad, img)
    support *= 0.4 + 0.6 * Math.min(...contrast)
  }
  // Mild preference for bigger pages; a near-full-frame "page" is usually the photo border.
  const sizeFactor = areaFraction > 0.97 ? 0.6 : 0.85 + 0.15 * Math.min(1, areaFraction / 0.5)
  return support * sizeFactor
}

function fitLine(points) {
  const n = points.length
  const mx = points.reduce((s, p) => s + p.x, 0) / n
  const my = points.reduce((s, p) => s + p.y, 0) / n
  let sxx = 0
  let sxy = 0
  let syy = 0
  for (const p of points) {
    sxx += (p.x - mx) * (p.x - mx)
    sxy += (p.x - mx) * (p.y - my)
    syy += (p.y - my) * (p.y - my)
  }
  const angle = 0.5 * Math.atan2(2 * sxy, sxx - syy)
  return { px: mx, py: my, dx: Math.cos(angle), dy: Math.sin(angle) }
}

function intersect(l1, l2) {
  const det = l1.dx * l2.dy - l1.dy * l2.dx
  if (Math.abs(det) < 1e-9) return null
  const t = ((l2.px - l1.px) * l2.dy - (l2.py - l1.py) * l2.dx) / det
  return { x: l1.px + l1.dx * t, y: l1.py + l1.dy * t }
}

/** Re-fit each side through the strongest nearby gradient points; corners = line intersections. */
export function refineQuad(quad, grad) {
  const diag = Math.hypot(grad.width, grad.height)
  const radius = Math.max(3, Math.round(diag * 0.012))
  const reference = percentile(grad.data, 0.97) || 1
  const lines = []
  for (let s = 0; s < 4; s++) {
    const a = quad[s]
    const b = quad[(s + 1) % 4]
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1
    const nx = -(b.y - a.y) / len
    const ny = (b.x - a.x) / len
    const pts = []
    const samples = 48
    for (let k = 2; k < samples - 1; k++) {
      const t = k / samples
      const x = a.x + (b.x - a.x) * t
      const y = a.y + (b.y - a.y) * t
      let best = 0
      let bestD = 0
      for (let d = -radius; d <= radius; d++) {
        const g = sampleInward(grad, x + nx * d, y + ny * d, nx, ny)
        if (g > best) { best = g; bestD = d }
      }
      if (best > reference * 0.25) pts.push({ x: x + nx * bestD, y: y + ny * bestD })
    }
    if (pts.length < 8) return quad
    // One robust pass: drop points far from the first fit (text near the edge, shadows).
    let line = fitLine(pts)
    const dist = (p) => Math.abs((p.x - line.px) * line.dy - (p.y - line.py) * line.dx)
    const kept = pts.filter((p) => dist(p) <= Math.max(1.5, radius * 0.4))
    if (kept.length >= 8) line = fitLine(kept)
    lines.push(line)
  }
  const refined = []
  for (let i = 0; i < 4; i++) {
    const p = intersect(lines[(i + 3) % 4], lines[i])
    if (!p) return quad
    refined.push(p)
  }
  const maxShift = diag * 0.05
  const moved = refined.every((p, i) => Math.hypot(p.x - quad[i].x, p.y - quad[i].y) <= maxShift)
  return moved && isValidQuad(refined) ? refined : quad
}

// ─────────────────────────────────────────────────────────────────────────────
// Candidates
// ─────────────────────────────────────────────────────────────────────────────
function quadFromMask(mask, w, h) {
  const comp = largestComponent(mask, w, h)
  if (!comp || comp.size < w * h * 0.08) return null
  const hull = convexHull(comp.points)
  const quad = maxAreaQuad(hull)
  return quad ? orderQuad(quad) : null
}

function brightRegionCandidate(img) {
  const t = otsu(img.data)
  const mask = new Uint8Array(img.data.length)
  for (let i = 0; i < mask.length; i++) mask[i] = img.data[i] > t ? 1 : 0
  return quadFromMask(mask, img.width, img.height)
}

function edgeRegionCandidate(grad, threshold) {
  const { width: w, height: h, data } = grad
  const edge = new Uint8Array(w * h)
  for (let i = 0; i < edge.length; i++) edge[i] = data[i] > threshold ? 1 : 0
  // Dilate once so small gaps in the page outline do not leak.
  const wall = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x
      if (edge[i] || (x > 0 && edge[i - 1]) || (x < w - 1 && edge[i + 1]) || (y > 0 && edge[i - w]) || (y < h - 1 && edge[i + w])) {
        wall[i] = 1
      }
    }
  }
  // Flood the background from the photo border; whatever it cannot reach is enclosed.
  const outside = new Uint8Array(w * h)
  const queue = new Int32Array(w * h)
  let tail = 0
  const push = (i) => {
    if (!wall[i] && !outside[i]) { outside[i] = 1; queue[tail++] = i }
  }
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x) }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1) }
  for (let head = 0; head < tail; head++) {
    const i = queue[head]
    const x = i % w
    const y = (i / w) | 0
    if (x > 0) push(i - 1)
    if (x < w - 1) push(i + 1)
    if (y > 0) push(i - w)
    if (y < h - 1) push(i + w)
  }
  const inside = new Uint8Array(w * h)
  for (let i = 0; i < inside.length; i++) inside[i] = outside[i] ? 0 : 1
  return quadFromMask(inside, w, h)
}

/**
 * Line-based candidates (Hough transform). Each straight page edge is found
 * from whatever stretches of it have contrast, so a page whose edge fades
 * into a shadow or a similar-coloured desk is still recovered. Opposite
 * sides are pairs of near-parallel lines; quads come from two such pairs.
 */
function houghCandidates(grad) {
  const { width: w, height: h, data: mag, gx, gy } = grad
  const threshold = percentile(mag, 0.9)
  // Votes are capped so a long, faint page edge beats short, high-contrast text strokes.
  const cap = Math.max(threshold * 2, 1)
  const nTheta = 180
  const diag = Math.hypot(w, h)
  const nRho = Math.ceil(2 * diag) + 1
  const acc = new Float32Array(nTheta * nRho)
  const cosT = new Float32Array(nTheta)
  const sinT = new Float32Array(nTheta)
  for (let t = 0; t < nTheta; t++) {
    cosT[t] = Math.cos((t * Math.PI) / nTheta)
    sinT[t] = Math.sin((t * Math.PI) / nTheta)
  }
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x
      const m = mag[i]
      if (m <= threshold) continue
      // Thin edges: keep only the local maximum across the edge.
      const ax = Math.abs(gx[i])
      const ay = Math.abs(gy[i])
      const step = ax > 2 * ay ? 1 : ay > 2 * ax ? w : gx[i] * gy[i] > 0 ? w + 1 : w - 1
      if (m < mag[i - step] || m < mag[i + step]) continue
      // Vote only near the gradient direction (the edge normal).
      let theta = Math.atan2(gy[i], gx[i])
      if (theta < 0) theta += Math.PI
      const centre = Math.round((theta / Math.PI) * nTheta)
      for (let d = -5; d <= 5; d++) {
        const t = (centre + d + nTheta) % nTheta
        const r = Math.round(x * cosT[t] + y * sinT[t] + diag)
        acc[t * nRho + r] += Math.min(m, cap)
      }
    }
  }

  // Strongest distinct lines.
  let maxVote = 0
  for (let i = 0; i < acc.length; i++) if (acc[i] > maxVote) maxVote = acc[i]
  if (!maxVote) return []
  const peaks = []
  for (let t = 0; t < nTheta; t++) {
    for (let r = 1; r < nRho - 1; r++) {
      const v = acc[t * nRho + r]
      if (v < maxVote * 0.12) continue
      let isMax = true
      for (let dt = -1; dt <= 1 && isMax; dt++) {
        const tt = (t + dt + nTheta) % nTheta
        for (let dr = -1; dr <= 1; dr++) {
          if ((dt || dr) && acc[tt * nRho + r + dr] > v) { isMax = false; break }
        }
      }
      if (isMax) peaks.push({ t, rho: r - diag, v })
    }
  }
  peaks.sort((a, b) => b.v - a.v)
  const lines = []
  const same = (a, b) => {
    const dt = Math.abs(a.t - b.t)
    if (dt < 6) return Math.abs(a.rho - b.rho) < diag * 0.03
    if (nTheta - dt < 6) return Math.abs(a.rho + b.rho) < diag * 0.03 // wrapped: (θ, ρ) ≡ (θ±180°, −ρ)
    return false
  }
  for (const peak of peaks) {
    if (lines.length >= 16) break
    if (!lines.some((line) => same(line, peak))) lines.push(peak)
  }

  const angleGap = (a, b) => {
    const d = Math.abs(a.t - b.t) % nTheta
    return Math.min(d, nTheta - d)
  }
  const meet = (a, b) => {
    const c1 = cosT[a.t]
    const s1 = sinT[a.t]
    const c2 = cosT[b.t]
    const s2 = sinT[b.t]
    const det = c1 * s2 - s1 * c2
    if (Math.abs(det) < 1e-6) return null
    return { x: (a.rho * s2 - s1 * b.rho) / det, y: (c1 * b.rho - a.rho * c2) / det }
  }
  const inside = (p) => p && p.x > -0.05 * w && p.x < 1.05 * w && p.y > -0.05 * h && p.y < 1.05 * h

  const pairs = []
  for (let i = 0; i < lines.length; i++) {
    for (let j = i + 1; j < lines.length; j++) {
      if (angleGap(lines[i], lines[j]) <= 25) pairs.push([lines[i], lines[j]])
    }
  }
  const quads = []
  for (let a = 0; a < pairs.length; a++) {
    for (let b = a + 1; b < pairs.length; b++) {
      const [l1, l2] = pairs[a]
      const [m1, m2] = pairs[b]
      if (angleGap(l1, m1) < 45) continue
      const corners = [meet(l1, m1), meet(l1, m2), meet(l2, m2), meet(l2, m1)]
      if (!corners.every(inside)) continue
      const clamped = corners.map((p) => ({
        x: Math.max(0, Math.min(w - 1, p.x)),
        y: Math.max(0, Math.min(h - 1, p.y)),
      }))
      quads.push(orderQuad(clamped))
    }
  }
  return quads
}

/** A sensible starting frame when no page is found: 6% inset from the photo edges. */
export function defaultQuad(width, height) {
  const mx = width * 0.06
  const my = height * 0.06
  return [
    { x: mx, y: my },
    { x: width - mx, y: my },
    { x: width - mx, y: height - my },
    { x: mx, y: height - my },
  ]
}

/**
 * Detect the page in a greyscale image { data, width, height }.
 * Returns { quad, found, score } with quad in the input's pixel coordinates.
 * `refine: false` skips the high-resolution pass (used for the live preview).
 */
export function detectDocument(grey, { maxSide = 512, refine = true, refineSide = 1024 } = {}) {
  const small = downscale(grey, maxSide)
  const smooth = blur(small, 1, 3)
  const grad = sobel(smooth, { withComponents: true })
  const reference = percentile(grad.data, 0.97) || 1

  const candidates = [
    brightRegionCandidate(smooth),
    edgeRegionCandidate(grad, percentile(grad.data, 0.85)),
    edgeRegionCandidate(grad, percentile(grad.data, 0.93)),
    ...houghCandidates(grad),
  ].filter(Boolean)

  // Score every candidate, then among those that fit the edges nearly as well
  // as the best one, take the largest: text lines, tables and shadows inside
  // the page can form strong rectangles too, but the page encloses them all.
  const scored = candidates
    .map((quad) => ({ quad, score: scoreQuad(quad, grad, reference, smooth), area: quadArea(quad) }))
    .filter((c) => c.score > 0)
  const topScore = scored.reduce((m, c) => Math.max(m, c.score), -1)
  let best = null
  let bestScore = -1
  let bestArea = -1
  for (const c of scored) {
    if (c.score >= topScore * 0.85 && c.area > bestArea) {
      best = c.quad
      bestScore = c.score
      bestArea = c.area
    }
  }

  const toInput = (q, s) => q.map((p) => ({ x: p.x / s, y: p.y / s }))
  if (!best || bestScore < 0.3) {
    return { quad: defaultQuad(grey.width, grey.height), found: false, score: Math.max(0, bestScore) }
  }

  let quad = toInput(best, small.scale)
  if (refine) {
    const mid = downscale(grey, refineSide)
    const midGrad = sobel(blur(mid, 1, 2), { withComponents: true })
    const atMid = quad.map((p) => ({ x: p.x * mid.scale, y: p.y * mid.scale }))
    quad = toInput(refineQuad(atMid, midGrad), mid.scale)
  }
  // Keep corners inside the image.
  quad = quad.map((p) => ({
    x: Math.max(0, Math.min(grey.width - 1, p.x)),
    y: Math.max(0, Math.min(grey.height - 1, p.y)),
  }))
  return { quad, found: true, score: bestScore }
}
