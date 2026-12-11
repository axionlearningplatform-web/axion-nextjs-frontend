// Run: npm run test:diagram  (plain node:test — no network, no AI calls)
import assert from "node:assert/strict"
import { test } from "node:test"

import {
  amend, applyHandle, applyPatch, attachRef, canUndo, commit, createHistory, currentScene, deleteElements, diffScenes, duplicateElements,
  groupElements, handlesFor, isMovable, moveElements, normalizeScene, redo, reorderElements, rotateElements,
  selectionFor, undo, updateElement, validatePatch,
} from "../model.js"
import { renderScene, richTextRuns } from "../renderer.js"
import { alignDelta, fitView, idsInRect, sameScene, shapeFor, snapPosition, unionBox, zoomView } from "../editorGeometry.js"

const base = () => normalizeScene({
  width: 600, height: 400, revision: 3,
  points: { A: [100, 300], B: [300, 300], O: [200, 150] },
  constructions: [{ name: "X", type: "intersection", of: ["c1", "c2"], pick: "upper" }],
  elements: [
    { id: "c1", type: "circle", center: "O", r: 80 },
    { id: "c2", type: "circle", center: [300, 150], r: 70 },
    { id: "ab", type: "line", from: "A", to: "B", arrow: "end" },
    { id: "ao", type: "line", from: "A", to: "O" },
    { id: "ox", type: "line", from: "O", to: "X", dash: "dashed" },
    { id: "lbl", type: "text", at: [100, 320], text: "A" },
    { id: "box", type: "rect", x: 400, y: 20, w: 60, h: 40 },
    { id: "shade", type: "region", inside: ["c1", "c2"] },
  ],
})
const layoutOf = (scene) => renderScene(scene, { annotate: true }).layout

test("normalize keeps every object and gives each a unique valid id", () => {
  const scene = normalizeScene({ elements: [{ type: "line", from: [0, 0], to: [1, 1] }, { id: "x", type: "circle", center: [0, 0], r: 1 }, { id: "x", type: "text", at: [0, 0], text: "t" }, { id: "1bad", type: "rect" }] })
  const ids = scene.elements.map((el) => el.id)
  assert.equal(scene.elements.length, 4)
  assert.equal(new Set(ids).size, 4)
  ids.forEach((id) => assert.match(id, /^[A-Za-z][A-Za-z0-9_-]*$/))
  assert.equal(ids[1], "x")
  assert.equal(scene.version, 2)
})

test("moving an object moves its shared points, so attached objects follow; derived points never move", () => {
  const scene = base()
  const moved = moveElements(scene, ["ab"], 10, -5, layoutOf(scene))
  assert.deepEqual(moved.points.A, [110, 295])
  assert.deepEqual(moved.points.B, [310, 295])
  assert.deepEqual(moved.points.O, [200, 150]) // not part of ab
  assert.deepEqual(findLine(moved, "ao").from, "A") // still attached
  assert.deepEqual(scene.points.A, [100, 300]) // input untouched
  const rect = moveElements(scene, ["box"], 5, 5, layoutOf(scene)).elements.find((el) => el.id === "box")
  assert.equal(rect.x, 405)
  assert.equal(isMovable(scene, scene.elements.find((el) => el.id === "shade")), false)
  // A shared point moved by two selected objects moves once, not twice.
  const both = moveElements(scene, ["ab", "ao"], 10, 0, layoutOf(scene))
  assert.deepEqual(both.points.A, [110, 300])
})
const findLine = (scene, id) => scene.elements.find((el) => el.id === id)

test("handles resize circles (stay circles), drag shared endpoints and resize rectangles", () => {
  const scene = base()
  const layout = layoutOf(scene)
  const circle = scene.elements.find((el) => el.id === "c1")
  const radius = handlesFor(scene, circle, layout.c1).find((h) => h.kind === "radius")
  const resized = applyHandle(scene, "c1", radius, [200 + 100, 150], layout)
  assert.equal(resized.elements.find((el) => el.id === "c1").r, 100)
  assert.equal(resized.elements.find((el) => el.id === "c1").type, "circle")

  const line = scene.elements.find((el) => el.id === "ab")
  const end = handlesFor(scene, line, layout.ab).find((h) => h.key === "ref:to")
  assert.equal(end.shared, "B")
  const dragged = applyHandle(scene, "ab", end, [320, 280], layout)
  assert.deepEqual(dragged.points.B, [320, 280])

  const box = scene.elements.find((el) => el.id === "box")
  const corner = handlesFor(scene, box, layout.box).find((h) => h.key === "corner:2")
  const bigger = applyHandle(scene, "box", corner, [500, 100], layout).elements.find((el) => el.id === "box")
  assert.deepEqual([bigger.x, bigger.y, bigger.w, bigger.h], [400, 20, 100, 80])

  const ox = scene.elements.find((el) => el.id === "ox")
  assert.equal(handlesFor(scene, ox, layout.ox).find((h) => h.key === "ref:to").fixed, true) // X is derived
})

test("rotating a line turns its points about the centre (counter-clockwise on screen)", () => {
  const scene = normalizeScene({ elements: [{ id: "l", type: "line", from: [0, 0], to: [100, 0] }] })
  const turned = rotateElements(scene, ["l"], 90, [50, 0], layoutOf(scene)).elements[0]
  assert.deepEqual(turned.from.map(Math.round), [50, 50])
  assert.deepEqual(turned.to.map(Math.round), [50, -50])
  const text = normalizeScene({ elements: [{ id: "t", type: "text", at: [0, 0], text: "x" }] })
  assert.equal(rotateElements(text, ["t"], 30, [0, 0], {}).elements[0].rotate, 30)
})

test("deleting an object also removes what can't exist without it", () => {
  const { scene, removed } = deleteElements(base(), ["c2"])
  assert.ok(removed.includes("ox")) // used intersection X of c1 and c2
  assert.ok(!scene.constructions.some((c) => c.name === "X"))
  const shade = scene.elements.find((el) => el.id === "shade")
  assert.deepEqual(shade.inside, ["c1"]) // region keeps its remaining shape
  assert.doesNotThrow(() => renderScene(scene))
})

test("layer order, groups and duplicates keep stable ids", () => {
  const scene = base()
  assert.equal(reorderElements(scene, ["c1"], "front").elements.at(-1).id, "c1")
  assert.equal(reorderElements(scene, ["shade"], "back").elements[0].id, "shade")
  assert.equal(reorderElements(scene, ["c2"], "backward").elements[0].id, "c2")
  const { scene: grouped, group } = groupElements(scene, ["ab", "lbl"])
  assert.deepEqual(selectionFor(grouped, "lbl").sort(), ["ab", "lbl"])
  assert.deepEqual(selectionFor(grouped, "lbl", true), ["lbl"])
  assert.ok(group)
  const { scene: copied, created } = duplicateElements(scene, ["ab"], layoutOf(scene))
  const copy = copied.elements.find((el) => el.id === created[0])
  assert.notEqual(copy.id, "ab")
  assert.deepEqual(copy.from, [120, 320]) // own coordinates now (detached from A), offset by 20
  assert.deepEqual(copied.points.A, [100, 300]) // original untouched
})

test("AI patches: applied to the current scene only, never overwriting unrelated work", () => {
  const scene = base()
  const patch = {
    base_revision: 3,
    operations: [
      { op: "update", id: "lbl", changes: { at: [90, 330], id: "hijack", type: "circle" } },
      { op: "create", element: { id: "ab", type: "text", at: [10, 10], text: "B" } },
      { op: "update", id: "ghost", changes: { r: 3 } },
      { op: "create", element: { type: "script" } },
      { op: "set_point", name: "X", at: [0, 0] },
      { op: "set_point", name: "O", at: [210, 150] },
    ],
  }
  const result = applyPatch(scene, patch)
  assert.equal(result.ok, true, result.errors.join())
  const label = result.scene.elements.find((el) => el.id === "lbl")
  assert.deepEqual(label.at, [90, 330])
  assert.equal(label.type, "text") // protected
  const created = result.scene.elements.filter((el) => el.text === "B")
  assert.equal(created.length, 1)
  assert.notEqual(created[0].id, "ab") // duplicate id → fresh id, existing line untouched
  assert.equal(result.scene.elements.find((el) => el.id === "ab").type, "line")
  assert.deepEqual(result.scene.points.O, [210, 150])
  assert.equal(result.notes.length >= 4, true)
  assert.deepEqual(result.diff.created, [created[0].id])
  assert.deepEqual(result.diff.updated, ["lbl"])
  assert.deepEqual(result.diff.points, ["O"])
})

test("stale or malformed AI responses are refused", () => {
  const scene = base()
  assert.equal(validatePatch(scene, { base_revision: 2, operations: [] }).stale, true)
  assert.equal(applyPatch(scene, { base_revision: 2, operations: [] }).ok, false)
  assert.equal(applyPatch(scene, { nonsense: true }).ok, false)
  const broken = applyPatch(scene, { base_revision: 3, operations: [{ op: "delete", id: "c1" }, { op: "delete", id: "c2" }, { op: "delete", id: "ab" }, { op: "delete", id: "ao" }, { op: "delete", id: "lbl" }, { op: "delete", id: "box" }] })
  assert.equal(broken.ok, false) // nothing left to draw
})

test("one history: generation → manual → AI → manual → AI, undo/redo restore exact scenes", () => {
  let h = createHistory(base(), "Generated", "generate")
  const A = currentScene(h)
  h = commit(h, moveElements(A, ["box"], 10, 0, layoutOf(A)), "Move box", "manual")
  const B = currentScene(h)
  const ai1 = applyPatch(B, { base_revision: B.revision, operations: [{ op: "update", id: "lbl", changes: { text: "A′" } }] })
  assert.equal(ai1.ok, true)
  h = commit(h, ai1.scene, "AI: rename label", "ai")
  const C = currentScene(h)
  h = commit(h, updateElement(C, "ab", { width: 3 }), "Thicker line", "manual")
  const D = currentScene(h)
  // A suggestion requested for C can't be applied to D.
  assert.equal(applyPatch(D, { base_revision: C.revision, operations: [] }).ok, false)
  const ai2 = applyPatch(D, { base_revision: D.revision, operations: [{ op: "update", id: "c1", changes: { stroke: "accent" } }] })
  h = commit(h, ai2.scene, "AI: colour circle", "ai")
  const E = currentScene(h)
  assert.equal(E.elements.find((el) => el.id === "ab").width, 3) // AI kept the manual edit
  assert.equal(E.elements.find((el) => el.id === "lbl").text, "A′")

  const revisions = [A, B, C, D, E].map((s) => s.revision)
  assert.equal(new Set(revisions).size, 5)
  h = undo(h); assert.deepEqual(currentScene(h), D)
  h = undo(h); assert.deepEqual(currentScene(h), C)
  h = undo(h); assert.deepEqual(currentScene(h), B)
  h = undo(h); assert.deepEqual(currentScene(h), A)
  h = undo(h); assert.deepEqual(currentScene(h), A) // nothing before generation
  h = redo(h); h = redo(h); assert.deepEqual(currentScene(h), C)
  h = redo(h); h = redo(h); assert.deepEqual(currentScene(h), E)
  // A new edit after undo discards the redo branch.
  h = undo(h); h = undo(h)
  h = commit(h, updateElement(currentScene(h), "c2", { fill: "fill" }), "Fill", "manual")
  assert.equal(h.index, h.entries.length - 1)
  assert.equal(redo(h), h)
})

test("renderer: editor annotation only in editor mode; hidden objects; sub/superscripts", () => {
  const scene = base()
  const plain = renderScene(scene).svg
  const editor = renderScene(scene, { annotate: true })
  assert.ok(!plain.includes("data-el"))
  assert.ok(editor.inner.includes('data-el="c1"'))
  assert.deepEqual(Object.keys(editor.layout).sort(), ["ab", "ao", "box", "c1", "c2", "lbl", "ox", "shade"].sort())
  const hidden = renderScene(updateElement(scene, "box", { hidden: true }), { annotate: true })
  assert.ok(!hidden.inner.includes('data-el="box"'))
  assert.deepEqual(richTextRuns("F_{net} = mv^2"), [{ text: "F", shift: 0 }, { text: "net", shift: -1 }, { text: " = mv", shift: 0 }, { text: "2", shift: 1 }])
  const svg = renderScene(updateElement(scene, "lbl", { text: "x_1", bold: true }), {}).svg
  assert.ok(svg.includes("<tspan") && svg.includes('font-weight="bold"'))
  const diff = diffScenes(scene, updateElement(scene, "box", { rotate: 15 }))
  assert.deepEqual(diff.updated, ["box"])
})

test("AI patches respect locked objects and can't lock, hide or retype anything", () => {
  const scene = updateElement(base(), "ab", { locked: true })
  const result = applyPatch(scene, {
    base_revision: scene.revision,
    operations: [
      { op: "update", id: "ab", changes: { stroke: "accent" } },
      { op: "delete", id: "ab" },
      { op: "update", id: "ao", changes: { hidden: true, locked: true, type: "circle", dash: "dotted" } },
      { op: "create", element: { id: "new1", type: "text", at: [5, 5], text: "N", locked: true } },
    ],
  })
  assert.equal(result.ok, true)
  const ab = result.scene.elements.find((el) => el.id === "ab")
  assert.deepEqual(ab, scene.elements.find((el) => el.id === "ab")) // locked: untouched
  const ao = result.scene.elements.find((el) => el.id === "ao")
  assert.equal(ao.dash, "dotted")
  assert.equal(ao.hidden, undefined)
  assert.equal(ao.locked, undefined)
  assert.equal(ao.type, "line")
  assert.equal(result.scene.elements.find((el) => el.id === "new1").locked, undefined)
  assert.ok(result.notes.some((n) => n.includes("locked")))
})

test("amend merges continuous edits into one undo step with a fresh revision", () => {
  let history = createHistory(base(), "Loaded")
  history = commit(history, updateElement(currentScene(history), "ab", { opacity: 0.9 }), "Opacity")
  const firstRevision = currentScene(history).revision
  history = amend(history, updateElement(currentScene(history), "ab", { opacity: 0.5 }))
  history = amend(history, updateElement(currentScene(history), "ab", { opacity: 0.3 }))
  assert.equal(history.entries.length, 2)
  assert.equal(currentScene(history).elements.find((el) => el.id === "ab").opacity, 0.3)
  assert.ok(currentScene(history).revision > firstRevision) // an AI suggestion for the older state is stale
  history = undo(history)
  assert.equal(canUndo(history), false)
  assert.equal(currentScene(history).elements.find((el) => el.id === "ab").opacity, undefined)
})

test("editor geometry: new shapes, snapping, alignment guides, zoom and marquee", () => {
  // A line drawn from a snapped named point is really connected to it.
  const line = shapeFor("line", { pos: [100, 300], point: "A" }, { pos: [400, 300], point: null })
  assert.deepEqual(line, { type: "line", from: "A", to: [400, 300] })
  assert.equal(shapeFor("arrow", { pos: [0, 0], point: null }, null).arrow, "end")
  assert.deepEqual(shapeFor("rect", { pos: [50, 60], point: null }, { pos: [10, 20], point: null }), { type: "rect", x: 10, y: 20, w: 40, h: 40 })
  assert.equal(shapeFor("circle", { pos: [0, 0], point: null }, { pos: [30, 40], point: null }).r, 50)
  assert.equal(shapeFor("circle", { pos: [0, 0], point: null }, { pos: [1, 1], point: null }).r, 50) // a click: default size
  assert.equal(shapeFor("triangle", { pos: [0, 0], point: null }, null).points.length, 3)
  assert.equal(shapeFor("nope", { pos: [0, 0], point: null }, null), null)

  assert.deepEqual(snapPosition([103, 296], { points: { A: [100, 300] }, threshold: 8 }), { pos: [100, 300], point: "A" })
  assert.deepEqual(snapPosition([113, 289], { points: { A: [100, 300] }, threshold: 8 }), { pos: [120, 280], point: null })
  assert.deepEqual(snapPosition([113, 289], { grid: false }), { pos: [113, 289], point: null })

  // Moving box [0,0,10,10] by 47: its right edge (57) is within 6 of the other box's left edge (60).
  const aligned = alignDelta([0, 0, 10, 10], 47, 3, [[60, 200, 90, 230]], { threshold: 6 })
  assert.equal(aligned.dx, 50)
  assert.deepEqual(aligned.guides, [{ x: 60 }])
  assert.equal(aligned.dy, 0) // no vertical match: snapped to the grid

  const view = zoomView({ x: 0, y: 0, w: 100, h: 100 }, 0.5, [50, 50])
  assert.deepEqual(view, { x: 25, y: 25, w: 50, h: 50 })
  assert.deepEqual(zoomView({ x: 0, y: 0, w: 30, h: 30 }, 0.5), { x: 0, y: 0, w: 30, h: 30 }) // zoom limit
  assert.deepEqual(fitView([0, 0, 100, 50], 0), { x: 0, y: 0, w: 100, h: 50 })

  const layout = layoutOf(base())
  assert.deepEqual(unionBox(["box"], layout), layout.box.bbox)
  assert.deepEqual(idsInRect(layout, [390, 10], [470, 70], Object.keys(layout)), ["box"])
  assert.equal(sameScene({ ...base(), revision: 9 }, base()), true)
  assert.equal(sameScene(updateElement(base(), "ab", { dash: "dotted" }), base()), false)
})

test("attaching a free line end to a named point makes it follow that point", () => {
  let scene = normalizeScene({ points: { P: [50, 50] }, elements: [{ id: "l", type: "line", from: [0, 0], to: [10, 10] }] })
  scene = attachRef(scene, "l", ["to"], "P")
  assert.equal(scene.elements[0].to, "P")
  const moved = moveElements(scene, ["l"], 5, 5, layoutOf(scene))
  assert.deepEqual(moved.points.P, [55, 55])
  assert.deepEqual(moved.elements[0].from, [5, 5])
})
