import { linearShifts, zeroTransform } from "./geometry.ts"
import type { Rect, Transform } from "./schema.ts"

export interface SortingStrategyArgs {
  readonly rects: ReadonlyArray<Rect>
  readonly activeIndex: number
  readonly overIndex: number
  readonly index: number
  readonly activeNodeRect: Rect | null
}

export type SortingStrategy = (args: SortingStrategyArgs) => Transform | null

export interface AnimateLayoutChangesArgs {
  readonly index: number
  readonly wasDragging: boolean
  readonly isDragging: boolean
  readonly isSorting: boolean
}

export type AnimateLayoutChanges = (args: AnimateLayoutChangesArgs) => boolean

export interface DropAnimationConfig {
  readonly duration?: number
  readonly easing?: string
  readonly keyframes?: string
  readonly disabled?: boolean
}

export const defaultDropAnimation: Required<Pick<DropAnimationConfig, "duration" | "easing">> & {
  readonly disabled: boolean
} = {
  duration: 250,
  easing: "cubic-bezier(0.25, 1, 0.5, 1)",
  disabled: false
}

export const defaultAnimateLayoutChanges: AnimateLayoutChanges = ({ isSorting, wasDragging }) =>
  isSorting || wasDragging

const linearStrategy = (
  rects: ReadonlyArray<Rect>,
  activeIndex: number,
  overIndex: number,
  index: number,
  axis: "vertical" | "horizontal"
): Transform | null => {
  if (
    rects[index] === undefined ||
    rects[activeIndex] === undefined ||
    rects[overIndex] === undefined
  ) {
    return null
  }
  const offset = linearShifts(rects, activeIndex, overIndex, axis)[index] ?? 0
  return axis === "vertical" ? { ...zeroTransform, y: offset } : { ...zeroTransform, x: offset }
}

/** Sorting strategy for variable-height vertical lists. */
export const verticalListSortingStrategy: SortingStrategy = ({
  rects,
  activeIndex,
  overIndex,
  index
}) => linearStrategy(rects, activeIndex, overIndex, index, "vertical")

/** Sorting strategy for variable-width horizontal lists. */
export const horizontalListSortingStrategy: SortingStrategy = ({
  rects,
  activeIndex,
  overIndex,
  index
}) => linearStrategy(rects, activeIndex, overIndex, index, "horizontal")

/** 2D grid reflow strategy: translates each item to the rect of its new index in the reordered sequence. */
export const rectSortingStrategy: SortingStrategy = ({ rects, activeIndex, overIndex, index }) => {
  const oldRect = rects[index]
  if (oldRect === undefined || activeIndex < 0 || overIndex < 0) {
    return null
  }
  let targetIndex = index
  if (index === activeIndex) {
    targetIndex = overIndex
  } else if (activeIndex < overIndex && index > activeIndex && index <= overIndex) {
    targetIndex = index - 1
  } else if (activeIndex > overIndex && index < activeIndex && index >= overIndex) {
    targetIndex = index + 1
  }
  const newRect = rects[targetIndex]
  if (newRect === undefined) {
    return null
  }
  return {
    x: newRect.left - oldRect.left,
    y: newRect.top - oldRect.top,
    scaleX: oldRect.width > 0 ? newRect.width / oldRect.width : 1,
    scaleY: oldRect.height > 0 ? newRect.height / oldRect.height : 1
  }
}

/** 2D swap strategy: exchanges only `activeIndex` and `overIndex` positions directly. */
export const rectSwappingStrategy: SortingStrategy = ({ rects, activeIndex, overIndex, index }) => {
  const oldRect = rects[index]
  if (oldRect === undefined) {
    return null
  }
  let targetIndex = index
  if (index === activeIndex) {
    targetIndex = overIndex
  } else if (index === overIndex) {
    targetIndex = activeIndex
  }
  const newRect = rects[targetIndex]
  if (newRect === undefined) {
    return null
  }
  return {
    x: newRect.left - oldRect.left,
    y: newRect.top - oldRect.top,
    scaleX: oldRect.width > 0 ? newRect.width / oldRect.width : 1,
    scaleY: oldRect.height > 0 ? newRect.height / oldRect.height : 1
  }
}
