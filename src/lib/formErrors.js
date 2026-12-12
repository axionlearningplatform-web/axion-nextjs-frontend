/** Readable lines from a failed save: {"parts.0.sample_solution": [{message}], detail: "..."}. */
export function errorLines(errors, { except = [] } = {}) {
  if (!errors || typeof errors !== "object") return []
  const out = []
  for (const [field, value] of Object.entries(errors)) {
    if (except.includes(field)) continue
    const label = field === "detail" || field === "__all__" ? "" : `${field.replaceAll("_", " ")}: `
    for (const item of Array.isArray(value) ? value : [value]) {
      const text = typeof item === "string" ? item : item?.message || item?.msg || ""
      if (text) out.push(`${label}${text}`)
    }
  }
  return [...new Set(out)]
}
