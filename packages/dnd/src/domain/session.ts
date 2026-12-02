import { applyModifiers } from "./modifiers.ts"
import type { Modifier } from "./modifiers.ts"
import { evaluateActivation } from "./sensors.ts"
import type { ActivationConstraint } from "./sensors.ts"
import type { DragSession, Point, Rect } from "./schema.ts"

export const idleSession: DragSession = {
  phase: "idle",
  pointer: false,
  originX: 0,
  originY: 0,
  x: 0,
  y: 0,
  epoch: 0,
  generation: 0,
  sensor: "pointer"
}

export interface MoveSessionOptions {
  readonly activationDistance?: number | undefined
  readonly activationConstraint?: ActivationConstraint | undefined
  readonly modifiers?: ReadonlyArray<Modifier> | undefined
  readonly activeRect?: Rect | null | undefined
  readonly containerRect?: Rect | null | undefined
  readonly windowRect?: Rect | null | undefined
  readonly scrollableRect?: Rect | null | undefined
  readonly activeId?: string | null | undefined
  readonly overId?: string | null | undefined
  readonly elapsedMs?: number | undefined
}

export interface MoveSessionResult {
  readonly status: "ignored" | "pending" | "aborted" | "started" | "moved"
  readonly session: DragSession
}

export function startPointerSession(
  prev: DragSession,
  x: number,
  y: number,
  sensor = "pointer"
): DragSession {
  return {
    phase: "pressed",
    pointer: true,
    originX: x,
    originY: y,
    x: 0,
    y: 0,
    epoch: prev.epoch + 1,
    generation: prev.generation,
    sensor
  }
}

export function startKeyboardSession(prev: DragSession): DragSession {
  return {
    phase: "dragging",
    pointer: false,
    originX: 0,
    originY: 0,
    x: 0,
    y: 0,
    epoch: prev.epoch + 1,
    generation: prev.generation,
    sensor: "keyboard"
  }
}

export function resetSession(prev: DragSession): DragSession {
  return {
    ...idleSession,
    epoch: prev.epoch,
    generation: prev.generation
  }
}

export function beginSettleSession(
  prev: DragSession,
  phase: "dropping" | "restoring",
  place: Point = { x: 0, y: 0 }
): DragSession {
  return {
    ...prev,
    phase,
    x: place.x,
    y: place.y,
    generation: prev.generation + 1
  }
}

export function activateDelaySession(session: DragSession, epoch: number): DragSession | undefined {
  if (session.phase !== "pressed" || epoch !== session.epoch) {
    return undefined
  }
  return { ...session, phase: "dragging" }
}

/**
 * Advances a pointer drag session by `(pointerX, pointerY)`, evaluating activation
 * constraints while `"pressed"` and applying transform modifiers once active.
 */
export function movePointerSession(
  session: DragSession,
  pointerX: number,
  pointerY: number,
  options: MoveSessionOptions = {}
): MoveSessionResult {
  if (!session.pointer || (session.phase !== "pressed" && session.phase !== "dragging")) {
    return { status: "ignored", session }
  }

  const rawX = pointerX - session.originX
  const rawY = pointerY - session.originY

  if (session.phase === "pressed") {
    const constraint = options.activationConstraint ?? {
      distance: options.activationDistance ?? 4
    }
    const status = evaluateActivation(constraint, { x: rawX, y: rawY }, options.elapsedMs ?? 0)
    if (status === "aborted") {
      return { status: "aborted", session: resetSession(session) }
    }
    if (status === "pending") {
      return { status: "pending", session }
    }
  }

  const transformed =
    options.modifiers !== undefined && options.modifiers.length > 0
      ? applyModifiers(options.modifiers, {
          transform: { x: rawX, y: rawY, scaleX: 1, scaleY: 1 },
          activeRect: options.activeRect ?? null,
          containerRect: options.containerRect ?? null,
          windowRect: options.windowRect ?? null,
          scrollableRect: options.scrollableRect ?? null,
          pointerCoordinates: { x: pointerX, y: pointerY },
          activeId: options.activeId ?? null,
          overId: options.overId ?? null
        })
      : { x: rawX, y: rawY, scaleX: 1, scaleY: 1 }

  const nextSession: DragSession = {
    ...session,
    phase: "dragging",
    x: transformed.x,
    y: transformed.y
  }

  return {
    status: session.phase === "pressed" ? "started" : "moved",
    session: nextSession
  }
}
