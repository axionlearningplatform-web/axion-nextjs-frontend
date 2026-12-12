import assert from "node:assert/strict"
import test from "node:test"

import { uniqueSvgIds } from "../svgIds.js"

test("diagrams on one page never share ids", () => {
  const make = (letter) => `<svg><g id="glyph-0-1"><path d="${letter}"/></g><clipPath id='c'/><use xlink:href="#glyph-0-1"/><g clip-path="url(#c)"/></svg>`
  const [a, b] = [uniqueSvgIds(make("A")), uniqueSvgIds(make("B"))]
  const ids = (svg) => [...svg.matchAll(/\sid=["']([^"']+)/g)].map((m) => m[1])
  assert.equal(new Set([...ids(a), ...ids(b)]).size, 4)
  assert.ok(a.includes(`href="#${ids(a)[0]}"`) && a.includes(`url(#${ids(a)[1]})`))
  assert.equal(uniqueSvgIds(make("A")), a)
  assert.equal(uniqueSvgIds("<svg/>"), "<svg/>")
})
