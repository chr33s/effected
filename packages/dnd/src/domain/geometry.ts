import type { Axis, Point, Rect, ScrollOffset, Slot, Transform } from "./schema.ts"

export const zeroTransform: Transform = {
  x: 0,
  y: 0,
  scaleX: 1,
  scaleY: 1
}

export function rectCenter(rect: Rect): Point {
  return {
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2
  }
}

export function rectCorners(rect: Rect): ReadonlyArray<Point> {
  return [
    { x: rect.left, y: rect.top },
    { x: rect.left + rect.width, y: rect.top },
    { x: rect.left, y: rect.top + rect.height },
    { x: rect.left + rect.width, y: rect.top + rect.height }
  ]
}

export function translateRect(rect: Rect, transform: Point | Transform): Rect {
  return {
    top: rect.top + transform.y,
    left: rect.left + transform.x,
    width: rect.width,
    height: rect.height
  }
}

export function intersectionArea(a: Rect, b: Rect): number {
  const top = Math.max(a.top, b.top)
  const left = Math.max(a.left, b.left)
  const bottom = Math.min(a.top + a.height, b.top + b.height)
  const right = Math.min(a.left + a.width, b.left + b.width)
  if (right <= left || bottom <= top) {
    return 0
  }
  return (right - left) * (bottom - top)
}

export function intersectionRatio(a: Rect, b: Rect): number {
  const area = intersectionArea(a, b)
  if (area <= 0) {
    return 0
  }
  const union = a.width * a.height + b.width * b.height - area
  return union <= 0 ? 0 : area / union
}

export function containsPoint(rect: Rect, point: Point): boolean {
  return (
    point.x >= rect.left &&
    point.x <= rect.left + rect.width &&
    point.y >= rect.top &&
    point.y <= rect.top + rect.height
  )
}

export function distanceBetween(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

/**
 * Adjusts a measured rect by the scroll delta accumulated since drag start so
 * collision detection and overlay landing remain aligned in scrolling containers.
 */
export function applyScrollCompensation(
  rect: Rect,
  initialScroll: ScrollOffset,
  currentScroll: ScrollOffset
): Rect {
  return {
    top: rect.top - (currentScroll.top - initialScroll.top),
    left: rect.left - (currentScroll.left - initialScroll.left),
    width: rect.width,
    height: rect.height
  }
}

export function transformToCss(transform: Transform): string {
  const base = `translate3d(${transform.x}px, ${transform.y}px, 0)`
  if (transform.scaleX === 1 && transform.scaleY === 1) {
    return base
  }
  return `${base} scale(${transform.scaleX}, ${transform.scaleY})`
}

export const slotStart = (slot: Slot, axis: Axis): number =>
  axis === "horizontal" ? slot.left : slot.top

export const slotSize = (slot: Slot, axis: Axis): number =>
  axis === "horizontal" ? slot.width : slot.height

/** The flex/grid gap along `axis`, derived from the first two measured items. */
export function gapOf(slots: ReadonlyArray<Slot>, axis: Axis = "vertical"): number {
  if (axis === "both") {
    return 0
  }
  const first = slots[0]
  const second = slots[1]
  if (first === undefined || second === undefined) {
    return 0
  }
  return slotStart(second, axis) - (slotStart(first, axis) + slotSize(first, axis))
}

/**
 * How many pixels each item translates along `axis` so the gap sits on `over`.
 * The list is repacked with the measured item sizes and measured gap.
 */
export function linearShifts(
  slots: ReadonlyArray<Slot>,
  from: number,
  over: number,
  axis: Axis = "vertical"
): ReadonlyArray<number> {
  const order = slots.map((_, index) => index)
  const moved = order.splice(from, 1)[0]
  if (moved === undefined) {
    return slots.map(() => 0)
  }
  order.splice(over, 0, moved)
  const gap = gapOf(slots, axis)
  const next = new Array<number>(slots.length)
  const first = slots[0]
  let cursor = first !== undefined ? slotStart(first, axis) : 0
  for (const index of order) {
    next[index] = cursor
    const slot = slots[index]
    cursor += (slot !== undefined ? slotSize(slot, axis) : 0) + gap
  }
  return slots.map((slot, index) => (next[index] ?? slotStart(slot, axis)) - slotStart(slot, axis))
}
