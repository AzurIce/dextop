// Logical rows keep positions independent of live content height and screen pixels.
export type Card = {key: string, full: boolean, hints?: {
  width?: number, minWidth?: number, mobileWidth?: number, mobileMinWidth?: number, title?: string
}}
export type Slot = {key: string, x: number, row: number, w: number, h: number}
export const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max))
const valid = (n: unknown, min: number, max: number): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= min && n <= max

export function size(card: Card, columns: number) {
  const mobile = columns === 2
  const min = mobile ? card.hints?.mobileMinWidth : card.hints?.minWidth
  const width = mobile ? card.hints?.mobileWidth : card.hints?.width
  const minimum = valid(min, 1, columns) ? min : mobile ? 1 : 2
  const fallback = mobile ? 2 : 6
  return {minimum, width: card.full ? columns : Math.max(minimum, valid(width, 1, columns) ? width : fallback)}
}

const order = (a: Slot, b: Slot) => a.row - b.row || a.x - b.x
const overlaps = (a: Slot, b: Slot) => a.row === b.row && a.x < b.x + b.w && b.x < a.x + a.w

// Preserve free positions first, then fit displaced cards in the nearest gap or push down.
function pack(slots: Slot[], columns: number) {
  const placed: Slot[] = []
  for (const slot of slots) {
    const next = {...slot}
    while (placed.some(p => overlaps(p, next))) {
      const gaps = Array.from({length: columns - slot.w + 1}, (_, x) => x)
        .filter(x => !placed.some(p => overlaps(p, {...next, x})))
      if (gaps.length) {
        next.x = gaps.sort((a,b) => Math.abs(a - slot.x) - Math.abs(b - slot.x))[0]
        break
      }
      next.row++
    }
    placed.push(next)
  }
  placed.sort(order)
  const rows = [...new Set(placed.map(p => p.row))]
  for (const p of placed) p.row = rows.indexOf(p.row)
  return placed
}

export function restore(cards: Card[], columns: number, stored: unknown = []) {
  const remaining = new Map(cards.map(card => [card.key, card]))
  const slots: Slot[] = []
  if (Array.isArray(stored)) for (const item of stored) {
    const card = remaining.get(item?.key)
    if (!card) continue
    const {key, x, row, w, h} = item
    if (!valid(w, size(card, columns).minimum, columns) || !valid(x, 0, columns - w) ||
        !valid(row, 0, stored.length - 1) || !(h === 0 || valid(h, 48, 1600))) continue
    slots.push({key, x, row, w, h})
    remaining.delete(key)
  }
  let row = slots.length, x = 0
  for (const card of remaining.values()) {
    const w = size(card, columns).width
    if (x + w > columns) { row++; x = 0 }
    slots.push({key: card.key, x, row, w, h: 0})
    x += w
  }
  return pack(slots, columns)
}

export function place(layout: Slot[], target: Slot, columns: number) {
  const old = layout.find(p => p.key === target.key)!
  const others = layout.filter(p => p !== old)
  const hits = others.filter(p => overlaps(p, target))
  // When a whole row leaves, shift intervening rows up so a downward drop
  // cannot be undone by compacting the newly empty row.
  if (target.row > old.row && hits.length && !others.some(p => p.row === old.row)) {
    return pack([target, ...others.map(p => p.row > old.row && p.row <= target.row
      ? {...p, row: p.row - 1} : p)], columns)
  }
  if (hits.length === 1 && target.w === old.w) {
    const peer = hits[0]
    const swap = {...peer, x: old.x, row: old.row}
    if (swap.x + swap.w <= columns && !overlaps(swap, target) &&
        !others.some(p => p !== peer && overlaps(swap, p))) {
      return [target, swap, ...others.filter(p => p !== peer)].sort(order)
    }
  }
  return pack([target, ...others], columns)
}
