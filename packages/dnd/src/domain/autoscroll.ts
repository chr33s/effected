import { Number as Num } from "effect"
import type { Axis, Point, Rect } from "./schema.ts"

export interface AutoScrollOptions {
  readonly enabled?: boolean
  readonly threshold?: { readonly x: number; readonly y: number }
  readonly acceleration?: number
  readonly maxSpeed?: number
  readonly axis?: Axis
}

export interface ScrollContainerState {
  readonly rect: Rect
  readonly scrollLeft: number
  readonly scrollTop: number
  readonly scrollWidth: number
  readonly scrollHeight: number
}

export interface VirtualizeOptions {
  readonly itemHeight: number
  readonly viewportHeight: number
  readonly overscan?: number | undefined
}

export interface VirtualWindow {
  readonly startIndex: number
  readonly endIndex: number
  readonly offsetTop: number
  readonly totalHeight: number
}

const edgeSpeed = (
  coord: number,
  start: number,
  extent: number,
  thresholdRatio: number,
  maxSpeed: number,
  acceleration: number
): number => {
  const thresholdPx = extent * thresholdRatio
  if (thresholdPx <= 0) {
    return 0
  }
  const distStart = coord - start
  const distEnd = start + extent - coord
  if (distStart >= 0 && distStart < thresholdPx) {
    const ratio = (thresholdPx - distStart) / thresholdPx
    return -Math.pow(ratio, acceleration) * maxSpeed
  }
  if (distEnd >= 0 && distEnd < thresholdPx) {
    const ratio = (thresholdPx - distEnd) / thresholdPx
    return Math.pow(ratio, acceleration) * maxSpeed
  }
  return 0
}

/**
 * Computes `{ x, y }` scroll deltas (in px) for a frame of `deltaMs` when `pointer`
 * approaches the edges of `container`. Respects scroll bounds and axis limits.
 */
export function computeAutoScroll(
  pointer: Point,
  container: ScrollContainerState,
  deltaMs: number,
  options: AutoScrollOptions = {}
): Point {
  if (options.enabled === false) {
    return { x: 0, y: 0 }
  }
  const thresholdX = options.threshold?.x ?? 0.2
  const thresholdY = options.threshold?.y ?? 0.2
  const acceleration = options.acceleration ?? 1.5
  const maxSpeed = options.maxSpeed ?? 12
  const axis = options.axis ?? "both"
  const frameScale = Math.min(Math.max(deltaMs, 0), 100) / 16.667

  const maxScrollLeft = Math.max(0, container.scrollWidth - container.rect.width)
  const maxScrollTop = Math.max(0, container.scrollHeight - container.rect.height)

  let dx = 0
  if (axis !== "vertical" && maxScrollLeft > 0) {
    const rawX =
      edgeSpeed(
        pointer.x,
        container.rect.left,
        container.rect.width,
        thresholdX,
        maxSpeed,
        acceleration
      ) * frameScale
    const nextLeft = Num.clamp(container.scrollLeft + rawX, {
      minimum: 0,
      maximum: maxScrollLeft
    })
    dx = nextLeft - container.scrollLeft
  }

  let dy = 0
  if (axis !== "horizontal" && maxScrollTop > 0) {
    const rawY =
      edgeSpeed(
        pointer.y,
        container.rect.top,
        container.rect.height,
        thresholdY,
        maxSpeed,
        acceleration
      ) * frameScale
    const nextTop = Num.clamp(container.scrollTop + rawY, { minimum: 0, maximum: maxScrollTop })
    dy = nextTop - container.scrollTop
  }

  return { x: dx, y: dy }
}

/** Computes the visible slice `[startIndex, endIndex)` and top spacer for virtualized lists. */
export function computeVirtualWindow(
  scrollTop: number,
  totalCount: number,
  options: VirtualizeOptions
): VirtualWindow {
  const { itemHeight, viewportHeight, overscan = 3 } = options
  if (totalCount <= 0 || itemHeight <= 0) {
    return { startIndex: 0, endIndex: 0, offsetTop: 0, totalHeight: 0 }
  }
  const safeViewport = Math.max(0, viewportHeight)
  const safeOverscan = Math.max(0, Math.floor(overscan))
  const totalHeight = totalCount * itemHeight
  const clampedScroll = Num.clamp(scrollTop, {
    minimum: 0,
    maximum: Math.max(0, totalHeight - safeViewport)
  })
  const rawStart = Math.floor(clampedScroll / itemHeight)
  const rawEnd = Math.ceil((clampedScroll + safeViewport) / itemHeight)
  const startIndex = Math.max(0, rawStart - safeOverscan)
  const endIndex = Math.min(totalCount, Math.max(rawStart, rawEnd) + safeOverscan)
  return {
    startIndex,
    endIndex,
    offsetTop: startIndex * itemHeight,
    totalHeight
  }
}

/** Synthesizes the viewport bounding box of a virtualized item at `index`. */
export function virtualSlotAt(
  index: number,
  itemHeight: number,
  origin: { readonly top: number; readonly left: number; readonly width: number },
  scrollTop: number
): Rect {
  return {
    top: origin.top + index * itemHeight - scrollTop,
    left: origin.left,
    width: origin.width,
    height: itemHeight
  }
}
