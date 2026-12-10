import { UiSchema } from "effect/ui"
import { Schema } from "effect"
import { SlotSchema } from "../domain/schema.ts"

export const SortableMessage = UiSchema.TaggedEnum({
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
  TickedFrame: { deltaMs: Schema.Finite },
  ScrolledList: { scrollLeft: Schema.Finite, scrollTop: Schema.Finite },
  CompletedMeasureItem: {
    epoch: Schema.Finite,
    index: Schema.Finite,
    rect: Schema.NullOr(SlotSchema)
  },
  CompletedMeasureList: {
    epoch: Schema.Finite,
    rect: Schema.NullOr(SlotSchema)
  },
  CompletedWaitForAnimations: { generation: Schema.Finite },
  ChangedMotionPreference: { reduce: Schema.Boolean },
  ChangedProps: {}
})

/**
 * What a `Sortable` emits.
 *
 * - `HeldItem`: a pointer pressed an item, and the drag waits for its
 *   activation constraint.
 * - `AbortedDrag`: a held item was let go, moved past its tolerance, or
 *   refused by `onBeforeDragStart`, before the drag started.
 * - `StartedDrag`, `MovedOver`, `Dropped`, `CancelledDrag`: the drag's
 *   lifecycle. `Dropped` reports every drop, even one that leaves the order
 *   as it was.
 * - `Reordered`: asks the parent, which owns `items`, to move the rows at
 *   `indices` so the dragged row at `from` ends up at `to`. `indices` is
 *   `[from]` for one row and the selected rows, sorted, for several. Apply it
 *   with `reorderMultiple(items, indices, from, to)`. Emitted only when the
 *   order changes.
 */
export const SortableEvents = UiSchema.TaggedEnum({
  HeldItem: {
    id: Schema.String,
    index: Schema.Finite,
    sensor: Schema.String
  },
  AbortedDrag: {
    id: Schema.String,
    index: Schema.Finite,
    reason: Schema.Literals(["tolerance", "released", "beforeDragStart"])
  },
  StartedDrag: {
    id: Schema.String,
    index: Schema.Finite,
    input: Schema.Literals(["pointer", "keyboard"])
  },
  MovedOver: {
    id: Schema.String,
    from: Schema.Finite,
    over: Schema.Finite
  },
  Dropped: {
    id: Schema.String,
    from: Schema.Finite,
    to: Schema.Finite
  },
  Reordered: {
    from: Schema.Finite,
    to: Schema.Finite,
    indices: Schema.Array(Schema.Finite)
  },
  CancelledDrag: {
    id: Schema.String,
    index: Schema.Finite
  }
})

export type SortableMessageType = typeof SortableMessage.Type
export type SortableEventType = typeof SortableEvents.Type
