import { UiSchema } from "@effect/ui"
import type { View } from "@effect/ui"
import { Html, HtmlCommand } from "@effect/ui/html"
import { Schema } from "effect"
import { acceptsPayload, closestCenter } from "../domain/collision.ts"
import type {
  ActiveDescriptor,
  CollisionDetection,
  DroppableContainer
} from "../domain/collision.ts"
import { translateRect } from "../domain/geometry.ts"
import type { Modifier } from "../domain/modifiers.ts"
import {
  DndItemSchema,
  DragSessionSchema,
  DroppableZoneSchema,
  FeedbackModeSchema,
  RectSchema
} from "../domain/schema.ts"
import type { DraggableItem, DroppableZone, FeedbackMode } from "../domain/schema.ts"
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
import { renderDragOverlay } from "./DragOverlay.ts"
import {
  commonDragSubscriptions,
  defaultItemContent,
  prefersReducedMotion,
  toSlot
} from "./shared.ts"

export const DndContextModel = Schema.Struct({
  draggables: Schema.Array(DndItemSchema),
  droppables: Schema.Array(DroppableZoneSchema),
  session: DragSessionSchema,
  activeId: Schema.NullOr(Schema.String),
  overId: Schema.NullOr(Schema.String),
  activeRect: Schema.NullOr(RectSchema),
  droppableRects: Schema.Record(Schema.String, RectSchema),
  pressedAt: Schema.Number,
  reduceMotion: Schema.Boolean,
  announcement: Schema.String
})

export const DndContextProps = Schema.Struct({
  draggables: Schema.optional(Schema.Array(DndItemSchema)),
  droppables: Schema.optional(Schema.Array(DroppableZoneSchema)),
  controlled: Schema.optional(Schema.Boolean),
  disabled: Schema.optional(Schema.Boolean),
  activationDistance: Schema.optional(Schema.Number),
  feedback: Schema.optional(FeedbackModeSchema),
  portalOverlay: Schema.optional(Schema.Boolean),
  ariaLabel: Schema.optional(Schema.String)
})

export const DndContextMessage = UiSchema.TaggedEnum({
  Pressed: {
    id: Schema.String,
    x: Schema.Number,
    y: Schema.Number,
    pointerType: Schema.optional(Schema.String),
    timeStamp: Schema.optional(Schema.Number)
  },
  Moved: {
    x: Schema.Number,
    y: Schema.Number,
    timeStamp: Schema.optional(Schema.Number)
  },
  Released: {},
  Cancelled: {},
  Picked: { id: Schema.String },
  SteppedTarget: { delta: Schema.Number },
  DelayElapsed: { epoch: Schema.Number },
  MeasuredActive: { epoch: Schema.Number, rect: Schema.NullOr(RectSchema) },
  MeasuredDroppable: { epoch: Schema.Number, id: Schema.String, rect: Schema.NullOr(RectSchema) },
  Settled: { generation: Schema.Number },
  ChangedMotion: { reduce: Schema.Boolean },
  Ignored: {}
})

export const DndContextEvents = UiSchema.TaggedEnum({
  DragPending: { id: Schema.String, sensor: Schema.String },
  DragAborted: {
    id: Schema.String,
    reason: Schema.Literals(["tolerance", "released", "beforeDragStart"])
  },
  DragStarted: { id: Schema.String, input: Schema.Literals(["pointer", "keyboard"]) },
  DragOver: { activeId: Schema.String, overId: Schema.NullOr(Schema.String) },
  DragEnded: {
    activeId: Schema.String,
    overId: Schema.NullOr(Schema.String),
    accepted: Schema.Boolean
  },
  DragCancelled: { id: Schema.String }
})

export type DndContextMessageType = typeof DndContextMessage.Type
export type DndContextEventType = typeof DndContextEvents.Type

export interface CreateDndContextOptions {
  readonly name?: string
  readonly classPrefix?: string
  readonly collisionDetection?: CollisionDetection
  readonly modifiers?: ReadonlyArray<Modifier>
  readonly sensors?: ReadonlyArray<SensorDescriptor>
  readonly dropAnimation?: DropAnimationConfig
  readonly now?: () => number
  readonly onBeforeDragStart?: (ctx: {
    readonly id: string
    readonly input: "pointer" | "keyboard"
  }) => boolean
  readonly renderDraggable?: (
    h: Html.H<DndContextMessageType>,
    item: DraggableItem,
    ctx: { readonly isDragging: boolean; readonly isOverlay: boolean; readonly classPrefix: string }
  ) => View.Content<DndContextMessageType> | ReadonlyArray<View.Content<DndContextMessageType>>
  readonly renderDroppable?: (
    h: Html.H<DndContextMessageType>,
    zone: DroppableZone,
    ctx: { readonly isOver: boolean; readonly acceptsActive: boolean; readonly classPrefix: string }
  ) => View.Content<DndContextMessageType> | ReadonlyArray<View.Content<DndContextMessageType>>
  readonly renderOverlay?: (
    h: Html.H<DndContextMessageType>,
    item: DraggableItem,
    ctx: { readonly overId: string | null; readonly classPrefix: string }
  ) => View.Content<DndContextMessageType> | ReadonlyArray<View.Content<DndContextMessageType>>
}

const defaultRenderDraggable: NonNullable<CreateDndContextOptions["renderDraggable"]> = (
  h,
  item,
  ctx
) => defaultItemContent(h, item, ctx.classPrefix)

const defaultRenderDroppable: NonNullable<CreateDndContextOptions["renderDroppable"]> = (
  h,
  zone,
  ctx
) => h.span.class(`${ctx.classPrefix}-zone-label`).children(zone.label ?? zone.id)

const acceptsZone = (zone: DroppableZone, item: DraggableItem | undefined): boolean =>
  item !== undefined && acceptsPayload(zone.disabled, zone.accepts, item.data)

/**
 * Creates a free-form `DndContext` component with independent `Draggable` items
 * and `Droppable` target zones.
 */
export const createDndContext = (options: CreateDndContextOptions = {}) => {
  const name = options.name ?? "DndContext"
  const classPrefix = options.classPrefix ?? "effected-dnd"
  const collisionDetection = options.collisionDetection ?? closestCenter
  const sensors = options.sensors ?? [PointerSensor()]
  const now = options.now ?? Date.now

  const DraggableRef = Html.ref(`${name}.draggable`, "div")
  const DroppableRef = Html.ref(`${name}.droppable`, "div")
  const RootRef = Html.ref(`${name}.root`, "div")

  const renderDraggable = options.renderDraggable ?? defaultRenderDraggable
  const renderDroppable = options.renderDroppable ?? defaultRenderDroppable
  const renderOverlay =
    options.renderOverlay ??
    ((h, item, ctx) =>
      renderDraggable(h, item, {
        isDragging: true,
        isOverlay: true,
        classPrefix: ctx.classPrefix
      }))

  const idleModel = (model: typeof DndContextModel.Type): typeof DndContextModel.Type => ({
    ...model,
    session: resetSession(model.session),
    activeId: null,
    overId: null,
    activeRect: null,
    droppableRects: {},
    pressedAt: 0
  })

  const measureCommands = (
    epoch: number,
    activeIndex: number,
    droppables: ReadonlyArray<DroppableZone>
  ) => [
    HtmlCommand.measure(DraggableRef.at(activeIndex), (rect) =>
      DndContextMessage.MeasuredActive({ epoch, rect: toSlot(rect) })
    ),
    ...droppables.map((zone, idx) =>
      HtmlCommand.measure(DroppableRef.at(idx), (rect) =>
        DndContextMessage.MeasuredDroppable({ epoch, id: zone.id, rect: toSlot(rect) })
      )
    )
  ]

  const resolveOver = (model: typeof DndContextModel.Type, x: number, y: number): string | null => {
    const activeItem = model.draggables.find((d) => d.id === model.activeId)
    if (activeItem === undefined || model.activeRect === null) {
      return model.overId
    }
    const droppableContainers: Array<DroppableContainer> = []
    for (const zone of model.droppables) {
      const rect = model.droppableRects[zone.id]
      if (rect !== undefined) {
        droppableContainers.push({
          id: zone.id,
          rect,
          disabled: zone.disabled,
          accepts: zone.accepts,
          data: zone.data
        })
      }
    }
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
    events: DndContextEvents
  }).make({
    init: ($) => ({
      draggables: $.props.draggables ?? [],
      droppables: $.props.droppables ?? [],
      session: idleSession,
      activeId: null,
      overId: null,
      activeRect: null,
      droppableRects: {},
      pressedAt: 0,
      reduceMotion: prefersReducedMotion(),
      announcement: ""
    }),

    update: ($, message) => {
      const currentDraggables = (): ReadonlyArray<DraggableItem> =>
        $.props.controlled === true &&
        $.props.draggables !== undefined &&
        $.model.session.phase === "idle"
          ? $.props.draggables
          : $.model.draggables

      const currentDroppables = (): ReadonlyArray<DroppableZone> =>
        $.props.controlled === true &&
        $.props.droppables !== undefined &&
        $.model.session.phase === "idle"
          ? $.props.droppables
          : $.model.droppables

      return DndContextMessage.match(message, {
        Pressed: ({ id, x, y, pointerType, timeStamp }) => {
          const draggables = currentDraggables()
          const droppables = currentDroppables()
          const itemIdx = draggables.findIndex((d) => d.id === id)
          const item = draggables[itemIdx]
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
            return $.emit(DndContextEvents.DragAborted({ id, reason: "beforeDragStart" }))
          }
          const matched = matchSensor(sensors, {
            pointerType: pointerType ?? "mouse",
            button: 0
          })
          if (matched === undefined) {
            return $
          }
          const session = startPointerSession($.model.session, x, y, matched.type)
          return $.set({
            ...$.model,
            draggables,
            droppables,
            session,
            activeId: id,
            overId: null,
            activeRect: null,
            droppableRects: {},
            pressedAt: timeStamp ?? 0
          })
            .emit(DndContextEvents.DragPending({ id, sensor: matched.type }))
            .run(...measureCommands(session.epoch, itemIdx, droppables))
        },
        Moved: ({ x: pointerX, y: pointerY, timeStamp }) => {
          if ($.model.activeId === null) {
            return $
          }
          const elapsedMs =
            timeStamp !== undefined && $.model.pressedAt > 0
              ? Math.max(0, timeStamp - $.model.pressedAt)
              : 0
          const matched = sensors.find((s) => s.type === $.model.session.sensor)
          const moveResult = movePointerSession($.model.session, pointerX, pointerY, {
            activationDistance: $.props.activationDistance ?? 4,
            activationConstraint: matched?.activationConstraint,
            modifiers: options.modifiers,
            activeRect: $.model.activeRect,
            activeId: $.model.activeId,
            overId: $.model.overId,
            elapsedMs
          })
          if (moveResult.status === "ignored" || moveResult.status === "pending") {
            return $
          }
          if (moveResult.status === "aborted") {
            const abortedId = $.model.activeId
            return $.set(idleModel($.model)).emit(
              DndContextEvents.DragAborted({ id: abortedId, reason: "tolerance" })
            )
          }

          const overId = resolveOver($.model, moveResult.session.x, moveResult.session.y)
          const started = moveResult.status === "started"
          const overChanged = overId !== $.model.overId
          let next = $.set({
            ...$.model,
            session: moveResult.session,
            overId,
            announcement: started
              ? `Picked up ${$.model.activeId}.`
              : overChanged && overId !== null
                ? `${$.model.activeId} is over ${overId}.`
                : $.model.announcement
          })
          if (started) {
            next = next.emit(
              DndContextEvents.DragStarted({ id: $.model.activeId, input: "pointer" })
            )
          }
          if (overChanged) {
            next = next.emit(DndContextEvents.DragOver({ activeId: $.model.activeId, overId }))
          }
          return next
        },
        DelayElapsed: ({ epoch }) => {
          const activated = activateDelaySession($.model.session, epoch)
          if (activated === undefined || $.model.activeId === null) {
            return $
          }
          return $.set({
            ...$.model,
            session: activated,
            announcement: `Picked up ${$.model.activeId}.`
          }).emit(DndContextEvents.DragStarted({ id: $.model.activeId, input: "pointer" }))
        },
        Released: () => {
          if (!$.model.session.pointer || $.model.activeId === null) {
            return $
          }
          const activeId = $.model.activeId
          if ($.model.session.phase === "pressed") {
            return $.set(idleModel($.model)).emit(
              DndContextEvents.DragAborted({ id: activeId, reason: "released" })
            )
          }
          if ($.model.session.phase !== "dragging") {
            return $
          }
          const overZone = $.model.droppables.find((z) => z.id === $.model.overId)
          const activeItem = $.model.draggables.find((d) => d.id === activeId)
          const accepted = overZone !== undefined && acceptsZone(overZone, activeItem)
          const overId = $.model.overId
          if ($.model.reduceMotion || options.dropAnimation?.disabled === true) {
            return $.set({
              ...idleModel($.model),
              announcement:
                overId !== null ? `Dropped ${activeId} onto ${overId}.` : `Dropped ${activeId}.`
            }).emit(DndContextEvents.DragEnded({ activeId, overId, accepted }))
          }
          const overRect = overId !== null ? $.model.droppableRects[overId] : undefined
          const settlePlace =
            accepted && overRect !== undefined && $.model.activeRect !== null
              ? {
                  x:
                    overRect.left +
                    overRect.width / 2 -
                    ($.model.activeRect.left + $.model.activeRect.width / 2),
                  y:
                    overRect.top +
                    overRect.height / 2 -
                    ($.model.activeRect.top + $.model.activeRect.height / 2)
                }
              : { x: 0, y: 0 }
          const session = beginSettleSession($.model.session, "dropping", settlePlace)
          return $.set({ ...$.model, session }).run(
            HtmlCommand.waitForAnimations(RootRef, () =>
              DndContextMessage.Settled({ generation: session.generation })
            )
          )
        },
        Cancelled: () => {
          if (
            $.model.session.phase === "idle" ||
            $.model.session.phase === "restoring" ||
            $.model.activeId === null
          ) {
            return $
          }
          const activeId = $.model.activeId
          if ($.model.session.phase === "pressed") {
            return $.set(idleModel($.model))
          }
          if ($.model.reduceMotion) {
            return $.set({
              ...idleModel($.model),
              announcement: `Cancelled dragging ${activeId}.`
            }).emit(DndContextEvents.DragCancelled({ id: activeId }))
          }
          const session = beginSettleSession($.model.session, "restoring")
          return $.set({
            ...$.model,
            session,
            overId: null,
            announcement: `Cancelled dragging ${activeId}.`
          })
            .emit(DndContextEvents.DragCancelled({ id: activeId }))
            .run(
              HtmlCommand.waitForAnimations(RootRef, () =>
                DndContextMessage.Settled({ generation: session.generation })
              )
            )
        },
        Picked: ({ id }) => {
          if ($.model.session.phase === "idle") {
            const draggables = currentDraggables()
            const droppables = currentDroppables()
            const itemIdx = draggables.findIndex((d) => d.id === id)
            const item = draggables[itemIdx]
            if ($.props.disabled === true || item === undefined || item.disabled === true) {
              return $
            }
            if (
              options.onBeforeDragStart !== undefined &&
              !options.onBeforeDragStart({ id, input: "keyboard" })
            ) {
              return $.emit(DndContextEvents.DragAborted({ id, reason: "beforeDragStart" }))
            }
            const session = startKeyboardSession($.model.session)
            return $.set({
              ...$.model,
              draggables,
              droppables,
              session,
              activeId: id,
              overId: null,
              announcement: `Picked up ${id}.`
            })
              .emit(DndContextEvents.DragStarted({ id, input: "keyboard" }))
              .run(...measureCommands(session.epoch, itemIdx, droppables))
          }
          if (
            $.model.session.phase === "dragging" &&
            !$.model.session.pointer &&
            $.model.activeId === id
          ) {
            const activeIdx = $.model.draggables.findIndex((d) => d.id === id)
            const overZone = $.model.droppables.find((z) => z.id === $.model.overId)
            const activeItem = $.model.draggables[activeIdx]
            const accepted = overZone !== undefined && acceptsZone(overZone, activeItem)
            const overId = $.model.overId
            const next = $.set({
              ...idleModel($.model),
              announcement: overId !== null ? `Dropped ${id} onto ${overId}.` : `Dropped ${id}.`
            }).emit(DndContextEvents.DragEnded({ activeId: id, overId, accepted }))
            return activeIdx !== -1
              ? next.run(
                  HtmlCommand.focus(DraggableRef.at(activeIdx), () => DndContextMessage.Ignored())
                )
              : next
          }
          return $
        },
        SteppedTarget: ({ delta }) => {
          if (
            $.model.session.phase !== "dragging" ||
            $.model.session.pointer ||
            $.model.activeId === null
          ) {
            return $
          }
          const activeItem = $.model.draggables.find((d) => d.id === $.model.activeId)
          const eligible = $.model.droppables.filter((z) => acceptsZone(z, activeItem))
          if (eligible.length === 0) {
            return $
          }
          const currentIndex =
            $.model.overId !== null ? eligible.findIndex((z) => z.id === $.model.overId) : -1
          const nextIndex =
            currentIndex === -1
              ? delta > 0
                ? 0
                : eligible.length - 1
              : Math.min(eligible.length - 1, Math.max(0, currentIndex + delta))
          const target = eligible[nextIndex]
          if (target === undefined || target.id === $.model.overId) {
            return $
          }
          return $.set({
            ...$.model,
            overId: target.id,
            announcement: `${$.model.activeId} is over ${target.id}.`
          }).emit(DndContextEvents.DragOver({ activeId: $.model.activeId, overId: target.id }))
        },
        MeasuredActive: ({ epoch, rect }) =>
          epoch !== $.model.session.epoch || rect === null ? $ : $.evolve({ activeRect: rect }),
        MeasuredDroppable: ({ epoch, id, rect }) => {
          if (epoch !== $.model.session.epoch || rect === null) {
            return $
          }
          const nextModel = {
            ...$.model,
            droppableRects: { ...$.model.droppableRects, [id]: rect }
          }
          if (
            nextModel.session.phase === "dragging" &&
            nextModel.session.pointer &&
            nextModel.activeId !== null
          ) {
            const overId = resolveOver(nextModel, nextModel.session.x, nextModel.session.y)
            if (overId !== nextModel.overId) {
              return $.set({ ...nextModel, overId }).emit(
                DndContextEvents.DragOver({ activeId: nextModel.activeId, overId })
              )
            }
          }
          return $.set(nextModel)
        },
        Settled: ({ generation }) => {
          if (generation !== $.model.session.generation || $.model.activeId === null) {
            return $
          }
          const activeId = $.model.activeId
          if ($.model.session.phase === "dropping") {
            const overZone = $.model.droppables.find((z) => z.id === $.model.overId)
            const activeItem = $.model.draggables.find((d) => d.id === activeId)
            const accepted = overZone !== undefined && acceptsZone(overZone, activeItem)
            const overId = $.model.overId
            return $.set({
              ...idleModel($.model),
              announcement:
                overId !== null ? `Dropped ${activeId} onto ${overId}.` : `Dropped ${activeId}.`
            }).emit(DndContextEvents.DragEnded({ activeId, overId, accepted }))
          }
          if ($.model.session.phase === "restoring") {
            return $.set(idleModel($.model))
          }
          return $
        },
        ChangedMotion: ({ reduce }) => $.evolve({ reduceMotion: reduce }),
        Ignored: () => $
      })
    },

    subscriptions: ({ model }) =>
      commonDragSubscriptions({
        phase: model.session.phase,
        epoch: model.session.epoch,
        sensor: model.session.sensor,
        sensors,
        delayKeyPrefix: "dnd-ctx-delay",
        onMotion: (reduce) => DndContextMessage.ChangedMotion({ reduce }),
        onDelay: (epoch) => DndContextMessage.DelayElapsed({ epoch }),
        onCancel: () => DndContextMessage.Cancelled()
      }),

    view: (h, model) => {
      const props = h.props
      const listDisabled = props.disabled === true
      const feedback: FeedbackMode = props.feedback ?? "default"
      const { session } = model
      const draggables =
        props.controlled === true && props.draggables !== undefined && session.phase === "idle"
          ? props.draggables
          : model.draggables
      const droppables =
        props.controlled === true && props.droppables !== undefined && session.phase === "idle"
          ? props.droppables
          : model.droppables
      const activeItem = draggables.find((d) => d.id === model.activeId)

      const draggableEls = draggables.map((item, idx) => {
        const disabled = listDisabled || item.disabled === true
        const isDragging =
          session.phase !== "idle" && session.phase !== "pressed" && model.activeId === item.id
        const isPlaceholder = isDragging && feedback !== "none" && feedback !== "move"
        const isMovingInPlace = isDragging && feedback === "move"
        return h.div
          .key(item.id)
          .ref(DraggableRef.at(idx))
          .class(
            `${classPrefix}-item`,
            `${classPrefix}-draggable`,
            isPlaceholder && `${classPrefix}-placeholder`,
            isPlaceholder && feedback === "clone" && `${classPrefix}-clone-source`,
            isMovingInPlace && `${classPrefix}-moving-item`,
            isMovingInPlace &&
              session.pointer &&
              session.phase === "dragging" &&
              `${classPrefix}-no-transition`,
            disabled && `${classPrefix}-disabled`
          )
          .attr("tabindex", disabled ? undefined : "0")
          .attr("aria-roledescription", "draggable")
          .attr("aria-disabled", disabled ? "true" : undefined)
          .attr("data-draggable-id", item.id)
          .attr("data-dragging", isDragging ? "true" : undefined)
          .style(isMovingInPlace ? { "--dnd-shift": `${session.x}px ${session.y}px` } : {})
          .on(
            "pointerdown",
            (event) =>
              !disabled && session.phase === "idle" && event.button === 0
                ? DndContextMessage.Pressed({
                    id: item.id,
                    x: event.x,
                    y: event.y,
                    pointerType: event.pointerType === "" ? "mouse" : event.pointerType,
                    timeStamp: now()
                  })
                : undefined,
            { capturePointer: true }
          )
          .on("pointermove", (event) =>
            session.pointer && (session.phase === "pressed" || session.phase === "dragging")
              ? DndContextMessage.Moved({ x: event.x, y: event.y, timeStamp: now() })
              : undefined
          )
          .on("pointerup", () =>
            session.pointer && (session.phase === "pressed" || session.phase === "dragging")
              ? DndContextMessage.Released()
              : undefined
          )
          .on("pointercancel", () =>
            session.phase !== "idle" ? DndContextMessage.Cancelled() : undefined
          )
          .on(
            "keydown",
            ({ key }) => {
              if (
                (key === " " || key === "Enter") &&
                ((!disabled && session.phase === "idle") ||
                  (!session.pointer && session.phase === "dragging" && model.activeId === item.id))
              ) {
                return DndContextMessage.Picked({ id: item.id })
              }
              if (!session.pointer && session.phase === "dragging" && model.activeId === item.id) {
                if (key === "ArrowDown" || key === "ArrowRight") {
                  return DndContextMessage.SteppedTarget({ delta: 1 })
                }
                if (key === "ArrowUp" || key === "ArrowLeft") {
                  return DndContextMessage.SteppedTarget({ delta: -1 })
                }
              }
              if (key === "Escape" && session.phase !== "idle") {
                return DndContextMessage.Cancelled()
              }
              return undefined
            },
            { preventDefault: true }
          )
          .children(renderDraggable(h, item, { isDragging, isOverlay: false, classPrefix }))
      })

      const droppableEls = droppables.map((zone, idx) => {
        const isOver = model.overId === zone.id
        const acceptable = acceptsZone(zone, activeItem)
        return h.div
          .key(zone.id)
          .ref(DroppableRef.at(idx))
          .class(
            `${classPrefix}-droppable`,
            isOver && `${classPrefix}-over`,
            isOver && !acceptable && `${classPrefix}-rejected`,
            zone.disabled === true && `${classPrefix}-disabled`
          )
          .attr("data-droppable-id", zone.id)
          .attr("data-over", isOver ? "true" : undefined)
          .attr("data-accepts", activeItem !== undefined ? String(acceptable) : undefined)
          .children(renderDroppable(h, zone, { isOver, acceptsActive: acceptable, classPrefix }))
      })

      const overlay =
        activeItem !== undefined
          ? renderDragOverlay({
              h,
              key: `${name}-overlay`,
              phase: session.phase,
              pointer: session.pointer,
              x: session.x,
              y: session.y,
              sourceRect: model.activeRect,
              classPrefix,
              feedback,
              dropAnimation: options.dropAnimation,
              portal: props.portalOverlay,
              content: renderOverlay(h, activeItem, { overId: model.overId, classPrefix })
            })
          : undefined

      return h.div
        .ref(RootRef)
        .class(
          classPrefix,
          `${classPrefix}-context`,
          session.phase !== "idle" && `${classPrefix}-dragging`
        )
        .attr("role", "region")
        .attr("aria-label", props.ariaLabel ?? "Drag and drop context")
        .attr("data-phase", session.phase)
        .children(
          h.div.class(`${classPrefix}-draggables`).children(draggableEls),
          h.div.class(`${classPrefix}-droppables`).children(droppableEls),
          overlay,
          h.div
            .class(`${classPrefix}-live`)
            .attr("role", "status")
            .attr("aria-live", "polite")
            .children(model.announcement)
        )
    }
  })
}

export const DndContext = createDndContext()
