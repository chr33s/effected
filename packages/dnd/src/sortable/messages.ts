import { UiSchema } from "@effect/ui"
import { Schema } from "effect"
import { DndItemSchema, SlotSchema } from "../domain/schema.ts"

export const SortableMessage = UiSchema.TaggedEnum({
  Pressed: {
    index: Schema.Number,
    x: Schema.Number,
    y: Schema.Number,
    pointerType: Schema.optional(Schema.String),
    timeStamp: Schema.optional(Schema.Number),
    selectedIds: Schema.optional(Schema.Array(Schema.String))
  },
  Moved: {
    x: Schema.Number,
    y: Schema.Number,
    timeStamp: Schema.optional(Schema.Number)
  },
  Released: {},
  Cancelled: {},
  Picked: {
    index: Schema.Number,
    selectedIds: Schema.optional(Schema.Array(Schema.String))
  },
  Nudged: { delta: Schema.Number },
  Jumped: { over: Schema.Number },
  DelayElapsed: { epoch: Schema.Number },
  AutoScrollTick: { deltaMs: Schema.Number },
  Scrolled: { scrollLeft: Schema.Number, scrollTop: Schema.Number },
  Measured: {
    epoch: Schema.Number,
    index: Schema.Number,
    rect: Schema.NullOr(SlotSchema)
  },
  MeasuredList: {
    epoch: Schema.Number,
    rect: Schema.NullOr(SlotSchema)
  },
  Settled: { generation: Schema.Number },
  ChangedMotion: { reduce: Schema.Boolean },
  Ignored: {}
})

export const SortableEvents = UiSchema.TaggedEnum({
  DragPending: {
    id: Schema.String,
    index: Schema.Number,
    sensor: Schema.String
  },
  DragAborted: {
    id: Schema.String,
    index: Schema.Number,
    reason: Schema.Literals(["tolerance", "released", "beforeDragStart"])
  },
  DragStarted: {
    id: Schema.String,
    index: Schema.Number,
    input: Schema.Literals(["pointer", "keyboard"])
  },
  DragMoved: {
    id: Schema.String,
    from: Schema.Number,
    over: Schema.Number
  },
  DragEnded: {
    items: Schema.Array(DndItemSchema),
    id: Schema.String,
    from: Schema.Number,
    to: Schema.Number,
    moved: Schema.Boolean
  },
  DragCancelled: {
    id: Schema.String,
    index: Schema.Number
  }
})

export type SortableMessageType = typeof SortableMessage.Type
export type SortableEventType = typeof SortableEvents.Type
