import { UiSchema } from "@effect/ui"
import { Schema } from "effect"
import { DndItemSchema, SlotSchema } from "../domain/schema.ts"

export const SortableMessage = UiSchema.TaggedEnum({
  Pressed: {
    index: Schema.Finite,
    x: Schema.Finite,
    y: Schema.Finite,
    pointerType: Schema.optional(Schema.String),
    timeStamp: Schema.optional(Schema.Finite),
    selectedIds: Schema.optional(Schema.Array(Schema.String))
  },
  Moved: {
    x: Schema.Finite,
    y: Schema.Finite,
    timeStamp: Schema.optional(Schema.Finite)
  },
  Released: {},
  Cancelled: {},
  Picked: {
    index: Schema.Finite,
    selectedIds: Schema.optional(Schema.Array(Schema.String))
  },
  Nudged: { delta: Schema.Finite },
  Jumped: { over: Schema.Finite },
  DelayElapsed: { epoch: Schema.Finite },
  AutoScrollTick: { deltaMs: Schema.Finite },
  Scrolled: { scrollLeft: Schema.Finite, scrollTop: Schema.Finite },
  Measured: {
    epoch: Schema.Finite,
    index: Schema.Finite,
    rect: Schema.NullOr(SlotSchema)
  },
  MeasuredList: {
    epoch: Schema.Finite,
    rect: Schema.NullOr(SlotSchema)
  },
  Settled: { generation: Schema.Finite },
  ChangedMotion: { reduce: Schema.Boolean },
  Ignored: {}
})

export const SortableEvents = UiSchema.TaggedEnum({
  DragPending: {
    id: Schema.String,
    index: Schema.Finite,
    sensor: Schema.String
  },
  DragAborted: {
    id: Schema.String,
    index: Schema.Finite,
    reason: Schema.Literals(["tolerance", "released", "beforeDragStart"])
  },
  DragStarted: {
    id: Schema.String,
    index: Schema.Finite,
    input: Schema.Literals(["pointer", "keyboard"])
  },
  DragMoved: {
    id: Schema.String,
    from: Schema.Finite,
    over: Schema.Finite
  },
  DragEnded: {
    items: Schema.Array(DndItemSchema),
    id: Schema.String,
    from: Schema.Finite,
    to: Schema.Finite,
    moved: Schema.Boolean
  },
  DragCancelled: {
    id: Schema.String,
    index: Schema.Finite
  }
})

export type SortableMessageType = typeof SortableMessage.Type
export type SortableEventType = typeof SortableEvents.Type
