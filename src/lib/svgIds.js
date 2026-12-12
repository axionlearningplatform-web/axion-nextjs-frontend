/**
 * Compiled diagrams all name their letter shapes "glyph-0-1", "clip1", ... Inline on one page, the
 * second diagram would draw the first one's letters. This gives every diagram its own ids.
 */
export function uniqueSvgIds(svg) {
  const source = String(svg || "")
  if (!/\sid=["']/.test(source)) return source
  let hash = 5381
  for (let i = 0; i < source.length; i += 1) hash = ((hash * 33) ^ source.charCodeAt(i)) >>> 0
  const prefix = `d${hash.toString(36)}-`
  return source
    .replace(/(\sid=["'])/g, `$1${prefix}`)
    .replace(/((?:xlink:)?href=["']#)/g, `$1${prefix}`)
    .replace(/(url\(\s*(?:&quot;|["'])?#)/g, `$1${prefix}`)
}
