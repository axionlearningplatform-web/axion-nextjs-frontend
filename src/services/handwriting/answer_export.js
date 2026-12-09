// answer_export.js
//
// Turns the canvas pages into plain stroke data. Handwritten answers are read
// by MyScript from these strokes (see /api/ink/recognize) and the same data is
// stored with the response so the ink can be replayed later. No images.

import { compressStrokeData } from "./stroke_compressor"

function serialiseStroke(stroke) {
  return {
    id: stroke.id,
    tool: stroke.tool,
    color: stroke.color,
    width: stroke.width,
    points: (stroke.points || []).map((point) => ({
      x: point.x,
      y: point.y,
      pressure: point.pressure,
      timestamp: point.timestamp,
    })),
  }
}

export function buildStrokeData({ pages, width, height }) {
  return {
    version: 1,
    width,
    height,
    pages: (pages || []).map((page, index) => ({
      page_number: index + 1,
      strokes: (page.strokes || []).map(serialiseStroke),
    })),
  }
}

export async function exportStrokeDataForStorage(strokeData) {
  return compressStrokeData(strokeData)
}
