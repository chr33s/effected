import { Data, Number as Num } from "effect"
import { acceptsPayload, closestCenter } from "./collision.ts"
import type { ActiveDescriptor, CollisionDetection, DroppableContainer } from "./collision.ts"
import { translateRect } from "./geometry.ts"
import type { Modifier } from "./modifiers.ts"
import type { ActivationConstraint } from "./sensors.ts"
import {
  activateDelaySession,
  beginSettleSession,
  idleSession,
  movePointerSession,
  resetSession,
  startKeyboardSession,
  startPointerSession
} from "./session.ts"
import type { Container, DragSession, Point, Rect, SortableItem } from "./schema.ts"

export interface ItemLocation {
  readonly containerId: string
  readonly containerIndex: number
  readonly itemIndex: number
}

export interface MultiContainerDragState {
  readonly session: DragSession
  readonly activeId: string | null
  readonly sourceContainerId: string | null
  readonly sourceIndex: number
  readonly overContainerId: string | null
  readonly overIndex: number
  readonly containerRects: Readonly<Record<string, Rect>>
  readonly itemRects: Readonly<Record<string, Rect>>
  readonly pressedAt: number
}

export const idleContainersDrag: MultiContainerDragState = {
  session: idleSession,
  activeId: null,
  sourceContainerId: null,
  sourceIndex: 0,
  overContainerId: null,
  overIndex: 0,
  containerRects: {},
  itemRects: {},
  pressedAt: 0
}

export type MultiContainerEvent = Data.TaggedEnum<{
  Pressed: {
    readonly itemId: string
    readonly x: number
    readonly y: number
    readonly pointerType?: string | undefined
    readonly timeStamp?: number | undefined
  }
  Moved: {
    readonly x: number
    readonly y: number
    readonly timeStamp?: number | undefined
  }
  Released: Record<never, never>
  Cancelled: Record<never, never>
  Picked: { readonly itemId: string }
  MovedStep: { readonly deltaY: number; readonly deltaX: number }
  DelayElapsed: { readonly epoch: number }
  MeasuredContainer: {
    readonly epoch: number
    readonly containerId: string
    readonly rect: Rect | null
  }
  MeasuredItem: {
    readonly epoch: number
    readonly itemId: string
    readonly rect: Rect | null
  }
  Settled: Record<never, never>
}>

export const MultiContainerEvent = Data.taggedEnum<MultiContainerEvent>()

export type MultiContainerTransition = Data.TaggedEnum<{
  Pending: {
    readonly itemId: string
    readonly containerId: string
    readonly sensor: string
  }
  Aborted: {
    readonly itemId: string
    readonly containerId: string
    readonly reason: "tolerance" | "released" | "beforeDragStart"
  }
  Started: {
    readonly itemId: string
    readonly containerId: string
    readonly input: "pointer" | "keyboard"
  }
  MovedOver: {
    readonly itemId: string
    readonly overContainerId: string
    readonly overIndex: number
  }
  Ended: {
    readonly itemId: string
    readonly fromContainerId: string
    readonly toContainerId: string
    readonly fromIndex: number
    readonly toIndex: number
    readonly moved: boolean
    readonly pointer: boolean
  }
  Cancelled: { readonly itemId: string; readonly containerId: string }
}>

export const MultiContainerTransition = Data.taggedEnum<MultiContainerTransition>()

export interface MultiContainerOutcome {
  readonly containers: ReadonlyArray<Container>
  readonly drag: MultiContainerDragState
  readonly transitions: ReadonlyArray<MultiContainerTransition>
  readonly followUp?: "measure" | "settle"
}

export interface MultiContainerOptions {
  readonly activationDistance?: number | undefined
  readonly activationConstraint?: ActivationConstraint | undefined
  readonly modifiers?: ReadonlyArray<Modifier> | undefined
  readonly reduceMotion?: boolean | undefined
  readonly collisionDetection?: CollisionDetection | undefined
  readonly onBeforeDragStart?:
    | ((ctx: {
        readonly itemId: string
        readonly containerId: string
        readonly input: "pointer" | "keyboard"
      }) => boolean)
    | undefined
}

export function findItemLocation(
  containers: ReadonlyArray<Container>,
  itemId: string
): ItemLocation | undefined {
  for (let c = 0; c < containers.length; c++) {
    const container = containers[c]
    if (container === undefined) {
      continue
    }
    for (let i = 0; i < container.items.length; i++) {
      const item = container.items[i]
      if (item !== undefined && item.id === itemId) {
        return { containerId: container.id, containerIndex: c, itemIndex: i }
      }
    }
  }
  return undefined
}

export function canDropInContainer(item: SortableItem, container: Container): boolean {
  return acceptsPayload(container.disabled, container.accepts, item.data)
}

export function moveBetweenContainers(
  containers: ReadonlyArray<Container>,
  fromContainerId: string,
  fromIndex: number,
  toContainerId: string,
  toIndex: number
): ReadonlyArray<Container> {
  const sourceContainer = containers.find((c) => c.id === fromContainerId)
  const targetContainer = containers.find((c) => c.id === toContainerId)
  if (sourceContainer === undefined || targetContainer === undefined) {
    return containers
  }
  const item = sourceContainer.items[fromIndex]
  if (item === undefined || !canDropInContainer(item, targetContainer)) {
    return containers
  }

  if (fromContainerId === toContainerId) {
    const clampedTo = Num.clamp(toIndex, {
      minimum: 0,
      maximum: sourceContainer.items.length - 1
    })
    if (clampedTo === fromIndex) {
      return containers
    }
    const items = sourceContainer.items.slice()
    items.splice(fromIndex, 1)
    items.splice(clampedTo, 0, item)
    return containers.map((c) => (c.id === fromContainerId ? { ...c, items } : c))
  }

  const nextSourceItems = sourceContainer.items.slice()
  nextSourceItems.splice(fromIndex, 1)
  const nextTargetItems = targetContainer.items.slice()
  const clampedTarget = Num.clamp(toIndex, { minimum: 0, maximum: nextTargetItems.length })
  nextTargetItems.splice(clampedTarget, 0, item)

  return containers.map((c) => {
    if (c.id === fromContainerId) {
      return { ...c, items: nextSourceItems }
    }
    if (c.id === toContainerId) {
      return { ...c, items: nextTargetItems }
    }
    return c
  })
}

/** The drag at rest, keeping the counters that tell stale results apart. */
export const restContainers = (drag: MultiContainerDragState): MultiContainerDragState => ({
  ...idleContainersDrag,
  session: resetSession(drag.session)
})

interface ContainerTarget {
  readonly overContainerId: string
  readonly overIndex: number
}

function resolveContainerTarget(
  containers: ReadonlyArray<Container>,
  drag: MultiContainerDragState,
  activeItem: SortableItem,
  x: number,
  y: number,
  collisionDetection: CollisionDetection
): ContainerTarget {
  const activeRect = drag.activeId !== null ? drag.itemRects[drag.activeId] : undefined
  if (activeRect === undefined) {
    return {
      overContainerId: drag.overContainerId ?? drag.sourceContainerId ?? "",
      overIndex: drag.overIndex
    }
  }
  const collisionRect = translateRect(activeRect, { x, y })
  const pointerCoordinates = { x: drag.session.originX + x, y: drag.session.originY + y }

  const containerDroppables: Array<DroppableContainer> = []
  for (const container of containers) {
    const rect = drag.containerRects[container.id]
    if (rect !== undefined && canDropInContainer(activeItem, container)) {
      containerDroppables.push({
        id: container.id,
        rect,
        disabled: container.disabled,
        accepts: container.accepts,
        data: container.data
      })
    }
  }

  const activeDesc: ActiveDescriptor = {
    id: activeItem.id,
    rect: activeRect,
    data: activeItem.data
  }

  const containerHits = collisionDetection({
    active: activeDesc,
    collisionRect,
    droppableContainers: containerDroppables,
    pointerCoordinates,
    delta: { x, y }
  })

  const targetContainerId =
    containerHits[0]?.id ?? drag.overContainerId ?? drag.sourceContainerId ?? ""
  const targetContainer = containers.find((c) => c.id === targetContainerId)
  if (targetContainer === undefined) {
    return { overContainerId: targetContainerId, overIndex: 0 }
  }
  if (targetContainer.items.length === 0) {
    return { overContainerId: targetContainer.id, overIndex: 0 }
  }

  const itemDroppables: Array<DroppableContainer> = []
  for (const item of targetContainer.items) {
    const rect = drag.itemRects[item.id]
    if (rect !== undefined) {
      itemDroppables.push({ id: item.id, rect })
    }
  }
  if (itemDroppables.length === 0) {
    return { overContainerId: targetContainer.id, overIndex: targetContainer.items.length }
  }

  const itemHits = collisionDetection({
    active: activeDesc,
    collisionRect,
    droppableContainers: itemDroppables,
    pointerCoordinates,
    delta: { x, y }
  })
  const hitItemId = itemHits[0]?.id
  const hitIndex =
    hitItemId !== undefined ? targetContainer.items.findIndex((i) => i.id === hitItemId) : -1
  if (hitIndex === -1 || hitItemId === undefined) {
    return { overContainerId: targetContainer.id, overIndex: targetContainer.items.length }
  }
  const hitRect = drag.itemRects[hitItemId]
  if (targetContainer.id !== drag.sourceContainerId && hitRect !== undefined) {
    const activeCenterY = collisionRect.top + collisionRect.height / 2
    const hitCenterY = hitRect.top + hitRect.height / 2
    if (activeCenterY > hitCenterY) {
      return {
        overContainerId: targetContainer.id,
        overIndex: Math.min(targetContainer.items.length, hitIndex + 1)
      }
    }
  }
  return { overContainerId: targetContainer.id, overIndex: hitIndex }
}

function containerLanding(
  containers: ReadonlyArray<Container>,
  drag: MultiContainerDragState
): Point {
  const activeRect = drag.activeId !== null ? drag.itemRects[drag.activeId] : undefined
  if (activeRect === undefined) {
    return { x: 0, y: 0 }
  }
  const toCid = drag.overContainerId ?? drag.sourceContainerId
  const toContainer = containers.find((c) => c.id === toCid)
  if (toContainer === undefined) {
    return { x: 0, y: 0 }
  }
  const targetItem = toContainer.items[drag.overIndex]
  const targetRect = targetItem !== undefined ? drag.itemRects[targetItem.id] : undefined
  if (targetRect !== undefined) {
    return { x: targetRect.left - activeRect.left, y: targetRect.top - activeRect.top }
  }
  const lastItem = toContainer.items.at(-1)
  const lastRect = lastItem !== undefined ? drag.itemRects[lastItem.id] : undefined
  if (lastRect !== undefined) {
    return {
      x: lastRect.left - activeRect.left,
      y: lastRect.top + lastRect.height - activeRect.top
    }
  }
  const containerRect = drag.containerRects[toContainer.id]
  if (containerRect !== undefined) {
    return { x: containerRect.left - activeRect.left, y: containerRect.top - activeRect.top }
  }
  return { x: 0, y: 0 }
}

const noMultiTransitions: ReadonlyArray<MultiContainerTransition> = []

function reEvaluateMeasuredContainers(
  containers: ReadonlyArray<Container>,
  drag: MultiContainerDragState,
  collisionDetection: CollisionDetection
): MultiContainerOutcome {
  if (drag.session.phase !== "dragging" || drag.activeId === null) {
    return { containers, drag, transitions: noMultiTransitions }
  }
  if (!drag.session.pointer) {
    const place = containerLanding(containers, drag)
    return {
      containers,
      transitions: noMultiTransitions,
      drag: {
        ...drag,
        session: { ...drag.session, x: place.x, y: place.y }
      }
    }
  }
  const activeLoc = findItemLocation(containers, drag.activeId)
  const activeItem =
    activeLoc !== undefined
      ? containers[activeLoc.containerIndex]?.items[activeLoc.itemIndex]
      : undefined
  if (activeItem === undefined) {
    return { containers, drag, transitions: noMultiTransitions }
  }
  const target = resolveContainerTarget(
    containers,
    drag,
    activeItem,
    drag.session.x,
    drag.session.y,
    collisionDetection
  )
  const changed =
    target.overContainerId !== drag.overContainerId || target.overIndex !== drag.overIndex
  return {
    containers,
    transitions: changed
      ? [
          MultiContainerTransition.MovedOver({
            itemId: drag.activeId,
            overContainerId: target.overContainerId,
            overIndex: target.overIndex
          })
        ]
      : noMultiTransitions,
    drag: {
      ...drag,
      overContainerId: target.overContainerId,
      overIndex: target.overIndex
    }
  }
}

export function stepContainers(
  containers: ReadonlyArray<Container>,
  drag: MultiContainerDragState,
  event: MultiContainerEvent,
  options: MultiContainerOptions = {}
): MultiContainerOutcome {
  const reduceMotion = options.reduceMotion ?? false
  const collisionDetection = options.collisionDetection ?? closestCenter

  return MultiContainerEvent.$match(event, {
    Pressed: (event): MultiContainerOutcome => {
      if (drag.session.phase !== "idle") {
        return { containers, drag, transitions: noMultiTransitions }
      }
      const location = findItemLocation(containers, event.itemId)
      if (location === undefined) {
        return { containers, drag, transitions: noMultiTransitions }
      }
      const container = containers[location.containerIndex]
      const item = container?.items[location.itemIndex]
      if (container?.disabled === true || item?.disabled === true) {
        return { containers, drag, transitions: noMultiTransitions }
      }
      if (
        options.onBeforeDragStart !== undefined &&
        !options.onBeforeDragStart({
          itemId: event.itemId,
          containerId: location.containerId,
          input: "pointer"
        })
      ) {
        return {
          containers,
          drag,
          transitions: [
            MultiContainerTransition.Aborted({
              itemId: event.itemId,
              containerId: location.containerId,
              reason: "beforeDragStart"
            })
          ]
        }
      }
      const sensor = event.pointerType ?? "pointer"
      return {
        containers,
        followUp: "measure",
        transitions: [
          MultiContainerTransition.Pending({
            itemId: event.itemId,
            containerId: location.containerId,
            sensor
          })
        ],
        drag: {
          ...idleContainersDrag,
          session: startPointerSession(drag.session, event.x, event.y, sensor),
          activeId: event.itemId,
          sourceContainerId: location.containerId,
          sourceIndex: location.itemIndex,
          overContainerId: location.containerId,
          overIndex: location.itemIndex,
          pressedAt: event.timeStamp ?? 0
        }
      }
    },
    Moved: (event): MultiContainerOutcome => {
      const elapsedMs =
        event.timeStamp !== undefined && drag.pressedAt > 0
          ? Math.max(0, event.timeStamp - drag.pressedAt)
          : 0
      const moveResult = movePointerSession(drag.session, event.x, event.y, {
        activationDistance: options.activationDistance,
        activationConstraint: options.activationConstraint,
        modifiers: options.modifiers,
        activeRect: drag.activeId !== null ? (drag.itemRects[drag.activeId] ?? null) : null,
        activeId: drag.activeId,
        overId: drag.overContainerId,
        elapsedMs
      })
      if (moveResult.status === "ignored" || moveResult.status === "pending") {
        return { containers, drag, transitions: noMultiTransitions }
      }
      if (moveResult.status === "aborted") {
        const transitions: ReadonlyArray<MultiContainerTransition> =
          drag.activeId !== null && drag.sourceContainerId !== null
            ? [
                MultiContainerTransition.Aborted({
                  itemId: drag.activeId,
                  containerId: drag.sourceContainerId,
                  reason: "tolerance"
                })
              ]
            : noMultiTransitions
        return { containers, drag: restContainers(drag), transitions }
      }

      const activeLoc =
        drag.activeId !== null ? findItemLocation(containers, drag.activeId) : undefined
      const activeItem =
        activeLoc !== undefined
          ? containers[activeLoc.containerIndex]?.items[activeLoc.itemIndex]
          : undefined
      const target =
        activeItem !== undefined
          ? resolveContainerTarget(
              containers,
              drag,
              activeItem,
              moveResult.session.x,
              moveResult.session.y,
              collisionDetection
            )
          : {
              overContainerId: drag.overContainerId ?? drag.sourceContainerId ?? "",
              overIndex: drag.overIndex
            }
      const transitions: Array<MultiContainerTransition> = []
      if (
        moveResult.status === "started" &&
        drag.activeId !== null &&
        drag.sourceContainerId !== null
      ) {
        transitions.push(
          MultiContainerTransition.Started({
            itemId: drag.activeId,
            containerId: drag.sourceContainerId,
            input: "pointer"
          })
        )
      }
      if (
        drag.activeId !== null &&
        (target.overContainerId !== drag.overContainerId || target.overIndex !== drag.overIndex)
      ) {
        transitions.push(
          MultiContainerTransition.MovedOver({
            itemId: drag.activeId,
            overContainerId: target.overContainerId,
            overIndex: target.overIndex
          })
        )
      }
      return {
        containers,
        transitions,
        drag: {
          ...drag,
          session: moveResult.session,
          overContainerId: target.overContainerId,
          overIndex: target.overIndex
        }
      }
    },
    DelayElapsed: (event): MultiContainerOutcome => {
      const activated = activateDelaySession(drag.session, event.epoch)
      if (activated === undefined || drag.activeId === null || drag.sourceContainerId === null) {
        return { containers, drag, transitions: noMultiTransitions }
      }
      return {
        containers,
        transitions: [
          MultiContainerTransition.Started({
            itemId: drag.activeId,
            containerId: drag.sourceContainerId,
            input: "pointer"
          })
        ],
        drag: { ...drag, session: activated }
      }
    },
    Picked: (event): MultiContainerOutcome => {
      if (drag.session.phase === "idle") {
        const location = findItemLocation(containers, event.itemId)
        if (location === undefined) {
          return { containers, drag, transitions: noMultiTransitions }
        }
        const container = containers[location.containerIndex]
        const item = container?.items[location.itemIndex]
        if (container?.disabled === true || item?.disabled === true) {
          return { containers, drag, transitions: noMultiTransitions }
        }
        if (
          options.onBeforeDragStart !== undefined &&
          !options.onBeforeDragStart({
            itemId: event.itemId,
            containerId: location.containerId,
            input: "keyboard"
          })
        ) {
          return {
            containers,
            drag,
            transitions: [
              MultiContainerTransition.Aborted({
                itemId: event.itemId,
                containerId: location.containerId,
                reason: "beforeDragStart"
              })
            ]
          }
        }
        return {
          containers,
          followUp: "measure",
          transitions: [
            MultiContainerTransition.Started({
              itemId: event.itemId,
              containerId: location.containerId,
              input: "keyboard"
            })
          ],
          drag: {
            ...idleContainersDrag,
            session: startKeyboardSession(drag.session),
            activeId: event.itemId,
            sourceContainerId: location.containerId,
            sourceIndex: location.itemIndex,
            overContainerId: location.containerId,
            overIndex: location.itemIndex
          }
        }
      }
      if (
        drag.session.phase === "dragging" &&
        !drag.session.pointer &&
        event.itemId === drag.activeId
      ) {
        return commitMultiDrop(containers, drag, reduceMotion)
      }
      return { containers, drag, transitions: noMultiTransitions }
    },
    MovedStep: (event): MultiContainerOutcome => {
      if (drag.session.phase !== "dragging" || drag.session.pointer || drag.activeId === null) {
        return { containers, drag, transitions: noMultiTransitions }
      }
      const activeLoc = findItemLocation(containers, drag.activeId)
      const activeItem =
        activeLoc !== undefined
          ? containers[activeLoc.containerIndex]?.items[activeLoc.itemIndex]
          : undefined
      if (activeItem === undefined) {
        return { containers, drag, transitions: noMultiTransitions }
      }

      const currentCid = drag.overContainerId ?? drag.sourceContainerId ?? ""
      let nextCid = currentCid
      let nextIndex = drag.overIndex

      if (event.deltaX !== 0) {
        const eligible = containers.filter((c) => canDropInContainer(activeItem, c))
        const idx = eligible.findIndex((c) => c.id === currentCid)
        if (idx !== -1) {
          const target = eligible[idx + (event.deltaX > 0 ? 1 : -1)]
          if (target !== undefined) {
            nextCid = target.id
            const maxIdx =
              target.id === drag.sourceContainerId
                ? Math.max(0, target.items.length - 1)
                : target.items.length
            nextIndex = Num.clamp(nextIndex, { minimum: 0, maximum: maxIdx })
          }
        }
      } else if (event.deltaY !== 0) {
        const currentContainer = containers.find((c) => c.id === currentCid)
        if (currentContainer !== undefined) {
          const maxIdx =
            currentContainer.id === drag.sourceContainerId
              ? Math.max(0, currentContainer.items.length - 1)
              : currentContainer.items.length
          nextIndex = Num.clamp(nextIndex + event.deltaY, { minimum: 0, maximum: maxIdx })
        }
      }

      if (nextCid === currentCid && nextIndex === drag.overIndex) {
        return { containers, drag, transitions: noMultiTransitions }
      }

      const nextDrag: MultiContainerDragState = {
        ...drag,
        overContainerId: nextCid,
        overIndex: nextIndex
      }
      const place = containerLanding(containers, nextDrag)

      return {
        containers,
        transitions: [
          MultiContainerTransition.MovedOver({
            itemId: drag.activeId,
            overContainerId: nextCid,
            overIndex: nextIndex
          })
        ],
        drag: {
          ...nextDrag,
          session: { ...drag.session, x: place.x, y: place.y }
        }
      }
    },
    Released: (event): MultiContainerOutcome => {
      if (!drag.session.pointer) {
        return { containers, drag, transitions: noMultiTransitions }
      }
      if (drag.session.phase === "pressed") {
        const transitions: ReadonlyArray<MultiContainerTransition> =
          drag.activeId !== null && drag.sourceContainerId !== null
            ? [
                MultiContainerTransition.Aborted({
                  itemId: drag.activeId,
                  containerId: drag.sourceContainerId,
                  reason: "released"
                })
              ]
            : noMultiTransitions
        return { containers, drag: restContainers(drag), transitions }
      }
      if (drag.session.phase !== "dragging") {
        return { containers, drag, transitions: noMultiTransitions }
      }
      return commitMultiDrop(containers, drag, reduceMotion)
    },
    Cancelled: (event): MultiContainerOutcome => {
      if (drag.session.phase === "idle" || drag.session.phase === "restoring") {
        return { containers, drag, transitions: noMultiTransitions }
      }
      if (drag.session.phase === "pressed") {
        return { containers, drag: restContainers(drag), transitions: noMultiTransitions }
      }
      const transitions: ReadonlyArray<MultiContainerTransition> =
        drag.activeId !== null && drag.sourceContainerId !== null
          ? [
              MultiContainerTransition.Cancelled({
                itemId: drag.activeId,
                containerId: drag.sourceContainerId
              })
            ]
          : noMultiTransitions
      if (reduceMotion) {
        return { containers, drag: restContainers(drag), transitions }
      }
      return {
        containers,
        followUp: "settle",
        transitions,
        drag: {
          ...drag,
          session: beginSettleSession(drag.session, "restoring"),
          overContainerId: drag.sourceContainerId,
          overIndex: drag.sourceIndex
        }
      }
    },
    MeasuredContainer: (event): MultiContainerOutcome => {
      if (event.epoch !== drag.session.epoch || event.rect === null) {
        return { containers, drag, transitions: noMultiTransitions }
      }
      return reEvaluateMeasuredContainers(
        containers,
        {
          ...drag,
          containerRects: {
            ...drag.containerRects,
            [event.containerId]: event.rect
          }
        },
        collisionDetection
      )
    },
    MeasuredItem: (event): MultiContainerOutcome => {
      if (event.epoch !== drag.session.epoch || event.rect === null) {
        return { containers, drag, transitions: noMultiTransitions }
      }
      return reEvaluateMeasuredContainers(
        containers,
        {
          ...drag,
          itemRects: {
            ...drag.itemRects,
            [event.itemId]: event.rect
          }
        },
        collisionDetection
      )
    },
    Settled: (event): MultiContainerOutcome => {
      if (drag.session.phase === "dropping") {
        return finalizeMultiDrop(containers, drag)
      }
      if (drag.session.phase === "restoring") {
        return { containers, drag: restContainers(drag), transitions: noMultiTransitions }
      }
      return { containers, drag, transitions: noMultiTransitions }
    }
  })
}

function commitMultiDrop(
  containers: ReadonlyArray<Container>,
  drag: MultiContainerDragState,
  reduceMotion: boolean
): MultiContainerOutcome {
  const place = containerLanding(containers, drag)
  if (reduceMotion) {
    return finalizeMultiDrop(containers, drag)
  }
  return {
    containers,
    followUp: "settle",
    transitions: noMultiTransitions,
    drag: {
      ...drag,
      session: beginSettleSession(drag.session, "dropping", place)
    }
  }
}

function finalizeMultiDrop(
  containers: ReadonlyArray<Container>,
  drag: MultiContainerDragState
): MultiContainerOutcome {
  const fromCid = drag.sourceContainerId ?? ""
  const toCid = drag.overContainerId ?? fromCid
  const nextContainers = moveBetweenContainers(
    containers,
    fromCid,
    drag.sourceIndex,
    toCid,
    drag.overIndex
  )
  const moved = nextContainers !== containers
  const transitions: ReadonlyArray<MultiContainerTransition> =
    drag.activeId !== null
      ? [
          MultiContainerTransition.Ended({
            itemId: drag.activeId,
            fromContainerId: fromCid,
            toContainerId: toCid,
            fromIndex: drag.sourceIndex,
            toIndex: drag.overIndex,
            moved,
            pointer: drag.session.pointer
          })
        ]
      : noMultiTransitions
  return {
    containers: nextContainers,
    drag: restContainers(drag),
    transitions
  }
}
