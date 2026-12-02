import { UiSchema } from "@effect/ui"
import type { View } from "@effect/ui"
import { Html, HtmlCommand } from "@effect/ui/html"
import { Schema } from "effect"
import { DEFAULT_STRIDE, isActivePhase, overAt, overFromDelta } from "../domain/drag.ts"
import type { Modifier } from "../domain/modifiers.ts"
import {
  DragSessionSchema,
  FeedbackModeSchema,
  SlotSchema,
  TreeItemSchema
} from "../domain/schema.ts"
import type { FeedbackMode, Slot, TreeItem } from "../domain/schema.ts"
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
import { renderDragOverlay } from "./DragOverlay.ts"
import {
  commonDragSubscriptions,
  defaultItemContent,
  prefersReducedMotion,
  toSlot
} from "./shared.ts"

export const SortableTreeModel = Schema.Struct({
  items: Schema.Array(TreeItemSchema),
  session: DragSessionSchema,
  activeId: Schema.NullOr(Schema.String),
  overId: Schema.NullOr(Schema.String),
  projectedDepth: Schema.Number,
  projectedParentId: Schema.NullOr(Schema.String),
  itemRects: Schema.Record(Schema.String, SlotSchema),
  pressedAt: Schema.Number,
  reduceMotion: Schema.Boolean,
  announcement: Schema.String
})

export const SortableTreeProps = Schema.Struct({
  items: Schema.optional(Schema.Array(TreeItemSchema)),
  controlled: Schema.optional(Schema.Boolean),
  indentationWidth: Schema.optional(Schema.Number),
  activationDistance: Schema.optional(Schema.Number),
  feedback: Schema.optional(FeedbackModeSchema),
  portalOverlay: Schema.optional(Schema.Boolean),
  disabled: Schema.optional(Schema.Boolean),
  ariaLabel: Schema.optional(Schema.String)
})

export const SortableTreeMessage = UiSchema.TaggedEnum({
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
  SteppedRow: { delta: Schema.Number },
  SteppedDepth: { delta: Schema.Number },
  DelayElapsed: { epoch: Schema.Number },
  ToggledCollapse: { id: Schema.String },
  Measured: { epoch: Schema.Number, id: Schema.String, rect: Schema.NullOr(SlotSchema) },
  Settled: { generation: Schema.Number },
  ChangedMotion: { reduce: Schema.Boolean },
  Ignored: {}
})

export const SortableTreeEvents = UiSchema.TaggedEnum({
  DragPending: {
    id: Schema.String,
    sensor: Schema.String
  },
  DragAborted: {
    id: Schema.String,
    reason: Schema.Literals(["tolerance", "released", "beforeDragStart"])
  },
  DragStarted: {
    id: Schema.String,
    depth: Schema.Number,
    input: Schema.Literals(["pointer", "keyboard"])
  },
  DragMoved: {
    id: Schema.String,
    overId: Schema.String,
    depth: Schema.Number,
    parentId: Schema.NullOr(Schema.String)
  },
  DragEnded: {
    items: Schema.Array(TreeItemSchema),
    id: Schema.String,
    depth: Schema.Number,
    parentId: Schema.NullOr(Schema.String)
  },
  DragCancelled: { id: Schema.String }
})

export type SortableTreeMessageType = typeof SortableTreeMessage.Type
export type SortableTreeEventType = typeof SortableTreeEvents.Type

export interface CreateSortableTreeOptions {
  readonly name?: string
  readonly classPrefix?: string
  readonly sensors?: ReadonlyArray<SensorDescriptor>
  readonly modifiers?: ReadonlyArray<Modifier>
  readonly dropAnimation?: DropAnimationConfig
  readonly now?: () => number
  readonly onBeforeDragStart?: (ctx: {
    readonly id: string
    readonly input: "pointer" | "keyboard"
  }) => boolean
  readonly renderItem?: (
    h: Html.H<SortableTreeMessageType>,
    item: TreeItem,
    ctx: { readonly depth: number; readonly isDragging: boolean; readonly classPrefix: string }
  ) => View.Content<SortableTreeMessageType> | ReadonlyArray<View.Content<SortableTreeMessageType>>
  readonly renderOverlay?: (
    h: Html.H<SortableTreeMessageType>,
    item: TreeItem,
    ctx: { readonly depth: number; readonly classPrefix: string }
  ) => View.Content<SortableTreeMessageType> | ReadonlyArray<View.Content<SortableTreeMessageType>>
}

const visibleTreeItems = (
  items: ReadonlyArray<TreeItem>,
  activeId: string | null
): ReadonlyArray<TreeItem> => {
  const collapsedIds: Array<string> = []
  for (const item of items) {
    if (item.collapsed === true || item.id === activeId) {
      collapsedIds.push(item.id)
    }
  }
  return removeChildrenOf(items, collapsedIds)
}

const defaultTreeItemRender: NonNullable<CreateSortableTreeOptions["renderItem"]> = (
  h,
  item,
  ctx
) => defaultItemContent(h, item, ctx.classPrefix)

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

/**
 * Hierarchical sortable tree component with depth projection, subtree dragging,
 * and collapsible branches.
 */
export const createSortableTree = (options: CreateSortableTreeOptions = {}) => {
  const name = options.name ?? "SortableTree"
  const classPrefix = options.classPrefix ?? "effected-dnd"
  const sensors = options.sensors ?? [PointerSensor()]
  const now = options.now ?? Date.now
  const ListRef = Html.ref(`${name}.list`, "ul")
  const RowRef = Html.ref(`${name}.row`, "li")
  const renderItem = options.renderItem ?? defaultTreeItemRender
  const renderOverlay =
    options.renderOverlay ??
    ((h, item, ctx) =>
      renderItem(h, item, {
        depth: ctx.depth,
        isDragging: true,
        classPrefix: ctx.classPrefix
      }))

  const resetDrag = (model: typeof SortableTreeModel.Type): typeof SortableTreeModel.Type => ({
    ...model,
    session: resetSession(model.session),
    activeId: null,
    overId: null,
    projectedDepth: 0,
    projectedParentId: null,
    itemRects: {},
    pressedAt: 0
  })

  return Html.component({
    name,
    props: SortableTreeProps,
    model: SortableTreeModel,
    message: SortableTreeMessage,
    events: SortableTreeEvents
  }).make({
    init: ($) => ({
      items: $.props.items ?? [],
      session: idleSession,
      activeId: null,
      overId: null,
      projectedDepth: 0,
      projectedParentId: null,
      itemRects: {},
      pressedAt: 0,
      reduceMotion: prefersReducedMotion(),
      announcement: ""
    }),

    update: ($, message) => {
      const indentation = $.props.indentationWidth ?? 24
      const reduceMotion = $.model.reduceMotion || options.dropAnimation?.disabled === true
      const currentItems = (): ReadonlyArray<TreeItem> =>
        $.props.controlled === true &&
        $.props.items !== undefined &&
        $.model.session.phase === "idle"
          ? $.props.items
          : $.model.items

      const evaluatePointerMove = (model: typeof SortableTreeModel.Type, x: number, y: number) => {
        if (model.activeId === null) {
          return undefined
        }
        const visible = visibleTreeItems(model.items, model.activeId)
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

      return SortableTreeMessage.match(message, {
        Pressed: ({ id, x, y, pointerType, timeStamp }) => {
          const baseItems = currentItems()
          const item = baseItems.find((i) => i.id === id)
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
            return $.emit(SortableTreeEvents.DragAborted({ id, reason: "beforeDragStart" }))
          }
          const matched = matchSensor(sensors, {
            pointerType: pointerType ?? "mouse",
            button: 0
          })
          if (matched === undefined) {
            return $
          }
          const visible = visibleTreeItems(baseItems, id)
          const session = startPointerSession($.model.session, x, y, matched.type)
          return $.set({
            ...$.model,
            items: baseItems,
            session,
            activeId: id,
            overId: id,
            projectedDepth: item.depth,
            projectedParentId: item.parentId,
            itemRects: {},
            pressedAt: timeStamp ?? 0
          })
            .emit(SortableTreeEvents.DragPending({ id, sensor: matched.type }))
            .run(
              ...visible.map((vis) =>
                HtmlCommand.measure(RowRef.at(vis.id), (rect) =>
                  SortableTreeMessage.Measured({
                    epoch: session.epoch,
                    id: vis.id,
                    rect: toSlot(rect)
                  })
                )
              )
            )
        },
        Moved: ({ x: pointerX, y: pointerY, timeStamp }) => {
          if ($.model.activeId === null) {
            return $
          }
          const matched = sensors.find((s) => s.type === $.model.session.sensor)
          const elapsedMs =
            timeStamp !== undefined && $.model.pressedAt > 0
              ? Math.max(0, timeStamp - $.model.pressedAt)
              : 0
          const moveResult = movePointerSession($.model.session, pointerX, pointerY, {
            activationDistance: $.props.activationDistance,
            activationConstraint: matched?.activationConstraint,
            modifiers: options.modifiers,
            activeRect: $.model.itemRects[$.model.activeId] ?? null,
            activeId: $.model.activeId,
            overId: $.model.overId,
            elapsedMs
          })
          if (moveResult.status === "ignored" || moveResult.status === "pending") {
            return $
          }
          if (moveResult.status === "aborted") {
            const abortedId = $.model.activeId
            return $.set(resetDrag($.model)).emit(
              SortableTreeEvents.DragAborted({ id: abortedId, reason: "tolerance" })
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

          let next = $.set({
            ...$.model,
            session: moveResult.session,
            overId,
            projectedDepth: projection.depth,
            projectedParentId: projection.parentId,
            announcement: started
              ? `Picked up ${$.model.activeId} at level ${projection.depth + 1}.`
              : $.model.announcement
          })
          if (started) {
            next = next.emit(
              SortableTreeEvents.DragStarted({
                id: $.model.activeId,
                depth: projection.depth,
                input: "pointer"
              })
            )
          }
          if (changed) {
            next = next.emit(
              SortableTreeEvents.DragMoved({
                id: $.model.activeId,
                overId,
                depth: projection.depth,
                parentId: projection.parentId
              })
            )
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
            announcement: `Picked up ${$.model.activeId} at level ${$.model.projectedDepth + 1}.`
          }).emit(
            SortableTreeEvents.DragStarted({
              id: $.model.activeId,
              depth: $.model.projectedDepth,
              input: "pointer"
            })
          )
        },
        Released: () => {
          if (!$.model.session.pointer || $.model.activeId === null) {
            return $
          }
          const activeId = $.model.activeId
          if ($.model.session.phase === "pressed") {
            return $.set(resetDrag($.model)).emit(
              SortableTreeEvents.DragAborted({ id: activeId, reason: "released" })
            )
          }
          if ($.model.session.phase !== "dragging") {
            return $
          }
          if (reduceMotion) {
            const nextItems = moveTreeItem(
              $.model.items,
              activeId,
              $.model.overId ?? activeId,
              $.model.projectedDepth,
              $.model.projectedParentId
            )
            return $.set({
              ...resetDrag($.model),
              items: nextItems,
              announcement: `Dropped ${activeId} at level ${$.model.projectedDepth + 1}.`
            }).emit(
              SortableTreeEvents.DragEnded({
                items: nextItems,
                id: activeId,
                depth: $.model.projectedDepth,
                parentId: $.model.projectedParentId
              })
            )
          }
          const activeRect = $.model.itemRects[activeId]
          const overRect = $.model.overId !== null ? $.model.itemRects[$.model.overId] : undefined
          const place =
            activeRect !== undefined && overRect !== undefined
              ? {
                  x:
                    ($.model.projectedDepth -
                      ($.model.items.find((i) => i.id === activeId)?.depth ??
                        $.model.projectedDepth)) *
                    indentation,
                  y: overRect.top - activeRect.top
                }
              : { x: 0, y: 0 }
          const session = beginSettleSession($.model.session, "dropping", place)
          return $.set({ ...$.model, session }).run(
            HtmlCommand.waitForAnimations(ListRef, () =>
              SortableTreeMessage.Settled({ generation: session.generation })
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
            return $.set(resetDrag($.model))
          }
          if (reduceMotion) {
            return $.set({
              ...resetDrag($.model),
              announcement: `Cancelled dragging ${activeId}.`
            }).emit(SortableTreeEvents.DragCancelled({ id: activeId }))
          }
          const session = beginSettleSession($.model.session, "restoring")
          return $.set({
            ...$.model,
            session,
            announcement: `Cancelled dragging ${activeId}.`
          })
            .emit(SortableTreeEvents.DragCancelled({ id: activeId }))
            .run(
              HtmlCommand.waitForAnimations(ListRef, () =>
                SortableTreeMessage.Settled({ generation: session.generation })
              )
            )
        },
        Picked: ({ id }) => {
          if ($.model.session.phase === "idle") {
            const baseItems = currentItems()
            const item = baseItems.find((i) => i.id === id)
            if ($.props.disabled === true || item === undefined || item.disabled === true) {
              return $
            }
            if (
              options.onBeforeDragStart !== undefined &&
              !options.onBeforeDragStart({ id, input: "keyboard" })
            ) {
              return $.emit(SortableTreeEvents.DragAborted({ id, reason: "beforeDragStart" }))
            }
            return $.set({
              ...$.model,
              items: baseItems,
              session: startKeyboardSession($.model.session),
              activeId: id,
              overId: id,
              projectedDepth: item.depth,
              projectedParentId: item.parentId,
              announcement: `Picked up ${id} at level ${item.depth + 1}.`
            }).emit(SortableTreeEvents.DragStarted({ id, depth: item.depth, input: "keyboard" }))
          }
          if (
            $.model.session.phase === "dragging" &&
            !$.model.session.pointer &&
            $.model.activeId === id
          ) {
            const nextItems = moveTreeItem(
              $.model.items,
              id,
              $.model.overId ?? id,
              $.model.projectedDepth,
              $.model.projectedParentId
            )
            return $.set({
              ...resetDrag($.model),
              items: nextItems,
              announcement: `Dropped ${id} at level ${$.model.projectedDepth + 1}.`
            })
              .emit(
                SortableTreeEvents.DragEnded({
                  items: nextItems,
                  id,
                  depth: $.model.projectedDepth,
                  parentId: $.model.projectedParentId
                })
              )
              .run(HtmlCommand.focus(RowRef.at(id), () => SortableTreeMessage.Ignored()))
          }
          return $
        },
        SteppedRow: ({ delta }) => {
          if (
            $.model.session.phase !== "dragging" ||
            $.model.session.pointer ||
            $.model.activeId === null
          ) {
            return $
          }
          const visible = visibleTreeItems($.model.items, $.model.activeId)
          const currentIdx = visible.findIndex((i) => i.id === ($.model.overId ?? $.model.activeId))
          const nextIdx = Math.min(visible.length - 1, Math.max(0, currentIdx + delta))
          const target = visible[nextIdx]
          if (target === undefined) {
            return $
          }
          const activeItem = $.model.items.find((i) => i.id === $.model.activeId)
          const dragOffsetX =
            activeItem !== undefined ? ($.model.projectedDepth - activeItem.depth) * indentation : 0
          const projection = getProjection(
            visible,
            $.model.activeId,
            target.id,
            dragOffsetX,
            indentation
          )
          return $.set({
            ...$.model,
            overId: target.id,
            projectedDepth: projection.depth,
            projectedParentId: projection.parentId
          }).emit(
            SortableTreeEvents.DragMoved({
              id: $.model.activeId,
              overId: target.id,
              depth: projection.depth,
              parentId: projection.parentId
            })
          )
        },
        SteppedDepth: ({ delta }) => {
          if (
            $.model.session.phase !== "dragging" ||
            $.model.session.pointer ||
            $.model.activeId === null
          ) {
            return $
          }
          const visible = visibleTreeItems($.model.items, $.model.activeId)
          const overId = $.model.overId ?? $.model.activeId
          const activeItem = $.model.items.find((i) => i.id === $.model.activeId)
          if (activeItem === undefined) {
            return $
          }
          const desiredOffsetX = ($.model.projectedDepth + delta - activeItem.depth) * indentation
          const projection = getProjection(
            visible,
            $.model.activeId,
            overId,
            desiredOffsetX,
            indentation
          )
          if (projection.depth === $.model.projectedDepth) {
            return $
          }
          return $.set({
            ...$.model,
            projectedDepth: projection.depth,
            projectedParentId: projection.parentId
          }).emit(
            SortableTreeEvents.DragMoved({
              id: $.model.activeId,
              overId,
              depth: projection.depth,
              parentId: projection.parentId
            })
          )
        },
        ToggledCollapse: ({ id }) =>
          $.evolve({
            items: currentItems().map((item) =>
              item.id === id ? { ...item, collapsed: item.collapsed !== true } : item
            )
          }),
        Measured: ({ epoch, id, rect }) => {
          if (epoch !== $.model.session.epoch || rect === null) {
            return $
          }
          const nextModel = {
            ...$.model,
            itemRects: { ...$.model.itemRects, [id]: rect }
          }
          if (nextModel.session.phase === "dragging" && nextModel.session.pointer) {
            const target = evaluatePointerMove(nextModel, nextModel.session.x, nextModel.session.y)
            if (
              target !== undefined &&
              nextModel.activeId !== null &&
              (target.overId !== nextModel.overId ||
                target.projection.depth !== nextModel.projectedDepth)
            ) {
              return $.set({
                ...nextModel,
                overId: target.overId,
                projectedDepth: target.projection.depth,
                projectedParentId: target.projection.parentId
              }).emit(
                SortableTreeEvents.DragMoved({
                  id: nextModel.activeId,
                  overId: target.overId,
                  depth: target.projection.depth,
                  parentId: target.projection.parentId
                })
              )
            }
          }
          return $.set(nextModel)
        },
        Settled: ({ generation }) => {
          if (generation !== $.model.session.generation || $.model.activeId === null) {
            return $
          }
          if ($.model.session.phase === "dropping") {
            const nextItems = moveTreeItem(
              $.model.items,
              $.model.activeId,
              $.model.overId ?? $.model.activeId,
              $.model.projectedDepth,
              $.model.projectedParentId
            )
            const id = $.model.activeId
            const depth = $.model.projectedDepth
            const parentId = $.model.projectedParentId
            return $.set({
              ...resetDrag($.model),
              items: nextItems,
              announcement: `Dropped ${id} at level ${depth + 1}.`
            }).emit(SortableTreeEvents.DragEnded({ items: nextItems, id, depth, parentId }))
          }
          if ($.model.session.phase === "restoring") {
            return $.set(resetDrag($.model))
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
        delayKeyPrefix: "dnd-tree-delay",
        onMotion: (reduce) => SortableTreeMessage.ChangedMotion({ reduce }),
        onDelay: (epoch) => SortableTreeMessage.DelayElapsed({ epoch }),
        onCancel: () => SortableTreeMessage.Cancelled()
      }),

    view: (h, model) => {
      const props = h.props
      const indentation = props.indentationWidth ?? 24
      const treeDisabled = props.disabled === true
      const feedback: FeedbackMode = props.feedback ?? "default"
      const { session } = model
      const moving = isActivePhase(session.phase)
      const items =
        props.controlled === true && props.items !== undefined && session.phase === "idle"
          ? props.items
          : model.items
      const visible = visibleTreeItems(items, moving ? model.activeId : null)

      const rows = visible.map((item) => {
        const disabled = treeDisabled || item.disabled === true
        const isDragging = moving && model.activeId === item.id
        const isPlaceholder = isDragging && feedback !== "none" && feedback !== "move"
        const isMovingInPlace = isDragging && feedback === "move"
        const displayDepth = isDragging ? model.projectedDepth : item.depth
        const hasChildren = items.some((candidate) => candidate.parentId === item.id)

        const content = renderItem(h, item, { depth: displayDepth, isDragging, classPrefix })
        const row = h.li
          .key(item.id)
          .ref(RowRef.at(item.id))
          .class(
            `${classPrefix}-item`,
            `${classPrefix}-tree-item`,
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
          .attr("role", "treeitem")
          .attr("aria-level", String(displayDepth + 1))
          .attr(
            "aria-expanded",
            hasChildren ? (item.collapsed !== true ? "true" : "false") : undefined
          )
          .attr("data-id", item.id)
          .attr("data-depth", String(displayDepth))
          .style(
            isMovingInPlace
              ? {
                  paddingLeft: `${16 + displayDepth * indentation}px`,
                  "--dnd-shift": `${session.x}px ${session.y}px`
                }
              : { paddingLeft: `${16 + displayDepth * indentation}px` }
          )
          .on(
            "pointerdown",
            (event) =>
              !disabled && session.phase === "idle" && event.button === 0
                ? SortableTreeMessage.Pressed({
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
              ? SortableTreeMessage.Moved({ x: event.x, y: event.y, timeStamp: now() })
              : undefined
          )
          .on("pointerup", () =>
            session.pointer && (session.phase === "pressed" || session.phase === "dragging")
              ? SortableTreeMessage.Released()
              : undefined
          )
          .on("pointercancel", () =>
            session.phase !== "idle" ? SortableTreeMessage.Cancelled() : undefined
          )
          .on(
            "keydown",
            ({ key }) => {
              if (
                (key === " " || key === "Enter") &&
                ((!disabled && session.phase === "idle") ||
                  (!session.pointer && session.phase === "dragging" && model.activeId === item.id))
              ) {
                return SortableTreeMessage.Picked({ id: item.id })
              }
              if (!session.pointer && session.phase === "dragging" && model.activeId === item.id) {
                if (key === "ArrowDown") {
                  return SortableTreeMessage.SteppedRow({ delta: 1 })
                }
                if (key === "ArrowUp") {
                  return SortableTreeMessage.SteppedRow({ delta: -1 })
                }
                if (key === "ArrowRight") {
                  return SortableTreeMessage.SteppedDepth({ delta: 1 })
                }
                if (key === "ArrowLeft") {
                  return SortableTreeMessage.SteppedDepth({ delta: -1 })
                }
              }
              if (key === "Escape" && session.phase !== "idle") {
                return SortableTreeMessage.Cancelled()
              }
              return undefined
            },
            { preventDefault: true }
          )

        return row.children(
          hasChildren
            ? h.button
                .attr("type", "button")
                .class(`${classPrefix}-tree-toggle`)
                .attr("aria-label", item.collapsed === true ? "Expand" : "Collapse")
                .on("pointerdown", () => SortableTreeMessage.Ignored())
                .on("click", () => SortableTreeMessage.ToggledCollapse({ id: item.id }))
                .children(item.collapsed === true ? "▸" : "▾")
            : undefined,
          content
        )
      })

      const activeItem =
        model.activeId !== null ? items.find((i) => i.id === model.activeId) : undefined
      const overlay =
        activeItem !== undefined
          ? renderDragOverlay({
              h,
              key: `${name}-overlay`,
              phase: session.phase,
              pointer: session.pointer,
              x: session.x,
              y: session.y,
              sourceRect: model.itemRects[activeItem.id] ?? null,
              classPrefix,
              feedback,
              dropAnimation: options.dropAnimation,
              portal: props.portalOverlay,
              content: renderOverlay(h, activeItem, {
                depth: model.projectedDepth,
                classPrefix
              })
            })
          : undefined

      return h.div
        .class(classPrefix, `${classPrefix}-tree`, moving && `${classPrefix}-dragging`)
        .attr("data-phase", session.phase)
        .children(
          h.ul
            .ref(ListRef)
            .class(`${classPrefix}-list`)
            .attr("role", "tree")
            .attr("aria-label", props.ariaLabel ?? "Sortable tree")
            .children(rows, overlay),
          h.div
            .class(`${classPrefix}-live`)
            .attr("role", "status")
            .attr("aria-live", "polite")
            .children(model.announcement)
        )
    }
  })
}

export const SortableTree = createSortableTree()
