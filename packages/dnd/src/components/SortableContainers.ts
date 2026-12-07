import { UiSchema } from "@effect/ui"
import type { View } from "@effect/ui"
import { Html, HtmlCommand } from "@effect/ui/html"
import { Schema } from "effect"
import type { CollisionDetection } from "../domain/collision.ts"
import { findItemLocation, idleContainersDrag, stepContainers } from "../domain/containers.ts"
import { MultiContainerEvent, MultiContainerTransition } from "../domain/containers.ts"
import type { MultiContainerOptions } from "../domain/containers.ts"
import { isActivePhase } from "../domain/drag.ts"
import type { Modifier } from "../domain/modifiers.ts"
import {
  ContainerSchema,
  DragSessionSchema,
  FeedbackModeSchema,
  RectSchema
} from "../domain/schema.ts"
import type { Container, FeedbackMode, SortableItem } from "../domain/schema.ts"
import { PointerSensor, matchSensor } from "../domain/sensors.ts"
import type { SensorDescriptor } from "../domain/sensors.ts"
import type { DropAnimationConfig } from "../domain/strategies.ts"
import { renderDragOverlay } from "./DragOverlay.ts"
import {
  commonDragSubscriptions,
  defaultItemContent,
  prefersReducedMotion,
  toSlot
} from "./shared.ts"

export const SortableContainersModel = Schema.Struct({
  containers: Schema.Array(ContainerSchema),
  drag: Schema.Struct({
    session: DragSessionSchema,
    activeId: Schema.NullOr(Schema.String),
    sourceContainerId: Schema.NullOr(Schema.String),
    sourceIndex: Schema.Finite,
    overContainerId: Schema.NullOr(Schema.String),
    overIndex: Schema.Finite,
    containerRects: Schema.Record(Schema.String, RectSchema),
    itemRects: Schema.Record(Schema.String, RectSchema),
    pressedAt: Schema.Finite
  }),
  reduceMotion: Schema.Boolean,
  announcement: Schema.String
})

export const SortableContainersProps = Schema.Struct({
  containers: Schema.optional(Schema.Array(ContainerSchema)),
  controlled: Schema.optional(Schema.Boolean),
  disabled: Schema.optional(Schema.Boolean),
  activationDistance: Schema.optional(Schema.Finite),
  feedback: Schema.optional(FeedbackModeSchema),
  portalOverlay: Schema.optional(Schema.Boolean),
  ariaLabel: Schema.optional(Schema.String)
})

export const SortableContainersMessage = UiSchema.TaggedEnum({
  Pressed: {
    itemId: Schema.String,
    x: Schema.Finite,
    y: Schema.Finite,
    pointerType: Schema.optional(Schema.String),
    timeStamp: Schema.optional(Schema.Finite)
  },
  Moved: {
    x: Schema.Finite,
    y: Schema.Finite,
    timeStamp: Schema.optional(Schema.Finite)
  },
  Released: {},
  Cancelled: {},
  Picked: { itemId: Schema.String },
  MovedStep: { deltaX: Schema.Finite, deltaY: Schema.Finite },
  DelayElapsed: { epoch: Schema.Finite },
  MeasuredContainer: {
    epoch: Schema.Finite,
    containerId: Schema.String,
    rect: Schema.NullOr(RectSchema)
  },
  MeasuredItem: {
    epoch: Schema.Finite,
    itemId: Schema.String,
    rect: Schema.NullOr(RectSchema)
  },
  Settled: { generation: Schema.Finite },
  ChangedMotion: { reduce: Schema.Boolean },
  Ignored: {}
})

export const SortableContainersEvents = UiSchema.TaggedEnum({
  DragPending: {
    itemId: Schema.String,
    containerId: Schema.String,
    sensor: Schema.String
  },
  DragAborted: {
    itemId: Schema.String,
    containerId: Schema.String,
    reason: Schema.Literals(["tolerance", "released", "beforeDragStart"])
  },
  DragStarted: {
    itemId: Schema.String,
    containerId: Schema.String,
    input: Schema.Literals(["pointer", "keyboard"])
  },
  DragOver: {
    itemId: Schema.String,
    overContainerId: Schema.String,
    overIndex: Schema.Finite
  },
  DragEnded: {
    containers: Schema.Array(ContainerSchema),
    itemId: Schema.String,
    fromContainerId: Schema.String,
    toContainerId: Schema.String,
    fromIndex: Schema.Finite,
    toIndex: Schema.Finite,
    moved: Schema.Boolean
  },
  DragCancelled: {
    itemId: Schema.String,
    containerId: Schema.String
  }
})

export type SortableContainersMessageType = typeof SortableContainersMessage.Type
export type SortableContainersEventType = typeof SortableContainersEvents.Type

export interface CreateSortableContainersOptions {
  readonly name?: string
  readonly classPrefix?: string
  readonly collisionDetection?: CollisionDetection
  readonly modifiers?: ReadonlyArray<Modifier>
  readonly sensors?: ReadonlyArray<SensorDescriptor>
  readonly dropAnimation?: DropAnimationConfig
  readonly onBeforeDragStart?: MultiContainerOptions["onBeforeDragStart"]
  readonly now?: () => number
  readonly renderItem?: (
    h: Html.H<SortableContainersMessageType>,
    item: SortableItem,
    ctx: {
      readonly containerId: string
      readonly isDragging: boolean
      readonly classPrefix: string
    }
  ) =>
    | View.Content<SortableContainersMessageType>
    | ReadonlyArray<View.Content<SortableContainersMessageType>>
}

interface MappedMultiTransition {
  readonly event: SortableContainersEventType
  readonly announcement?: string
}

function mapMultiTransition(
  t: MultiContainerTransition,
  nextContainers: ReadonlyArray<Container>
): MappedMultiTransition {
  return MultiContainerTransition.$match(t, {
    Pending: (t): MappedMultiTransition => ({
      event: SortableContainersEvents.DragPending({
        itemId: t.itemId,
        containerId: t.containerId,
        sensor: t.sensor
      })
    }),
    Aborted: (t): MappedMultiTransition => ({
      event: SortableContainersEvents.DragAborted({
        itemId: t.itemId,
        containerId: t.containerId,
        reason: t.reason
      })
    }),
    Started: (t): MappedMultiTransition => ({
      event: SortableContainersEvents.DragStarted({
        itemId: t.itemId,
        containerId: t.containerId,
        input: t.input
      }),
      announcement: `Picked up ${t.itemId} in ${t.containerId}.`
    }),
    MovedOver: (t): MappedMultiTransition => ({
      event: SortableContainersEvents.DragOver({
        itemId: t.itemId,
        overContainerId: t.overContainerId,
        overIndex: t.overIndex
      }),
      announcement: `${t.itemId} over ${t.overContainerId} position ${t.overIndex + 1}.`
    }),
    Ended: (t): MappedMultiTransition => ({
      event: SortableContainersEvents.DragEnded({
        containers: nextContainers,
        itemId: t.itemId,
        fromContainerId: t.fromContainerId,
        toContainerId: t.toContainerId,
        fromIndex: t.fromIndex,
        toIndex: t.toIndex,
        moved: t.moved
      }),
      announcement: `Dropped ${t.itemId} in ${t.toContainerId} at position ${t.toIndex + 1}.`
    }),
    Cancelled: (t): MappedMultiTransition => ({
      event: SortableContainersEvents.DragCancelled({
        itemId: t.itemId,
        containerId: t.containerId
      }),
      announcement: `Cancelled dragging ${t.itemId}.`
    })
  })
}

const defaultContainerItemRender: NonNullable<CreateSortableContainersOptions["renderItem"]> = (
  h,
  item,
  ctx
) => defaultItemContent(h, item, ctx.classPrefix)

/**
 * Multi-container sortable component (Kanban columns, cross-list dragging,
 * empty container targets, and `accepts` filtering).
 */
export const createSortableContainers = (options: CreateSortableContainersOptions = {}) => {
  const name = options.name ?? "SortableContainers"
  const classPrefix = options.classPrefix ?? "effected-dnd"
  const sensors = options.sensors ?? [PointerSensor()]
  const now = options.now ?? Date.now
  const RootRef = Html.ref(`${name}.root`, "div")
  const ContainerRef = Html.ref(`${name}.container`, "div")
  const ItemRef = Html.ref(`${name}.item`, "li")
  const renderItem = options.renderItem ?? defaultContainerItemRender

  return Html.component({
    name,
    props: SortableContainersProps,
    model: SortableContainersModel,
    message: SortableContainersMessage,
    events: SortableContainersEvents
  }).make({
    init: ($) => ({
      containers: $.props.containers ?? [],
      drag: idleContainersDrag,
      reduceMotion: prefersReducedMotion(),
      announcement: ""
    }),

    update: ($, message) => {
      const currentContainers = (): ReadonlyArray<Container> =>
        $.props.controlled === true &&
        $.props.containers !== undefined &&
        $.model.drag.session.phase === "idle"
          ? $.props.containers
          : $.model.containers

      const follow = (event: MultiContainerEvent) => {
        const baseContainers = currentContainers()
        const sensorName = MultiContainerEvent.$is("Pressed")(event)
          ? (event.pointerType ?? "pointer")
          : $.model.drag.session.sensor
        const matched = sensors.find((s) => s.type === sensorName)
        const outcome = stepContainers(baseContainers, $.model.drag, event, {
          collisionDetection: options.collisionDetection,
          modifiers: options.modifiers,
          activationDistance: $.props.activationDistance,
          activationConstraint: matched?.activationConstraint,
          reduceMotion: $.model.reduceMotion || options.dropAnimation?.disabled === true,
          onBeforeDragStart: options.onBeforeDragStart
        })

        let announcement = $.model.announcement
        let keyboardDropId: string | undefined
        const events: Array<SortableContainersEventType> = []
        for (const t of outcome.transitions) {
          const mapped = mapMultiTransition(t, outcome.containers)
          events.push(mapped.event)
          if (mapped.announcement !== undefined) {
            announcement = mapped.announcement
          }
          if (MultiContainerTransition.$is("Ended")(t) && !t.pointer) {
            keyboardDropId = t.itemId
          }
        }

        let next = $.set({
          containers: outcome.containers,
          drag: outcome.drag,
          reduceMotion: $.model.reduceMotion,
          announcement
        })
        for (const ev of events) {
          next = next.emit(ev)
        }

        if (outcome.followUp === "measure") {
          const epoch = outcome.drag.session.epoch
          const commands = []
          for (const container of outcome.containers) {
            commands.push(
              HtmlCommand.measure(ContainerRef.at(container.id), (rect) =>
                SortableContainersMessage.MeasuredContainer({
                  epoch,
                  containerId: container.id,
                  rect: toSlot(rect)
                })
              )
            )
            for (const item of container.items) {
              commands.push(
                HtmlCommand.measure(ItemRef.at(item.id), (rect) =>
                  SortableContainersMessage.MeasuredItem({
                    epoch,
                    itemId: item.id,
                    rect: toSlot(rect)
                  })
                )
              )
            }
          }
          if (commands.length > 0) {
            return next.run(...commands)
          }
        }
        if (outcome.followUp === "settle") {
          const generation = outcome.drag.session.generation
          return next.run(
            HtmlCommand.waitForAnimations(RootRef, () =>
              SortableContainersMessage.Settled({ generation })
            )
          )
        }
        if (keyboardDropId !== undefined) {
          return next.run(
            HtmlCommand.focus(ItemRef.at(keyboardDropId), () => SortableContainersMessage.Ignored())
          )
        }
        return next
      }

      return SortableContainersMessage.match(message, {
        Pressed: (ev) => {
          if ($.props.disabled === true) {
            return $
          }
          const matched = matchSensor(sensors, {
            pointerType: ev.pointerType ?? "mouse",
            button: 0
          })
          if (matched === undefined) {
            return $
          }
          return follow({ ...ev, pointerType: matched.type })
        },
        Moved: (ev) => follow(ev),
        Released: (ev) => follow(ev),
        Cancelled: (ev) => follow(ev),
        Picked: (ev) =>
          $.props.disabled === true && $.model.drag.session.phase === "idle" ? $ : follow(ev),
        MovedStep: (ev) => follow(ev),
        DelayElapsed: (ev) => follow(ev),
        MeasuredContainer: (ev) => follow(ev),
        MeasuredItem: (ev) => follow(ev),
        Settled: ({ generation }) =>
          generation === $.model.drag.session.generation
            ? follow(MultiContainerEvent.Settled())
            : $,
        ChangedMotion: ({ reduce }) => $.evolve({ reduceMotion: reduce }),
        Ignored: () => $
      })
    },

    subscriptions: ({ model }) =>
      commonDragSubscriptions({
        phase: model.drag.session.phase,
        epoch: model.drag.session.epoch,
        sensor: model.drag.session.sensor,
        sensors,
        delayKeyPrefix: "dnd-containers-delay",
        onMotion: (reduce) => SortableContainersMessage.ChangedMotion({ reduce }),
        onDelay: (epoch) => SortableContainersMessage.DelayElapsed({ epoch }),
        onCancel: () => SortableContainersMessage.Cancelled()
      }),

    view: (h, model) => {
      const props = h.props
      const boardDisabled = props.disabled === true
      const feedback: FeedbackMode = props.feedback ?? "default"
      const { drag } = model
      const { session } = drag
      const moving = isActivePhase(session.phase)
      const containers =
        props.controlled === true && props.containers !== undefined && session.phase === "idle"
          ? props.containers
          : model.containers

      const columns = containers.map((container) => {
        const containerDisabled = boardDisabled || container.disabled === true
        const isOverContainer = moving && drag.overContainerId === container.id
        const rows = container.items.map((item) => {
          const itemDisabled = containerDisabled || item.disabled === true
          const isDragging = moving && drag.activeId === item.id
          const isPlaceholder = isDragging && feedback !== "none" && feedback !== "move"
          const isMovingInPlace = isDragging && feedback === "move"
          return h.li
            .key(item.id)
            .ref(ItemRef.at(item.id))
            .class(
              `${classPrefix}-item`,
              isPlaceholder && `${classPrefix}-placeholder`,
              isPlaceholder && feedback === "clone" && `${classPrefix}-clone-source`,
              isMovingInPlace && `${classPrefix}-moving-item`,
              isMovingInPlace &&
                session.pointer &&
                session.phase === "dragging" &&
                `${classPrefix}-no-transition`,
              itemDisabled && `${classPrefix}-disabled`
            )
            .attr("tabindex", itemDisabled ? undefined : "0")
            .attr("data-id", item.id)
            .attr("data-container-id", container.id)
            .attr("data-placeholder", isPlaceholder ? "true" : undefined)
            .style(isMovingInPlace ? { "--dnd-shift": `${session.x}px ${session.y}px` } : {})
            .on(
              "pointerdown",
              (event) =>
                !itemDisabled && session.phase === "idle" && event.button === 0
                  ? SortableContainersMessage.Pressed({
                      itemId: item.id,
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
                ? SortableContainersMessage.Moved({ x: event.x, y: event.y, timeStamp: now() })
                : undefined
            )
            .on("pointerup", () =>
              session.pointer && (session.phase === "pressed" || session.phase === "dragging")
                ? SortableContainersMessage.Released()
                : undefined
            )
            .on("pointercancel", () =>
              session.phase !== "idle" ? SortableContainersMessage.Cancelled() : undefined
            )
            .on(
              "keydown",
              ({ key }) => {
                if (
                  (key === " " || key === "Enter") &&
                  ((!itemDisabled && session.phase === "idle") ||
                    (!session.pointer && session.phase === "dragging" && drag.activeId === item.id))
                ) {
                  return SortableContainersMessage.Picked({ itemId: item.id })
                }
                if (!session.pointer && session.phase === "dragging" && drag.activeId === item.id) {
                  if (key === "ArrowDown") {
                    return SortableContainersMessage.MovedStep({ deltaX: 0, deltaY: 1 })
                  }
                  if (key === "ArrowUp") {
                    return SortableContainersMessage.MovedStep({ deltaX: 0, deltaY: -1 })
                  }
                  if (key === "ArrowRight") {
                    return SortableContainersMessage.MovedStep({ deltaX: 1, deltaY: 0 })
                  }
                  if (key === "ArrowLeft") {
                    return SortableContainersMessage.MovedStep({ deltaX: -1, deltaY: 0 })
                  }
                }
                if (key === "Escape" && session.phase !== "idle") {
                  return SortableContainersMessage.Cancelled()
                }
                return undefined
              },
              { preventDefault: true }
            )
            .children(renderItem(h, item, { containerId: container.id, isDragging, classPrefix }))
        })

        return h.div
          .key(container.id)
          .ref(ContainerRef.at(container.id))
          .class(
            `${classPrefix}-container`,
            isOverContainer && `${classPrefix}-container-over`,
            containerDisabled && `${classPrefix}-disabled`
          )
          .attr("data-container-id", container.id)
          .attr("data-over", isOverContainer ? "true" : undefined)
          .children(
            container.label !== undefined
              ? h.h3.class(`${classPrefix}-container-title`).children(container.label)
              : undefined,
            h.ul
              .class(`${classPrefix}-list`)
              .attr("aria-label", container.label ?? container.id)
              .children(rows)
          )
      })

      const activeLocation =
        drag.activeId !== null ? findItemLocation(containers, drag.activeId) : undefined
      const activeContainer =
        activeLocation !== undefined ? containers[activeLocation.containerIndex] : undefined
      const activeItem =
        activeLocation !== undefined ? activeContainer?.items[activeLocation.itemIndex] : undefined
      const overlay =
        activeItem !== undefined && activeContainer !== undefined
          ? renderDragOverlay({
              h,
              key: `${name}-overlay`,
              phase: session.phase,
              pointer: session.pointer,
              x: session.x,
              y: session.y,
              sourceRect: drag.itemRects[activeItem.id] ?? null,
              classPrefix,
              feedback,
              dropAnimation: options.dropAnimation,
              portal: props.portalOverlay,
              content: renderItem(h, activeItem, {
                containerId: activeContainer.id,
                isDragging: true,
                classPrefix
              })
            })
          : undefined

      return h.div
        .ref(RootRef)
        .class(classPrefix, `${classPrefix}-containers`, moving && `${classPrefix}-dragging`)
        .attr("role", "region")
        .attr("aria-label", props.ariaLabel ?? "Sortable containers")
        .attr("data-phase", session.phase)
        .children(
          columns,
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

export const SortableContainers = createSortableContainers()
