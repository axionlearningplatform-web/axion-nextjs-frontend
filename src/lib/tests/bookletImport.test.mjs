import assert from "node:assert/strict"
import test from "node:test"

import { groupDispositions, openNeeds, questionState, totalMarks } from "../bookletImport.js"

const need = (kind, key) => ({ id: `${kind}:${key}`, kind, key })

test("needs are settled only by a real decision", () => {
  const question = { needs: [need("marks", "a"), need("placement", "fragment-1"), need("check", "x-1"), need("correct_option", "correct_option")] }
  assert.equal(openNeeds(question, undefined).length, 4)
  assert.equal(openNeeds(question, { marks: { a: "0" } }).length, 4)
  const decisions = { marks: { a: "2" }, placements: { "fragment-1": "next" }, acknowledged: ["check:x-1"], correct_option: "B" }
  assert.equal(questionState(question, decisions), "ready")
  assert.equal(questionState(question, {}), "needs_decision")
  assert.equal(questionState({ needs: [need("blocked", "y")] }, decisions), "blocked")
  assert.equal(questionState({ needs: [need("blocked", "y")] }, decisions, 12), "imported")
})

test("marks", () => {
  const part = (label, marks, subparts = []) => ({ label, marks, subparts })
  const question = { type: "saq", parts: [part("a", 2), part("b", null, [{ label: "i", marks: 3 }, { label: "ii", marks: null }])] }
  assert.equal(totalMarks(question), 5)
  assert.equal(totalMarks(question, { marks: { "b(ii)": "4" } }), 9)
  assert.equal(totalMarks({ type: "saq", parts: [], question_marks: 4 }), 4)
  assert.equal(totalMarks({ type: "mcq", parts: [] }), 1)
})

test("report rows are grouped", () => {
  const row = { disposition: "excluded", what: "worked example", reason: "r" }
  assert.deepEqual(groupDispositions([row, row, { ...row, what: "x" }]).map((g) => g.rows.length), [2, 1])
})
