import { Data, Match } from "effect"
import { closestCenter } from "./collision.ts"
import type { CollisionDetection, DroppableContainer } from "./collision.ts"
import {
  applyScrollCompensation,
  gapOf,
  linearShifts,
  slotSize,
  slotStart,
  translateRect,
  zeroTransform
} from "./geometry.ts"
import type { Modifier } from "./modifiers.ts"
import type { ActivationConstraint } from "./sensors.ts"
import {
  activateDelaySession,
  beginSettleSession,
  movePointerSession,
  resetSession,
  startKeyboardSession,
  startPointerSession
} from "./session.ts"
import {
  horizontalListSortingStrategy,
  rectSortingStrategy,
  verticalListSortingStrategy
} from "./strategies.ts"
import type { SortingStrategy } from "./strategies.ts"
import type {
  Axis,
  DragSession,
  DragState,
  FeedbackMode,
  MeasuringStrategy,
  Phase,
  Point,
  Rect,
  Slot,
  Transform
} from "./schema.ts"

/** Default item stride, in px, used only before rows have been measured. */
export const DEFAULT_STRIDE = 60

/** Default pointer travel, in px, before a press becomes a drag. */
export const DEFAULT_ACTIVATION = 4

export interface DragOptions {
  readonly axis?: Axis | undefined
  readonly activationDistance?: number | undefined
  readonly activationConstraint?: ActivationConstraint | undefined
  readonly fallbackStride?: number | undefined
  readonly lockAxis?: boolean | undefined
  readonly reduceMotion?: boolean | undefined
  readonly disabled?: boolean | undefined
  readonly collisionDetection?: CollisionDetection | undefined
  readonly modifiers?: ReadonlyArray<Modifier> | undefined
  readonly strategy?: SortingStrategy | undefined
  readonly measuringStrategy?: MeasuringStrategy | undefined
  readonly feedback?: FeedbackMode | undefined
  readonly onBeforeDragStart?:
    | ((ctx: { readonly index: number; readonly input: "pointer" | "keyboard" }) => boolean)
    | undefined
  readonly selectedIndices?: ReadonlyArray<number> | undefined
  readonly containerRect?: Rect | null | undefined
  readonly windowRect?: Rect | null | undefined
  readonly scrollableRect?: Rect | null | undefined
}

export const idleDrag: DragState = {
  phase: "idle",
  pointer: false,
  from: 0,
  over: 0,
  originX: 0,
  originY: 0,
  x: 0,
  y: 0,
  epoch: 0,
  generation: 0,
  slots: [],
  scrollOriginX: 0,
  scrollOriginY: 0,
  scrollX: 0,
  scrollY: 0,
  sensor: "pointer",
  pressedAt: 0,
  selectedIds: []
}

export type DragEvent<T = unknown> = Data.TaggedEnum<{
  Pressed: {
    readonly index: number
    readonly x: number
    readonly y: number
    readonly pointerType?: string | undefined
    readonly timeStamp?: number | undefined
    readonly selectedIds?: ReadonlyArray<string> | undefined
    readonly scrollX?: number | undefined
    readonly scrollY?: number | undefined
  }
  Moved: {
    readonly x: number
    readonly y: number
    readonly timeStamp?: number | undefined
  }
  Released: Record<never, never>
  Cancelled: Record<never, never>
  Picked: {
    readonly index: number
    readonly selectedIds?: ReadonlyArray<string> | undefined
  }
  Nudged: { readonly delta: number }
  Jumped: { readonly over: number }
  DelayElapsed: { readonly epoch: number }
  Scrolled: { readonly scrollLeft: number; readonly scrollTop: number }
  SyncedItems: { readonly items: ReadonlyArray<T> }
  Measured: {
    readonly epoch: number
    readonly index: number
    readonly rect: Slot | null
  }
  Settled: Record<never, never>
}>

interface DragEventDefinition extends Data.TaggedEnum.WithGenerics<1> {
  readonly taggedEnum: DragEvent<this["A"]>
}

/** Constructors for {@link DragEvent} variants, e.g. `DragEvent.Nudged({ delta: 1 })`. */
export const DragEvent = Data.taggedEnum<DragEventDefinition>()

export type DragTransition = Data.TaggedEnum<{
  Pending: { readonly index: number; readonly sensor: string }
  Aborted: {
    readonly index: number
    readonly reason: "tolerance" | "released" | "beforeDragStart"
  }
  Started: { readonly index: number; readonly input: "pointer" | "keyboard" }
  Moved: { readonly from: number; readonly over: number }
  Dropped: {
    readonly from: number
    readonly to: number
    readonly moved: boolean
    readonly pointer: boolean
  }
  Cancelled: { readonly index: number }
}>

/** Constructors for {@link DragTransition} variants, e.g. `DragTransition.Moved({ from, over })`. */
export const DragTransition = Data.taggedEnum<DragTransition>()

export interface Outcome<T> {
  readonly items: ReadonlyArray<T>
  readonly drag: DragState
  readonly transitions: ReadonlyArray<DragTransition>
  readonly followUp?: "measure" | "settle"
}

export type { Point }
export { gapOf }

const noTransitions: ReadonlyArray<DragTransition> = []

function didOrderChange<T>(before: ReadonlyArray<T>, after: ReadonlyArray<T>): boolean {
  if (before === after) {
    return false
  }
  if (before.length !== after.length) {
    return true
  }
  for (let i = 0; i < before.length; i++) {
    if (before[i] !== after[i]) {
      return true
    }
  }
  return false
}

/** Whether a phase represents an active drag, drop, or restore animation. */
export function isActivePhase(phase: Phase): boolean {
  return phase === "dragging" || phase === "dropping" || phase === "restoring"
}

/**
 * How many slots an item moves while `from` is held over `over`.
 * The held item's placeholder travels to the gap; the items between slide the other way.
 */
export function slotShift(index: number, from: number, over: number): number {
  if (index === from) {
    return over - from
  }
  if (from < over && index > from && index <= over) {
    return -1
  }
  if (from > over && index < from && index >= over) {
    return 1
  }
  return 0
}

/** Returns a new array with the item at `from` moved to `over`. Returns `items` unchanged when a no-op. */
export function reorder<T>(items: ReadonlyArray<T>, from: number, over: number): ReadonlyArray<T> {
  if (from === over || from < 0 || over < 0 || from >= items.length || over >= items.length) {
    return items
  }
  const next = items.slice()
  const moved = next[from]
  if (moved === undefined) {
    return items
  }
  next.splice(from, 1)
  next.splice(over, 0, moved)
  return next
}

/**
 * Reorders multiple selected indices together as a block placed at `overIndex`,
 * preserving their relative order.
 */
export function reorderMultiple<T>(
  items: ReadonlyArray<T>,
  selectedIndices: ReadonlyArray<number>,
  fromIndex: number,
  overIndex: number
): ReadonlyArray<T> {
  const unique = Array.from(
    new Set(selectedIndices.filter((idx) => idx >= 0 && idx < items.length))
  ).sort((a, b) => a - b)

  if (unique.length <= 1) {
    return reorder(items, unique[0] ?? fromIndex, overIndex)
  }

  const clampedOver = Math.min(items.length - 1, Math.max(0, overIndex))
  const selectedSet = new Set(unique)
  const selected: Array<T> = []
  const remaining: Array<T> = []

  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (item === undefined) {
      continue
    }
    if (selectedSet.has(i)) {
      selected.push(item)
    } else {
      remaining.push(item)
    }
  }

  let insertAt = 0
  const movingForward = clampedOver > fromIndex
  for (let i = 0; i < items.length; i++) {
    if (selectedSet.has(i)) {
      continue
    }
    if (movingForward ? i <= clampedOver : i < clampedOver) {
      insertAt += 1
    }
  }

  const next = remaining.slice()
  next.splice(insertAt, 0, ...selected)
  return next
}

/** Computes the target slot index from a pixel delta using a fixed stride fallback. */
export function overFromDelta(
  from: number,
  delta: number,
  count: number,
  stride: number = DEFAULT_STRIDE
): number {
  if (count <= 0) {
    return 0
  }
  if (stride <= 0) {
    return Math.min(count - 1, Math.max(0, from))
  }
  const over = from + Math.round(delta / stride)
  if (over < 0) {
    return 0
  }
  if (over > count - 1) {
    return count - 1
  }
  return over
}

/** Returns the measured slots once every item has reported a box, otherwise `undefined`. */
export function filled(slots: ReadonlyArray<Slot | null>): ReadonlyArray<Slot> | undefined {
  if (slots.length === 0) {
    return undefined
  }
  const result: Array<Slot> = []
  for (const slot of slots) {
    if (slot === null) {
      return undefined
    }
    result.push(slot)
  }
  return result
}

/**
 * The slot whose midpoint the dragged item's center has crossed along `axis`.
 * For `axis === "both"`, delegates to `closestCenter` in 2D space.
 */
export function overAt(
  slots: ReadonlyArray<Slot>,
  from: number,
  delta: number | Point,
  axis: Axis = "vertical"
): number {
  const source = slots[from]
  if (source === undefined) {
    return from
  }

  if (axis === "both" || typeof delta !== "number") {
    const dx = typeof delta === "number" ? 0 : delta.x
    const dy = typeof delta === "number" ? delta : delta.y
    const hits = closestCenter({
      active: { id: String(from), rect: source },
      collisionRect: translateRect(source, { x: dx, y: dy }),
      droppableContainers: slots.map((rect, index) => ({ id: String(index), rect })),
      pointerCoordinates: null
    })
    const best = hits[0]
    return best !== undefined ? Number(best.id) : from
  }

  const center = slotStart(source, axis) + slotSize(source, axis) / 2 + delta
  let over = from
  if (delta >= 0) {
    for (let index = from + 1; index < slots.length; index++) {
      const slot = slots[index]
      if (slot !== undefined && center > slotStart(slot, axis) + slotSize(slot, axis) / 2) {
        over = index
      }
    }
  } else {
    for (let index = from - 1; index >= 0; index--) {
      const slot = slots[index]
      if (slot !== undefined && center < slotStart(slot, axis) + slotSize(slot, axis) / 2) {
        over = index
      }
    }
  }
  return over
}

/** How far each item translates along `axis`, in px, so the gap sits on `over`. */
export function shifts(
  slots: ReadonlyArray<Slot>,
  from: number,
  over: number,
  axis: Axis = "vertical"
): ReadonlyArray<number> {
  return linearShifts(slots, from, over, axis)
}

/** Computes full 2D `Transform` shifts for every item using a `SortingStrategy` or axis default. */
export function strategyShifts(
  slots: ReadonlyArray<Slot>,
  from: number,
  over: number,
  axis: Axis = "vertical",
  strategy?: SortingStrategy,
  selectedIndices?: ReadonlyArray<number>
): ReadonlyArray<Transform> {
  if (selectedIndices !== undefined && selectedIndices.length > 1) {
    const indices = slots.map((_, i) => i)
    const order = reorderMultiple(indices, selectedIndices, from, over)
    const result: Array<Transform> = slots.map(() => zeroTransform)
    if (axis === "both") {
      for (let destPos = 0; destPos < order.length; destPos++) {
        const origIdx = order[destPos]
        const destSlot = slots[destPos]
        const origSlot = origIdx !== undefined ? slots[origIdx] : undefined
        if (origIdx !== undefined && destSlot !== undefined && origSlot !== undefined) {
          result[origIdx] = {
            x: destSlot.left - origSlot.left,
            y: destSlot.top - origSlot.top,
            scaleX: 1,
            scaleY: 1
          }
        }
      }
      return result
    }
    const firstSlot = slots[0]
    if (firstSlot === undefined) {
      return result
    }
    const gap = gapOf(slots, axis)
    let cursor = slotStart(firstSlot, axis)
    for (const origIdx of order) {
      const origSlot = slots[origIdx]
      if (origSlot === undefined) {
        continue
      }
      const delta = cursor - slotStart(origSlot, axis)
      cursor += slotSize(origSlot, axis) + gap
      result[origIdx] = {
        x: axis === "horizontal" ? delta : 0,
        y: axis === "vertical" ? delta : 0,
        scaleX: 1,
        scaleY: 1
      }
    }
    return result
  }

  const resolvedStrategy =
    strategy ??
    Match.value(axis).pipe(
      Match.when("horizontal", () => horizontalListSortingStrategy),
      Match.when("both", () => rectSortingStrategy),
      Match.when("vertical", () => verticalListSortingStrategy),
      Match.exhaustive
    )
  const activeNodeRect = slots[from] ?? null
  return slots.map(
    (_, index) =>
      resolvedStrategy({
        rects: slots,
        activeIndex: from,
        overIndex: over,
        index,
        activeNodeRect
      }) ?? zeroTransform
  )
}

/**
 * Computes the translation offset where the overlay eases to for `(from, over)`.
 * Uses measured boxes and `strategy` when available, otherwise falls back to one stride per slot.
 */
export function landing(
  slots: ReadonlyArray<Slot | null>,
  from: number,
  over: number,
  options?: Pick<DragOptions, "axis" | "fallbackStride" | "strategy" | "selectedIndices">
): Point {
  const axis = options?.axis ?? "vertical"
  const stride = options?.fallbackStride ?? DEFAULT_STRIDE
  const boxes = filled(slots)
  if (boxes === undefined) {
    let destIndex = over
    if (options?.selectedIndices !== undefined && options.selectedIndices.length > 1) {
      const order = reorderMultiple(
        slots.map((_, i) => i),
        options.selectedIndices,
        from,
        over
      )
      const found = order.indexOf(from)
      if (found !== -1) {
        destIndex = found
      }
    }
    const offset = (destIndex - from) * stride
    return axis === "horizontal" ? { x: offset, y: 0 } : { x: 0, y: offset }
  }
  const transform = strategyShifts(
    boxes,
    from,
    over,
    axis,
    options?.strategy,
    options?.selectedIndices
  )[from]
  return transform !== undefined ? { x: transform.x, y: transform.y } : { x: 0, y: 0 }
}

const sessionOf = (drag: DragState): DragSession => ({
  phase: drag.phase,
  pointer: drag.pointer,
  originX: drag.originX,
  originY: drag.originY,
  x: drag.x,
  y: drag.y,
  epoch: drag.epoch,
  generation: drag.generation,
  sensor: drag.sensor
})

const withSession = (drag: DragState, session: DragSession): DragState => ({
  ...drag,
  ...session
})

const rest = (drag: DragState): DragState => ({
  ...idleDrag,
  ...resetSession(sessionOf(drag))
})

const hold = <T>(
  items: ReadonlyArray<T>,
  drag: DragState,
  transitions: ReadonlyArray<DragTransition> = noTransitions
): Outcome<T> => ({ items, drag, transitions })

function detectOver(
  drag: DragState,
  boxes: ReadonlyArray<Slot> | undefined,
  itemCount: number,
  x: number,
  y: number,
  axis: Axis,
  fallbackStride: number,
  collisionDetection?: CollisionDetection
): number {
  const scrollDx = drag.scrollX - drag.scrollOriginX
  const scrollDy = drag.scrollY - drag.scrollOriginY
  const effectiveX = x + scrollDx
  const effectiveY = y + scrollDy

  if (boxes === undefined) {
    const primary = axis === "horizontal" ? effectiveX : effectiveY
    return overFromDelta(drag.from, primary, itemCount, fallbackStride)
  }

  const initialScroll = { left: drag.scrollOriginX, top: drag.scrollOriginY }
  const currentScroll = { left: drag.scrollX, top: drag.scrollY }
  const adjustedBoxes =
    scrollDx === 0 && scrollDy === 0
      ? boxes
      : boxes.map((box) => applyScrollCompensation(box, initialScroll, currentScroll))

  if (collisionDetection !== undefined) {
    const activeRect = boxes[drag.from]
    if (activeRect !== undefined) {
      const droppables: Array<DroppableContainer> = adjustedBoxes.map((rect, index) => ({
        id: String(index),
        rect
      }))
      const collisions = collisionDetection({
        active: { id: String(drag.from), rect: activeRect },
        collisionRect: translateRect(activeRect, { x, y }),
        droppableContainers: droppables,
        pointerCoordinates: { x: drag.originX + x, y: drag.originY + y },
        delta: { x: effectiveX, y: effectiveY }
      })
      const first = collisions[0]
      if (first !== undefined) {
        const parsed = Number(first.id)
        if (Number.isInteger(parsed) && parsed >= 0 && parsed < itemCount) {
          return parsed
        }
      }
    }
  }

  if (axis === "both") {
    return overAt(boxes, drag.from, { x: effectiveX, y: effectiveY }, "both")
  }
  return overAt(boxes, drag.from, axis === "horizontal" ? effectiveX : effectiveY, axis)
}

function commitReorder<T>(
  items: ReadonlyArray<T>,
  drag: DragState,
  options?: DragOptions
): ReadonlyArray<T> {
  if (options?.selectedIndices !== undefined && options.selectedIndices.length > 1) {
    return reorderMultiple(items, options.selectedIndices, drag.from, drag.over)
  }
  return reorder(items, drag.from, drag.over)
}

function beginDrop<T>(
  items: ReadonlyArray<T>,
  drag: DragState,
  axis: Axis,
  fallbackStride: number,
  reduceMotion: boolean,
  options?: DragOptions
): Outcome<T> {
  const place = landing(drag.slots, drag.from, drag.over, {
    axis,
    fallbackStride,
    strategy: options?.strategy,
    selectedIndices: options?.selectedIndices
  })
  const nextItems = commitReorder(items, drag, options)
  const moved = didOrderChange(items, nextItems)
  const home = !moved && drag.over === drag.from && drag.x === place.x && drag.y === place.y
  if (reduceMotion || home) {
    return {
      items: nextItems,
      drag: rest(drag),
      transitions: [
        DragTransition.Dropped({
          from: drag.from,
          to: drag.over,
          moved,
          pointer: drag.pointer
        })
      ]
    }
  }
  return {
    items,
    followUp: "settle",
    transitions: noTransitions,
    drag: withSession(drag, beginSettleSession(sessionOf(drag), "dropping", place))
  }
}

/**
 * Pure drag state machine transition.
 * Returns the exact same `items` and `drag` references when an event is a no-op.
 */
export function step<T>(
  items: ReadonlyArray<T>,
  drag: DragState,
  event: DragEvent<T>,
  options?: DragOptions
): Outcome<T> {
  const axis = options?.axis ?? "vertical"
  const activationDistance = options?.activationDistance ?? DEFAULT_ACTIVATION
  const fallbackStride = options?.fallbackStride ?? DEFAULT_STRIDE
  const lockAxis = options?.lockAxis ?? false
  const reduceMotion = options?.reduceMotion ?? false
  const disabled = options?.disabled ?? false

  const moveKeyboardOver = (rawOver: number): Outcome<T> => {
    if (drag.phase !== "dragging" || drag.pointer) {
      return hold(items, drag)
    }
    const maxIndex = Math.max(0, items.length - 1)
    const over = Math.min(maxIndex, Math.max(0, rawOver))
    if (over === drag.over) {
      return hold(items, drag)
    }
    return {
      items,
      transitions: [DragTransition.Moved({ from: drag.from, over })],
      drag: {
        ...drag,
        over,
        ...landing(drag.slots, drag.from, over, {
          axis,
          fallbackStride,
          strategy: options?.strategy,
          selectedIndices: options?.selectedIndices
        })
      }
    }
  }

  return Match.typeTags<DragEvent<T>, Outcome<T>>()({
    Pressed: (event) => {
      if (disabled || drag.phase !== "idle" || event.index < 0 || event.index >= items.length) {
        return hold(items, drag)
      }
      if (
        options?.onBeforeDragStart !== undefined &&
        !options.onBeforeDragStart({ index: event.index, input: "pointer" })
      ) {
        return hold(items, drag, [
          DragTransition.Aborted({ index: event.index, reason: "beforeDragStart" })
        ])
      }
      const sensor = event.pointerType ?? "pointer"
      const nextSession = startPointerSession(sessionOf(drag), event.x, event.y, sensor)
      return {
        items,
        followUp: "measure",
        transitions: [DragTransition.Pending({ index: event.index, sensor })],
        drag: {
          ...nextSession,
          from: event.index,
          over: event.index,
          slots: items.map(() => null),
          scrollOriginX: event.scrollX ?? 0,
          scrollOriginY: event.scrollY ?? 0,
          scrollX: event.scrollX ?? 0,
          scrollY: event.scrollY ?? 0,
          pressedAt: event.timeStamp ?? 0,
          selectedIds: event.selectedIds ? [...event.selectedIds] : []
        }
      }
    },
    Moved: (event) => {
      const elapsedMs =
        event.timeStamp !== undefined && drag.pressedAt > 0
          ? Math.max(0, event.timeStamp - drag.pressedAt)
          : 0
      const moveResult = movePointerSession(sessionOf(drag), event.x, event.y, {
        activationDistance,
        activationConstraint: options?.activationConstraint,
        modifiers: options?.modifiers,
        activeRect: drag.slots[drag.from] ?? null,
        containerRect: options?.containerRect,
        windowRect: options?.windowRect,
        scrollableRect: options?.scrollableRect,
        activeId: String(drag.from),
        overId: String(drag.over),
        elapsedMs
      })
      if (moveResult.status === "ignored" || moveResult.status === "pending") {
        return hold(items, drag)
      }
      if (moveResult.status === "aborted") {
        return hold(items, rest(drag), [
          DragTransition.Aborted({ index: drag.from, reason: "tolerance" })
        ])
      }
      const x = lockAxis && axis === "vertical" ? 0 : moveResult.session.x
      const y = lockAxis && axis === "horizontal" ? 0 : moveResult.session.y
      const boxes = filled(drag.slots)
      const over = detectOver(
        drag,
        boxes,
        items.length,
        x,
        y,
        axis,
        fallbackStride,
        options?.collisionDetection
      )
      const transitions: Array<DragTransition> = []
      if (moveResult.status === "started") {
        transitions.push(DragTransition.Started({ index: drag.from, input: "pointer" }))
        if (over !== drag.from) {
          transitions.push(DragTransition.Moved({ from: drag.from, over }))
        }
      } else if (over !== drag.over) {
        transitions.push(DragTransition.Moved({ from: drag.from, over }))
      }
      const nextDrag = withSession({ ...drag, over }, { ...moveResult.session, x, y })
      if (
        options?.measuringStrategy === "whileDragging" &&
        (moveResult.status === "started" || over !== drag.over)
      ) {
        return { items, transitions, followUp: "measure", drag: nextDrag }
      }
      return { items, transitions, drag: nextDrag }
    },
    DelayElapsed: (event) => {
      const activated = activateDelaySession(sessionOf(drag), event.epoch)
      if (activated === undefined) {
        return hold(items, drag)
      }
      return {
        items,
        transitions: [DragTransition.Started({ index: drag.from, input: "pointer" })],
        drag: withSession(drag, activated)
      }
    },
    Released: () => {
      if (!drag.pointer) {
        return hold(items, drag)
      }
      if (drag.phase === "pressed") {
        return hold(items, rest(drag), [
          DragTransition.Aborted({ index: drag.from, reason: "released" })
        ])
      }
      if (drag.phase !== "dragging") {
        return hold(items, drag)
      }
      return beginDrop(items, drag, axis, fallbackStride, reduceMotion, options)
    },
    Cancelled: () => {
      if (drag.phase === "idle" || drag.phase === "restoring") {
        return hold(items, drag)
      }
      if (drag.phase === "pressed") {
        return hold(items, rest(drag))
      }
      const cancelled: ReadonlyArray<DragTransition> = [
        DragTransition.Cancelled({ index: drag.from })
      ]
      if (reduceMotion || (drag.x === 0 && drag.y === 0 && drag.over === drag.from)) {
        return hold(items, rest(drag), cancelled)
      }
      return {
        items,
        followUp: "settle",
        transitions: cancelled,
        drag: withSession(
          { ...drag, over: drag.from },
          beginSettleSession(sessionOf(drag), "restoring")
        )
      }
    },
    Picked: (event) => {
      if (drag.phase === "idle") {
        if (disabled || event.index < 0 || event.index >= items.length) {
          return hold(items, drag)
        }
        if (
          options?.onBeforeDragStart !== undefined &&
          !options.onBeforeDragStart({ index: event.index, input: "keyboard" })
        ) {
          return hold(items, drag, [
            DragTransition.Aborted({ index: event.index, reason: "beforeDragStart" })
          ])
        }
        return {
          items,
          followUp: "measure",
          transitions: [DragTransition.Started({ index: event.index, input: "keyboard" })],
          drag: {
            ...startKeyboardSession(sessionOf(drag)),
            from: event.index,
            over: event.index,
            slots: items.map(() => null),
            scrollOriginX: 0,
            scrollOriginY: 0,
            scrollX: 0,
            scrollY: 0,
            pressedAt: 0,
            selectedIds: event.selectedIds ? [...event.selectedIds] : []
          }
        }
      }
      if (drag.phase === "dragging" && !drag.pointer && event.index === drag.from) {
        return beginDrop(items, drag, axis, fallbackStride, reduceMotion, options)
      }
      return hold(items, drag)
    },
    Nudged: (event) => moveKeyboardOver(drag.over + event.delta),
    Jumped: (event) => moveKeyboardOver(event.over),
    Scrolled: (event) => {
      if (drag.phase !== "pressed" && drag.phase !== "dragging") {
        return hold(items, drag)
      }
      const nextDrag: DragState = {
        ...drag,
        scrollX: event.scrollLeft,
        scrollY: event.scrollTop
      }
      if (drag.phase !== "dragging" || !drag.pointer) {
        return hold(items, nextDrag)
      }
      const over = detectOver(
        nextDrag,
        filled(drag.slots),
        items.length,
        drag.x,
        drag.y,
        axis,
        fallbackStride,
        options?.collisionDetection
      )
      const transitions: ReadonlyArray<DragTransition> =
        over !== drag.over ? [DragTransition.Moved({ from: drag.from, over })] : noTransitions
      if (options?.measuringStrategy === "whileDragging") {
        return { items, drag: { ...nextDrag, over }, transitions, followUp: "measure" }
      }
      return { items, drag: { ...nextDrag, over }, transitions }
    },
    SyncedItems: (event) => {
      if (drag.phase !== "idle") {
        return { items: event.items, drag: rest(drag), transitions: noTransitions }
      }
      return hold(event.items, drag)
    },
    Measured: (event) => {
      if (
        event.epoch !== drag.epoch ||
        event.rect === null ||
        (drag.phase !== "pressed" && drag.phase !== "dragging") ||
        event.index < 0 ||
        event.index >= drag.slots.length
      ) {
        return hold(items, drag)
      }
      const slots = drag.slots.slice()
      const existingBoxes = filled(drag.slots)
      let measuredRect = event.rect
      if (drag.phase === "dragging" && existingBoxes !== undefined) {
        const isMovingRow =
          event.index === drag.from || (options?.selectedIndices?.includes(event.index) ?? false)
        const appliedShift =
          options?.feedback === "move" && isMovingRow
            ? { x: drag.x, y: drag.y }
            : (strategyShifts(
                existingBoxes,
                drag.from,
                drag.over,
                axis,
                options?.strategy,
                options?.selectedIndices
              )[event.index] ?? zeroTransform)
        measuredRect = {
          top: event.rect.top - appliedShift.y,
          left: event.rect.left - appliedShift.x,
          width: event.rect.width,
          height: event.rect.height
        }
      }
      slots[event.index] = measuredRect
      const boxes = filled(slots)
      if (boxes === undefined) {
        return { items, drag: { ...drag, slots }, transitions: noTransitions }
      }
      const over = drag.pointer
        ? detectOver(
            drag,
            boxes,
            items.length,
            drag.x,
            drag.y,
            axis,
            fallbackStride,
            options?.collisionDetection
          )
        : drag.over
      const place = drag.pointer
        ? { x: drag.x, y: drag.y }
        : landing(slots, drag.from, over, {
            axis,
            fallbackStride,
            strategy: options?.strategy,
            selectedIndices: options?.selectedIndices
          })
      const transitions: ReadonlyArray<DragTransition> =
        drag.pointer && drag.phase === "dragging" && over !== drag.over
          ? [DragTransition.Moved({ from: drag.from, over })]
          : noTransitions
      return { items, drag: { ...drag, slots, over, ...place }, transitions }
    },
    Settled: () => {
      if (drag.phase === "dropping") {
        const nextItems = commitReorder(items, drag, options)
        return {
          items: nextItems,
          drag: rest(drag),
          transitions: [
            DragTransition.Dropped({
              from: drag.from,
              to: drag.over,
              moved: didOrderChange(items, nextItems),
              pointer: drag.pointer
            })
          ]
        }
      }
      if (drag.phase === "restoring") {
        return hold(items, rest(drag))
      }
      return hold(items, drag)
    }
  })(event)
}

export { closestCenter }
