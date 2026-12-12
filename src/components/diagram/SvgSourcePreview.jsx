/**
 * SVG source that the server has not sanitised yet (a teacher can type it). As an image it can neither
 * run scripts nor load anything; inline it could.
 */
export function SvgSourcePreview({ svg, alt = "Diagram" }) {
  const source = /<svg[^>]*\sxmlns=/.test(svg) ? svg : String(svg).replace(/<svg/, '<svg xmlns="http://www.w3.org/2000/svg"')
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img alt={alt || "Diagram"} className="mx-auto my-3 h-auto max-h-[320px] w-full object-contain" src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`} />
  )
}
