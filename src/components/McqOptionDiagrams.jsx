import { hasVisualContent } from "@/lib/questionText"
import { uniqueSvgIds } from "@/lib/svgIds"

/** The saved diagrams of one multiple choice option, as students see them. */
export function McqOptionDiagrams({ option }) {
  return (option?.tikz_visuals || []).filter(hasVisualContent).map((visual, index) => (
    visual.svg ? (
      <div
        className="flex w-full min-w-0 justify-center overflow-x-auto py-1 [&_svg]:block [&_svg]:h-auto [&_svg]:max-h-[280px] [&_svg]:max-w-full"
        dangerouslySetInnerHTML={{ __html: uniqueSvgIds(visual.svg) }}
        key={visual.id || index}
      />
    ) : (
      <p className="text-[14px] italic text-[#8f8378]" key={visual.id || index}>This diagram could not be shown.</p>
    )
  ))
}
