import assert from "node:assert/strict"
import {
  defaultLayout,
  moveCard,
  moveCardBy,
  normalizeCardSpec,
  readStorage,
  restoreLayout,
  serializeStorage,
  setCardSpan,
  snapSpan,
  stepSpan,
} from "../web/layout.js"

// 1. normalizeCardSpec
assert.deepEqual(normalizeCardSpec("local/host", 12, [6, 12]), {
  key: "local/host",
  defaultSpan: 12,
  allowedSpans: [6, 12],
})
assert.deepEqual(normalizeCardSpec("a/b", 5, [3, 12, 6, 6]), {
  key: "a/b",
  defaultSpan: 12,
  allowedSpans: [6, 12],
})
assert.deepEqual(normalizeCardSpec("a/c", undefined, undefined), {
  key: "a/c",
  defaultSpan: 12,
  allowedSpans: [4, 6, 8, 12],
})
assert.deepEqual(normalizeCardSpec("a/d", 6, [4, 6, 12], true), {
  key: "a/d",
  defaultSpan: 12,
  allowedSpans: [4, 6, 12],
})
assert.deepEqual(normalizeCardSpec("a/e", 8, [4, 6]), {
  key: "a/e",
  defaultSpan: 6,
  allowedSpans: [4, 6],
})

const specs = [
  normalizeCardSpec("local/system-host", 12, [6, 12]),
  normalizeCardSpec("analytics/trend", 12, [8, 12]),
  normalizeCardSpec("analytics/pages", 6, [4, 6, 12]),
  normalizeCardSpec("analytics/referrers", 6, [4, 6, 12]),
  normalizeCardSpec("analytics/diagnostics", 12, [6, 12]),
]

// 2. defaultLayout & restoreLayout
const def = defaultLayout(specs)
assert.deepEqual(def.order, specs.map(s => s.key))
assert.deepEqual(def.spans, {
  "local/system-host": 12,
  "analytics/trend": 12,
  "analytics/pages": 6,
  "analytics/referrers": 6,
  "analytics/diagnostics": 12,
})

// Smoothly ignores legacy v1 array format and malformed objects
assert.deepEqual(restoreLayout(specs, [{key: "local/system-host", x: 0, row: 0, w: 6, h: 0}]), def)
assert.deepEqual(restoreLayout(specs, null), def)
assert.deepEqual(restoreLayout(specs, "bad"), def)

// Restores valid subset, deduplicates order, appends missing cards, rejects disallowed spans
const restored = restoreLayout(specs, {
  order: ["analytics/pages", "unknown/card", "analytics/pages", "analytics/trend"],
  spans: {
    "local/system-host": 4, // disallowed for host ([6, 12]) -> falls back to 12
    "analytics/trend": 8,
    "analytics/pages": 4,
    "analytics/referrers": 99, // invalid -> falls back to 6
  },
})
assert.deepEqual(restored.order, [
  "analytics/pages",
  "analytics/trend",
  "local/system-host",
  "analytics/referrers",
  "analytics/diagnostics",
])
assert.deepEqual(restored.spans, {
  "local/system-host": 12,
  "analytics/trend": 8,
  "analytics/pages": 4,
  "analytics/referrers": 6,
  "analytics/diagnostics": 12,
})

// 3. readStorage & serializeStorage (v2 ignores legacy v1)
assert.deepEqual(readStorage('{"12":[{"key":"local/system-host","x":0,"row":0,"w":12,"h":0}]}', specs), {})
assert.deepEqual(readStorage("{corrupt", specs), {})
assert.deepEqual(readStorage('{"version":1,"desktop":{}}', specs), {})

const raw = serializeStorage({desktop: restored, mobile: moveCard(def, "analytics/diagnostics", "local/system-host")})
const loaded = readStorage(raw, specs)
assert.deepEqual(loaded.desktop, restored)
assert.equal(loaded.mobile.order[0], "analytics/diagnostics")

// 4. Reordering & span operations
const moved = moveCard(def, "analytics/pages", "local/system-host")
assert.equal(moved.order[0], "analytics/pages")
assert.equal(moved.order[1], "local/system-host")

const shifted = moveCardBy(def, "analytics/trend", -1)
assert.deepEqual(shifted.order.slice(0, 2), ["analytics/trend", "local/system-host"])
assert.deepEqual(moveCardBy(def, "local/system-host", -1).order, def.order)
assert.deepEqual(moveCardBy(def, "analytics/diagnostics", 1).order, def.order)

assert.equal(snapSpan(5, [4, 6, 12]), 4)
assert.equal(snapSpan(9, [4, 6, 12]), 6)
assert.equal(snapSpan(10, [4, 6, 12]), 12)
assert.equal(snapSpan(7, [6, 12]), 6)
assert.equal(stepSpan(6, [4, 6, 12], -1), 4)
assert.equal(stepSpan(6, [4, 6, 12], 1), 12)
assert.equal(stepSpan(12, [4, 6, 12], 1), 12)

const widened = setCardSpan(def, specs[2], 4)
assert.equal(widened.spans["analytics/pages"], 4)
const snapped = setCardSpan(def, specs[0], 5)
assert.equal(snapped.spans["local/system-host"], 6)
