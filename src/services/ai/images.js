// Reference images for the diagram assistant: downscaled in the browser (fewer image tokens),
// sent once with the request, never stored.

const MAX_SIDE = 1280

/** A photo/screenshot File -> "data:image/jpeg;base64,..." (max 1280 px, white background). */
export async function referenceImageToDataUrl(file) {
  if (!file || !/^image\/(png|jpe?g|webp|gif|bmp)$/i.test(file.type)) {
    throw new Error("Use a PNG, JPEG or WebP image.")
  }
  if (file.size > 20 * 1024 * 1024) throw new Error("That image is larger than 20 MB.")
  const bitmap = await createImageBitmap(file)
  try {
    const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height))
    const canvas = document.createElement("canvas")
    canvas.width = Math.round(bitmap.width * scale)
    canvas.height = Math.round(bitmap.height * scale)
    const context = canvas.getContext("2d")
    context.fillStyle = "#ffffff"
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    const data = canvas.toDataURL("image/jpeg", 0.9)
    canvas.width = canvas.height = 0
    return data
  } finally {
    bitmap.close?.()
  }
}
