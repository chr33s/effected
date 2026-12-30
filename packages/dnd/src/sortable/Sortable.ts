/**
 * A headless sortable list. The consumer owns the order: `Sortable` reads
 * `items`, emits `Reordered` when a drag changes it, and returns parts the
 * consumer draws with its own `h`.
 *
 * @since 0.1.0
 */
import { Command, Renderer, UiSchema, View } from "effect/ui"
import type { Component } from "effect/ui"
import { Html, HtmlCommand, HtmlSubscription } from "effect/ui/html"
import { DirectionProvider } from "effect/ui/kit"
import { Match, Predicate, Schema } from "effect"
import {
  classes,
  flag,
  lookup,
  isScrollPayload,
  keyedAs,
  keyedById,
  withDragHandlers,
  withOwnStyle
} from "../components/parts.ts"
import type { Keyed } from "../components/parts.ts"
import { overlayAttributes } from "../components/overlay.ts"
import {
  ScrollTo,
  changedPropsSubscription,
  commonDragSubscriptions,
  measure,
  waitForAnimations
} from "../components/shared.ts"
import { computeAutoScroll, computeVirtualWindow, virtualSlotAt } from "../domain/autoscroll.ts"
import type { AutoScrollOptions } from "../domain/autoscroll.ts"
import type { CollisionDetection } from "../domain/collision.ts"
import {
  DEFAULT_ACTIVATION,
  DEFAULT_STRIDE,
  DragEvent,
  filled,
  idleDrag,
  isActivePhase,
  reorderMultiple,
  rest,
  slotShift,
  step,
  strategyShifts
} from "../domain/drag.ts"
import type { DragOptions, DragTransition, Outcome } from "../domain/drag.ts"
import type { Modifier } from "../domain/modifiers.ts"
import {
  AxisSchema,
  DndItemSchema,
  DragStateSchema,
  FeedbackModeSchema,
  MeasuringStrategySchema,
  SlotSchema
} from "../domain/schema.ts"
import type { Axis, DragState, FeedbackMode, Phase, SortableItem } from "../domain/schema.ts"
import {
  KeyboardSensor,
  PointerSensor,
  gridKeyboardCoordinates,
  matchSensor,
  sortableKeyboardCoordinates
} from "../domain/sensors.ts"
import type { SensorDescriptor } from "../domain/sensors.ts"
import type {
  AnimateLayoutChanges,
  DropAnimationConfig,
  SortingStrategy
} from "../domain/strategies.ts"
import { SortableEvents, SortableMessage } from "./messages.ts"
import type { SortableEventType, SortableMessageType } from "./messages.ts"

const announcementFields = {
  id: Schema.String,
  from: Schema.Finite,
  position: Schema.Finite,
  count: Schema.Finite
}

/**
 * What a `Sortable`'s `status` part should say, as data for the consumer to
 * phrase in the user's language: `PickedUp` when a drag starts, `Moved` as
 * its landing place changes, `Dropped` and `Cancelled` once it ends. `id` is
 * the dragged row, `from` its 1-based position when the drag started,
 * `position` the 1-based position it would land at (or did), and `count`
 * the number of rows.
 */
export const SortableAnnouncement = UiSchema.TaggedEnum({
  PickedUp: announcementFields,
  Moved: announcementFields,
  Dropped: announcementFields,
  Cancelled: announcementFields
})

export type SortableAnnouncement = typeof SortableAnnouncement.Type

/** Drag-session state only: the order lives in the parent's `items`. */
export const SortableModel = Schema.Struct({
  drag: DragStateSchema,
  activeId: Schema.NullOr(Schema.String),
  reduceMotion: Schema.Boolean,
  announcement: Schema.NullOr(SortableAnnouncement),
  scrollTop: Schema.Finite,
  scrollLeft: Schema.Finite,
  listRect: Schema.NullOr(SlotSchema)
})
export type SortableModel = typeof SortableModel.Type

/**
 * `items` is the order the parent owns. A drag that changes it emits
 * `Reordered`, and the list shows whatever order `items` has next.
 */
export const SortableProps = Schema.Struct({
  items: Schema.Array(DndItemSchema),
  axis: Schema.optional(AxisSchema),
  disabled: Schema.optional(Schema.Boolean),
  activationDistance: Schema.optional(Schema.Finite),
  fallbackStride: Schema.optional(Schema.Finite),
  lockAxis: Schema.optional(Schema.Boolean),
  gap: Schema.optional(Schema.String),
  handle: Schema.optional(Schema.Boolean),
  feedback: Schema.optional(FeedbackModeSchema),
  measuringStrategy: Schema.optional(MeasuringStrategySchema),
  selectedIds: Schema.optional(Schema.Array(Schema.String)),
  portalOverlay: Schema.optional(Schema.Boolean),
  autoScroll: Schema.optional(Schema.Boolean),
  virtualItemHeight: Schema.optional(Schema.Finite),
  virtualViewportHeight: Schema.optional(Schema.Finite),
  virtualOverscan: Schema.optional(Schema.Finite)
})
export type SortableProps = typeof SortableProps.Type

/**
 * - `phase`: the drag phase, `"idle"` between drags.
 * - `dragging`: whether a drag is active, dropping or restoring.
 * - `active`: the dragged item while `dragging`.
 * - `count`: how many rows move together, more than 1 for a selection.
 * - `overlayVisible`: whether to draw `overlay`, from `feedback` and the
 *   measured source row.
 * - `announcement`: what `status` should say, for the consumer to phrase.
 * - `visible`: the items to draw, the virtual window when virtualized.
 */
export interface SortableParts {
  readonly phase: Phase
  readonly dragging: boolean
  readonly active: SortableItem | undefined
  readonly count: number
  readonly overlayVisible: boolean
  readonly announcement: SortableAnnouncement | undefined
  readonly visible: ReadonlyArray<SortableItem>
  readonly root: View.Part<string, []>
  readonly list: View.Part<string, []>
  readonly item: <B extends Keyed>(options: {
    readonly element: B
    readonly id: string
  }) => ReturnType<B["attr"]>
  readonly handle: <B extends View.PartTarget<"button">>(options: {
    readonly element: B
    readonly id: string
  }) => ReturnType<B["attr"]>
  readonly overlay: <B extends Keyed>(element: B) => ReturnType<B["attr"]>
  readonly badge: View.Part<string, []>
  readonly description: View.Part<string, []>
  readonly status: View.Part<string, []>
}

export type SortableComponent = Component.Headless<
  SortableProps,
  SortableEventType,
  SortableParts,
  never,
  never,
  never,
  never,
  never,
  never,
  SortableModel,
  SortableMessageType
>

export const defaultScreenReaderInstructions =
  "To pick up a sortable item, press space or enter. While dragging, use the arrow keys to move the item. Press space or enter again to drop, or press escape to cancel."

export interface CreateSortableOptions {
  readonly name?: string
  readonly classPrefix?: string
  readonly sensors?: ReadonlyArray<SensorDescriptor>
  readonly collisionDetection?: CollisionDetection
  readonly modifiers?: ReadonlyArray<Modifier>
  readonly strategy?: SortingStrategy
  readonly animateLayoutChanges?: AnimateLayoutChanges
  readonly dropAnimation?: DropAnimationConfig
  readonly autoScroll?: AutoScrollOptions
  readonly onBeforeDragStart?: DragOptions["onBeforeDragStart"]
}

interface MappedTransition {
  readonly events: ReadonlyArray<SortableEventType>
  readonly announcement?: SortableAnnouncement
}

const virtualWindowOf = (scrollTop: number, count: number, props: SortableProps) => {
  if (props.virtualItemHeight === undefined || props.virtualViewportHeight === undefined) {
    return undefined
  }
  return computeVirtualWindow(scrollTop, count, {
    itemHeight: props.virtualItemHeight,
    viewportHeight: props.virtualViewportHeight,
    overscan: props.virtualOverscan
  })
}

const selectedIndicesOf = (
  items: ReadonlyArray<SortableItem>,
  selectedIds: ReadonlyArray<string> | undefined,
  activeIndex: number
): ReadonlyArray<number> | undefined => {
  if (selectedIds === undefined || selectedIds.length <= 1) {
    return undefined
  }
  const activeItem = items[activeIndex]
  if (activeItem === undefined || !selectedIds.includes(activeItem.id)) {
    return undefined
  }
  const set = new Set(selectedIds)
  const indices = items.flatMap((item, index) => (set.has(item.id) ? [index] : []))
  return indices.length > 1 ? indices : undefined
}

/** Whether `items` changed under an active session, so its indices no longer hold. */
const outdated = (model: SortableModel, props: SortableProps): boolean =>
  model.drag.phase !== "idle" &&
  (props.items.length !== model.drag.slots.length ||
    props.items[model.drag.from]?.id !== model.activeId)

const changedProps = changedPropsSubscription(SortableMessage.ChangedProps())

export const createSortable = (options: CreateSortableOptions = {}): SortableComponent => {
  const name = options.name ?? "Sortable"
  const classPrefix = options.classPrefix ?? "effected-dnd"
  const sensors = options.sensors ?? [PointerSensor(), KeyboardSensor()]
  const keyboardSensor = sensors.find((s) => s.type === "keyboard")

  const List = Renderer.ref(`${name}.list`)
  const Row = Renderer.ref(`${name}.row`)
  const Handle = Html.ref(`${name}.handle`, "button")

  /** The index a keyboard drag moves to for `key`, or `undefined` when `key` doesn't move it. */
  const keyboardTarget = (
    key: string,
    drag: DragState,
    count: number,
    axis: Axis,
    rtl: boolean
  ): number | undefined => {
    const coordinateGetter =
      keyboardSensor?.coordinateGetter ??
      (axis === "both" ? gridKeyboardCoordinates : sortableKeyboardCoordinates)
    return coordinateGetter({
      key,
      activeIndex: drag.from,
      overIndex: drag.over,
      rects: filled(drag.slots) ?? [],
      axis,
      count,
      rtl
    })?.overIndex
  }

  const resolveDragOptions = (
    props: SortableProps,
    activeIndex: number,
    sensorName: string,
    reduceMotion: boolean,
    selectedIds: ReadonlyArray<string> | undefined
  ): DragOptions => {
    const matched = sensors.find((s) => s.type === sensorName)
    return {
      axis: props.axis ?? "vertical",
      activationDistance: props.activationDistance ?? DEFAULT_ACTIVATION,
      fallbackStride: props.fallbackStride ?? DEFAULT_STRIDE,
      lockAxis: props.lockAxis ?? false,
      reduceMotion: reduceMotion || options.dropAnimation?.disabled === true,
      disabled: props.disabled === true,
      activationConstraint: matched?.activationConstraint,
      collisionDetection: options.collisionDetection,
      modifiers: options.modifiers,
      strategy: options.strategy,
      measuringStrategy: props.measuringStrategy,
      feedback: props.feedback,
      onBeforeDragStart: options.onBeforeDragStart,
      selectedIndices: selectedIndicesOf(props.items, selectedIds, activeIndex)
    }
  }

  return Html.component({
    name,
    props: SortableProps,
    model: SortableModel,
    message: SortableMessage,
    events: SortableEvents,
    restore: false,
    reads: {
      provider: { provider: DirectionProvider, optional: true }
    }
  }).make({
    init: () => ({
      drag: idleDrag,
      activeId: null,
      reduceMotion: false,
      announcement: null,
      scrollTop: 0,
      scrollLeft: 0,
      listRect: null
    }),

    update: ($, message) => {
      const { items } = $.props
      const count = items.length
      const axis = $.props.axis ?? "vertical"
      const rtl = $.reads.provider?.direction === "rtl"
      const autoScrollEnabled = $.props.autoScroll === true || options.autoScroll?.enabled === true

      // End a stale session before handling the message.
      if (outdated($.model, $.props)) {
        const { activeId, drag } = $.model
        const next = $.evolve({ drag: rest(drag), activeId: null, listRect: null })
        return isActivePhase(drag.phase) && activeId !== null
          ? next.emit(SortableEvents.CancelledDrag({ id: activeId, index: drag.from }))
          : next
      }

      const announce = (
        make: (fields: {
          readonly id: string
          readonly from: number
          readonly position: number
          readonly count: number
        }) => SortableAnnouncement,
        id: string,
        from: number,
        at: number
      ): SortableAnnouncement => make({ id, from: from + 1, position: at + 1, count })

      const held = (index: number) => items[index]?.id

      const mapTransition = (
        transition: DragTransition,
        dragOptions: DragOptions
      ): MappedTransition => {
        return Match.typeTags<DragTransition, MappedTransition>()({
          Pending: ({ index, sensor }) => {
            const id = held(index)
            return {
              events: id === undefined ? [] : [SortableEvents.HeldItem({ id, index, sensor })]
            }
          },
          Aborted: ({ index, reason }) => {
            const id = held(index)
            return {
              events: id === undefined ? [] : [SortableEvents.AbortedDrag({ id, index, reason })]
            }
          },
          Started: ({ index, input }) => {
            const id = held(index)
            return id === undefined
              ? { events: [] }
              : {
                  events: [SortableEvents.StartedDrag({ id, index, input })],
                  announcement: announce(SortableAnnouncement.PickedUp, id, index, index)
                }
          },
          Moved: ({ from, over }) => {
            const id = held(from)
            return id === undefined
              ? { events: [] }
              : {
                  events: [SortableEvents.MovedOver({ id, from, over })],
                  announcement: announce(SortableAnnouncement.Moved, id, from, over)
                }
          },
          Dropped: ({ from, moved, to }) => {
            const id = held(from)
            if (id === undefined) {
              return { events: [] }
            }
            const dropped = SortableEvents.Dropped({ id, from, to })
            const indices = dragOptions.selectedIndices ?? [from]
            return {
              events: moved
                ? [dropped, SortableEvents.Reordered({ from, to, indices })]
                : [dropped],
              announcement: announce(SortableAnnouncement.Dropped, id, from, to)
            }
          },
          Cancelled: ({ index }) => {
            const id = held(index)
            return id === undefined
              ? { events: [] }
              : {
                  events: [SortableEvents.CancelledDrag({ id, index })],
                  announcement: announce(SortableAnnouncement.Cancelled, id, index, index)
                }
          }
        })(transition)
      }

      const applyOutcome = (
        before: DragState,
        outcome: Outcome<SortableItem>,
        event: DragEvent<SortableItem>,
        dragOptions: DragOptions
      ) => {
        if (
          outcome.drag === before &&
          outcome.followUp === undefined &&
          outcome.transitions.length === 0
        ) {
          return $
        }

        let announcement = $.model.announcement
        let keyboardDrop: string | undefined
        const emitted: Array<SortableEventType> = []
        for (const transition of outcome.transitions) {
          const mapped = mapTransition(transition, dragOptions)
          emitted.push(...mapped.events)
          announcement = mapped.announcement ?? announcement
          if (Predicate.isTagged(transition, "Dropped") && !transition.pointer) {
            keyboardDrop = items[transition.from]?.id
          }
        }

        const scrolled = Predicate.isTagged(event, "Scrolled") ? event : undefined
        const next = $.evolve({
          drag: outcome.drag,
          activeId: outcome.drag.phase === "idle" ? null : (items[outcome.drag.from]?.id ?? null),
          announcement,
          scrollTop: (top) => scrolled?.scrollTop ?? top,
          scrollLeft: (left) => scrolled?.scrollLeft ?? left,
          listRect: (rect) => (outcome.drag.phase === "idle" ? null : rect)
        }).emit(...emitted)

        if (outcome.followUp === "measure") {
          const epoch = outcome.drag.epoch
          const win = virtualWindowOf($.model.scrollTop, count, $.props)
          const start = win?.startIndex ?? 0
          const rows = items.slice(start, win?.endIndex ?? count).map((item, offset) =>
            measure(Row.at(item.id), (rect) =>
              SortableMessage.CompletedMeasureItem({
                epoch,
                index: start + offset,
                rect
              })
            )
          )
          const commands = autoScrollEnabled
            ? [
                ...rows,
                measure(List, (rect) => SortableMessage.CompletedMeasureList({ epoch, rect }))
              ]
            : rows
          return commands.length > 0 ? next.run(...commands) : next
        }
        if (outcome.followUp === "settle") {
          const generation = outcome.drag.generation
          return next.run(
            waitForAnimations(List, () =>
              SortableMessage.CompletedWaitForAnimations({ generation })
            )
          )
        }
        if (keyboardDrop !== undefined) {
          return next.run(
            HtmlCommand.Focus.make({
              ref: $.props.handle === true ? Handle.at(keyboardDrop) : Row.at(keyboardDrop)
            }).pipe(Command.asNoop)
          )
        }
        const overId = items[outcome.drag.over]?.id
        if (Predicate.isTagged(event, "Jumped") && overId !== undefined) {
          return next.run(
            HtmlCommand.ScrollIntoView.make({
              ref: Row.at(overId),
              options: { block: "nearest", inline: "nearest" }
            }).pipe(Command.asNoop)
          )
        }
        return next
      }

      const follow = (event: DragEvent<SortableItem>) => {
        const before = $.model.drag
        const starting = Predicate.isTagged(event, "Pressed") || Predicate.isTagged(event, "Picked")
        const activeIndex = starting ? event.index : before.from
        const sensorName = Predicate.isTagged(event, "Pressed")
          ? (event.pointerType ?? "pointer")
          : before.sensor
        const selectedIds =
          !starting && before.selectedIds.length > 1 ? before.selectedIds : $.props.selectedIds
        const dragOptions = resolveDragOptions(
          $.props,
          activeIndex,
          sensorName,
          $.model.reduceMotion,
          selectedIds
        )
        return applyOutcome(before, step(items, before, event, dragOptions), event, dragOptions)
      }

      const isItemDisabled = (index: number): boolean =>
        $.props.disabled === true || items[index] === undefined || items[index]?.disabled === true

      const pressedKey = (id: string, key: string) => {
        const { drag } = $.model
        const index = items.findIndex((item) => item.id === id)
        if (key === " " || key === "Enter") {
          return drag.phase === "idle" && isItemDisabled(index)
            ? $.model
            : follow(
                $.props.selectedIds === undefined
                  ? DragEvent.Picked({ index })
                  : DragEvent.Picked({ index, selectedIds: $.props.selectedIds })
              )
        }
        if (key === "Escape") {
          return follow(DragEvent.Cancelled())
        }
        const target = keyboardTarget(key, drag, count, axis, rtl)
        return target === undefined || index !== drag.from
          ? $.model
          : follow(DragEvent.Jumped({ over: target }))
      }

      return SortableMessage.match(message, {
        PressedItem: ({ id, pointerType, x, y }) => {
          const index = items.findIndex((item) => item.id === id)
          const matched = matchSensor(sensors, { pointerType, button: 0 })
          return isItemDisabled(index) || matched === undefined
            ? $.model
            : follow(
                DragEvent.Pressed({
                  index,
                  x,
                  y,
                  pointerType: matched.type,
                  scrollX: $.model.scrollLeft,
                  scrollY: $.model.scrollTop,
                  selectedIds: $.props.selectedIds
                })
              )
        },
        MovedPointer: ({ x, y }) => follow(DragEvent.Moved({ x, y })),
        ReleasedPointer: () => follow(DragEvent.Released()),
        CancelledPointer: () => follow(DragEvent.Cancelled()),
        PressedEscape: () => follow(DragEvent.Cancelled()),
        PressedKey: ({ id, key }) => pressedKey(id, key),
        ElapsedActivationDelay: ({ epoch }) => follow(DragEvent.DelayElapsed({ epoch })),
        TickedFrame: ({ deltaMs }) => {
          const { drag } = $.model
          if (drag.phase !== "dragging" || !drag.pointer) {
            return $.model
          }
          const listSlot = drag.slots[0]
          const lastSlot = drag.slots.at(-1)
          const totalHeight =
            $.props.virtualItemHeight !== undefined
              ? count * $.props.virtualItemHeight
              : lastSlot !== undefined &&
                  lastSlot !== null &&
                  listSlot !== undefined &&
                  listSlot !== null
                ? lastSlot.top + lastSlot.height - listSlot.top
                : count * ($.props.fallbackStride ?? DEFAULT_STRIDE)
          const containerRect = $.model.listRect ?? {
            top: listSlot?.top ?? 0,
            left: listSlot?.left ?? 0,
            width: listSlot?.width ?? 400,
            height: $.props.virtualViewportHeight ?? 400
          }
          const totalWidth =
            axis === "horizontal"
              ? lastSlot !== undefined &&
                lastSlot !== null &&
                listSlot !== undefined &&
                listSlot !== null
                ? lastSlot.left + lastSlot.width - listSlot.left
                : count * ($.props.fallbackStride ?? DEFAULT_STRIDE)
              : Math.max(containerRect.width, listSlot?.width ?? containerRect.width)
          const delta = computeAutoScroll(
            { x: drag.originX + drag.x, y: drag.originY + drag.y },
            {
              rect: containerRect,
              scrollLeft: $.model.scrollLeft,
              scrollTop: $.model.scrollTop,
              scrollWidth: totalWidth,
              scrollHeight: totalHeight
            },
            deltaMs,
            { axis, ...options.autoScroll }
          )
          if (delta.x === 0 && delta.y === 0) {
            return $.model
          }
          const left = $.model.scrollLeft + delta.x
          const top = $.model.scrollTop + delta.y
          return follow(DragEvent.Scrolled({ scrollLeft: left, scrollTop: top })).run(
            ScrollTo.make({ ref: List, left, top }).pipe(Command.asNoop)
          )
        },
        // Between drags the drag domain ignores a scroll, but the virtual window follows it.
        ScrolledList: ({ scrollLeft, scrollTop }) =>
          $.model.drag.phase === "pressed" || $.model.drag.phase === "dragging"
            ? follow(DragEvent.Scrolled({ scrollLeft, scrollTop }))
            : $.evolve({ scrollLeft, scrollTop }),
        CompletedMeasureItem: ({ epoch, index, rect }) => {
          const measured = DragEvent.Measured({ epoch, index, rect })
          const win = virtualWindowOf($.model.scrollTop, count, $.props)
          const itemHeight = $.props.virtualItemHeight
          if (
            win === undefined ||
            itemHeight === undefined ||
            rect === null ||
            epoch !== $.model.drag.epoch
          ) {
            return follow(measured)
          }
          // Rows outside the virtual window aren't rendered: give them the
          // boxes they would have, so collisions and auto-scroll see them all.
          const before = $.model.drag
          const dragOptions = resolveDragOptions(
            $.props,
            before.from,
            before.sensor,
            $.model.reduceMotion,
            before.selectedIds.length > 1 ? before.selectedIds : $.props.selectedIds
          )
          const transitions: Array<DragTransition> = []
          let current = step(items, before, measured, dragOptions)
          transitions.push(...current.transitions)
          const baseRect = current.drag.slots[index] ?? rect
          const origin = {
            top: baseRect.top - index * itemHeight + $.model.scrollTop,
            left: baseRect.left,
            width: baseRect.width
          }
          for (let i = 0; i < count; i++) {
            if ((i < win.startIndex || i >= win.endIndex) && current.drag.slots[i] === null) {
              current = step(
                items,
                current.drag,
                DragEvent.Measured({
                  epoch,
                  index: i,
                  rect: virtualSlotAt(i, itemHeight, origin, $.model.scrollTop)
                }),
                dragOptions
              )
              transitions.push(...current.transitions)
            }
          }
          return applyOutcome(before, { ...current, transitions }, measured, dragOptions)
        },
        CompletedMeasureList: ({ epoch, rect }) =>
          epoch === $.model.drag.epoch ? $.evolve({ listRect: rect }) : $.model,
        CompletedWaitForAnimations: ({ generation }) =>
          generation === $.model.drag.generation ? follow(DragEvent.Settled()) : $.model,
        ChangedMotionPreference: ({ reduce }) => $.evolve({ reduceMotion: reduce }),
        // Handled by the `outdated` check above.
        ChangedProps: () => $.model
      })
    },

    subscriptions: ({ model, props }) => {
      const autoScrollEnabled = props.autoScroll === true || options.autoScroll?.enabled === true
      return [
        ...commonDragSubscriptions<SortableMessageType>({
          phase: model.drag.phase,
          epoch: model.drag.epoch,
          sensor: model.drag.sensor,
          sensors,
          delayKey: `${name}-activation-delay`,
          onMotionPreference: (reduce) => SortableMessage.ChangedMotionPreference({ reduce }),
          onActivationDelay: (epoch) => SortableMessage.ElapsedActivationDelay({ epoch }),
          onEscape: () => SortableMessage.PressedEscape(),
          onPointerCancel: () => SortableMessage.CancelledPointer()
        }),
        autoScrollEnabled &&
          model.drag.phase === "dragging" &&
          model.drag.pointer &&
          HtmlSubscription.onAnimationFrame((deltaMs) => SortableMessage.TickedFrame({ deltaMs })),
        outdated(model, props) && changedProps
      ]
    },

    parts: (p, model) => {
      const props = p.props
      const { items } = props
      const axis: Axis = props.axis ?? "vertical"
      const stride = props.fallbackStride ?? DEFAULT_STRIDE
      const listDisabled = props.disabled === true
      const useHandle = props.handle === true
      const feedback: FeedbackMode = props.feedback ?? "default"
      const selectedSet = new Set(props.selectedIds ?? [])
      const rtl = p.reads.provider?.direction === "rtl"
      const instructionsId = p.id("instructions")

      const find = lookup(name, items)

      // A session whose `items` changed under it shows as idle until it ends.
      const drag = outdated(model, props) ? rest(model.drag) : model.drag
      const moving = isActivePhase(drag.phase)
      const activeSelectedIndices = selectedIndicesOf(
        items,
        drag.selectedIds.length > 1 ? drag.selectedIds : props.selectedIds,
        drag.from
      )
      const boxes = filled(drag.slots)
      const measuredTransforms =
        moving && boxes !== undefined
          ? strategyShifts(
              boxes,
              drag.from,
              drag.over,
              axis,
              options.strategy,
              activeSelectedIndices
            )
          : undefined
      const fallbackOrder =
        moving &&
        boxes === undefined &&
        activeSelectedIndices !== undefined &&
        activeSelectedIndices.length > 1
          ? reorderMultiple(
              items.map((_, i) => i),
              activeSelectedIndices,
              drag.from,
              drag.over
            )
          : undefined

      const shiftOf = (index: number, movingInPlace: boolean): string => {
        if (movingInPlace) {
          return `${drag.x}px ${drag.y}px`
        }
        if (!moving) {
          return "0 0"
        }
        if (measuredTransforms !== undefined) {
          const t = measuredTransforms[index]
          return t === undefined ? "0 0" : `${t.x}px ${t.y}px`
        }
        const destination = fallbackOrder?.indexOf(index) ?? -1
        const slots =
          fallbackOrder === undefined
            ? slotShift(index, drag.from, drag.over)
            : destination === -1
              ? 0
              : destination - index
        const px = slots * stride
        return axis === "horizontal" ? `${px}px 0` : `0 ${px}px`
      }

      const virtualWin = virtualWindowOf(model.scrollTop, items.length, props)
      const startIndex = virtualWin?.startIndex ?? 0
      const endIndex = virtualWin?.endIndex ?? items.length
      const visible = items.slice(startIndex, endIndex)

      const active = moving ? items[drag.from] : undefined
      const source = drag.slots[drag.from] ?? null
      const overlayVisible =
        active !== undefined && source !== null && feedback !== "none" && feedback !== "move"
      const keyboardDragging = (index: number) =>
        !drag.pointer && drag.phase === "dragging" && index === drag.from

      const withHandlers = <
        // oxlint-disable-next-line typescript/no-explicit-any -- the row's or the handle's builder
        B extends View.ContainerBuilder<SortableMessageType, any, any, any, any>
      >(
        builder: B,
        id: string,
        index: number,
        disabled: boolean
      ) =>
        withDragHandlers<SortableMessageType, B>(
          builder,
          {
            phase: drag.phase,
            pointer: drag.pointer,
            disabled,
            keyboardDragging: keyboardDragging(index),
            navigates: ({ key }) => keyboardTarget(key, drag, items.length, axis, rtl) !== undefined
          },
          {
            pressed: (press) => SortableMessage.PressedItem({ id, ...press }),
            moved: (x, y) => SortableMessage.MovedPointer({ x, y }),
            released: () => SortableMessage.ReleasedPointer(),
            cancelled: () => SortableMessage.CancelledPointer(),
            key: (key) => SortableMessage.PressedKey({ id, key })
          }
        )

      const itemPart = p.part((b, id: string) => {
        const { entry, index } = find(id)
        const disabled = listDisabled || entry.disabled === true
        const selected = selectedSet.has(id)
        const isDragging =
          moving &&
          (index === drag.from ||
            (activeSelectedIndices !== undefined && activeSelectedIndices.includes(index)))
        const placeholder = isDragging && feedback !== "none" && feedback !== "move"
        const movingInPlace = isDragging && feedback === "move"
        const animateLayout =
          options.animateLayoutChanges === undefined ||
          options.animateLayoutChanges({
            index,
            wasDragging: drag.phase === "dropping" || drag.phase === "restoring",
            isDragging,
            isSorting: moving
          })
        const own = withOwnStyle(
          b
            .attrs({
              class: classes(
                `${classPrefix}-item`,
                useHandle && `${classPrefix}-with-handle`,
                placeholder && `${classPrefix}-placeholder`,
                placeholder && feedback === "clone" && `${classPrefix}-clone-source`,
                movingInPlace && `${classPrefix}-moving-item`,
                movingInPlace &&
                  drag.pointer &&
                  drag.phase === "dragging" &&
                  `${classPrefix}-no-transition`,
                selected && `${classPrefix}-selected`,
                disabled && `${classPrefix}-disabled`,
                !animateLayout && `${classPrefix}-no-transition`
              ),
              tabindex: useHandle || disabled ? undefined : "0",
              "aria-roledescription": "sortable",
              "aria-describedby": useHandle ? undefined : instructionsId,
              "aria-disabled": flag(disabled),
              "aria-selected": flag(selected),
              "data-id": id,
              "data-dragging": flag(isDragging),
              "data-placeholder": flag(placeholder),
              "data-disabled": flag(disabled),
              "data-selected": flag(selected)
            })
            .ref(Row.at(id)),
          { "--dnd-shift": shiftOf(index, movingInPlace) }
        )
        return useHandle ? own : withHandlers(own, id, index, disabled)
      })

      const handlePart = p.part("button", (b, id: string) => {
        const { entry, index } = find(id)
        const disabled = listDisabled || entry.disabled === true
        return withHandlers(
          b
            .attrs({
              type: "button",
              class: `${classPrefix}-handle`,
              "aria-describedby": instructionsId,
              "data-handle": "true"
            })
            .disabled(disabled)
            .ref(Handle.at(id)),
          id,
          index,
          disabled
        )
      })

      const overlayPart = p.part((b) =>
        overlayAttributes(b, {
          classPrefix,
          session: drag,
          sourceRect: source,
          feedback,
          dropAnimation: options.dropAnimation,
          portal: props.portalOverlay === true
        })
      )

      const virtualStyle =
        virtualWin !== undefined && props.virtualViewportHeight !== undefined
          ? {
              height: `${props.virtualViewportHeight}px`,
              paddingTop: `${virtualWin.offsetTop}px`,
              paddingBottom: `${Math.max(
                0,
                virtualWin.totalHeight -
                  virtualWin.offsetTop -
                  visible.length * (props.virtualItemHeight ?? 0)
              )}px`
            }
          : {}

      return {
        phase: drag.phase,
        dragging: moving,
        active,
        count: activeSelectedIndices !== undefined ? activeSelectedIndices.length : 1,
        overlayVisible,
        announcement: model.announcement ?? undefined,
        visible,
        root: p.part((b) =>
          b.attrs({
            class: classes(
              classPrefix,
              moving && `${classPrefix}-dragging`,
              axis === "horizontal" && `${classPrefix}-horizontal`,
              axis === "both" && `${classPrefix}-grid-root`,
              listDisabled && `${classPrefix}-disabled`
            ),
            "data-phase": drag.phase,
            "data-axis": axis,
            "data-feedback": feedback
          })
        ),
        list: p.part((b) =>
          withOwnStyle(
            b
              .attrs({
                class: classes(
                  `${classPrefix}-list`,
                  axis === "both" && `${classPrefix}-grid`,
                  virtualWin !== undefined && `${classPrefix}-virtual-list`
                ),
                "aria-disabled": flag(listDisabled),
                "data-virtualized": flag(virtualWin !== undefined),
                "data-virtual-start": virtualWin === undefined ? undefined : String(startIndex),
                "data-virtual-end": virtualWin === undefined ? undefined : String(endIndex)
              })
              .ref(List)
              .on("scroll", (payload) => {
                if (!isScrollPayload(payload)) {
                  return undefined
                }
                const { left, top } = payload
                return SortableMessage.ScrolledList({ scrollTop: top, scrollLeft: left })
              }),
            { "--dnd-gap": props.gap, ...virtualStyle }
          )
        ),
        item: keyedById(itemPart),
        handle: View.wrapPart(
          handlePart,
          <B extends View.PartTarget<"button">>({
            element,
            id
          }: {
            readonly element: B
            readonly id: string
          }): ReturnType<B["attr"]> => handlePart(element, id)
        ),
        overlay: keyedAs(overlayPart, `${name}-overlay`),
        badge: p.part((b) => b.attrs({ class: `${classPrefix}-badge`, "data-badge": "true" })),
        description: p.part((b) =>
          b.attrs({ id: instructionsId, class: `${classPrefix}-sr-only` })
        ),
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

export const Sortable: SortableComponent = createSortable()
