/**
 * Headless draggables and droppable zones. The consumer owns both lists and
 * decides what a `Dropped` means.
 *
 * @since 0.1.0
 */
import { Command, Renderer, UiSchema } from "effect/ui"
import type { Component, UiStruct, View } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { DirectionProvider, ListNavigation } from "effect/ui/kit"
import { Schema } from "effect"
import { acceptsPayload, closestCenter } from "../domain/collision.ts"
import type {
  ActiveDescriptor,
  CollisionDetection,
  DroppableContainer
} from "../domain/collision.ts"
import { isActivePhase } from "../domain/drag.ts"
import { translateRect } from "../domain/geometry.ts"
import type { Modifier } from "../domain/modifiers.ts"
import {
  DndItemSchema,
  DragSessionSchema,
  DroppableZoneSchema,
  FeedbackModeSchema,
  RectSchema
} from "../domain/schema.ts"
import type { DraggableItem, DroppableZone, FeedbackMode, Phase } from "../domain/schema.ts"
import { PointerSensor, matchSensor } from "../domain/sensors.ts"
import type { SensorDescriptor } from "../domain/sensors.ts"
import {
  activateDelaySession,
  beginSettleSession,
  idleSession,
  movePointerSession,
  resetSession,
  startKeyboardSession,
  startPointerSession
} from "../domain/session.ts"
import type { DropAnimationConfig } from "../domain/strategies.ts"
import { overlayAttributes } from "./overlay.ts"
import {
  classes,
  flag,
  lookup,
  keyedAs,
  keyedById,
  withDragHandlers,
  withOwnStyle
} from "./parts.ts"
import type { Keyed } from "./parts.ts"
import {
  changedPropsSubscription,
  commonDragSubscriptions,
  lostActive,
  measure,
  waitForAnimations
} from "./shared.ts"

/**
 * What a `DndContext`'s `status` part should say, as data for the consumer
 * to phrase: `PickedUp` when a drag starts, `Moved` as the zone under it
 * changes, `Dropped` and `Cancelled` once it ends.
 */
export const DndContextAnnouncement = UiSchema.TaggedEnum({
  PickedUp: { id: Schema.String },
  Moved: { id: Schema.String, overId: Schema.String },
  Dropped: { id: Schema.String, overId: Schema.NullOr(Schema.String), accepted: Schema.Boolean },
  Cancelled: { id: Schema.String }
})
export type DndContextAnnouncement = typeof DndContextAnnouncement.Type

/** Drag-session state only: the draggables and droppables live in the parent's props. */
export const DndContextModel = Schema.Struct({
  session: DragSessionSchema,
  activeId: Schema.NullOr(Schema.String),
  overId: Schema.NullOr(Schema.String),
  activeRect: Schema.NullOr(RectSchema),
  droppableRects: Schema.Record(Schema.String, RectSchema),
  reduceMotion: Schema.Boolean,
  announcement: Schema.NullOr(DndContextAnnouncement)
})
export type DndContextModel = typeof DndContextModel.Type

export const DndContextProps = Schema.Struct({
  draggables: Schema.Array(DndItemSchema),
  droppables: Schema.Array(DroppableZoneSchema),
  disabled: Schema.optional(Schema.Boolean),
  activationDistance: Schema.optional(Schema.Finite),
  feedback: Schema.optional(FeedbackModeSchema),
  portalOverlay: Schema.optional(Schema.Boolean)
})
export type DndContextProps = typeof DndContextProps.Type

export const DndContextMessage = UiSchema.TaggedEnum({
  PressedDraggable: {
    id: Schema.String,
    x: Schema.Finite,
    y: Schema.Finite,
    pointerType: Schema.String
  },
  MovedPointer: { x: Schema.Finite, y: Schema.Finite },
  ReleasedPointer: {},
  CancelledPointer: {},
  PressedKey: { id: Schema.String, key: Schema.String },
  PressedEscape: {},
  ElapsedActivationDelay: { epoch: Schema.Finite },
  CompletedMeasureDraggable: { epoch: Schema.Finite, rect: Schema.NullOr(RectSchema) },
  CompletedMeasureDroppable: {
    epoch: Schema.Finite,
    id: Schema.String,
    rect: Schema.NullOr(RectSchema)
  },
  CompletedWaitForAnimations: { generation: Schema.Finite },
  ChangedMotionPreference: { reduce: Schema.Boolean },
  ChangedProps: {}
})

/**
 * What a `DndContext` emits: the drag's lifecycle. `Dropped` says which zone
 * the item was over, if any, and whether that zone `accepts` it; the parent
 * decides what the drop changes.
 */
export const DndContextEvents = UiSchema.TaggedEnum({
  HeldItem: { id: Schema.String, sensor: Schema.String },
  AbortedDrag: {
    id: Schema.String,
    reason: Schema.Literals(["tolerance", "released", "beforeDragStart"])
  },
  StartedDrag: { id: Schema.String, input: Schema.Literals(["pointer", "keyboard"]) },
  MovedOver: { id: Schema.String, overId: Schema.NullOr(Schema.String) },
  Dropped: {
    id: Schema.String,
    overId: Schema.NullOr(Schema.String),
    accepted: Schema.Boolean
  },
  CancelledDrag: { id: Schema.String }
})

export type DndContextMessageType = typeof DndContextMessage.Type
export type DndContextEventType = typeof DndContextEvents.Type

/**
 * - `active`: the dragged item while a drag is active.
 * - `overId`: the zone under it, if any.
 * - `accepts(zoneId)`: whether that zone takes the active item.
 * - `overlayVisible`: whether to draw `overlay`.
 * - `announcement`: what `status` should say, for the consumer to phrase.
 */
export interface DndContextParts {
  readonly phase: Phase
  readonly dragging: boolean
  readonly active: DraggableItem | undefined
  readonly overId: string | undefined
  readonly accepts: (zoneId: string) => boolean
  readonly overlayVisible: boolean
  readonly announcement: DndContextAnnouncement | undefined
  readonly root: View.Part<string, []>
  readonly draggable: <B extends Keyed>(options: {
    readonly element: B
    readonly id: string
  }) => ReturnType<B["attr"]>
  readonly droppable: <B extends Keyed>(options: {
    readonly element: B
    readonly id: string
  }) => ReturnType<B["attr"]>
  readonly overlay: <B extends Keyed>(element: B) => ReturnType<B["attr"]>
  readonly status: View.Part<string, []>
}

export type DndContextComponent = Component.Headless<
  DndContextProps,
  DndContextEventType,
  DndContextParts,
  never,
  never,
  never,
  never,
  never,
  never,
  DndContextModel,
  DndContextMessageType
>

export interface CreateDndContextOptions {
  readonly name?: string
  readonly classPrefix?: string
  readonly collisionDetection?: CollisionDetection
  readonly modifiers?: ReadonlyArray<Modifier>
  readonly sensors?: ReadonlyArray<SensorDescriptor>
  readonly dropAnimation?: DropAnimationConfig
  readonly onBeforeDragStart?: (ctx: {
    readonly id: string
    readonly input: "pointer" | "keyboard"
  }) => boolean
}

/** The next droppable a keyboard drag moves to, from `ListNavigation` in `effect/ui/kit`. */
const stepTarget = (key: string, at: number, last: number, rtl: boolean): number | undefined =>
  ListNavigation.target(key, { at, last, orientation: "vertical", loop: "none" }) ??
  ListNavigation.target(key, { at, last, orientation: "horizontal", rtl, loop: "none" })

const acceptsZone = (zone: DroppableZone, item: DraggableItem | undefined): boolean =>
  item !== undefined && acceptsPayload(zone.disabled, zone.accepts, item.data)

/** Whether the dragged item left `draggables` under an active session. */
const outdated = (model: DndContextModel, props: DndContextProps): boolean =>
  lostActive(model.session.phase, model.activeId, props.draggables)

const changedProps = changedPropsSubscription(DndContextMessage.ChangedProps())

const idleFields = {
  session: resetSession,
  activeId: null,
  overId: null,
  activeRect: null,
  droppableRects: {}
} satisfies UiStruct.EvolveFields<DndContextModel>

export const createDndContext = (options: CreateDndContextOptions = {}): DndContextComponent => {
  const name = options.name ?? "DndContext"
  const classPrefix = options.classPrefix ?? "effected-dnd"
  const collisionDetection = options.collisionDetection ?? closestCenter
  const sensors = options.sensors ?? [PointerSensor()]

  const DraggableRef = Renderer.ref(`${name}.draggable`)
  const DroppableRef = Renderer.ref(`${name}.droppable`)
  const RootRef = Renderer.ref(`${name}.root`)

  const measureCommands = (
    epoch: number,
    activeId: string,
    droppables: ReadonlyArray<DroppableZone>
  ) => [
    measure(DraggableRef.at(activeId), (rect) =>
      DndContextMessage.CompletedMeasureDraggable({ epoch, rect })
    ),
    ...droppables.map((zone) =>
      measure(DroppableRef.at(zone.id), (rect) =>
        DndContextMessage.CompletedMeasureDroppable({ epoch, id: zone.id, rect })
      )
    )
  ]

  const waitForSettle = (generation: number) =>
    waitForAnimations(RootRef, () => DndContextMessage.CompletedWaitForAnimations({ generation }))

  const resolveOver = (
    model: DndContextModel,
    props: DndContextProps,
    x: number,
    y: number
  ): string | null => {
    const activeItem = props.draggables.find((d) => d.id === model.activeId)
    if (activeItem === undefined || model.activeRect === null) {
      return model.overId
    }
    const droppableContainers: Array<DroppableContainer> = props.droppables.flatMap((zone) => {
      const rect = model.droppableRects[zone.id]
      return rect === undefined
        ? []
        : [{ id: zone.id, rect, disabled: zone.disabled, accepts: zone.accepts, data: zone.data }]
    })
    const activeDesc: ActiveDescriptor = {
      id: activeItem.id,
      rect: model.activeRect,
      data: activeItem.data
    }
    const hits = collisionDetection({
      active: activeDesc,
      collisionRect: translateRect(model.activeRect, { x, y }),
      droppableContainers,
      pointerCoordinates: { x: model.session.originX + x, y: model.session.originY + y },
      delta: { x, y }
    })
    return hits[0]?.id ?? null
  }

  return Html.component({
    name,
    props: DndContextProps,
    model: DndContextModel,
    message: DndContextMessage,
    events: DndContextEvents,
    restore: false,
    reads: {
      provider: { provider: DirectionProvider, optional: true }
    }
  }).make({
    init: () => ({
      session: idleSession,
      activeId: null,
      overId: null,
      activeRect: null,
      droppableRects: {},
      reduceMotion: false,
      announcement: null
    }),

    update: ($, message) => {
      const { draggables, droppables } = $.props

      // End a stale session before handling the message.
      if (outdated($.model, $.props)) {
        const { activeId, session } = $.model
        const next = $.evolve(idleFields)
        return isActivePhase(session.phase) && activeId !== null
          ? next.emit(DndContextEvents.CancelledDrag({ id: activeId }))
          : next
      }

      const accepted = (activeId: string): boolean => {
        const overZone = droppables.find((z) => z.id === $.model.overId)
        return (
          overZone !== undefined &&
          acceptsZone(
            overZone,
            draggables.find((d) => d.id === activeId)
          )
        )
      }

      const dropped = (id: string) => {
        const overId = $.model.overId
        const isAccepted = accepted(id)
        return $.evolve({
          ...idleFields,
          announcement: DndContextAnnouncement.Dropped({ id, overId, accepted: isAccepted })
        }).emit(DndContextEvents.Dropped({ id, overId, accepted: isAccepted }))
      }

      const cancel = () => {
        const { activeId, session } = $.model
        if (session.phase === "idle" || session.phase === "restoring" || activeId === null) {
          return $
        }
        if (session.phase === "pressed") {
          return $.evolve(idleFields)
        }
        const announcement = DndContextAnnouncement.Cancelled({ id: activeId })
        if ($.model.reduceMotion || options.dropAnimation?.disabled === true) {
          return $.evolve({ ...idleFields, announcement }).emit(
            DndContextEvents.CancelledDrag({ id: activeId })
          )
        }
        const restoring = beginSettleSession(session, "restoring")
        return $.evolve({ session: restoring, overId: null, announcement })
          .emit(DndContextEvents.CancelledDrag({ id: activeId }))
          .run(waitForSettle(restoring.generation))
      }

      const pick = (id: string) => {
        const { session } = $.model
        if (session.phase === "idle") {
          const item = draggables.find((d) => d.id === id)
          if ($.props.disabled === true || item === undefined || item.disabled === true) {
            return $
          }
          if (
            options.onBeforeDragStart !== undefined &&
            !options.onBeforeDragStart({ id, input: "keyboard" })
          ) {
            return $.emit(DndContextEvents.AbortedDrag({ id, reason: "beforeDragStart" }))
          }
          const started = startKeyboardSession(session)
          return $.evolve({
            session: started,
            activeId: id,
            overId: null,
            announcement: DndContextAnnouncement.PickedUp({ id })
          })
            .emit(DndContextEvents.StartedDrag({ id, input: "keyboard" }))
            .run(...measureCommands(started.epoch, id, droppables))
        }
        if (session.phase === "dragging" && !session.pointer && $.model.activeId === id) {
          return dropped(id).run(
            HtmlCommand.Focus.make({ ref: DraggableRef.at(id) }).pipe(Command.asNoop)
          )
        }
        return $
      }

      const moveTarget = (activeId: string, key: string) => {
        const activeItem = draggables.find((d) => d.id === activeId)
        const eligible = droppables.filter((z) => acceptsZone(z, activeItem))
        const at = eligible.findIndex((z) => z.id === $.model.overId)
        const rtl = $.reads.provider?.direction === "rtl"
        const next = stepTarget(key, at, eligible.length - 1, rtl)
        const target = next === undefined ? undefined : eligible[next]
        if (target === undefined || target.id === $.model.overId) {
          return $
        }
        return $.evolve({
          overId: target.id,
          announcement: DndContextAnnouncement.Moved({ id: activeId, overId: target.id })
        }).emit(DndContextEvents.MovedOver({ id: activeId, overId: target.id }))
      }

      return DndContextMessage.match(message, {
        PressedDraggable: ({ id, x, y, pointerType }) => {
          const item = draggables.find((d) => d.id === id)
          if (
            $.props.disabled === true ||
            $.model.session.phase !== "idle" ||
            item === undefined ||
            item.disabled === true
          ) {
            return $
          }
          if (
            options.onBeforeDragStart !== undefined &&
            !options.onBeforeDragStart({ id, input: "pointer" })
          ) {
            return $.emit(DndContextEvents.AbortedDrag({ id, reason: "beforeDragStart" }))
          }
          const matched = matchSensor(sensors, { pointerType, button: 0 })
          if (matched === undefined) {
            return $
          }
          const session = startPointerSession($.model.session, x, y, matched.type)
          return $.evolve({
            session,
            activeId: id,
            overId: null,
            activeRect: null,
            droppableRects: {}
          })
            .emit(DndContextEvents.HeldItem({ id, sensor: matched.type }))
            .run(...measureCommands(session.epoch, id, droppables))
        },
        MovedPointer: ({ x: pointerX, y: pointerY }) => {
          const activeId = $.model.activeId
          if (activeId === null) {
            return $
          }
          const matched = sensors.find((s) => s.type === $.model.session.sensor)
          const moveResult = movePointerSession($.model.session, pointerX, pointerY, {
            activationDistance: $.props.activationDistance ?? 4,
            activationConstraint: matched?.activationConstraint,
            modifiers: options.modifiers,
            activeRect: $.model.activeRect,
            activeId,
            overId: $.model.overId
          })
          if (moveResult.status === "ignored" || moveResult.status === "pending") {
            return $
          }
          if (moveResult.status === "aborted") {
            return $.evolve(idleFields).emit(
              DndContextEvents.AbortedDrag({ id: activeId, reason: "tolerance" })
            )
          }

          const overId = resolveOver($.model, $.props, moveResult.session.x, moveResult.session.y)
          const started = moveResult.status === "started"
          const overChanged = overId !== $.model.overId
          return $.evolve({
            session: moveResult.session,
            overId,
            announcement: (announcement) =>
              started
                ? DndContextAnnouncement.PickedUp({ id: activeId })
                : overChanged && overId !== null
                  ? DndContextAnnouncement.Moved({ id: activeId, overId })
                  : announcement
          }).emit(
            ...(started ? [DndContextEvents.StartedDrag({ id: activeId, input: "pointer" })] : []),
            ...(overChanged ? [DndContextEvents.MovedOver({ id: activeId, overId })] : [])
          )
        },
        ElapsedActivationDelay: ({ epoch }) => {
          const activated = activateDelaySession($.model.session, epoch)
          const activeId = $.model.activeId
          if (activated === undefined || activeId === null) {
            return $
          }
          return $.evolve({
            session: activated,
            announcement: DndContextAnnouncement.PickedUp({ id: activeId })
          }).emit(DndContextEvents.StartedDrag({ id: activeId, input: "pointer" }))
        },
        ReleasedPointer: () => {
          const { activeId, session } = $.model
          if (!session.pointer || activeId === null) {
            return $
          }
          if (session.phase === "pressed") {
            return $.evolve(idleFields).emit(
              DndContextEvents.AbortedDrag({ id: activeId, reason: "released" })
            )
          }
          if (session.phase !== "dragging") {
            return $
          }
          if ($.model.reduceMotion || options.dropAnimation?.disabled === true) {
            return dropped(activeId)
          }
          const overId = $.model.overId
          const overRect = overId !== null ? $.model.droppableRects[overId] : undefined
          const activeRect = $.model.activeRect
          const settlePlace =
            accepted(activeId) && overRect !== undefined && activeRect !== null
              ? {
                  x: overRect.left + overRect.width / 2 - (activeRect.left + activeRect.width / 2),
                  y: overRect.top + overRect.height / 2 - (activeRect.top + activeRect.height / 2)
                }
              : { x: 0, y: 0 }
          const dropping = beginSettleSession(session, "dropping", settlePlace)
          return $.evolve({ session: dropping }).run(waitForSettle(dropping.generation))
        },
        CancelledPointer: cancel,
        PressedEscape: cancel,
        PressedKey: ({ id, key }) => {
          if (key === " " || key === "Enter") {
            return pick(id)
          }
          if (key === "Escape") {
            return cancel()
          }
          const { activeId, session } = $.model
          return session.phase !== "dragging" || session.pointer || activeId !== id
            ? $
            : moveTarget(activeId, key)
        },
        CompletedMeasureDraggable: ({ epoch, rect }) =>
          epoch !== $.model.session.epoch || rect === null ? $ : $.evolve({ activeRect: rect }),
        CompletedMeasureDroppable: ({ epoch, id, rect }) => {
          if (epoch !== $.model.session.epoch || rect === null) {
            return $
          }
          const measured = { ...$.model.droppableRects, [id]: rect }
          const { activeId, session } = $.model
          const overId =
            session.phase === "dragging" && session.pointer && activeId !== null
              ? resolveOver({ ...$.model, droppableRects: measured }, $.props, session.x, session.y)
              : $.model.overId
          const next = $.evolve({ droppableRects: measured, overId })
          return activeId !== null && overId !== $.model.overId
            ? next.emit(DndContextEvents.MovedOver({ id: activeId, overId }))
            : next
        },
        CompletedWaitForAnimations: ({ generation }) => {
          const { activeId, session } = $.model
          if (generation !== session.generation || activeId === null) {
            return $
          }
          if (session.phase === "dropping") {
            return dropped(activeId)
          }
          if (session.phase === "restoring") {
            return $.evolve(idleFields)
          }
          return $
        },
        ChangedMotionPreference: ({ reduce }) => $.evolve({ reduceMotion: reduce }),
        // Handled by the `outdated` check above.
        ChangedProps: () => $
      })
    },

    subscriptions: ({ model, props }) => [
      ...commonDragSubscriptions<DndContextMessageType>({
        phase: model.session.phase,
        epoch: model.session.epoch,
        sensor: model.session.sensor,
        sensors,
        delayKey: `${name}-activation-delay`,
        onMotionPreference: (reduce) => DndContextMessage.ChangedMotionPreference({ reduce }),
        onActivationDelay: (epoch) => DndContextMessage.ElapsedActivationDelay({ epoch }),
        onEscape: () => DndContextMessage.PressedEscape(),
        onPointerCancel: () => DndContextMessage.CancelledPointer()
      }),
      outdated(model, props) && changedProps
    ],

    parts: (p, model) => {
      const props = p.props
      const contextDisabled = props.disabled === true
      const feedback: FeedbackMode = props.feedback ?? "default"
      const stale = outdated(model, props)
      const session = stale ? resetSession(model.session) : model.session
      const activeId = stale ? null : model.activeId
      const overId = stale ? null : model.overId
      const moving = isActivePhase(session.phase)
      const findDraggable = lookup(name, props.draggables)
      const findDroppable = lookup(name, props.droppables)
      const activeItem = props.draggables.find((d) => d.id === activeId)
      const active = moving ? activeItem : undefined
      const accepts = (zoneId: string): boolean => {
        return acceptsZone(findDroppable(zoneId).entry, activeItem)
      }

      const draggablePart = p.part((b, id: string) => {
        const item = findDraggable(id).entry
        const disabled = contextDisabled || item.disabled === true
        const isDragging =
          session.phase !== "idle" && session.phase !== "pressed" && activeId === id
        const placeholder = isDragging && feedback !== "none" && feedback !== "move"
        const movingInPlace = isDragging && feedback === "move"
        const keyboardDragging = !session.pointer && session.phase === "dragging" && activeId === id
        const own = withOwnStyle(
          b
            .attrs({
              class: classes(
                `${classPrefix}-item`,
                `${classPrefix}-draggable`,
                placeholder && `${classPrefix}-placeholder`,
                placeholder && feedback === "clone" && `${classPrefix}-clone-source`,
                movingInPlace && `${classPrefix}-moving-item`,
                movingInPlace &&
                  session.pointer &&
                  session.phase === "dragging" &&
                  `${classPrefix}-no-transition`,
                disabled && `${classPrefix}-disabled`
              ),
              tabindex: disabled ? undefined : "0",
              "aria-roledescription": "draggable",
              "aria-disabled": flag(disabled),
              "data-draggable-id": id,
              "data-dragging": flag(isDragging)
            })
            .ref(DraggableRef.at(id)),
          { "--dnd-shift": movingInPlace ? `${session.x}px ${session.y}px` : undefined }
        )
        return withDragHandlers(
          own,
          { phase: session.phase, pointer: session.pointer, disabled, keyboardDragging },
          {
            pressed: (press) => DndContextMessage.PressedDraggable({ id, ...press }),
            moved: (x, y) => DndContextMessage.MovedPointer({ x, y }),
            released: () => DndContextMessage.ReleasedPointer(),
            cancelled: () => DndContextMessage.CancelledPointer(),
            key: (key) => DndContextMessage.PressedKey({ id, key })
          }
        )
      })

      const droppablePart = p.part((b, id: string) => {
        const zone = findDroppable(id).entry
        const isOver = overId === id
        const acceptable = acceptsZone(zone, activeItem)
        return b
          .attrs({
            class: classes(
              `${classPrefix}-droppable`,
              isOver && `${classPrefix}-over`,
              isOver && !acceptable && `${classPrefix}-rejected`,
              zone.disabled === true && `${classPrefix}-disabled`
            ),
            "data-droppable-id": id,
            "data-over": flag(isOver),
            "data-accepts": activeItem === undefined ? undefined : String(acceptable)
          })
          .ref(DroppableRef.at(id))
      })

      const overlayPart = p.part((b) =>
        overlayAttributes(b, {
          classPrefix,
          session,
          sourceRect: model.activeRect,
          feedback,
          dropAnimation: options.dropAnimation,
          portal: props.portalOverlay === true
        })
      )

      return {
        phase: session.phase,
        dragging: moving,
        active,
        overId: overId ?? undefined,
        accepts,
        overlayVisible:
          active !== undefined &&
          model.activeRect !== null &&
          feedback !== "none" &&
          feedback !== "move",
        announcement: model.announcement ?? undefined,
        root: p.part((b) =>
          b
            .attrs({
              class: classes(
                classPrefix,
                `${classPrefix}-context`,
                session.phase !== "idle" && `${classPrefix}-dragging`
              ),
              "data-phase": session.phase
            })
            .ref(RootRef)
        ),
        draggable: keyedById(draggablePart),
        droppable: keyedById(droppablePart),
        overlay: keyedAs(overlayPart, `${name}-overlay`),
        status: p.part((b) =>
          b.attrs({
            class: `${classPrefix}-live`,
            role: "status",
            "aria-live": "polite",
            "aria-atomic": "true"
          })
        )
      }
    }
  })
}

export const DndContext: DndContextComponent = createDndContext()
