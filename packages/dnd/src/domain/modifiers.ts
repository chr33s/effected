import type { Point, Rect, Transform } from "./schema.ts"

export interface ModifierArgs {
  readonly transform: Transform
  readonly activeRect: Rect | null
  readonly containerRect: Rect | null
  readonly windowRect: Rect | null
  readonly scrollableRect: Rect | null
  readonly pointerCoordinates: Point | null
  readonly activeId: string | null
  readonly overId: string | null
}

export type Modifier = (args: ModifierArgs) => Transform

function clampToBoundingRect(transform: Transform, activeRect: Rect, bounds: Rect): Transform {
  const minX = bounds.left - activeRect.left
  const maxX = bounds.left + bounds.width - (activeRect.left + activeRect.width)
  const minY = bounds.top - activeRect.top
  const maxY = bounds.top + bounds.height - (activeRect.top + activeRect.height)

  const x = maxX < minX ? minX : Math.min(maxX, Math.max(minX, transform.x))
  const y = maxY < minY ? minY : Math.min(maxY, Math.max(minY, transform.y))

  return { ...transform, x, y }
}

/** Locks translation to the vertical axis (`x = 0`). */
export const restrictToVerticalAxis: Modifier = ({ transform }) => ({
  ...transform,
  x: 0
})

/** Locks translation to the horizontal axis (`y = 0`). */
export const restrictToHorizontalAxis: Modifier = ({ transform }) => ({
  ...transform,
  y: 0
})

/** Clamps the active element's bounding box inside `containerRect`. */
export const restrictToParentElement: Modifier = ({ transform, activeRect, containerRect }) => {
  if (activeRect === null || containerRect === null) {
    return transform
  }
  return clampToBoundingRect(transform, activeRect, containerRect)
}

/** Clamps the active element's bounding box inside `windowRect`. */
export const restrictToWindowEdges: Modifier = ({ transform, activeRect, windowRect }) => {
  if (activeRect === null || windowRect === null) {
    return transform
  }
  return clampToBoundingRect(transform, activeRect, windowRect)
}

/** Clamps the active element's bounding box inside `scrollableRect`. */
export const restrictToFirstScrollableAncestor: Modifier = ({
  transform,
  activeRect,
  scrollableRect
}) => {
  if (activeRect === null || scrollableRect === null) {
    return transform
  }
  return clampToBoundingRect(transform, activeRect, scrollableRect)
}

/** Centers the dragged element around `pointerCoordinates`. */
export const snapCenterToCursor: Modifier = ({ transform, activeRect, pointerCoordinates }) => {
  if (activeRect === null || pointerCoordinates === null) {
    return transform
  }
  return {
    ...transform,
    x: pointerCoordinates.x - (activeRect.left + activeRect.width / 2),
    y: pointerCoordinates.y - (activeRect.top + activeRect.height / 2)
  }
}

/** Snaps translation increments to a uniform or per-axis grid size in px. */
export function createSnapModifier(
  gridSize: number | { readonly x: number; readonly y: number }
): Modifier {
  const stepX = typeof gridSize === "number" ? gridSize : gridSize.x
  const stepY = typeof gridSize === "number" ? gridSize : gridSize.y
  return ({ transform }) => ({
    ...transform,
    x: stepX > 0 ? Math.round(transform.x / stepX) * stepX : transform.x,
    y: stepY > 0 ? Math.round(transform.y / stepY) * stepY : transform.y
  })
}

/** Composes an array of modifiers sequentially from left to right. */
export function applyModifiers(modifiers: ReadonlyArray<Modifier>, args: ModifierArgs): Transform {
  let current = args.transform
  for (const modifier of modifiers) {
    current = modifier({ ...args, transform: current })
  }
  return current
}
