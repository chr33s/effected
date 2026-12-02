import { Schema } from "effect"

export const AxisSchema = Schema.Literals(["vertical", "horizontal", "both"])

export const PhaseSchema = Schema.Literals(["idle", "pressed", "dragging", "dropping", "restoring"])

export const FeedbackModeSchema = Schema.Literals(["default", "clone", "move", "none"])

export const MeasuringStrategySchema = Schema.Literals([
  "always",
  "beforeDragging",
  "whileDragging"
])

export const SlotSchema = Schema.Struct({
  top: Schema.Number,
  left: Schema.Number,
  width: Schema.Number,
  height: Schema.Number
})

export const RectSchema = SlotSchema

export const PointSchema = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number
})

export const TransformSchema = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  scaleX: Schema.Number,
  scaleY: Schema.Number
})

export const ScrollOffsetSchema = Schema.Struct({
  left: Schema.Number,
  top: Schema.Number
})

export const DataMapSchema = Schema.Record(Schema.String, Schema.Unknown)

export const DragSessionSchema = Schema.Struct({
  phase: PhaseSchema,
  pointer: Schema.Boolean,
  originX: Schema.Number,
  originY: Schema.Number,
  x: Schema.Number,
  y: Schema.Number,
  epoch: Schema.Number,
  generation: Schema.Number,
  sensor: Schema.String
})

export const DragStateSchema = Schema.Struct({
  phase: PhaseSchema,
  pointer: Schema.Boolean,
  from: Schema.Number,
  over: Schema.Number,
  originX: Schema.Number,
  originY: Schema.Number,
  x: Schema.Number,
  y: Schema.Number,
  epoch: Schema.Number,
  generation: Schema.Number,
  slots: Schema.Array(Schema.NullOr(SlotSchema)),
  scrollOriginX: Schema.Number,
  scrollOriginY: Schema.Number,
  scrollX: Schema.Number,
  scrollY: Schema.Number,
  sensor: Schema.String,
  pressedAt: Schema.Number,
  selectedIds: Schema.Array(Schema.String)
})

export const DndItemSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  description: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
  data: Schema.optional(DataMapSchema)
})

export const SortableItemSchema = DndItemSchema
export const DraggableItemSchema = DndItemSchema

export const DroppableZoneSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
  accepts: Schema.optional(Schema.Array(Schema.String)),
  data: Schema.optional(DataMapSchema)
})

export const ContainerSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
  accepts: Schema.optional(Schema.Array(Schema.String)),
  items: Schema.Array(DndItemSchema),
  data: Schema.optional(DataMapSchema)
})

export const TreeItemSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  description: Schema.optional(Schema.String),
  parentId: Schema.NullOr(Schema.String),
  depth: Schema.Number,
  collapsed: Schema.optional(Schema.Boolean),
  disabled: Schema.optional(Schema.Boolean),
  data: Schema.optional(DataMapSchema)
})

export type Axis = typeof AxisSchema.Type
export type Phase = typeof PhaseSchema.Type
export type FeedbackMode = typeof FeedbackModeSchema.Type
export type MeasuringStrategy = typeof MeasuringStrategySchema.Type
export type Slot = typeof SlotSchema.Type
export type Rect = typeof RectSchema.Type
export type Point = typeof PointSchema.Type
export type Transform = typeof TransformSchema.Type
export type ScrollOffset = typeof ScrollOffsetSchema.Type
export type DataMap = typeof DataMapSchema.Type
export type DragSession = typeof DragSessionSchema.Type
export type DragState = typeof DragStateSchema.Type
export type DndItem = typeof DndItemSchema.Type
export type SortableItem = DndItem
export type DraggableItem = DndItem
export type DroppableZone = typeof DroppableZoneSchema.Type
export type Container = typeof ContainerSchema.Type
export type TreeItem = typeof TreeItemSchema.Type

export const decodeSortableItems = Schema.decodeUnknownSync(Schema.Array(DndItemSchema))
export const encodeSortableItems = Schema.encodeSync(Schema.Array(DndItemSchema))
export const decodeContainers = Schema.decodeUnknownSync(Schema.Array(ContainerSchema))
export const encodeContainers = Schema.encodeSync(Schema.Array(ContainerSchema))
export const decodeTreeItems = Schema.decodeUnknownSync(Schema.Array(TreeItemSchema))
export const encodeTreeItems = Schema.encodeSync(Schema.Array(TreeItemSchema))
