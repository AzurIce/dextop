// HA Sections-style 12-column dense auto-pack layout model (schema v2).
export type Span = 4 | 6 | 8 | 12
export const VALID_SPANS: readonly Span[] = [4, 6, 8, 12]
export const STORAGE_KEY = "dextop-layout-v2"

export const SPAN_LABELS: Record<Span, string> = {
  4: "1/3",
  6: "1/2",
  8: "2/3",
  12: "全宽",
}

export interface CardSpec {
  key: string
  defaultSpan: Span
  allowedSpans: readonly Span[]
}

export interface DeviceLayout {
  order: string[]
  spans: Record<string, Span>
}

export type DeviceMode = "desktop" | "mobile"

export interface StoredLayoutsV2 {
  version: 2
  desktop?: DeviceLayout
  mobile?: DeviceLayout
}

export const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max))

export function isValidSpan(value: unknown): value is Span {
  return value === 4 || value === 6 || value === 8 || value === 12
}

export function normalizeCardSpec(
  key: string,
  defaultSpan?: unknown,
  allowedSpans?: unknown,
  fullWidth?: boolean,
): CardSpec {
  const unique = new Set<Span>()
  if (Array.isArray(allowedSpans)) {
    for (const item of allowedSpans) {
      if (isValidSpan(item)) unique.add(item)
    }
  }
  const allowed: Span[] = unique.size
    ? [...unique].sort((a, b) => a - b)
    : [...VALID_SPANS]

  let span: Span = isValidSpan(defaultSpan) && allowed.includes(defaultSpan)
    ? defaultSpan
    : allowed.includes(12) ? 12 : allowed[allowed.length - 1]

  if (fullWidth) {
    span = allowed.includes(12) ? 12 : allowed[allowed.length - 1]
  }

  return {key, defaultSpan: span, allowedSpans: allowed}
}

export function defaultLayout(cards: readonly CardSpec[]): DeviceLayout {
  const order = cards.map(c => c.key)
  const spans: Record<string, Span> = {}
  for (const card of cards) spans[card.key] = card.defaultSpan
  return {order, spans}
}

export function restoreLayout(cards: readonly CardSpec[], stored: unknown): DeviceLayout {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
    return defaultLayout(cards)
  }
  const raw = stored as {order?: unknown, spans?: unknown}
  const byKey = new Map(cards.map(c => [c.key, c]))
  const seen = new Set<string>()
  const order: string[] = []
  if (Array.isArray(raw.order)) {
    for (const item of raw.order) {
      if (typeof item === "string" && byKey.has(item) && !seen.has(item)) {
        seen.add(item)
        order.push(item)
      }
    }
  }
  for (const card of cards) {
    if (!seen.has(card.key)) order.push(card.key)
  }

  const rawSpans = raw.spans && typeof raw.spans === "object" && !Array.isArray(raw.spans)
    ? raw.spans as Record<string, unknown>
    : undefined
  const spans: Record<string, Span> = {}
  for (const card of cards) {
    const candidate = rawSpans?.[card.key]
    spans[card.key] = isValidSpan(candidate) && card.allowedSpans.includes(candidate)
      ? candidate
      : card.defaultSpan
  }
  return {order, spans}
}

export function readStorage(raw: string | null, cards: readonly CardSpec[]): Partial<Record<DeviceMode, DeviceLayout>> {
  if (!raw) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
  const record = parsed as Record<string, unknown>
  if (record.version !== 2) return {}
  const result: Partial<Record<DeviceMode, DeviceLayout>> = {}
  for (const mode of ["desktop", "mobile"] as const) {
    const entry = record[mode]
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      result[mode] = restoreLayout(cards, entry)
    }
  }
  return result
}

export function serializeStorage(layouts: Partial<Record<DeviceMode, DeviceLayout>>): string {
  const payload: StoredLayoutsV2 = {version: 2}
  if (layouts.desktop) payload.desktop = layouts.desktop
  if (layouts.mobile) payload.mobile = layouts.mobile
  return JSON.stringify(payload)
}

export function moveCard(layout: DeviceLayout, fromKey: string, toKey: string): DeviceLayout {
  if (fromKey === toKey) return layout
  const fromIdx = layout.order.indexOf(fromKey)
  const toIdx = layout.order.indexOf(toKey)
  if (fromIdx < 0 || toIdx < 0) return layout
  const order = [...layout.order]
  const [moved] = order.splice(fromIdx, 1)
  order.splice(toIdx, 0, moved)
  return {order, spans: {...layout.spans}}
}

export function moveCardBy(layout: DeviceLayout, key: string, delta: -1 | 1): DeviceLayout {
  const idx = layout.order.indexOf(key)
  if (idx < 0) return layout
  const nextIdx = clamp(idx + delta, 0, layout.order.length - 1)
  if (nextIdx === idx) return layout
  const order = [...layout.order]
  const [moved] = order.splice(idx, 1)
  order.splice(nextIdx, 0, moved)
  return {order, spans: {...layout.spans}}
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

export function setCardSpan(layout: DeviceLayout, card: CardSpec, span: number): DeviceLayout {
  const next = isValidSpan(span) && card.allowedSpans.includes(span)
    ? span
    : snapSpan(span, card.allowedSpans)
  if (layout.spans[card.key] === next) return layout
  return {order: [...layout.order], spans: {...layout.spans, [card.key]: next}}
}
