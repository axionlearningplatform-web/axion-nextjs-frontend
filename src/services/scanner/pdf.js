// pdf.js — build a PDF from JPEG pages, in the browser, with no library.
//
// Each page embeds its JPEG unchanged (DCTDecode), so there is no second
// compression and the PDF is barely larger than the images themselves. Pages
// are sized to A4 width (595pt) keeping each image's aspect ratio.

const encoder = new TextEncoder()

/** Number of colour components in a JPEG (1 = grey, 3 = RGB, 4 = CMYK), from its SOF marker. */
export function jpegComponents(bytes) {
  let i = 2
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) { i++; continue }
    const marker = bytes[i + 1]
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue }
    const length = (bytes[i + 2] << 8) | bytes[i + 3]
    // SOF0–SOF15 except DHT (C4), JPG (C8) and DAC (CC)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return bytes[i + 9]
    }
    i += 2 + length
  }
  return 3
}

/**
 * pages: [{ jpeg: Uint8Array, width, height }] → Uint8Array (a valid PDF 1.4).
 */
export function buildPdf(pages) {
  const chunks = []
  const offsets = []
  let size = 0
  const write = (part) => {
    const bytes = typeof part === "string" ? encoder.encode(part) : part
    chunks.push(bytes)
    size += bytes.length
  }
  const startObject = (id) => {
    offsets[id] = size
    write(`${id} 0 obj\n`)
  }

  write("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n")
  const pageIds = pages.map((_, i) => 3 + i * 3)

  startObject(1)
  write("<< /Type /Catalog /Pages 2 0 R >>\nendobj\n")
  startObject(2)
  write(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>\nendobj\n`)

  pages.forEach((page, i) => {
    const pageId = pageIds[i]
    const imageId = pageId + 1
    const contentId = pageId + 2
    const w = 595
    const h = Math.round((595 * page.height) / page.width)
    const components = jpegComponents(page.jpeg)
    const colorSpace = components === 1 ? "/DeviceGray" : components === 4 ? "/DeviceCMYK" : "/DeviceRGB"

    startObject(pageId)
    write(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] ` +
        `/Resources << /XObject << /Im${i} ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`
    )
    startObject(imageId)
    write(
      `<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} ` +
        `/ColorSpace ${colorSpace} /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpeg.length} >>\nstream\n`
    )
    write(page.jpeg)
    write("\nendstream\nendobj\n")
    const content = `q ${w} 0 0 ${h} 0 0 cm /Im${i} Do Q`
    startObject(contentId)
    write(`<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`)
  })

  const objectCount = 3 + pages.length * 3
  const xrefStart = size
  let xref = `xref\n0 ${objectCount}\n0000000000 65535 f \n`
  for (let id = 1; id < objectCount; id++) xref += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`
  write(xref)
  write(`trailer\n<< /Size ${objectCount} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`)

  const out = new Uint8Array(size)
  let pos = 0
  for (const chunk of chunks) {
    out.set(chunk, pos)
    pos += chunk.length
  }
  return out
}
