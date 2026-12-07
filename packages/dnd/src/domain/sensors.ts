import { Match } from "effect"
import { distanceBetween, rectCenter } from "./geometry.ts"
import type { Axis, Point, Rect } from "./schema.ts"

export type AxisConstraint = number | { readonly x?: number; readonly y?: number }

export interface DistanceConstraint {
  readonly distance: AxisConstraint
  readonly tolerance?: AxisConstraint
}

export interface DelayConstraint {
  readonly delay: number
  readonly tolerance: AxisConstraint
}

export type ActivationConstraint = DistanceConstraint | DelayConstraint

export type ActivationStatus = "pending" | "activated" | "aborted"

export type SensorType = "pointer" | "mouse" | "touch" | "keyboard" | string

export interface SensorStartInput {
  readonly pointerType: string
  readonly button?: number
}

export interface KeyboardCoordinateArgs {
  readonly key: string
  readonly activeIndex: number
  readonly overIndex: number
  readonly rects: ReadonlyArray<Rect>
  readonly axis: Axis
  readonly count?: number | undefined
  readonly containerId?: string
  readonly containerIds?: ReadonlyArray<string>
}

export interface KeyboardCoordinateTarget {
  readonly overIndex: number
  readonly containerId?: string
}

export type KeyboardCoordinateGetter = (
  args: KeyboardCoordinateArgs
) => KeyboardCoordinateTarget | undefined

export interface SensorDescriptor {
  readonly type: SensorType
  readonly activationConstraint?: ActivationConstraint
  readonly coordinateGetter?: KeyboardCoordinateGetter
  readonly matches: (input: SensorStartInput) => boolean
}

export interface PointerSensorOptions {
  readonly activationConstraint?: ActivationConstraint
}

export interface TouchSensorOptions {
  readonly activationConstraint?: ActivationConstraint
}

export interface KeyboardSensorOptions {
  readonly coordinateGetter?: KeyboardCoordinateGetter
}

const exceedsConstraint = (delta: Point, constraint: AxisConstraint): boolean => {
  if (typeof constraint === "number") {
    return Math.hypot(delta.x, delta.y) > constraint
  }
  if (constraint.x !== undefined && Math.abs(delta.x) > constraint.x) {
    return true
  }
  if (constraint.y !== undefined && Math.abs(delta.y) > constraint.y) {
    return true
  }
  return false
}

const meetsDistance = (delta: Point, constraint: AxisConstraint): boolean => {
  if (typeof constraint === "number") {
    return Math.hypot(delta.x, delta.y) >= constraint
  }
  if (constraint.x === undefined && constraint.y === undefined) {
    return true
  }
  if (constraint.x !== undefined && Math.abs(delta.x) >= constraint.x) {
    return true
  }
  if (constraint.y !== undefined && Math.abs(delta.y) >= constraint.y) {
    return true
  }
  return false
}

/** Evaluates distance, directional tolerance, and delay constraints for pointer/touch activation. */
export function evaluateActivation(
  constraint: ActivationConstraint,
  delta: Point,
  elapsedMs: number
): ActivationStatus {
  if ("delay" in constraint) {
    if (exceedsConstraint(delta, constraint.tolerance)) {
      return "aborted"
    }
    return elapsedMs >= constraint.delay ? "activated" : "pending"
  }
  if (constraint.tolerance !== undefined && exceedsConstraint(delta, constraint.tolerance)) {
    return "aborted"
  }
  return meetsDistance(delta, constraint.distance) ? "activated" : "pending"
}

export function PointerSensor(options: PointerSensorOptions = {}): SensorDescriptor {
  const descriptor: SensorDescriptor = {
    type: "pointer",
    matches: (input) =>
      input.pointerType !== "keyboard" && (input.button === undefined || input.button === 0)
  }
  if (options.activationConstraint !== undefined) {
    return { ...descriptor, activationConstraint: options.activationConstraint }
  }
  return descriptor
}

export function MouseSensor(options: PointerSensorOptions = {}): SensorDescriptor {
  const descriptor: SensorDescriptor = {
    type: "mouse",
    matches: (input) =>
      input.pointerType === "mouse" && (input.button === undefined || input.button === 0)
  }
  if (options.activationConstraint !== undefined) {
    return { ...descriptor, activationConstraint: options.activationConstraint }
  }
  return descriptor
}

export function TouchSensor(options: TouchSensorOptions = {}): SensorDescriptor {
  return {
    type: "touch",
    activationConstraint: options.activationConstraint ?? { delay: 250, tolerance: 5 },
    matches: (input) => input.pointerType === "touch"
  }
}

export function KeyboardSensor(options: KeyboardSensorOptions = {}): SensorDescriptor {
  return {
    type: "keyboard",
    coordinateGetter: options.coordinateGetter ?? sortableKeyboardCoordinates,
    matches: (input) => input.pointerType === "keyboard"
  }
}

export function matchSensor(
  sensors: ReadonlyArray<SensorDescriptor>,
  input: SensorStartInput
): SensorDescriptor | undefined {
  for (const sensor of sensors) {
    if (sensor.matches(input)) {
      return sensor
    }
  }
  return undefined
}

/** `1` for the forward key, `-1` for the backward key, `0` otherwise. */
const arrowDelta = (key: string, forward: string, backward: string): number =>
  Match.value(key).pipe(
    Match.when(forward, () => 1),
    Match.when(backward, () => -1),
    Match.orElse(() => 0)
  )

/** Standard 1D list keyboard navigation (`ArrowUp`/`ArrowDown` or `ArrowLeft`/`ArrowRight`, plus `Home`/`End`). */
export const sortableKeyboardCoordinates: KeyboardCoordinateGetter = ({
  key,
  overIndex,
  rects,
  axis,
  count
}) => {
  const maxIndex = Math.max(0, (count ?? rects.length) - 1)
  if (key === "Home") {
    return { overIndex: 0 }
  }
  if (key === "End") {
    return { overIndex: maxIndex }
  }
  let delta: number
  if (axis === "horizontal") {
    delta = arrowDelta(key, "ArrowRight", "ArrowLeft")
  } else if (axis === "vertical") {
    delta = arrowDelta(key, "ArrowDown", "ArrowUp")
  } else {
    delta =
      key === "ArrowRight" || key === "ArrowDown"
        ? 1
        : key === "ArrowLeft" || key === "ArrowUp"
          ? -1
          : 0
  }
  if (delta === 0) {
    return undefined
  }
  return { overIndex: Math.min(maxIndex, Math.max(0, overIndex + delta)) }
}

/** Spatial 2D grid keyboard navigation selecting the nearest item in the pressed arrow direction. */
export const gridKeyboardCoordinates: KeyboardCoordinateGetter = ({
  key,
  overIndex,
  rects,
  count
}) => {
  if (key === "Home") {
    return { overIndex: 0 }
  }
  if (key === "End") {
    return { overIndex: Math.max(0, (count ?? rects.length) - 1) }
  }
  const currentRect = rects[overIndex]
  if (currentRect === undefined) {
    return sortableKeyboardCoordinates({
      key,
      activeIndex: overIndex,
      overIndex,
      rects,
      axis: "both",
      count
    })
  }
  const current = rectCenter(currentRect)
  let bestIndex: number | undefined
  let bestScore = Number.POSITIVE_INFINITY

  for (let index = 0; index < rects.length; index++) {
    if (index === overIndex) {
      continue
    }
    const candidateRect = rects[index]
    if (candidateRect === undefined) {
      continue
    }
    const candidate = rectCenter(candidateRect)
    const dx = candidate.x - current.x
    const dy = candidate.y - current.y

    const inDirection =
      (key === "ArrowRight" && dx > 1) ||
      (key === "ArrowLeft" && dx < -1) ||
      (key === "ArrowDown" && dy > 1) ||
      (key === "ArrowUp" && dy < -1)
    if (!inDirection) {
      continue
    }

    const crossPenalty =
      key === "ArrowRight" || key === "ArrowLeft" ? Math.abs(dy) * 2 : Math.abs(dx) * 2
    const score = distanceBetween(current, candidate) + crossPenalty
    if (score < bestScore) {
      bestScore = score
      bestIndex = index
    }
  }

  return bestIndex === undefined ? undefined : { overIndex: bestIndex }
}

/** Multi-container keyboard navigation (`ArrowUp`/`ArrowDown` within container, `ArrowLeft`/`ArrowRight` across containers). */
export const multiContainerKeyboardCoordinates: KeyboardCoordinateGetter = ({
  key,
  overIndex,
  rects,
  containerId,
  containerIds
}) => {
  if (
    (key === "ArrowLeft" || key === "ArrowRight") &&
    containerId !== undefined &&
    containerIds !== undefined &&
    containerIds.length > 0
  ) {
    const currentContainerIndex = containerIds.indexOf(containerId)
    if (currentContainerIndex !== -1) {
      const nextIndex = currentContainerIndex + (key === "ArrowRight" ? 1 : -1)
      const targetContainerId = containerIds[nextIndex]
      if (targetContainerId !== undefined) {
        return { overIndex, containerId: targetContainerId }
      }
    }
    return undefined
  }
  return sortableKeyboardCoordinates({
    key,
    activeIndex: overIndex,
    overIndex,
    rects,
    axis: "vertical"
  })
}
