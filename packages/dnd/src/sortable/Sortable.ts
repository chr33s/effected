import type { View } from "@effect/ui"
import { Html, HtmlCommand, HtmlSubscription } from "@effect/ui/html"
import { Match, Predicate, Schema } from "effect"
import { renderDragOverlay } from "../components/DragOverlay.ts"
import {
  commonDragSubscriptions,
  defaultItemContent,
  prefersReducedMotion,
  scrollTo,
  toSlot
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
import type { Axis, DragState, FeedbackMode, SortableItem } from "../domain/schema.ts"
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

export const SortableModel = Schema.Struct({
  items: Schema.Array(DndItemSchema),
  drag: DragStateSchema,
  reduceMotion: Schema.Boolean,
  announcement: Schema.String,
  scrollTop: Schema.Finite,
  scrollLeft: Schema.Finite,
  listRect: Schema.NullOr(SlotSchema)
})

/**
 * `items` is a seed by default, read in `init`. Set `controlled: true` to
 * automatically synchronize external `items` prop updates into the component.
 */
export const SortableProps = Schema.Struct({
  items: Schema.optional(Schema.Array(DndItemSchema)),
  controlled: Schema.optional(Schema.Boolean),
  axis: Schema.optional(AxisSchema),
  disabled: Schema.optional(Schema.Boolean),
  ariaLabel: Schema.optional(Schema.String),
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
  virtualOverscan: Schema.optional(Schema.Finite),
  screenReaderInstructions: Schema.optional(Schema.String)
})

export interface ItemRenderContext {
  readonly index: number
  readonly isDragging: boolean
  readonly isPlaceholder: boolean
  readonly isOverlay: boolean
  readonly isSelected: boolean
  readonly disabled: boolean
  readonly classPrefix: string
  readonly handleProps: { readonly isHandle: boolean }
}

export type ItemRenderer = (
  h: Html.H<SortableMessageType>,
  item: SortableItem,
  context: ItemRenderContext
) => View.Content<SortableMessageType> | ReadonlyArray<View.Content<SortableMessageType>>

export type HandleRenderer = (
  h: Html.H<SortableMessageType>,
  item: SortableItem,
  context: ItemRenderContext
) => View.Content<SortableMessageType>

export interface Announcements {
  readonly onDragStart: (item: SortableItem, index: number, total: number) => string
  readonly onDragOver: (
    item: SortableItem,
    overItem: SortableItem,
    overIndex: number,
    total: number
  ) => string
  readonly onDragEnd: (item: SortableItem, from: number, to: number, total: number) => string
  readonly onDragCancel: (item: SortableItem, index: number, total: number) => string
}

export const defaultAnnouncements: Announcements = {
  onDragStart: (item, index, total) =>
    `Picked up ${item.label}. Position ${index + 1} of ${total}.`,
  onDragOver: (item, _overItem, overIndex, total) =>
    `${item.label} moved to position ${overIndex + 1} of ${total}.`,
  onDragEnd: (item, from, to, total) =>
    from === to
      ? `Dropped ${item.label} in its original position ${to + 1} of ${total}.`
      : `Dropped ${item.label} at position ${to + 1} of ${total}.`,
  onDragCancel: (item, index, total) =>
    `Cancelled dragging ${item.label}. Returned to position ${index + 1} of ${total}.`
}

export const defaultScreenReaderInstructions =
  "To pick up a sortable item, press space or enter. While dragging, use the arrow keys to move the item. Press space or enter again to drop, or press escape to cancel."

export const defaultRenderItem: ItemRenderer = (h, item, context) =>
  defaultItemContent(h, item, context.classPrefix)

export interface CreateSortableOptions {
  readonly name?: string
  readonly classPrefix?: string
  readonly renderItem?: ItemRenderer
  readonly renderOverlay?: ItemRenderer
  readonly renderHandle?: HandleRenderer
  readonly announcements?: Partial<Announcements>
  readonly screenReaderInstructions?: string
  readonly sensors?: ReadonlyArray<SensorDescriptor>
  readonly collisionDetection?: CollisionDetection
  readonly modifiers?: ReadonlyArray<Modifier>
  readonly strategy?: SortingStrategy
  readonly animateLayoutChanges?: AnimateLayoutChanges
  readonly dropAnimation?: DropAnimationConfig
  readonly autoScroll?: AutoScrollOptions
  readonly onBeforeDragStart?: DragOptions["onBeforeDragStart"]
  readonly now?: () => number
}

const virtualWindowOf = (scrollTop: number, count: number, props: typeof SortableProps.Type) => {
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
  const indices: Array<number> = []
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (item !== undefined && set.has(item.id)) {
      indices.push(i)
    }
  }
  return indices.length > 1 ? indices : undefined
}

interface MappedTransition {
  readonly event: SortableEventType
  readonly announcement?: string
}

function mapTransition(
  transition: DragTransition,
  previousItems: ReadonlyArray<SortableItem>,
  nextItems: ReadonlyArray<SortableItem>,
  announcements: Announcements
): MappedTransition | undefined {
  const total = nextItems.length
  return Match.typeTags<DragTransition, MappedTransition | undefined>()({
    Pending: (transition) => {
      const held = previousItems[transition.index]
      return held === undefined
        ? undefined
        : {
            event: SortableEvents.DragPending({
              id: held.id,
              index: transition.index,
              sensor: transition.sensor
            })
          }
    },
    Aborted: (transition) => {
      const held = previousItems[transition.index]
      return held === undefined
        ? undefined
        : {
            event: SortableEvents.DragAborted({
              id: held.id,
              index: transition.index,
              reason: transition.reason
            })
          }
    },
    Started: (transition) => {
      const held = previousItems[transition.index]
      return held === undefined
        ? undefined
        : {
            event: SortableEvents.DragStarted({
              id: held.id,
              index: transition.index,
              input: transition.input
            }),
            announcement: announcements.onDragStart(held, transition.index, total)
          }
    },
    Moved: (transition) => {
      const held = previousItems[transition.from]
      const target = previousItems[transition.over]
      return held === undefined || target === undefined
        ? undefined
        : {
            event: SortableEvents.DragMoved({
              id: held.id,
              from: transition.from,
              over: transition.over
            }),
            announcement: announcements.onDragOver(held, target, transition.over, total)
          }
    },
    Dropped: (transition) => {
      const held = previousItems[transition.from]
      return held === undefined
        ? undefined
        : {
            event: SortableEvents.DragEnded({
              items: nextItems,
              id: held.id,
              from: transition.from,
              to: transition.to,
              moved: transition.moved
            }),
            announcement: announcements.onDragEnd(held, transition.from, transition.to, total)
          }
    },
    Cancelled: (transition) => {
      const held = previousItems[transition.index]
      return held === undefined
        ? undefined
        : {
            event: SortableEvents.DragCancelled({ id: held.id, index: transition.index }),
            announcement: announcements.onDragCancel(held, transition.index, total)
          }
    }
  })(transition)
}

/**
 * Creates a configured `@effect/ui` sortable list component.
 */
export const createSortable = (options: CreateSortableOptions = {}) => {
  const name = options.name ?? "Sortable"
  const classPrefix = options.classPrefix ?? "effected-dnd"
  const renderItem = options.renderItem ?? defaultRenderItem
  const renderOverlay = options.renderOverlay ?? renderItem
  const announcements: Announcements = { ...defaultAnnouncements, ...options.announcements }
  const sensors = options.sensors ?? [PointerSensor(), KeyboardSensor()]
  const instructionsId = `${name}-instructions`
  const now = options.now ?? Date.now

  const List = Html.ref(`${name}.list`, "ul")
  const Row = Html.ref(`${name}.row`, "li")
  const Handle = Html.ref(`${name}.handle`, "button")

  const resolveDragOptions = (
    props: typeof SortableProps.Type,
    items: ReadonlyArray<SortableItem>,
    activeIndex: number,
    sensorName: string,
    reduceMotion: boolean,
    selectedIds?: ReadonlyArray<string>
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
      selectedIndices: selectedIndicesOf(items, selectedIds ?? props.selectedIds, activeIndex)
    }
  }

  return Html.component({
    name,
    props: SortableProps,
    model: SortableModel,
    message: SortableMessage,
    events: SortableEvents
  }).make({
    init: ($) => ({
      items: $.props.items ?? [],
      drag: idleDrag,
      reduceMotion: prefersReducedMotion(),
      announcement: "",
      scrollTop: 0,
      scrollLeft: 0,
      listRect: null
    }),

    update: ($, message) => {
      const autoScrollEnabled = $.props.autoScroll === true || options.autoScroll?.enabled === true
      const currentItems = (): ReadonlyArray<SortableItem> =>
        $.props.controlled === true && $.props.items !== undefined && $.model.drag.phase === "idle"
          ? $.props.items
          : $.model.items

      const applyOutcome = (
        baseItems: ReadonlyArray<SortableItem>,
        before: DragState,
        outcome: Outcome<SortableItem>,
        event: DragEvent<SortableItem>
      ) => {
        if (
          outcome.items === baseItems &&
          outcome.drag === before &&
          outcome.followUp === undefined &&
          outcome.transitions.length === 0
        ) {
          return $
        }

        let announcement = $.model.announcement
        let keyboardDropIndex: number | undefined
        const emitted: Array<SortableEventType> = []

        for (const transition of outcome.transitions) {
          const mapped = mapTransition(transition, baseItems, outcome.items, announcements)
          if (mapped !== undefined) {
            emitted.push(mapped.event)
            if (mapped.announcement !== undefined) {
              announcement = mapped.announcement
            }
          }
          if (Predicate.isTagged(transition, "Dropped") && !transition.pointer) {
            keyboardDropIndex = transition.to
          }
        }

        let next = $.set({
          items: outcome.items,
          drag: outcome.drag,
          reduceMotion: $.model.reduceMotion,
          announcement,
          scrollTop: Predicate.isTagged(event, "Scrolled") ? event.scrollTop : $.model.scrollTop,
          scrollLeft: Predicate.isTagged(event, "Scrolled") ? event.scrollLeft : $.model.scrollLeft,
          listRect: outcome.drag.phase === "idle" ? null : $.model.listRect
        })
        for (const ev of emitted) {
          next = next.emit(ev)
        }

        if (outcome.followUp === "measure") {
          const epoch = outcome.drag.epoch
          const win = virtualWindowOf($.model.scrollTop, outcome.items.length, $.props)
          const start = win?.startIndex ?? 0
          const end = win?.endIndex ?? outcome.items.length
          const commands = []
          for (let index = start; index < end; index++) {
            commands.push(
              HtmlCommand.measure(Row.at(index), (rect) =>
                SortableMessage.Measured({ epoch, index, rect: toSlot(rect) })
              )
            )
          }
          if (autoScrollEnabled) {
            commands.push(
              HtmlCommand.measure(List, (rect) =>
                SortableMessage.MeasuredList({ epoch, rect: toSlot(rect) })
              )
            )
          }
          return commands.length > 0 ? next.run(...commands) : next
        }
        if (outcome.followUp === "settle") {
          const generation = outcome.drag.generation
          return next.run(
            HtmlCommand.waitForAnimations(List, () => SortableMessage.Settled({ generation }))
          )
        }
        if (keyboardDropIndex !== undefined) {
          return next.run(
            $.props.handle === true
              ? HtmlCommand.focus(Handle.at(keyboardDropIndex), () => SortableMessage.Ignored())
              : HtmlCommand.focus(Row.at(keyboardDropIndex), () => SortableMessage.Ignored())
          )
        }
        if (Predicate.isTagged(event, "Nudged") || Predicate.isTagged(event, "Jumped")) {
          return next.run(
            HtmlCommand.scrollIntoView(Row.at(outcome.drag.over), () => SortableMessage.Ignored(), {
              block: "nearest",
              inline: "nearest"
            })
          )
        }
        return next
      }

      const follow = (event: DragEvent<SortableItem>) => {
        const before = $.model.drag
        const baseItems = currentItems()
        const picked =
          Predicate.isTagged(event, "Pressed") || Predicate.isTagged(event, "Picked")
            ? event
            : undefined
        const activeIndex = picked !== undefined ? picked.index : before.from
        const sensorName = Predicate.isTagged(event, "Pressed")
          ? (event.pointerType ?? "pointer")
          : before.sensor
        const activeSelected =
          picked !== undefined
            ? (picked.selectedIds ?? $.props.selectedIds)
            : before.selectedIds.length > 1
              ? before.selectedIds
              : $.props.selectedIds
        const outcome = step(
          baseItems,
          before,
          event,
          resolveDragOptions(
            $.props,
            baseItems,
            activeIndex,
            sensorName,
            $.model.reduceMotion,
            activeSelected
          )
        )
        return applyOutcome(baseItems, before, outcome, event)
      }

      const isItemDisabled = (index: number): boolean => {
        const item = currentItems()[index]
        return $.props.disabled === true || item === undefined || item.disabled === true
      }

      return SortableMessage.match(message, {
        Pressed: (ev) => {
          if (isItemDisabled(ev.index)) {
            return $
          }
          const matched = matchSensor(sensors, {
            pointerType: ev.pointerType ?? "mouse",
            button: 0
          })
          if (matched === undefined) {
            return $
          }
          return follow(
            DragEvent.Pressed({
              index: ev.index,
              x: ev.x,
              y: ev.y,
              pointerType: matched.type,
              timeStamp: ev.timeStamp,
              scrollX: $.model.scrollLeft,
              scrollY: $.model.scrollTop,
              selectedIds: ev.selectedIds
            })
          )
        },
        Moved: (ev) => follow(DragEvent.Moved({ x: ev.x, y: ev.y, timeStamp: ev.timeStamp })),
        Released: (ev) => follow(ev),
        Cancelled: (ev) => follow(ev),
        Picked: (ev) =>
          $.model.drag.phase === "idle" && isItemDisabled(ev.index)
            ? $
            : follow(DragEvent.Picked({ index: ev.index, selectedIds: ev.selectedIds })),
        Nudged: (ev) => follow(ev),
        Jumped: (ev) => follow(ev),
        DelayElapsed: (ev) => follow(ev),
        AutoScrollTick: ({ deltaMs }) => {
          const drag = $.model.drag
          if (drag.phase !== "dragging" || !drag.pointer) {
            return $
          }
          const listSlot = drag.slots[0]
          const lastSlot = drag.slots.at(-1)
          const itemCount = $.model.items.length
          const totalHeight =
            $.props.virtualItemHeight !== undefined
              ? itemCount * $.props.virtualItemHeight
              : lastSlot !== undefined &&
                  lastSlot !== null &&
                  listSlot !== undefined &&
                  listSlot !== null
                ? lastSlot.top + lastSlot.height - listSlot.top
                : itemCount * ($.props.fallbackStride ?? DEFAULT_STRIDE)
          const containerRect = $.model.listRect ?? {
            top: listSlot?.top ?? 0,
            left: listSlot?.left ?? 0,
            width: listSlot?.width ?? 400,
            height: $.props.virtualViewportHeight ?? 400
          }
          const delta = computeAutoScroll(
            { x: drag.originX + drag.x, y: drag.originY + drag.y },
            {
              rect: containerRect,
              scrollLeft: $.model.scrollLeft,
              scrollTop: $.model.scrollTop,
              scrollWidth: Math.max(containerRect.width, listSlot?.width ?? containerRect.width),
              scrollHeight: totalHeight
            },
            deltaMs,
            options.autoScroll
          )
          if (delta.x === 0 && delta.y === 0) {
            return $
          }
          const nextLeft = $.model.scrollLeft + delta.x
          const nextTop = $.model.scrollTop + delta.y
          return follow(DragEvent.Scrolled({ scrollLeft: nextLeft, scrollTop: nextTop })).run(
            scrollTo(List, nextLeft, nextTop, () => SortableMessage.Ignored())
          )
        },
        Scrolled: (ev) => follow(ev),
        Measured: ({ epoch, index, rect }) => {
          const win = virtualWindowOf($.model.scrollTop, $.model.items.length, $.props)
          if (
            win !== undefined &&
            $.props.virtualItemHeight !== undefined &&
            rect !== null &&
            epoch === $.model.drag.epoch
          ) {
            const before = $.model.drag
            const dragOptions = resolveDragOptions(
              $.props,
              $.model.items,
              before.from,
              before.sensor,
              $.model.reduceMotion,
              before.selectedIds.length > 1 ? before.selectedIds : $.props.selectedIds
            )
            const origin = {
              top: rect.top - index * $.props.virtualItemHeight + $.model.scrollTop,
              left: rect.left,
              width: rect.width
            }
            const transitions: Array<DragTransition> = []
            let currentOutcome = step(
              $.model.items,
              before,
              DragEvent.Measured({ epoch, index, rect }),
              dragOptions
            )
            transitions.push(...currentOutcome.transitions)
            for (let i = 0; i < $.model.items.length; i++) {
              if (
                (i < win.startIndex || i >= win.endIndex) &&
                currentOutcome.drag.slots[i] === null
              ) {
                currentOutcome = step(
                  $.model.items,
                  currentOutcome.drag,
                  DragEvent.Measured({
                    epoch,
                    index: i,
                    rect: virtualSlotAt(i, $.props.virtualItemHeight, origin, $.model.scrollTop)
                  }),
                  dragOptions
                )
                transitions.push(...currentOutcome.transitions)
              }
            }
            return applyOutcome(
              $.model.items,
              before,
              { ...currentOutcome, transitions },
              DragEvent.Measured({ epoch, index, rect })
            )
          }
          return follow(DragEvent.Measured({ epoch, index, rect }))
        },
        MeasuredList: ({ epoch, rect }) =>
          epoch === $.model.drag.epoch ? $.evolve({ listRect: rect }) : $,
        Settled: ({ generation }) =>
          generation === $.model.drag.generation ? follow(DragEvent.Settled()) : $,
        ChangedMotion: ({ reduce }) => $.evolve({ reduceMotion: reduce }),
        Ignored: () => $
      })
    },

    subscriptions: ({ model, props }) => {
      const autoScrollEnabled = props.autoScroll === true || options.autoScroll?.enabled === true
      return [
        ...commonDragSubscriptions({
          phase: model.drag.phase,
          epoch: model.drag.epoch,
          sensor: model.drag.sensor,
          sensors,
          onMotion: (reduce) => SortableMessage.ChangedMotion({ reduce }),
          onDelay: (epoch) => SortableMessage.DelayElapsed({ epoch }),
          onCancel: () => SortableMessage.Cancelled()
        }),
        autoScrollEnabled &&
          model.drag.phase === "dragging" &&
          model.drag.pointer &&
          HtmlSubscription.onAnimationFrame((deltaMs) =>
            SortableMessage.AutoScrollTick({ deltaMs })
          )
      ]
    },

    view: (h, model) => {
      const props = h.props
      const axis: Axis = props.axis ?? "vertical"
      const stride = props.fallbackStride ?? DEFAULT_STRIDE
      const listDisabled = props.disabled === true
      const ariaLabel = props.ariaLabel ?? "Sortable list"
      const useHandle = props.handle === true
      const feedback: FeedbackMode = props.feedback ?? "default"
      const selectedSet = new Set(props.selectedIds ?? [])
      const instructions =
        props.screenReaderInstructions ??
        options.screenReaderInstructions ??
        defaultScreenReaderInstructions

      const { drag } = model
      const items =
        props.controlled === true && props.items !== undefined && drag.phase === "idle"
          ? props.items
          : model.items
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

      const source = drag.slots[drag.from] ?? null
      const held = items[drag.from]

      const virtualWin = virtualWindowOf(model.scrollTop, items.length, props)
      const isVirtualized = virtualWin !== undefined
      const startIndex = virtualWin?.startIndex ?? 0
      const endIndex = virtualWin?.endIndex ?? items.length
      const visibleItems = items.slice(startIndex, endIndex)

      const keyboardSensor = sensors.find((s) => s.type === "keyboard")
      const coordinateGetter =
        keyboardSensor?.coordinateGetter ??
        (axis === "both" ? gridKeyboardCoordinates : sortableKeyboardCoordinates)

      const rows = visibleItems.map((item, offset) => {
        const index = startIndex + offset
        const itemDisabled = listDisabled || item.disabled === true
        const isSelected = selectedSet.has(item.id)
        const isDraggingRow =
          moving && (index === drag.from || (isSelected && drag.selectedIds.includes(item.id)))
        const isPlaceholder = isDraggingRow && feedback !== "none" && feedback !== "move"
        const isMovingInPlace = isDraggingRow && feedback === "move"
        const animateLayout =
          options.animateLayoutChanges === undefined ||
          options.animateLayoutChanges({
            index,
            wasDragging: drag.phase === "dropping" || drag.phase === "restoring",
            isDragging: isDraggingRow,
            isSorting: moving
          })

        let shiftValue = "0 0"
        if (isMovingInPlace) {
          shiftValue = `${drag.x}px ${drag.y}px`
        } else if (moving) {
          if (measuredTransforms !== undefined) {
            const t = measuredTransforms[index]
            if (t !== undefined) {
              shiftValue = `${t.x}px ${t.y}px`
            }
          } else if (fallbackOrder !== undefined) {
            const destPos = fallbackOrder.indexOf(index)
            const px = (destPos === -1 ? 0 : destPos - index) * stride
            shiftValue = axis === "horizontal" ? `${px}px 0` : `0 ${px}px`
          } else {
            const px = slotShift(index, drag.from, drag.over) * stride
            shiftValue = axis === "horizontal" ? `${px}px 0` : `0 ${px}px`
          }
        }

        const onPointerDown = (event: Html.PointerPayload) => {
          if (itemDisabled || drag.phase !== "idle" || event.button !== 0) {
            return undefined
          }
          const pointerType = event.pointerType === "" ? "mouse" : event.pointerType
          const timeStamp = now()
          return SortableMessage.Pressed(
            props.selectedIds !== undefined
              ? {
                  index,
                  x: event.x,
                  y: event.y,
                  pointerType,
                  timeStamp,
                  selectedIds: props.selectedIds
                }
              : { index, x: event.x, y: event.y, pointerType, timeStamp }
          )
        }

        const onPointerMove = (event: Html.PointerPayload) =>
          drag.pointer && (drag.phase === "pressed" || drag.phase === "dragging")
            ? SortableMessage.Moved({ x: event.x, y: event.y, timeStamp: now() })
            : undefined

        const onPointerUp = () =>
          drag.pointer && (drag.phase === "pressed" || drag.phase === "dragging")
            ? SortableMessage.Released()
            : undefined

        const onPointerCancel = () =>
          drag.phase === "pressed" || drag.phase === "dragging" || drag.phase === "dropping"
            ? SortableMessage.Cancelled()
            : undefined

        const onKeyDown = ({ key }: Html.KeyPayload) => {
          if (
            (key === " " || key === "Enter") &&
            ((!itemDisabled && drag.phase === "idle") ||
              (!drag.pointer && drag.phase === "dragging" && index === drag.from))
          ) {
            return SortableMessage.Picked(
              props.selectedIds !== undefined
                ? { index, selectedIds: props.selectedIds }
                : { index }
            )
          }
          if (!drag.pointer && drag.phase === "dragging" && index === drag.from) {
            const target = coordinateGetter({
              key,
              activeIndex: drag.from,
              overIndex: drag.over,
              rects: boxes ?? [],
              axis,
              count: items.length
            })
            if (target !== undefined) {
              return SortableMessage.Jumped({ over: target.overIndex })
            }
          }
          if (key === "Escape" && drag.phase !== "idle") {
            return SortableMessage.Cancelled()
          }
          return undefined
        }

        const itemContext: ItemRenderContext = {
          index,
          isDragging: isDraggingRow,
          isPlaceholder,
          isOverlay: false,
          isSelected,
          disabled: itemDisabled,
          classPrefix,
          handleProps: { isHandle: useHandle }
        }

        const itemContent = renderItem(h, item, itemContext)
        const handleElement = useHandle
          ? h.button
              .ref(Handle.at(index))
              .attr("type", "button")
              .class(`${classPrefix}-handle`)
              .attr("data-handle", "true")
              .attr("aria-label", `Drag ${item.label}`)
              .attr("aria-describedby", instructionsId)
              .disabled(itemDisabled)
              .on("pointerdown", onPointerDown, { capturePointer: true })
              .on("pointermove", onPointerMove)
              .on("pointerup", onPointerUp)
              .on("pointercancel", onPointerCancel)
              .on("keydown", onKeyDown, { preventDefault: true })
              .children(
                options.renderHandle !== undefined
                  ? options.renderHandle(h, item, itemContext)
                  : "⋮⋮"
              )
          : undefined

        let row = h.li
          .key(item.id)
          .ref(Row.at(index))
          .class(
            `${classPrefix}-item`,
            useHandle && `${classPrefix}-with-handle`,
            isPlaceholder && `${classPrefix}-placeholder`,
            isPlaceholder && feedback === "clone" && `${classPrefix}-clone-source`,
            isMovingInPlace && `${classPrefix}-moving-item`,
            isMovingInPlace &&
              drag.pointer &&
              drag.phase === "dragging" &&
              `${classPrefix}-no-transition`,
            isSelected && `${classPrefix}-selected`,
            itemDisabled && `${classPrefix}-disabled`,
            !animateLayout && `${classPrefix}-no-transition`
          )
          .attr("tabindex", useHandle || itemDisabled ? undefined : "0")
          .attr("aria-roledescription", "sortable")
          .attr("aria-describedby", useHandle ? undefined : instructionsId)
          .attr("aria-disabled", itemDisabled ? "true" : undefined)
          .attr("aria-selected", isSelected ? "true" : undefined)
          .attr("data-id", item.id)
          .attr("data-placeholder", isPlaceholder ? "true" : undefined)
          .attr("data-disabled", itemDisabled ? "true" : undefined)
          .attr("data-selected", isSelected ? "true" : undefined)
          .style({ "--dnd-shift": shiftValue })

        if (!useHandle) {
          row = row
            .on("pointerdown", onPointerDown, { capturePointer: true })
            .on("pointermove", onPointerMove)
            .on("pointerup", onPointerUp)
            .on("pointercancel", onPointerCancel)
            .on("keydown", onKeyDown, { preventDefault: true })
        }

        return handleElement !== undefined
          ? row.children(handleElement, itemContent)
          : row.children(itemContent)
      })

      const overlayContent =
        held !== undefined
          ? renderOverlay(h, held, {
              index: drag.from,
              isDragging: true,
              isPlaceholder: false,
              isOverlay: true,
              isSelected: selectedSet.has(held.id),
              disabled: false,
              classPrefix,
              handleProps: { isHandle: false }
            })
          : undefined

      const overlay =
        overlayContent !== undefined
          ? renderDragOverlay({
              h,
              key: `${name}-overlay`,
              phase: drag.phase,
              pointer: drag.pointer,
              x: drag.x,
              y: drag.y,
              sourceRect: source,
              classPrefix,
              feedback,
              dropAnimation: options.dropAnimation,
              portal: props.portalOverlay,
              badgeCount: drag.selectedIds.length > 1 ? drag.selectedIds.length : undefined,
              content: overlayContent
            })
          : undefined

      const paddingBottomPx =
        virtualWin !== undefined
          ? Math.max(
              0,
              virtualWin.totalHeight -
                virtualWin.offsetTop -
                visibleItems.length * (props.virtualItemHeight ?? 0)
            )
          : 0

      const listStyle: Html.Style =
        virtualWin !== undefined && props.virtualViewportHeight !== undefined
          ? props.gap !== undefined
            ? {
                "--dnd-gap": props.gap,
                height: `${props.virtualViewportHeight}px`,
                paddingTop: `${virtualWin.offsetTop}px`,
                paddingBottom: `${paddingBottomPx}px`
              }
            : {
                height: `${props.virtualViewportHeight}px`,
                paddingTop: `${virtualWin.offsetTop}px`,
                paddingBottom: `${paddingBottomPx}px`
              }
          : props.gap !== undefined
            ? { "--dnd-gap": props.gap }
            : {}

      const listEl = h.ul
        .ref(List)
        .class(
          `${classPrefix}-list`,
          axis === "both" && `${classPrefix}-grid`,
          isVirtualized && `${classPrefix}-virtual-list`
        )
        .style(listStyle)
        .attr("aria-label", ariaLabel)
        .attr("aria-disabled", listDisabled ? "true" : undefined)
        .attr("data-virtualized", isVirtualized ? "true" : undefined)
        .attr(
          "data-virtual-start",
          virtualWin !== undefined ? String(virtualWin.startIndex) : undefined
        )
        .attr(
          "data-virtual-end",
          virtualWin !== undefined ? String(virtualWin.endIndex) : undefined
        )
        .on("scroll", ({ top, left }) =>
          SortableMessage.Scrolled({ scrollTop: top, scrollLeft: left })
        )
        .children(rows, overlay)

      return h.div
        .class(
          classPrefix,
          moving && `${classPrefix}-dragging`,
          axis === "horizontal" && `${classPrefix}-horizontal`,
          axis === "both" && `${classPrefix}-grid-root`,
          listDisabled && `${classPrefix}-disabled`
        )
        .attr("data-phase", drag.phase)
        .attr("data-axis", axis)
        .attr("data-feedback", feedback)
        .children(
          listEl,
          h.div.class(`${classPrefix}-sr-only`).attr("id", instructionsId).children(instructions),
          h.div
            .class(`${classPrefix}-live`)
            .attr("role", "status")
            .attr("aria-live", "polite")
            .attr("aria-atomic", "true")
            .children(model.announcement)
        )
    }
  })
}

/** Default sortable list component. */
export const Sortable = createSortable()
