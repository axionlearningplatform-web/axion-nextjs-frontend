// Run: npm run test:diagram  (plain node:test — no network, no AI calls)
import assert from "node:assert/strict"
import { test } from "node:test"

import { analyseSolid, chainEdges, makeView, orientation, solidMesh, surfaceOutline, viewFor } from "../solids.js"
import { renderScene } from "../renderer.js"
import { applyHandle, deleteElements, duplicateElements, handlesFor, moveElements, normalizeScene } from "../model.js"

const states = (analysis) => analysis.edges.reduce((m, e) => ({ ...m, [e.state]: (m[e.state] || 0) + 1 }), {})
const analyse = (el, sceneView = {}) =>
  analyseSolid(solidMesh(el), viewFor(el, sceneView, { round: el.type === "cylinder" || el.type === "cone" }), orientation(el), [0, 0], { open: el.open_top ? ["top"] : [] })

test("a cuboid shows exactly 3 faces and hides 3 edges in oblique and isometric views", () => {
  for (const type of ["oblique", "isometric", "dimetric"]) {
    const a = analyseSolid(solidMesh({ type: "cuboid", w: 100, h: 80, d: 60 }), makeView({ type }), orientation({}), [0, 0])
    assert.equal(a.faces.filter((f) => f.front).length, 3, type)
    assert.deepEqual(states(a), { visible: 9, hidden: 3 }, type)
  }
  // Seen straight from the front only the front face is visible.
  const front = analyseSolid(solidMesh({ type: "cuboid" }), makeView({ type: "front" }), orientation({}), [0, 0])
  assert.equal(front.faces.filter((f) => f.front).length, 1)
})

test("turning a cuboid changes which faces are seen; the far vertical edge stays hidden", () => {
  const a = analyse({ type: "cuboid", w: 100, h: 80, d: 100, spin: 30 })
  assert.equal(a.faces.filter((f) => f.front).length, 3)
  assert.equal(states(a).hidden, 3)
})

test("cylinders: front of the bottom rim solid, back of it hidden, two silhouette lines, level ellipses", () => {
  const a = analyse({ type: "cylinder", r: 50, h: 100 })
  const s = states(a)
  assert.equal(s.hidden, 24) // half of the 48-segment bottom rim
  const silhouettes = a.edges.filter((e) => e.state === "visible" && Math.abs(e.p[0] - e.q[0]) < 1e-6 && Math.abs(e.p[1] - e.q[1]) > 50)
  assert.equal(silhouettes.length, 2)
  // Level ellipse: the rim's leftmost and rightmost points are at the same height.
  const rim = a.points.slice(0, 48)
  const left = rim.reduce((m, p) => (p[0] < m[0] ? p : m)), right = rim.reduce((m, p) => (p[0] > m[0] ? p : m))
  assert.ok(Math.abs(left[1] - right[1]) < 1e-6)
  assert.ok(surfaceOutline(a, "side"))
  // Lying along x: level axis, its right end faces the viewer, the far end's back half is hidden.
  const rod = analyse({ type: "cylinder", r: 30, h: 200, axis: "x" })
  assert.deepEqual(rod.faces.filter((f) => f.role).map((f) => [f.role, f.front]), [["bottom", false], ["top", true]])
  assert.equal(states(rod).hidden, 24)
})

test("cones, pyramids and prisms", () => {
  const cone = analyse({ type: "cone", r: 50, h: 120 })
  assert.equal(cone.edges.filter((e) => e.state === "visible" && (e.a === 48 || e.b === 48)).length, 2) // two slanted silhouettes
  const pyramid = analyse({ type: "pyramid", w: 100, h: 120 })
  assert.equal(pyramid.faces.filter((f) => f.front).length, 2)
  assert.equal(states(pyramid).hidden, 3)
  const prism = analyse({ type: "prism", profile: [[0, 0], [120, 0], [60, 90]], d: 150 })
  assert.equal(prism.faces.filter((f) => f.front).length, 2)
  // Clockwise profiles are handled too.
  const flipped = analyse({ type: "prism", profile: [[60, 90], [120, 0], [0, 0]], d: 150 })
  assert.equal(flipped.faces.filter((f) => f.front).length, 2)
})

test("open containers keep their whole rim visible", () => {
  const cup = analyse({ type: "cylinder", r: 50, h: 100, open_top: true })
  const rim = cup.edges.filter((e) => e.a >= 48 && e.b >= 48)
  assert.equal(rim.length, 48)
  assert.ok(rim.every((e) => e.state === "visible"))
})

test("hidden rims are joined into one line so dashes show", () => {
  const a = analyse({ type: "cylinder", r: 50, h: 100 })
  const lines = chainEdges(a.edges.filter((e) => e.state === "hidden"))
  assert.equal(lines.length, 1)
  assert.equal(lines[0].length, 25)
})

test("renderer: solids, spheres and pipes draw without warnings; vertex labels become points", () => {
  const scene = normalizeScene({
    elements: [
      { id: "box", type: "cuboid", at: [100, 300], w: 160, h: 100, d: 120, vertex_labels: ["A", "B", "C", "D", "E", "F", "G", "H"] },
      { id: "diag", type: "line", from: "A", to: "G" },
      { id: "beaker", type: "cylinder", at: [400, 300], r: 50, h: 120, open_top: true, material: "glass", liquid: 0.5 },
      { id: "ball", type: "sphere", center: [600, 200], r: 50, shade: true },
      { id: "dome", type: "hemisphere", center: [700, 300], r: 40 },
      { id: "pipe", type: "pipe", points: [[50, 400], [300, 400], [300, 350]], r: 12 },
      { id: "flat", type: "circle", center: [800, 200], r: 30, shade: "ball", fill: "accent" },
    ],
    constructions: [{ name: "Gp", type: "vertex", solid: "box", vertex: "G" }],
  })
  const out = renderScene(scene, { annotate: true })
  assert.deepEqual(out.warnings, [])
  for (const id of ["box", "diag", "beaker", "ball", "dome", "pipe", "flat"]) assert.ok(out.layout[id], id)
  assert.match(out.svg, /<radialGradient/)
  assert.match(out.svg, /<linearGradient/)
  assert.match(out.svg, /stroke-dasharray/) // hidden edges of the line-drawing cuboid
  // The diagonal really ends at vertex G.
  const g = out.layout.diag.geom.to
  const plain = renderScene({ ...scene, elements: [...scene.elements, { id: "t", type: "text", at: "Gp", text: "x" }] })
  assert.deepEqual(plain.layout.t.geom.at, g)
  // Editor-only hit areas never reach the saved SVG.
  assert.doesNotMatch(renderScene(scene).svg, /transparent/)
})

test("editor: move, resize and delete solids", () => {
  const scene = normalizeScene({ elements: [
    { id: "box", type: "cuboid", at: [100, 300], w: 100, h: 80, d: 80, vertex_labels: ["A", "B", "C", "D", "E", "F", "G", "H"] },
    { id: "diag", type: "line", from: "A", to: "G" },
    { id: "pipe", type: "pipe", points: [[0, 0], [50, 0]], r: 8 },
  ] })
  const layout = renderScene(scene, { annotate: true }).layout
  assert.deepEqual(moveElements(scene, ["box"], 10, -5, layout).elements[0].at, [110, 295])
  const handles = handlesFor(scene, scene.elements[0], layout.box)
  const width = handles.find((h) => h.key === "dim:w")
  assert.ok(width && handles.find((h) => h.key === "dim:h") && handles.find((h) => h.key === "dim:d"))
  // Dragging the width handle 40px further along the width axis.
  const resized = applyHandle(scene, "box", width, [width.x + 40, width.y], layout)
  assert.equal(resized.elements[0].w, 140)
  // Deleting the solid removes the line drawn between its labelled corners.
  assert.deepEqual(deleteElements(scene, ["box"]).removed.sort(), ["box", "diag"])
  // Duplicates drop the corner names (they must stay unique).
  const { scene: copied, created } = duplicateElements(scene, ["box", "pipe"], layout)
  assert.equal(created.length, 2)
  assert.equal(copied.elements.find((el) => el.id === created[0]).vertex_labels, undefined)
})
