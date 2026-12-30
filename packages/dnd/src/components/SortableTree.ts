/**
 * A headless sortable tree: rows move with their subtrees, and the
 * horizontal offset of a drag picks the depth. The consumer owns `items`, a
 * flattened tree: a drop that changes it emits `MovedItem`, which
 * `moveTreeItem` applies, and a toggle emits `Toggled`.
 *
 * @since 0.1.0
 */
import { Command, Renderer, UiSchema, View } from "effect/ui"
import type { Component, UiStruct } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { DirectionProvider, ListNavigation } from "effect/ui/kit"
import { Schema } from "effect"
import { DEFAULT_STRIDE, isActivePhase, overAt, overFromDelta } from "../domain/drag.ts"
import type { Modifier } from "../domain/modifiers.ts"
import {
  DragSessionSchema,
  FeedbackModeSchema,
  SlotSchema,
  TreeItemSchema
} from "../domain/schema.ts"
import type { FeedbackMode, Phase, Slot, TreeItem } from "../domain/schema.ts"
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
import { getProjection, moveTreeItem, removeChildrenOf } from "../domain/tree.ts"
import { overlayAttributes } from "./overlay.ts"
import {
  classes,
  flag,
  lookup,
  keyedAs,
  keyedById,
  preventDefault,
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
 * What a `SortableTree`'s `status` part should say, as data for the
 * consumer to phrase. `depth` is 0-based: level `depth + 1`.
 */
export const SortableTreeAnnouncement = UiSchema.TaggedEnum({
  PickedUp: { id: Schema.String, depth: Schema.Finite },
  Moved: { id: Schema.String, overId: Schema.String, depth: Schema.Finite },
  Dropped: { id: Schema.String, depth: Schema.Finite, parentId: Schema.NullOr(Schema.String) },
  Cancelled: { id: Schema.String }
})
export type SortableTreeAnnouncement = typeof SortableTreeAnnouncement.Type

/** Drag-session state only: the tree lives in the parent's `items`. */
export const SortableTreeModel = Schema.Struct({
  session: DragSessionSchema,
  activeId: Schema.NullOr(Schema.String),
  overId: Schema.NullOr(Schema.String),
  projectedDepth: Schema.Finite,
  projectedParentId: Schema.NullOr(Schema.String),
  itemRects: Schema.Record(Schema.String, SlotSchema),
  reduceMotion: Schema.Boolean,
  announcement: Schema.NullOr(SortableTreeAnnouncement)
})
export type SortableTreeModel = typeof SortableTreeModel.Type

export const SortableTreeProps = Schema.Struct({
  items: Schema.Array(TreeItemSchema),
  indentationWidth: Schema.optional(Schema.Finite),
  activationDistance: Schema.optional(Schema.Finite),
  feedback: Schema.optional(FeedbackModeSchema),
  portalOverlay: Schema.optional(Schema.Boolean),
  disabled: Schema.optional(Schema.Boolean)
})
export type SortableTreeProps = typeof SortableTreeProps.Type

export const SortableTreeMessage = UiSchema.TaggedEnum({
  PressedItem: {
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
  PressedToggle: {},
  ClickedToggle: { id: Schema.String },
  CompletedMeasureItem: {
    epoch: Schema.Finite,
    id: Schema.String,
    rect: Schema.NullOr(SlotSchema)
  },
  CompletedWaitForAnimations: { generation: Schema.Finite },
  ChangedMotionPreference: { reduce: Schema.Boolean },
  ChangedProps: {}
})

/**
 * What a `SortableTree` emits: the drag's lifecycle, and two requests for
 * the parent, which owns `items`:
 *
 * - `MovedItem`: move `id`, with its subtree, next to `overId` at `depth`
 *   under `parentId`. Apply it with `moveTreeItem`. It follows `Dropped` only
 *   when the drop changes the tree.
 * - `Toggled`: set `collapsed` on `id`.
 */
export const SortableTreeEvents = UiSchema.TaggedEnum({
  HeldItem: {
    id: Schema.String,
    sensor: Schema.String
  },
  AbortedDrag: {
    id: Schema.String,
    reason: Schema.Literals(["tolerance", "released", "beforeDragStart"])
  },
  StartedDrag: {
    id: Schema.String,
    depth: Schema.Finite,
    input: Schema.Literals(["pointer", "keyboard"])
  },
  MovedOver: {
    id: Schema.String,
    overId: Schema.String,
    depth: Schema.Finite,
    parentId: Schema.NullOr(Schema.String)
  },
  Dropped: {
    id: Schema.String,
    depth: Schema.Finite,
    parentId: Schema.NullOr(Schema.String)
  },
  MovedItem: {
    id: Schema.String,
    overId: Schema.String,
    depth: Schema.Finite,
    parentId: Schema.NullOr(Schema.String)
  },
  CancelledDrag: { id: Schema.String },
  Toggled: { id: Schema.String, collapsed: Schema.Boolean }
})

export type SortableTreeMessageType = typeof SortableTreeMessage.Type
export type SortableTreeEventType = typeof SortableTreeEvents.Type

/**
 * One row to draw: the item, the depth to show it at (the projected one for
 * the dragged row), whether it has children, and whether they show.
 */
export interface SortableTreeRow {
  readonly item: TreeItem
  readonly depth: number
  readonly hasChildren: boolean
  readonly expanded: boolean
}

/**
 * - `rows`: the rows to draw, without the children of collapsed rows or of
 *   the dragged one.
 * - `active`: the dragged item while a drag is active.
 * - `projection`: the depth and parent it would land at.
 * - `overlayVisible`: whether to draw `overlay`.
 * - `announcement`: what `status` should say, for the consumer to phrase.
 */
export interface SortableTreeParts {
  readonly phase: Phase
  readonly dragging: boolean
  readonly rows: ReadonlyArray<SortableTreeRow>
  readonly active: TreeItem | undefined
  readonly projection: { readonly depth: number; readonly parentId: string | null } | undefined
  readonly overlayVisible: boolean
  readonly announcement: SortableTreeAnnouncement | undefined
  readonly root: View.Part<string, []>
  readonly tree: View.Part<string, []>
  readonly item: <B extends Keyed>(options: {
    readonly element: B
    readonly id: string
  }) => ReturnType<B["attr"]>
  readonly toggle: <B extends View.PartTarget<"button">>(options: {
    readonly element: B
    readonly id: string
  }) => ReturnType<B["attr"]>
  readonly overlay: <B extends Keyed>(element: B) => ReturnType<B["attr"]>
  readonly status: View.Part<string, []>
}

export type SortableTreeComponent = Component.Headless<
  SortableTreeProps,
  SortableTreeEventType,
  SortableTreeParts,
  never,
  never,
  never,
  never,
  never,
  never,
  SortableTreeModel,
  SortableTreeMessageType
>

export interface CreateSortableTreeOptions {
  readonly name?: string
  readonly classPrefix?: string
  readonly sensors?: ReadonlyArray<SensorDescriptor>
  readonly modifiers?: ReadonlyArray<Modifier>
  readonly dropAnimation?: DropAnimationConfig
  readonly onBeforeDragStart?: (ctx: {
    readonly id: string
    readonly input: "pointer" | "keyboard"
  }) => boolean
}

const visibleTreeItems = (
  items: ReadonlyArray<TreeItem>,
  activeId: string | null
): ReadonlyArray<TreeItem> =>
  removeChildrenOf(
    items,
    items.flatMap((item) => (item.collapsed === true || item.id === activeId ? [item.id] : []))
  )

const collectVisibleBoxes = (
  visible: ReadonlyArray<TreeItem>,
  itemRects: Readonly<Record<string, Slot>>
): ReadonlyArray<Slot> | undefined => {
  if (visible.length === 0) {
    return undefined
  }
  const boxes: Array<Slot> = []
  for (const item of visible) {
    const rect = itemRects[item.id]
    if (rect === undefined) {
      return undefined
    }
    boxes.push(rect)
  }
  return boxes
}

/** Whether moving the tree changed the order, a depth or a parent. */
const changedTree = (before: ReadonlyArray<TreeItem>, after: ReadonlyArray<TreeItem>): boolean =>
  before !== after &&
  after.some((item, index) => {
    const was = before[index]
    return was?.id !== item.id || was.depth !== item.depth || was.parentId !== item.parentId
  })

/** Whether the dragged item left `items` under an active session. */
const outdated = (model: SortableTreeModel, props: SortableTreeProps): boolean =>
  lostActive(model.session.phase, model.activeId, props.items)

const changedProps = changedPropsSubscription(SortableTreeMessage.ChangedProps())

const idleFields = {
  session: resetSession,
  activeId: null,
  overId: null,
  projectedDepth: 0,
  projectedParentId: null,
  itemRects: {}
} satisfies UiStruct.EvolveFields<SortableTreeModel>

export const createSortableTree = (
  options: CreateSortableTreeOptions = {}
): SortableTreeComponent => {
  const name = options.name ?? "SortableTree"
  const classPrefix = options.classPrefix ?? "effected-dnd"
  const sensors = options.sensors ?? [PointerSensor()]
  const ListRef = Renderer.ref(`${name}.list`)
  const RowRef = Renderer.ref(`${name}.row`)

  const waitForSettle = (generation: number) =>
    waitForAnimations(ListRef, () => SortableTreeMessage.CompletedWaitForAnimations({ generation }))

  return Html.component({
    name,
    props: SortableTreeProps,
    model: SortableTreeModel,
    message: SortableTreeMessage,
    events: SortableTreeEvents,
    restore: false,
    reads: {
      provider: { provider: DirectionProvider, optional: true }
    }
  }).make({
    init: () => ({
      session: idleSession,
      activeId: null,
      overId: null,
      projectedDepth: 0,
      projectedParentId: null,
      itemRects: {},
      reduceMotion: false,
      announcement: null
    }),

    update: ($, message) => {
      const { items } = $.props
      const indentation = $.props.indentationWidth ?? 24
      const reduceMotion = $.model.reduceMotion || options.dropAnimation?.disabled === true

      // End a stale session before handling the message.
      if (outdated($.model, $.props)) {
        const { activeId, session } = $.model
        const next = $.evolve(idleFields)
        return isActivePhase(session.phase) && activeId !== null
          ? next.emit(SortableTreeEvents.CancelledDrag({ id: activeId }))
          : next
      }

      const evaluatePointerMove = (model: SortableTreeModel, x: number, y: number) => {
        if (model.activeId === null) {
          return undefined
        }
        const visible = visibleTreeItems(items, model.activeId)
        const fromIdx = visible.findIndex((i) => i.id === model.activeId)
        const boxes = collectVisibleBoxes(visible, model.itemRects)
        const overIdx =
          boxes !== undefined && fromIdx !== -1
            ? overAt(boxes, fromIdx, y, "vertical")
            : overFromDelta(Math.max(0, fromIdx), y, visible.length, DEFAULT_STRIDE)
        const overId = visible[overIdx]?.id ?? model.overId ?? model.activeId
        const projection = getProjection(visible, model.activeId, overId, x, indentation)
        return { overId, projection }
      }

      const moved = (id: string, overId: string, depth: number, parentId: string | null) =>
        $.evolve({
          overId,
          projectedDepth: depth,
          projectedParentId: parentId,
          announcement: SortableTreeAnnouncement.Moved({ id, overId, depth })
        }).emit(SortableTreeEvents.MovedOver({ id, overId, depth, parentId }))

      const drop = (id: string) => {
        const { projectedDepth: depth, projectedParentId: parentId } = $.model
        const overId = $.model.overId ?? id
        const dropped = SortableTreeEvents.Dropped({ id, depth, parentId })
        return $.evolve({
          ...idleFields,
          announcement: SortableTreeAnnouncement.Dropped({ id, depth, parentId })
        }).emit(
          ...(changedTree(items, moveTreeItem(items, id, overId, depth, parentId))
            ? [dropped, SortableTreeEvents.MovedItem({ id, overId, depth, parentId })]
            : [dropped])
        )
      }

      const cancel = () => {
        const { activeId, session } = $.model
        if (session.phase === "idle" || session.phase === "restoring" || activeId === null) {
          return $
        }
        if (session.phase === "pressed") {
          return $.evolve(idleFields)
        }
        const announcement = SortableTreeAnnouncement.Cancelled({ id: activeId })
        if (reduceMotion) {
          return $.evolve({ ...idleFields, announcement }).emit(
            SortableTreeEvents.CancelledDrag({ id: activeId })
          )
        }
        const restoring = beginSettleSession(session, "restoring")
        return $.evolve({ session: restoring, announcement })
          .emit(SortableTreeEvents.CancelledDrag({ id: activeId }))
          .run(waitForSettle(restoring.generation))
      }

      const pick = (id: string) => {
        const { session } = $.model
        if (session.phase === "idle") {
          const item = items.find((i) => i.id === id)
          if ($.props.disabled === true || item === undefined || item.disabled === true) {
            return $
          }
          if (
            options.onBeforeDragStart !== undefined &&
            !options.onBeforeDragStart({ id, input: "keyboard" })
          ) {
            return $.emit(SortableTreeEvents.AbortedDrag({ id, reason: "beforeDragStart" }))
          }
          return $.evolve({
            session: startKeyboardSession(session),
            activeId: id,
            overId: id,
            projectedDepth: item.depth,
            projectedParentId: item.parentId,
            announcement: SortableTreeAnnouncement.PickedUp({ id, depth: item.depth })
          }).emit(SortableTreeEvents.StartedDrag({ id, depth: item.depth, input: "keyboard" }))
        }
        if (session.phase === "dragging" && !session.pointer && $.model.activeId === id) {
          return drop(id).run(HtmlCommand.Focus.make({ ref: RowRef.at(id) }).pipe(Command.asNoop))
        }
        return $
      }

      const moveToRow = (activeId: string, visible: ReadonlyArray<TreeItem>, index: number) => {
        const target = visible[index]
        const activeItem = items.find((i) => i.id === activeId)
        if (target === undefined || target.id === $.model.overId) {
          return $
        }
        const dragOffsetX =
          activeItem !== undefined ? ($.model.projectedDepth - activeItem.depth) * indentation : 0
        const projection = getProjection(visible, activeId, target.id, dragOffsetX, indentation)
        return moved(activeId, target.id, projection.depth, projection.parentId)
      }

      const stepDepth = (activeId: string, visible: ReadonlyArray<TreeItem>, delta: number) => {
        const overId = $.model.overId ?? activeId
        const activeItem = items.find((i) => i.id === activeId)
        if (activeItem === undefined) {
          return $
        }
        const desiredOffsetX = ($.model.projectedDepth + delta - activeItem.depth) * indentation
        const projection = getProjection(visible, activeId, overId, desiredOffsetX, indentation)
        return projection.depth === $.model.projectedDepth
          ? $
          : moved(activeId, overId, projection.depth, projection.parentId)
      }

      /** Up, Down, Home and End move between rows; the inline arrows change depth. */
      const navigate = (activeId: string, key: string) => {
        const visible = visibleTreeItems(items, activeId)
        const at = visible.findIndex((i) => i.id === ($.model.overId ?? activeId))
        const row = ListNavigation.target(key, {
          at,
          last: visible.length - 1,
          orientation: "vertical",
          loop: "none"
        })
        if (row !== undefined) {
          return moveToRow(activeId, visible, row)
        }
        const depth = ListNavigation.arrowKeys("horizontal", $.reads.provider?.direction === "rtl")
        return key === depth.next
          ? stepDepth(activeId, visible, 1)
          : key === depth.previous
            ? stepDepth(activeId, visible, -1)
            : $
      }

      return SortableTreeMessage.match(message, {
        PressedItem: ({ id, x, y, pointerType }) => {
          const item = items.find((i) => i.id === id)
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
            return $.emit(SortableTreeEvents.AbortedDrag({ id, reason: "beforeDragStart" }))
          }
          const matched = matchSensor(sensors, { pointerType, button: 0 })
          if (matched === undefined) {
            return $
          }
          const session = startPointerSession($.model.session, x, y, matched.type)
          return $.evolve({
            session,
            activeId: id,
            overId: id,
            projectedDepth: item.depth,
            projectedParentId: item.parentId,
            itemRects: {}
          })
            .emit(SortableTreeEvents.HeldItem({ id, sensor: matched.type }))
            .run(
              ...visibleTreeItems(items, id).map((row) =>
                measure(RowRef.at(row.id), (rect) =>
                  SortableTreeMessage.CompletedMeasureItem({
                    epoch: session.epoch,
                    id: row.id,
                    rect
                  })
                )
              )
            )
        },
        MovedPointer: ({ x: pointerX, y: pointerY }) => {
          const activeId = $.model.activeId
          if (activeId === null) {
            return $
          }
          const matched = sensors.find((s) => s.type === $.model.session.sensor)
          const moveResult = movePointerSession($.model.session, pointerX, pointerY, {
            activationDistance: $.props.activationDistance,
            activationConstraint: matched?.activationConstraint,
            modifiers: options.modifiers,
            activeRect: $.model.itemRects[activeId] ?? null,
            activeId,
            overId: $.model.overId
          })
          if (moveResult.status === "ignored" || moveResult.status === "pending") {
            return $
          }
          if (moveResult.status === "aborted") {
            return $.evolve(idleFields).emit(
              SortableTreeEvents.AbortedDrag({ id: activeId, reason: "tolerance" })
            )
          }
          const nextTarget = evaluatePointerMove(
            $.model,
            moveResult.session.x,
            moveResult.session.y
          )
          if (nextTarget === undefined) {
            return $
          }
          const { overId, projection } = nextTarget
          const started = moveResult.status === "started"
          const changed = overId !== $.model.overId || projection.depth !== $.model.projectedDepth
          const { depth, parentId } = projection
          return $.evolve({
            session: moveResult.session,
            overId,
            projectedDepth: depth,
            projectedParentId: parentId,
            announcement: (announcement) =>
              started
                ? SortableTreeAnnouncement.PickedUp({ id: activeId, depth })
                : changed
                  ? SortableTreeAnnouncement.Moved({ id: activeId, overId, depth })
                  : announcement
          }).emit(
            ...(started
              ? [SortableTreeEvents.StartedDrag({ id: activeId, depth, input: "pointer" })]
              : []),
            ...(changed
              ? [SortableTreeEvents.MovedOver({ id: activeId, overId, depth, parentId })]
              : [])
          )
        },
        ElapsedActivationDelay: ({ epoch }) => {
          const activated = activateDelaySession($.model.session, epoch)
          const activeId = $.model.activeId
          if (activated === undefined || activeId === null) {
            return $
          }
          const depth = $.model.projectedDepth
          return $.evolve({
            session: activated,
            announcement: SortableTreeAnnouncement.PickedUp({ id: activeId, depth })
          }).emit(SortableTreeEvents.StartedDrag({ id: activeId, depth, input: "pointer" }))
        },
        ReleasedPointer: () => {
          const { activeId, session } = $.model
          if (!session.pointer || activeId === null) {
            return $
          }
          if (session.phase === "pressed") {
            return $.evolve(idleFields).emit(
              SortableTreeEvents.AbortedDrag({ id: activeId, reason: "released" })
            )
          }
          if (session.phase !== "dragging") {
            return $
          }
          if (reduceMotion) {
            return drop(activeId)
          }
          const activeRect = $.model.itemRects[activeId]
          const overRect = $.model.overId !== null ? $.model.itemRects[$.model.overId] : undefined
          const startDepth = items.find((i) => i.id === activeId)?.depth ?? $.model.projectedDepth
          const place =
            activeRect !== undefined && overRect !== undefined
              ? {
                  x: ($.model.projectedDepth - startDepth) * indentation,
                  y: overRect.top - activeRect.top
                }
              : { x: 0, y: 0 }
          const dropping = beginSettleSession(session, "dropping", place)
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
          const { session } = $.model
          return session.phase !== "dragging" || session.pointer || $.model.activeId !== id
            ? $
            : navigate(id, key)
        },
        // The toggle's own pointerdown keeps a press on it from starting a drag of its row.
        PressedToggle: () => $,
        ClickedToggle: ({ id }) => {
          const item = items.find((i) => i.id === id)
          return item === undefined
            ? $
            : $.emit(SortableTreeEvents.Toggled({ id, collapsed: item.collapsed !== true }))
        },
        CompletedMeasureItem: ({ epoch, id, rect }) => {
          if (epoch !== $.model.session.epoch || rect === null) {
            return $
          }
          const itemRects = { ...$.model.itemRects, [id]: rect }
          const { activeId, session } = $.model
          const target =
            session.phase === "dragging" && session.pointer
              ? evaluatePointerMove({ ...$.model, itemRects }, session.x, session.y)
              : undefined
          if (
            target === undefined ||
            activeId === null ||
            (target.overId === $.model.overId && target.projection.depth === $.model.projectedDepth)
          ) {
            return $.evolve({ itemRects })
          }
          return moved(
            activeId,
            target.overId,
            target.projection.depth,
            target.projection.parentId
          ).evolve({ itemRects })
        },
        CompletedWaitForAnimations: ({ generation }) => {
          const { activeId, session } = $.model
          if (generation !== session.generation || activeId === null) {
            return $
          }
          if (session.phase === "dropping") {
            return drop(activeId)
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
      ...commonDragSubscriptions<SortableTreeMessageType>({
        phase: model.session.phase,
        epoch: model.session.epoch,
        sensor: model.session.sensor,
        sensors,
        delayKey: `${name}-activation-delay`,
        onMotionPreference: (reduce) => SortableTreeMessage.ChangedMotionPreference({ reduce }),
        onActivationDelay: (epoch) => SortableTreeMessage.ElapsedActivationDelay({ epoch }),
        onEscape: () => SortableTreeMessage.PressedEscape(),
        onPointerCancel: () => SortableTreeMessage.CancelledPointer()
      }),
      outdated(model, props) && changedProps
    ],

    parts: (p, model) => {
      const props = p.props
      const { items } = props
      const indentation = props.indentationWidth ?? 24
      const treeDisabled = props.disabled === true
      const feedback: FeedbackMode = props.feedback ?? "default"
      const stale = outdated(model, props)
      const session = stale ? resetSession(model.session) : model.session
      const activeId = stale ? null : model.activeId
      const moving = isActivePhase(session.phase)
      const find = lookup(name, items)
      const parents = new Set(items.map((item) => item.parentId))

      const rows = visibleTreeItems(items, moving ? activeId : null).map(
        (item): SortableTreeRow => ({
          item,
          depth: moving && item.id === activeId ? model.projectedDepth : item.depth,
          hasChildren: parents.has(item.id),
          expanded: parents.has(item.id) && item.collapsed !== true
        })
      )
      const active = moving ? items.find((item) => item.id === activeId) : undefined

      const itemPart = p.part((b, id: string) => {
        const item = find(id).entry
        const disabled = treeDisabled || item.disabled === true
        const isDragging = moving && activeId === id
        const placeholder = isDragging && feedback !== "none" && feedback !== "move"
        const movingInPlace = isDragging && feedback === "move"
        const depth = isDragging ? model.projectedDepth : item.depth
        const hasChildren = parents.has(id)
        const keyboardDragging = !session.pointer && session.phase === "dragging" && activeId === id
        const own = withOwnStyle(
          b
            .attrs({
              class: classes(
                `${classPrefix}-item`,
                `${classPrefix}-tree-item`,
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
              role: "treeitem",
              "aria-level": String(depth + 1),
              "aria-expanded": hasChildren ? String(item.collapsed !== true) : undefined,
              "aria-disabled": flag(disabled),
              "data-id": id,
              "data-depth": String(depth),
              "data-dragging": flag(isDragging)
            })
            .ref(RowRef.at(id)),
          {
            paddingLeft: `${16 + depth * indentation}px`,
            "--dnd-depth": String(depth),
            "--dnd-shift": movingInPlace ? `${session.x}px ${session.y}px` : undefined
          }
        )
        return withDragHandlers(
          own,
          { phase: session.phase, pointer: session.pointer, disabled, keyboardDragging },
          {
            pressed: (press) => SortableTreeMessage.PressedItem({ id, ...press }),
            moved: (x, y) => SortableTreeMessage.MovedPointer({ x, y }),
            released: () => SortableTreeMessage.ReleasedPointer(),
            cancelled: () => SortableTreeMessage.CancelledPointer(),
            key: (key) => SortableTreeMessage.PressedKey({ id, key })
          }
        )
      })

      const togglePart = p.part("button", (b, id: string) => {
        const item = find(id).entry
        return (
          b
            .attrs({
              type: "button",
              class: `${classPrefix}-tree-toggle`,
              "aria-expanded": item.collapsed === true ? "false" : "true"
            })
            .on("pointerdown", SortableTreeMessage.PressedToggle())
            .on("click", SortableTreeMessage.ClickedToggle({ id }))
            // Its own keydown handler keeps Space and Enter from reaching the row.
            .on(
              "keydown",
              ({ alt, composing, ctrl, key, meta, shift }) =>
                !composing && !alt && !ctrl && !meta && !shift && (key === " " || key === "Enter")
                  ? SortableTreeMessage.ClickedToggle({ id })
                  : undefined,
              preventDefault
            )
        )
      })

      const overlayPart = p.part((b) =>
        overlayAttributes(b, {
          classPrefix,
          session,
          sourceRect: activeId === null ? null : (model.itemRects[activeId] ?? null),
          feedback,
          dropAnimation: options.dropAnimation,
          portal: props.portalOverlay === true
        })
      )

      return {
        phase: session.phase,
        dragging: moving,
        rows,
        active,
        projection: moving
          ? { depth: model.projectedDepth, parentId: model.projectedParentId }
          : undefined,
        overlayVisible:
          active !== undefined &&
          model.itemRects[active.id] !== undefined &&
          feedback !== "none" &&
          feedback !== "move",
        announcement: model.announcement ?? undefined,
        root: p.part((b) =>
          b.attrs({
            class: classes(classPrefix, `${classPrefix}-tree`, moving && `${classPrefix}-dragging`),
            "data-phase": session.phase
          })
        ),
        tree: p.part((b) => b.attrs({ class: `${classPrefix}-list`, role: "tree" }).ref(ListRef)),
        item: keyedById(itemPart),
        toggle: View.wrapPart(
          togglePart,
          <B extends View.PartTarget<"button">>({
            element,
            id
          }: {
            readonly element: B
            readonly id: string
          }): ReturnType<B["attr"]> => togglePart(element, id)
        ),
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

export const SortableTree: SortableTreeComponent = createSortableTree()
