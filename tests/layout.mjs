import assert from "node:assert/strict"
import {
  addCard,
  addToolbar,
  catalogKey,
  generateItemId,
  mergeConfig,
  moveCard,
  moveCardBy,
  normalizeLayoutDoc,
  readBrowserLayout,
  removeCard,
  removeToolbar,
  resolveAllowedSpans,
  resolveDefaultSpan,
  sanitizeConfig,
  sanitizeTitle,
  serializeLayout,
  setCardSpan,
  snapSpan,
  stepSpan,
  updateCard,
  updateToolbar,
} from "../web/layout.js"

const catalog = [
  {
    instance: "analytics",
    extension: "analytics",
    widget: "filters",
    element: "analytics-filters",
    module: "/modules/analytics.js",
    query: "overview",
    refresh_ms: 30000,
    title: "筛选栏",
    description: "站点与时间范围",
    role: "toolbar",
    config_schema: [
      {key: "default_range", label: "默认范围", kind: "select", default: "7d", options: [{value: "1d", label: "今日"}, {value: "7d", label: "近7天"}]},
    ],
  },
  {
    instance: "local",
    extension: "system",
    widget: "host",
    element: "system-host",
    module: "/modules/system.js",
    query: "snapshot",
    refresh_ms: 1000,
    title: "系统资源",
    description: "主机实时资源与服务排行",
    role: "card",
    default_span: 12,
    allowed_spans: [6, 12],
    config_schema: [
      {
        key: "default_panel",
        label: "默认展开面板",
        kind: "select",
        default: "collapsed",
        options: [
          {value: "collapsed", label: "默认收起"},
          {value: "cpu", label: "默认展开 CPU"},
          {value: "memory", label: "默认展开内存"},
        ],
      },
      {key: "grouped", label: "默认按用途分组", kind: "toggle", default: "true", options: []},
    ],
  },
  {
    instance: "analytics",
    extension: "analytics",
    widget: "pages",
    element: "analytics-pages",
    module: "/modules/analytics.js",
    query: "overview",
    refresh_ms: 30000,
    title: "热门页面",
    description: "热门访问路径",
    role: "card",
    default_span: 6,
    allowed_spans: [4, 6, 12],
    config_schema: [
      {key: "site", label: "站点", kind: "select", default: "all", options: [{value: "all", label: "全部"}, {value: "main", label: "主站"}]},
      {key: "note", label: "备注", kind: "text", default: "", options: []},
    ],
  },
]

const catalogMap = new Map(catalog.map(i => [catalogKey(i.instance, i.widget), i]))

// 1. Span resolution
assert.deepEqual(resolveAllowedSpans({allowed_spans: [12, 6, 6, 3]}), [6, 12])
assert.deepEqual(resolveAllowedSpans({}), [4, 6, 8, 12])
assert.equal(resolveDefaultSpan({default_span: 6, allowed_spans: [4, 6, 12]}), 6)
assert.equal(resolveDefaultSpan({default_span: 6, allowed_spans: [4, 6, 12], full_width: true}), 12)
assert.equal(resolveDefaultSpan({default_span: 8, allowed_spans: [4, 6]}), 6)

// 2. Config sanitization & default merging
const hostSchema = catalog[1].config_schema
assert.deepEqual(mergeConfig(hostSchema, {}), {default_panel: "collapsed", grouped: "true"})
assert.deepEqual(mergeConfig(hostSchema, {default_panel: "cpu", grouped: false, evil: "x"}), {default_panel: "cpu", grouped: "false"})
assert.deepEqual(sanitizeConfig(hostSchema, {default_panel: "invalid", grouped: true, extra: "1"}), {grouped: "true"})
assert.equal(sanitizeTitle("  主站\n测试  "), "主站测试")

// 3. v3 normalization & legacy v1/v2 ignore
const seed = {
  version: 3,
  persistence: "browser",
  desktop: {
    toolbars: [{id: "tb-1", instance: "analytics", widget: "filters", config: {}}],
    cards: [
      {id: "card-1", instance: "local", widget: "host", span: 12, title: "", config: {}},
      {id: "card-2", instance: "analytics", widget: "pages", span: 6, title: "", config: {}},
    ],
  },
  mobile: {
    toolbars: [{id: "tb-1", instance: "analytics", widget: "filters", config: {}}],
    cards: [
      {id: "card-1", instance: "local", widget: "host", span: 12, title: "", config: {}},
      {id: "card-2", instance: "analytics", widget: "pages", span: 6, title: "", config: {}},
    ],
  },
}

assert.deepEqual(readBrowserLayout('{"version":2,"desktop":{"order":["a"],"spans":{}}}', catalogMap, seed), seed)
assert.deepEqual(readBrowserLayout("{corrupt", catalogMap, seed), seed)

const normalized = normalizeLayoutDoc({
  version: 3,
  desktop: {
    toolbars: [
      {id: "tb-1", instance: "analytics", widget: "filters", config: {default_range: "1d", bad: "x"}},
      {id: "tb-bad", instance: "local", widget: "host", config: {}}, // wrong role
    ],
    cards: [
      {id: "card-1", instance: "local", widget: "host", span: 4, title: "节点 A", config: {default_panel: "memory", grouped: "false"}},
      {id: "card-dup", instance: "local", widget: "host", span: 6, title: "节点 B", config: {default_panel: "cpu"}},
      {id: "card-ghost", instance: "missing", widget: "x", span: 12, title: "", config: {}},
    ],
  },
  mobile: {
    toolbars: [],
    cards: [],
  },
}, catalogMap, seed)

assert.equal(normalized.desktop.toolbars.length, 1)
assert.deepEqual(normalized.desktop.toolbars[0].config, {default_range: "1d"})
assert.equal(normalized.desktop.cards.length, 2)
assert.equal(normalized.desktop.cards[0].span, 12) // 4 disallowed for host ([6,12]) -> fallback 12
assert.equal(normalized.desktop.cards[1].span, 6)
assert.equal(normalized.mobile.cards.length, 0)

// Round-trip browser storage
const serialized = serializeLayout(normalized)
const reloaded = readBrowserLayout(serialized, catalogMap, seed)
assert.deepEqual(reloaded.desktop, normalized.desktop)
assert.deepEqual(reloaded.mobile, normalized.mobile)

// 4. Add / remove / update / reorder / span transforms
let view = seed.desktop
const newId = generateItemId("card", new Set(["card-1", "card-2"]))
assert.match(newId, /^card-[a-z0-9]+$/)
view = addCard(view, catalog[1], newId)
assert.equal(view.cards.length, 3)
assert.equal(view.cards[2].id, newId)
assert.equal(view.cards[2].span, 12)

view = updateCard(view, newId, {title: "第二张主机卡", config: {default_panel: "cpu", grouped: "false"}})
assert.equal(view.cards[2].title, "第二张主机卡")
assert.deepEqual(view.cards[2].config, {default_panel: "cpu", grouped: "false"})

view = moveCard(view, newId, "card-1")
assert.equal(view.cards[0].id, newId)
view = moveCardBy(view, newId, 1)
assert.equal(view.cards[1].id, newId)
view = setCardSpan(view, newId, 6, [6, 12])
assert.equal(view.cards[1].span, 6)
view = removeCard(view, newId)
assert.equal(view.cards.length, 2)

view = removeToolbar(view, "tb-1")
assert.equal(view.toolbars.length, 0)
view = addToolbar(view, catalog[0], "tb-2")
assert.equal(view.toolbars.length, 1)
view = updateToolbar(view, "tb-2", {default_range: "1d"})
assert.deepEqual(view.toolbars[0].config, {default_range: "1d"})

assert.equal(snapSpan(5, [4, 6, 12]), 4)
assert.equal(snapSpan(9, [4, 6, 12]), 6)
assert.equal(snapSpan(10, [4, 6, 12]), 12)
assert.equal(stepSpan(6, [4, 6, 12], -1), 4)
assert.equal(stepSpan(6, [4, 6, 12], 1), 12)
