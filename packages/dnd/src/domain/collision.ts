import { Order } from "effect"
import {
  containsPoint,
  distanceBetween,
  intersectionRatio,
  rectCenter,
  rectCorners
} from "./geometry.ts"
import type { DataMap, Point, Rect } from "./schema.ts"

export interface DroppableContainer {
  readonly id: string
  readonly rect: Rect
  readonly disabled?: boolean | undefined
  readonly accepts?: ReadonlyArray<string> | undefined
  readonly data?: DataMap | undefined
}

export interface ActiveDescriptor {
  readonly id: string
  readonly rect: Rect
  readonly data?: DataMap | undefined
}

export interface Collision {
  readonly id: string
  readonly value: number
  readonly container: DroppableContainer
}

export interface CollisionArgs {
  readonly active: ActiveDescriptor
  readonly collisionRect: Rect
  readonly droppableContainers: ReadonlyArray<DroppableContainer>
  readonly pointerCoordinates: Point | null
  readonly delta?: Point
}

export type CollisionDetection = (args: CollisionArgs) => ReadonlyArray<Collision>

/** Checks whether a target with `disabled` and `accepts` accepts an active item carrying `data`. */
export function acceptsPayload(
  disabled: boolean | undefined,
  accepts: ReadonlyArray<string> | undefined,
  data: DataMap | undefined
): boolean {
  if (disabled === true) {
    return false
  }
  if (accepts === undefined) {
    return true
  }
  const activeType = typeof data?.type === "string" ? data.type : undefined
  return activeType !== undefined && accepts.includes(activeType)
}

/** Filters out disabled containers and enforces `accepts` matching against `active.data?.type`. */
export function filterAccepting(
  active: ActiveDescriptor,
  containers: ReadonlyArray<DroppableContainer>
): ReadonlyArray<DroppableContainer> {
  return containers.filter((container) =>
    acceptsPayload(container.disabled, container.accepts, active.data)
  )
}

const sortAscending: Order.Order<Collision> = Order.mapInput(
  Order.Number,
  (c: Collision) => c.value
)
const sortDescending: Order.Order<Collision> = Order.flip(sortAscending)

/** Matches containers by shortest Euclidean distance between centers. */
export const closestCenter: CollisionDetection = ({
  active,
  collisionRect,
  droppableContainers
}) => {
  const center = rectCenter(collisionRect)
  const collisions: Array<Collision> = []
  for (const container of filterAccepting(active, droppableContainers)) {
    collisions.push({
      id: container.id,
      value: distanceBetween(center, rectCenter(container.rect)),
      container
    })
  }
  return collisions.sort(sortAscending)
}

/** Matches containers by average distance across the four bounding-box corners. */
export const closestCorners: CollisionDetection = ({
  active,
  collisionRect,
  droppableContainers
}) => {
  const activeCorners = rectCorners(collisionRect)
  const collisions: Array<Collision> = []
  for (const container of filterAccepting(active, droppableContainers)) {
    const targetCorners = rectCorners(container.rect)
    let total = 0
    for (let i = 0; i < 4; i++) {
      const a = activeCorners[i]
      const b = targetCorners[i]
      if (a !== undefined && b !== undefined) {
        total += distanceBetween(a, b)
      }
    }
    collisions.push({
      id: container.id,
      value: total / 4,
      container
    })
  }
  return collisions.sort(sortAscending)
}

/** Matches containers whose bounding box overlaps `collisionRect`, ranked by intersection ratio. */
export const rectIntersection: CollisionDetection = ({
  active,
  collisionRect,
  droppableContainers
}) => {
  const collisions: Array<Collision> = []
  for (const container of filterAccepting(active, droppableContainers)) {
    const ratio = intersectionRatio(collisionRect, container.rect)
    if (ratio > 0) {
      collisions.push({
        id: container.id,
        value: ratio,
        container
      })
    }
  }
  return collisions.sort(sortDescending)
}

/** Matches containers enclosing `pointerCoordinates`, ranked by shortest distance to center. */
export const pointerWithin: CollisionDetection = ({
  active,
  droppableContainers,
  pointerCoordinates
}) => {
  if (pointerCoordinates === null) {
    return []
  }
  const collisions: Array<Collision> = []
  for (const container of filterAccepting(active, droppableContainers)) {
    if (containsPoint(container.rect, pointerCoordinates)) {
      collisions.push({
        id: container.id,
        value: distanceBetween(pointerCoordinates, rectCenter(container.rect)),
        container
      })
    }
  }
  return collisions.sort(sortAscending)
}

/**
 * Biases collision scoring toward targets aligned with the current movement vector `delta`,
 * falling back to `closestCenter` when `delta` is zero or omitted.
 */
export const directionBiased: CollisionDetection = (args) => {
  const { active, collisionRect, droppableContainers, delta } = args
  if (delta === undefined || (delta.x === 0 && delta.y === 0)) {
    return closestCenter(args)
  }
  const activeCenter = rectCenter(active.rect)
  const currentCenter = rectCenter(collisionRect)
  const magnitude = Math.hypot(delta.x, delta.y)
  const dirX = delta.x / magnitude
  const dirY = delta.y / magnitude

  const collisions: Array<Collision> = []
  for (const container of filterAccepting(active, droppableContainers)) {
    const targetCenter = rectCenter(container.rect)
    const toTargetX = targetCenter.x - activeCenter.x
    const toTargetY = targetCenter.y - activeCenter.y
    const targetDist = Math.hypot(toTargetX, toTargetY)
    const alignment =
      targetDist === 0 ? 1 : (toTargetX / targetDist) * dirX + (toTargetY / targetDist) * dirY
    const dist = distanceBetween(currentCenter, targetCenter)
    const penalty = alignment >= 0 ? 1 - alignment * 0.35 : 1 + Math.abs(alignment)
    collisions.push({
      id: container.id,
      value: dist * penalty,
      container
    })
  }
  return collisions.sort(sortAscending)
}

/** Returns the first non-empty result of `detectors`, in order. */
export function composeCollisions(
  ...detectors: ReadonlyArray<CollisionDetection>
): CollisionDetection {
  return (args) => {
    for (const detector of detectors) {
      const result = detector(args)
      if (result.length > 0) {
        return result
      }
    }
    return []
  }
}
