/**
 * A headless multi-container sortable, such as Kanban columns: items move
 * within and across containers, into empty ones, and only where `accepts`
 * allows. The consumer owns `containers`: a drop that changes them emits
 * `MovedItem`, which `moveBetweenContainers` applies.
 *
 * @since 0.1.0
 */
import { Command, Renderer, UiSchema } from "effect/ui"
import type { Component, View } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { DirectionProvider } from "effect/ui/kit"
import { Match, Predicate, Schema } from "effect"
import type { CollisionDetection } from "../domain/collision.ts"
import {
  MultiContainerEvent,
  canDropInContainer,
  findItemLocation,
  idleContainersDrag,
  restContainers,
  stepContainers
} from "../domain/containers.ts"
import type { MultiContainerOptions, MultiContainerTransition } from "../domain/containers.ts"
import { isActivePhase } from "../domain/drag.ts"
import type { Modifier } from "../domain/modifiers.ts"
import {
  ContainerSchema,
  DragSessionSchema,
  FeedbackModeSchema,
  RectSchema
} from "../domain/schema.ts"
import type { FeedbackMode, Phase, SortableItem } from "../domain/schema.ts"
import { PointerSensor, matchSensor, multiContainerKeyboardCoordinates } from "../domain/sensors.ts"
import type { SensorDescriptor } from "../domain/sensors.ts"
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
  measure,
  waitForAnimations
} from "./shared.ts"

/**
 * What a `SortableContainers`' `status` part should say, as data for the
 * consumer to phrase. `position` is 1-based.
 */
export const SortableContainersAnnouncement = UiSchema.TaggedEnum({
  PickedUp: { itemId: Schema.String, containerId: Schema.String },
  Moved: { itemId: Schema.String, containerId: Schema.String, position: Schema.Finite },
  Dropped: { itemId: Schema.String, containerId: Schema.String, position: Schema.Finite },
  Cancelled: { itemId: Schema.String, containerId: Schema.String }
})
export type SortableContainersAnnouncement = typeof SortableContainersAnnouncement.Type

/** Drag-session state only: the containers live in the parent's props. */
export const SortableContainersModel = Schema.Struct({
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
  announcement: Schema.NullOr(SortableContainersAnnouncement)
})
export type SortableContainersModel = typeof SortableContainersModel.Type

export const SortableContainersProps = Schema.Struct({
  containers: Schema.Array(ContainerSchema),
  disabled: Schema.optional(Schema.Boolean),
  activationDistance: Schema.optional(Schema.Finite),
  feedback: Schema.optional(FeedbackModeSchema),
  portalOverlay: Schema.optional(Schema.Boolean)
})
export type SortableContainersProps = typeof SortableContainersProps.Type

export const SortableContainersMessage = UiSchema.TaggedEnum({
  PressedItem: {
    itemId: Schema.String,
    x: Schema.Finite,
    y: Schema.Finite,
    pointerType: Schema.String
  },
  MovedPointer: { x: Schema.Finite, y: Schema.Finite },
  ReleasedPointer: {},
  CancelledPointer: {},
  PressedKey: { itemId: Schema.String, key: Schema.String },
  PressedEscape: {},
  ElapsedActivationDelay: { epoch: Schema.Finite },
  CompletedMeasureContainer: {
    epoch: Schema.Finite,
    containerId: Schema.String,
    rect: Schema.NullOr(RectSchema)
  },
  CompletedMeasureItem: {
    epoch: Schema.Finite,
    itemId: Schema.String,
    rect: Schema.NullOr(RectSchema)
  },
  CompletedWaitForAnimations: { generation: Schema.Finite },
  ChangedMotionPreference: { reduce: Schema.Boolean },
  ChangedProps: {}
})

/**
 * What a `SortableContainers` emits: the drag's lifecycle, and `MovedItem`,
 * which asks the parent to move the item from `fromContainerId` at
 * `fromIndex` to `toContainerId` at `toIndex`. Apply it with
 * `moveBetweenContainers`. `MovedItem` follows `Dropped` only when the drop
 * changes the containers.
 */
export const SortableContainersEvents = UiSchema.TaggedEnum({
  HeldItem: {
    itemId: Schema.String,
    containerId: Schema.String,
    sensor: Schema.String
  },
  AbortedDrag: {
    itemId: Schema.String,
    containerId: Schema.String,
    reason: Schema.Literals(["tolerance", "released", "beforeDragStart"])
  },
  StartedDrag: {
    itemId: Schema.String,
    containerId: Schema.String,
    input: Schema.Literals(["pointer", "keyboard"])
  },
  MovedOver: {
    itemId: Schema.String,
    overContainerId: Schema.String,
    overIndex: Schema.Finite
  },
  Dropped: {
    itemId: Schema.String,
    fromContainerId: Schema.String,
    toContainerId: Schema.String,
    fromIndex: Schema.Finite,
    toIndex: Schema.Finite
  },
  MovedItem: {
    itemId: Schema.String,
    fromContainerId: Schema.String,
    toContainerId: Schema.String,
    fromIndex: Schema.Finite,
    toIndex: Schema.Finite
  },
  CancelledDrag: {
    itemId: Schema.String,
    containerId: Schema.String
  }
})

export type SortableContainersMessageType = typeof SortableContainersMessage.Type
export type SortableContainersEventType = typeof SortableContainersEvents.Type

/**
 * - `active`: the dragged item and its container while a drag is active.
 * - `over`: the container and 0-based index it would land at.
 * - `overlayVisible`: whether to draw `overlay`.
 * - `announcement`: what `status` should say, for the consumer to phrase.
 */
export interface SortableContainersParts {
  readonly phase: Phase
  readonly dragging: boolean
  readonly active: { readonly item: SortableItem; readonly containerId: string } | undefined
  readonly over: { readonly containerId: string; readonly index: number } | undefined
  readonly overlayVisible: boolean
  readonly announcement: SortableContainersAnnouncement | undefined
  readonly root: View.Part<string, []>
  readonly container: <B extends Keyed>(options: {
    readonly element: B
    readonly id: string
  }) => ReturnType<B["attr"]>
  readonly list: View.Part<string, []>
  readonly item: <B extends Keyed>(options: {
    readonly element: B
    readonly id: string
  }) => ReturnType<B["attr"]>
  readonly overlay: <B extends Keyed>(element: B) => ReturnType<B["attr"]>
  readonly status: View.Part<string, []>
}

export type SortableContainersComponent = Component.Headless<
  SortableContainersProps,
  SortableContainersEventType,
  SortableContainersParts,
  never,
  never,
  never,
  never,
  never,
  never,
  SortableContainersModel,
  SortableContainersMessageType
>

export interface CreateSortableContainersOptions {
  readonly name?: string
  readonly classPrefix?: string
  readonly collisionDetection?: CollisionDetection
  readonly modifiers?: ReadonlyArray<Modifier>
  readonly sensors?: ReadonlyArray<SensorDescriptor>
  readonly dropAnimation?: DropAnimationConfig
  readonly onBeforeDragStart?: MultiContainerOptions["onBeforeDragStart"]
}

interface MappedMultiTransition {
  readonly events: ReadonlyArray<SortableContainersEventType>
  readonly announcement?: SortableContainersAnnouncement
}

function mapMultiTransition(t: MultiContainerTransition): MappedMultiTransition {
  return Match.typeTags<MultiContainerTransition, MappedMultiTransition>()({
    Pending: ({ containerId, itemId, sensor }) => ({
      events: [SortableContainersEvents.HeldItem({ itemId, containerId, sensor })]
    }),
    Aborted: ({ containerId, itemId, reason }) => ({
      events: [SortableContainersEvents.AbortedDrag({ itemId, containerId, reason })]
    }),
    Started: ({ containerId, input, itemId }) => ({
      events: [SortableContainersEvents.StartedDrag({ itemId, containerId, input })],
      announcement: SortableContainersAnnouncement.PickedUp({ itemId, containerId })
    }),
    MovedOver: ({ itemId, overContainerId, overIndex }) => ({
      events: [SortableContainersEvents.MovedOver({ itemId, overContainerId, overIndex })],
      announcement: SortableContainersAnnouncement.Moved({
        itemId,
        containerId: overContainerId,
        position: overIndex + 1
      })
    }),
    Ended: ({ fromContainerId, fromIndex, itemId, moved, toContainerId, toIndex }) => {
      const move = { itemId, fromContainerId, toContainerId, fromIndex, toIndex }
      return {
        events: moved
          ? [SortableContainersEvents.Dropped(move), SortableContainersEvents.MovedItem(move)]
          : [SortableContainersEvents.Dropped(move)],
        announcement: SortableContainersAnnouncement.Dropped({
          itemId,
          containerId: toContainerId,
          position: toIndex + 1
        })
      }
    },
    Cancelled: ({ containerId, itemId }) => ({
      events: [SortableContainersEvents.CancelledDrag({ itemId, containerId })],
      announcement: SortableContainersAnnouncement.Cancelled({ itemId, containerId })
    })
  })(t)
}

/** Whether the dragged item left its source place under an active session. */
const outdated = (model: SortableContainersModel, props: SortableContainersProps): boolean => {
  const { drag } = model
  if (drag.session.phase === "idle") {
    return false
  }
  const location =
    drag.activeId === null ? undefined : findItemLocation(props.containers, drag.activeId)
  return (
    location === undefined ||
    location.containerId !== drag.sourceContainerId ||
    location.itemIndex !== drag.sourceIndex
  )
}

const changedProps = changedPropsSubscription(SortableContainersMessage.ChangedProps())

export const createSortableContainers = (
  options: CreateSortableContainersOptions = {}
): SortableContainersComponent => {
  const name = options.name ?? "SortableContainers"
  const classPrefix = options.classPrefix ?? "effected-dnd"
  const sensors = options.sensors ?? [PointerSensor()]
  const keyboardSensor = sensors.find((s) => s.type === "keyboard")
  const RootRef = Renderer.ref(`${name}.root`)
  const ContainerRef = Renderer.ref(`${name}.container`)
  const ItemRef = Renderer.ref(`${name}.item`)

  return Html.component({
    name,
    props: SortableContainersProps,
    model: SortableContainersModel,
    message: SortableContainersMessage,
    events: SortableContainersEvents,
    restore: false,
    reads: {
      provider: { provider: DirectionProvider, optional: true }
    }
  }).make({
    init: () => ({
      drag: idleContainersDrag,
      reduceMotion: false,
      announcement: null
    }),

    update: ($, message) => {
      const { containers } = $.props

      // End a stale session before handling the message.
      if (outdated($.model, $.props)) {
        const { drag } = $.model
        const next = $.evolve({ drag: restContainers(drag) })
        return isActivePhase(drag.session.phase) &&
          drag.activeId !== null &&
          drag.sourceContainerId !== null
          ? next.emit(
              SortableContainersEvents.CancelledDrag({
                itemId: drag.activeId,
                containerId: drag.sourceContainerId
              })
            )
          : next
      }

      const follow = (event: MultiContainerEvent) => {
        const sensorName = MultiContainerEvent.$is("Pressed")(event)
          ? (event.pointerType ?? "pointer")
          : $.model.drag.session.sensor
        const matched = sensors.find((s) => s.type === sensorName)
        const outcome = stepContainers(containers, $.model.drag, event, {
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
          const mapped = mapMultiTransition(t)
          events.push(...mapped.events)
          announcement = mapped.announcement ?? announcement
          if (Predicate.isTagged(t, "Ended") && !t.pointer) {
            keyboardDropId = t.itemId
          }
        }

        const next = $.evolve({ drag: outcome.drag, announcement }).emit(...events)

        if (outcome.followUp === "measure") {
          const epoch = outcome.drag.session.epoch
          const commands = containers.flatMap((container) => [
            measure(ContainerRef.at(container.id), (rect) =>
              SortableContainersMessage.CompletedMeasureContainer({
                epoch,
                containerId: container.id,
                rect
              })
            ),
            ...container.items.map((item) =>
              measure(ItemRef.at(item.id), (rect) =>
                SortableContainersMessage.CompletedMeasureItem({
                  epoch,
                  itemId: item.id,
                  rect
                })
              )
            )
          ])
          if (commands.length > 0) {
            return next.run(...commands)
          }
        }
        if (outcome.followUp === "settle") {
          const generation = outcome.drag.session.generation
          return next.run(
            waitForAnimations(RootRef, () =>
              SortableContainersMessage.CompletedWaitForAnimations({ generation })
            )
          )
        }
        if (keyboardDropId !== undefined) {
          return next.run(
            HtmlCommand.Focus.make({ ref: ItemRef.at(keyboardDropId) }).pipe(Command.asNoop)
          )
        }
        return next
      }

      /** The step a keyboard drag takes for `key`, from the keyboard sensor's coordinates. */
      const keyStep = (key: string) => {
        const { drag } = $.model
        const containerId = drag.overContainerId ?? drag.sourceContainerId
        if (containerId === null) {
          return undefined
        }
        const coordinateGetter =
          keyboardSensor?.coordinateGetter ?? multiContainerKeyboardCoordinates
        const container = containers.find((c) => c.id === containerId)
        const activeLoc =
          drag.activeId === null ? undefined : findItemLocation(containers, drag.activeId)
        const activeItem =
          activeLoc === undefined
            ? undefined
            : containers[activeLoc.containerIndex]?.items[activeLoc.itemIndex]
        const eligibleIds =
          activeItem === undefined
            ? containers.map((c) => c.id)
            : containers.filter((c) => canDropInContainer(activeItem, c)).map((c) => c.id)
        const itemCount =
          container === undefined
            ? 0
            : containerId === drag.sourceContainerId
              ? container.items.length
              : container.items.length + 1
        const target = coordinateGetter({
          key,
          activeIndex: drag.sourceIndex,
          overIndex: drag.overIndex,
          rects: [],
          axis: "vertical",
          count: itemCount,
          containerIds: eligibleIds,
          rtl: $.reads.provider?.direction === "rtl",
          containerId
        })
        if (target === undefined) {
          return undefined
        }
        if (target.containerId !== undefined && target.containerId !== containerId) {
          const from = eligibleIds.indexOf(containerId)
          const to = eligibleIds.indexOf(target.containerId)
          if (from === -1 || to === -1) {
            return undefined
          }
          return { deltaX: Math.sign(to - from), deltaY: 0 }
        }
        return { deltaX: 0, deltaY: target.overIndex - drag.overIndex }
      }

      const pressedKey = (itemId: string, key: string) => {
        if (key === " " || key === "Enter") {
          return $.props.disabled === true && $.model.drag.session.phase === "idle"
            ? $
            : follow(MultiContainerEvent.Picked({ itemId }))
        }
        if (key === "Escape") {
          return follow(MultiContainerEvent.Cancelled())
        }
        const { drag } = $.model
        if (drag.session.phase !== "dragging" || drag.session.pointer || drag.activeId !== itemId) {
          return $
        }
        const step = keyStep(key)
        return step === undefined || (step.deltaX === 0 && step.deltaY === 0)
          ? $
          : follow(MultiContainerEvent.MovedStep(step))
      }

      return SortableContainersMessage.match(message, {
        PressedItem: ({ itemId, x, y, pointerType }) => {
          if ($.props.disabled === true) {
            return $
          }
          const matched = matchSensor(sensors, { pointerType, button: 0 })
          return matched === undefined
            ? $
            : follow(MultiContainerEvent.Pressed({ itemId, x, y, pointerType: matched.type }))
        },
        MovedPointer: ({ x, y }) => follow(MultiContainerEvent.Moved({ x, y })),
        ReleasedPointer: () => follow(MultiContainerEvent.Released()),
        CancelledPointer: () => follow(MultiContainerEvent.Cancelled()),
        PressedEscape: () => follow(MultiContainerEvent.Cancelled()),
        PressedKey: ({ itemId, key }) => pressedKey(itemId, key),
        ElapsedActivationDelay: ({ epoch }) => follow(MultiContainerEvent.DelayElapsed({ epoch })),
        CompletedMeasureContainer: ({ containerId, epoch, rect }) =>
          follow(MultiContainerEvent.MeasuredContainer({ containerId, epoch, rect })),
        CompletedMeasureItem: ({ epoch, itemId, rect }) =>
          follow(MultiContainerEvent.MeasuredItem({ epoch, itemId, rect })),
        CompletedWaitForAnimations: ({ generation }) =>
          generation === $.model.drag.session.generation
            ? follow(MultiContainerEvent.Settled())
            : $,
        ChangedMotionPreference: ({ reduce }) => $.evolve({ reduceMotion: reduce }),
        // Handled by the `outdated` check above.
        ChangedProps: () => $
      })
    },

    subscriptions: ({ model, props }) => [
      ...commonDragSubscriptions<SortableContainersMessageType>({
        phase: model.drag.session.phase,
        epoch: model.drag.session.epoch,
        sensor: model.drag.session.sensor,
        sensors,
        delayKey: `${name}-activation-delay`,
        onMotionPreference: (reduce) =>
          SortableContainersMessage.ChangedMotionPreference({ reduce }),
        onActivationDelay: (epoch) => SortableContainersMessage.ElapsedActivationDelay({ epoch }),
        onEscape: () => SortableContainersMessage.PressedEscape(),
        onPointerCancel: () => SortableContainersMessage.CancelledPointer()
      }),
      outdated(model, props) && changedProps
    ],

    parts: (p, model) => {
      const props = p.props
      const { containers } = props
      const boardDisabled = props.disabled === true
      const feedback: FeedbackMode = props.feedback ?? "default"
      const drag = outdated(model, props) ? restContainers(model.drag) : model.drag
      const { session } = drag
      const moving = isActivePhase(session.phase)
      const findContainer = lookup(name, containers)
      const placed = containers.flatMap((container) =>
        container.items.map((item) => ({ id: item.id, item, container }))
      )
      const locate = lookup(name, placed)

      const activeFound = placed.find(({ item }) => item.id === drag.activeId)
      const active =
        moving && activeFound !== undefined
          ? { item: activeFound.item, containerId: activeFound.container.id }
          : undefined

      const itemPart = p.part((b, id: string) => {
        const { container, item } = locate(id).entry
        const disabled = boardDisabled || container.disabled === true || item.disabled === true
        const isDragging = moving && drag.activeId === id
        const placeholder = isDragging && feedback !== "none" && feedback !== "move"
        const movingInPlace = isDragging && feedback === "move"
        const keyboardDragging =
          !session.pointer && session.phase === "dragging" && drag.activeId === id
        const own = withOwnStyle(
          b
            .attrs({
              class: classes(
                `${classPrefix}-item`,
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
              "aria-roledescription": "sortable",
              "aria-disabled": flag(disabled),
              "data-id": id,
              "data-container-id": container.id,
              "data-dragging": flag(isDragging),
              "data-placeholder": flag(placeholder)
            })
            .ref(ItemRef.at(id)),
          { "--dnd-shift": movingInPlace ? `${session.x}px ${session.y}px` : undefined }
        )
        return withDragHandlers(
          own,
          { phase: session.phase, pointer: session.pointer, disabled, keyboardDragging },
          {
            pressed: (press) => SortableContainersMessage.PressedItem({ itemId: id, ...press }),
            moved: (x, y) => SortableContainersMessage.MovedPointer({ x, y }),
            released: () => SortableContainersMessage.ReleasedPointer(),
            cancelled: () => SortableContainersMessage.CancelledPointer(),
            key: (key) => SortableContainersMessage.PressedKey({ itemId: id, key })
          }
        )
      })

      const containerPart = p.part((b, id: string) => {
        const container = findContainer(id).entry
        const disabled = boardDisabled || container.disabled === true
        const isOver = moving && drag.overContainerId === id
        return b
          .attrs({
            class: classes(
              `${classPrefix}-container`,
              isOver && `${classPrefix}-container-over`,
              disabled && `${classPrefix}-disabled`
            ),
            "data-container-id": id,
            "data-over": flag(isOver)
          })
          .ref(ContainerRef.at(id))
      })

      const overlayPart = p.part((b) =>
        overlayAttributes(b, {
          classPrefix,
          session,
          sourceRect: drag.activeId === null ? null : (drag.itemRects[drag.activeId] ?? null),
          feedback,
          dropAnimation: options.dropAnimation,
          portal: props.portalOverlay === true
        })
      )

      return {
        phase: session.phase,
        dragging: moving,
        active,
        over:
          moving && drag.overContainerId !== null
            ? { containerId: drag.overContainerId, index: drag.overIndex }
            : undefined,
        overlayVisible:
          active !== undefined &&
          drag.itemRects[active.item.id] !== undefined &&
          feedback !== "none" &&
          feedback !== "move",
        announcement: model.announcement ?? undefined,
        root: p.part((b) =>
          b
            .attrs({
              class: classes(
                classPrefix,
                `${classPrefix}-containers`,
                moving && `${classPrefix}-dragging`
              ),
              "data-phase": session.phase
            })
            .ref(RootRef)
        ),
        container: keyedById(containerPart),
        list: p.part((b) => b.attrs({ class: `${classPrefix}-list` })),
        item: keyedById(itemPart),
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

export const SortableContainers: SortableContainersComponent = createSortableContainers()
