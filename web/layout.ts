// Dashboard Composer 12-column dense auto-pack layout model (schema v3).
export type Span = 4 | 6 | 8 | 12
export const VALID_SPANS: readonly Span[] = [4, 6, 8, 12]
export const STORAGE_KEY = "dextop-layout-v3"

export const SPAN_LABELS: Record<Span, string> = {
  4: "1/3",
  6: "1/2",
  8: "2/3",
  12: "全宽",
}

export interface ConfigOption {
  value: string
  label: string
}

export interface ConfigField {
  key: string
  label: string
  kind: "select" | "toggle" | "text"
  default: string
  options: ConfigOption[]
}

export interface CatalogItem {
  instance: string
  extension: string
  widget: string
  element: string
  module: string
  query: string
  refresh_ms: number
  full_width?: boolean
  title: string
  description: string
  role: "card" | "toolbar"
  default_span?: Span
  allowed_spans?: Span[]
  config_schema: ConfigField[]
}

export interface ToolbarItem {
  id: string
  instance: string
  widget: string
  config: Record<string, string>
}

export interface CardItem {
  id: string
  instance: string
  widget: string
  span: Span
  title: string
  config: Record<string, string>
}

export interface DeviceLayoutV3 {
  toolbars: ToolbarItem[]
  cards: CardItem[]
}

export type DeviceMode = "desktop" | "mobile"
export type PersistenceMode = "server" | "browser"

export interface LayoutDocV3 {
  version: 3
  persistence?: PersistenceMode
  desktop: DeviceLayoutV3
  mobile: DeviceLayoutV3
}

const VALID_ID = /^[A-Za-z0-9_-]{1,64}$/

export const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max))

export function isValidSpan(value: unknown): value is Span {
  return value === 4 || value === 6 || value === 8 || value === 12
}

export function catalogKey(instance: string, widget: string): string {
  return `${instance}/${widget}`
}

export function resolveAllowedSpans(item: Pick<CatalogItem, "allowed_spans">): Span[] {
  const unique = new Set<Span>()
  if (Array.isArray(item.allowed_spans)) {
    for (const s of item.allowed_spans) {
      if (isValidSpan(s)) unique.add(s)
    }
  }
  return unique.size ? [...unique].sort((a, b) => a - b) : [...VALID_SPANS]
}

export function resolveDefaultSpan(item: Pick<CatalogItem, "default_span" | "allowed_spans" | "full_width">): Span {
  const allowed = resolveAllowedSpans(item)
  if (item.full_width) {
    return allowed.includes(12) ? 12 : allowed[allowed.length - 1]
  }
  if (isValidSpan(item.default_span) && allowed.includes(item.default_span)) {
    return item.default_span
  }
  return allowed.includes(12) ? 12 : allowed[allowed.length - 1]
}

export function sanitizeConfig(
  schema: readonly ConfigField[],
  raw?: Record<string, unknown>,
): Record<string, string> {
  const result: Record<string, string> = {}
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return result
  const byKey = new Map(schema.map(f => [f.key, f]))
  for (const [key, val] of Object.entries(raw)) {
    const field = byKey.get(key)
    if (!field) continue
    if (field.kind === "select") {
      if (typeof val === "string" && field.options.some(o => o.value === val)) {
        result[key] = val
      }
    } else if (field.kind === "toggle") {
      if (val === true || val === "true") result[key] = "true"
      else if (val === false || val === "false") result[key] = "false"
    } else if (field.kind === "text") {
      if (typeof val === "string" && !val.includes("\0")) {
        result[key] = val.slice(0, 256)
      }
    }
  }
  return result
}

export function mergeConfig(
  schema: readonly ConfigField[],
  raw?: Record<string, unknown>,
): Record<string, string> {
  const cleaned = sanitizeConfig(schema, raw)
  const merged: Record<string, string> = {}
  for (const field of schema) {
    merged[field.key] = cleaned[field.key] ?? field.default
  }
  return merged
}

export function sanitizeTitle(raw: unknown): string {
  if (typeof raw !== "string") return ""
  return raw.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 64)
}

export function cloneDeviceLayout(layout: DeviceLayoutV3): DeviceLayoutV3 {
  return {
    toolbars: layout.toolbars.map(t => ({...t, config: {...t.config}})),
    cards: layout.cards.map(c => ({...c, config: {...c.config}})),
  }
}

export function cloneLayoutDoc(doc: LayoutDocV3): LayoutDocV3 {
  return {
    version: 3,
    ...(doc.persistence ? {persistence: doc.persistence} : {}),
    desktop: cloneDeviceLayout(doc.desktop),
    mobile: cloneDeviceLayout(doc.mobile),
  }
}

export function normalizeDeviceLayout(
  raw: unknown,
  catalog: ReadonlyMap<string, CatalogItem>,
  fallback: DeviceLayoutV3,
): DeviceLayoutV3 {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return cloneDeviceLayout(fallback)
  }
  const obj = raw as {toolbars?: unknown, cards?: unknown}
  if (!Array.isArray(obj.cards)) {
    return cloneDeviceLayout(fallback)
  }
  const seen = new Set<string>()
  const toolbars: ToolbarItem[] = []
  if (Array.isArray(obj.toolbars)) {
    for (const entry of obj.toolbars) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
      const t = entry as Record<string, unknown>
      if (typeof t.id !== "string" || !VALID_ID.test(t.id) || seen.has(t.id)) continue
      if (typeof t.instance !== "string" || typeof t.widget !== "string") continue
      const item = catalog.get(catalogKey(t.instance, t.widget))
      if (!item || item.role !== "toolbar") continue
      seen.add(t.id)
      toolbars.push({
        id: t.id,
        instance: t.instance,
        widget: t.widget,
        config: sanitizeConfig(item.config_schema, t.config as Record<string, unknown>),
      })
    }
  }
  const cards: CardItem[] = []
  for (const entry of obj.cards) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
    const c = entry as Record<string, unknown>
    if (typeof c.id !== "string" || !VALID_ID.test(c.id) || seen.has(c.id)) continue
    if (typeof c.instance !== "string" || typeof c.widget !== "string") continue
    const item = catalog.get(catalogKey(c.instance, c.widget))
    if (!item || item.role !== "card") continue
    const allowed = resolveAllowedSpans(item)
    const span: Span = isValidSpan(c.span) && allowed.includes(c.span)
      ? c.span
      : resolveDefaultSpan(item)
    seen.add(c.id)
    cards.push({
      id: c.id,
      instance: c.instance,
      widget: c.widget,
      span,
      title: sanitizeTitle(c.title),
      config: sanitizeConfig(item.config_schema, c.config as Record<string, unknown>),
    })
  }
  return {toolbars, cards}
}

export function normalizeLayoutDoc(
  raw: unknown,
  catalog: ReadonlyMap<string, CatalogItem>,
  fallback: LayoutDocV3,
): LayoutDocV3 {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return cloneLayoutDoc(fallback)
  }
  const rec = raw as Record<string, unknown>
  if (rec.version !== 3) return cloneLayoutDoc(fallback)
  const persistence = rec.persistence === "server" || rec.persistence === "browser"
    ? rec.persistence
    : fallback.persistence
  return {
    version: 3,
    ...(persistence ? {persistence} : {}),
    desktop: normalizeDeviceLayout(rec.desktop, catalog, fallback.desktop),
    mobile: normalizeDeviceLayout(rec.mobile, catalog, fallback.mobile),
  }
}

export function readBrowserLayout(
  raw: string | null,
  catalog: ReadonlyMap<string, CatalogItem>,
  fallback: LayoutDocV3,
): LayoutDocV3 {
  if (!raw) return cloneLayoutDoc(fallback)
  try {
    const parsed: unknown = JSON.parse(raw)
    return normalizeLayoutDoc(parsed, catalog, fallback)
  } catch {
    return cloneLayoutDoc(fallback)
  }
}

export function serializeLayout(doc: LayoutDocV3): string {
  return JSON.stringify({
    version: 3,
    desktop: doc.desktop,
    mobile: doc.mobile,
  })
}

export function generateItemId(prefix: "card" | "tb", existing: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 16; attempt++) {
    let suffix = ""
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 8)
    } else {
      suffix = Math.random().toString(36).slice(2, 10)
    }
    const candidate = `${prefix}-${suffix}`
    if (!existing.has(candidate)) return candidate
  }
  let n = 1
  while (existing.has(`${prefix}-${n}`)) n++
  return `${prefix}-${n}`
}

export function addCard(layout: DeviceLayoutV3, item: CatalogItem, id: string): DeviceLayoutV3 {
  const next = cloneDeviceLayout(layout)
  next.cards.push({
    id,
    instance: item.instance,
    widget: item.widget,
    span: resolveDefaultSpan(item),
    title: "",
    config: {},
  })
  return next
}

export function removeCard(layout: DeviceLayoutV3, id: string): DeviceLayoutV3 {
  const next = cloneDeviceLayout(layout)
  next.cards = next.cards.filter(c => c.id !== id)
  return next
}

export function updateCard(
  layout: DeviceLayoutV3,
  id: string,
  patch: {title?: string, config?: Record<string, string>},
): DeviceLayoutV3 {
  const next = cloneDeviceLayout(layout)
  const card = next.cards.find(c => c.id === id)
  if (!card) return layout
  if (patch.title !== undefined) card.title = sanitizeTitle(patch.title)
  if (patch.config !== undefined) card.config = {...patch.config}
  return next
}

export function addToolbar(layout: DeviceLayoutV3, item: CatalogItem, id: string): DeviceLayoutV3 {
  const next = cloneDeviceLayout(layout)
  next.toolbars.push({
    id,
    instance: item.instance,
    widget: item.widget,
    config: {},
  })
  return next
}

export function removeToolbar(layout: DeviceLayoutV3, id: string): DeviceLayoutV3 {
  const next = cloneDeviceLayout(layout)
  next.toolbars = next.toolbars.filter(t => t.id !== id)
  return next
}

export function updateToolbar(
  layout: DeviceLayoutV3,
  id: string,
  config: Record<string, string>,
): DeviceLayoutV3 {
  const next = cloneDeviceLayout(layout)
  const tb = next.toolbars.find(t => t.id === id)
  if (!tb) return layout
  tb.config = {...config}
  return next
}

export function moveCard(layout: DeviceLayoutV3, fromId: string, toId: string): DeviceLayoutV3 {
  if (fromId === toId) return layout
  const fromIdx = layout.cards.findIndex(c => c.id === fromId)
  const toIdx = layout.cards.findIndex(c => c.id === toId)
  if (fromIdx < 0 || toIdx < 0) return layout
  const next = cloneDeviceLayout(layout)
  const [moved] = next.cards.splice(fromIdx, 1)
  next.cards.splice(toIdx, 0, moved)
  return next
}

export function moveCardBy(layout: DeviceLayoutV3, id: string, delta: -1 | 1): DeviceLayoutV3 {
  const idx = layout.cards.findIndex(c => c.id === id)
  if (idx < 0) return layout
  const nextIdx = clamp(idx + delta, 0, layout.cards.length - 1)
  if (nextIdx === idx) return layout
  const next = cloneDeviceLayout(layout)
  const [moved] = next.cards.splice(idx, 1)
  next.cards.splice(nextIdx, 0, moved)
  return next
}

export function snapSpan(target: number, allowed: readonly Span[]): Span {
  let best = allowed[0]
  for (const span of allowed) {
    if (Math.abs(span - target) < Math.abs(best - target)) best = span
  }
  return best
}

export function stepSpan(current: Span, allowed: readonly Span[], delta: -1 | 1): Span {
  const idx = allowed.indexOf(current)
  if (idx < 0) return allowed[0]
  return allowed[clamp(idx + delta, 0, allowed.length - 1)]
}

export function setCardSpan(
  layout: DeviceLayoutV3,
  id: string,
  span: number,
  allowed: readonly Span[],
): DeviceLayoutV3 {
  const target = isValidSpan(span) && allowed.includes(span) ? span : snapSpan(span, allowed)
  const card = layout.cards.find(c => c.id === id)
  if (!card || card.span === target) return layout
  const next = cloneDeviceLayout(layout)
  next.cards.find(c => c.id === id)!.span = target
  return next
}
