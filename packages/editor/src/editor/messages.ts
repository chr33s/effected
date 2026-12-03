import { UiSchema } from "@effect/ui"
import { Schema } from "effect"

const KeyFields = {
  key: Schema.String,
  shift: Schema.Boolean,
  ctrl: Schema.Boolean,
  alt: Schema.Boolean,
  meta: Schema.Boolean,
  composing: Schema.Boolean
}

const PointFields = {
  path: Schema.Array(Schema.Finite),
  offset: Schema.Finite,
  shift: Schema.Boolean
}

export const EditorMessage = UiSchema.TaggedEnum({
  PressedKey: KeyFields,
  PastedText: { text: Schema.String },
  PressedPoint: PointFields,
  PressedNode: { path: Schema.Array(Schema.Finite) },
  MovedPoint: { path: Schema.Array(Schema.Finite), offset: Schema.Finite },
  ReleasedPointer: {},
  PressedWord: { path: Schema.Array(Schema.Finite), offset: Schema.Finite },
  PressedBlock: { path: Schema.Array(Schema.Finite) },
  DroppedContent: { content: Schema.String },
  FocusedSurface: {},
  BlurredSurface: {},
  RequestedCommand: {
    name: Schema.String,
    args: Schema.Record(Schema.String, Schema.String)
  },
  RequestedCopy: {},
  RequestedCut: {},
  UpdatedHref: { href: Schema.String }
})

const SelectionFields = {
  anchorPath: Schema.Array(Schema.Finite),
  anchorOffset: Schema.Finite,
  headPath: Schema.Array(Schema.Finite),
  headOffset: Schema.Finite
}

export const EditorEvents = UiSchema.TaggedEnum({
  Changed: {
    json: Schema.String,
    html: Schema.String,
    text: Schema.String
  },
  Selected: SelectionFields,
  Copied: { text: Schema.String },
  Focused: {},
  Blurred: {}
})

export type EditorMessageType = typeof EditorMessage.Type
export type EditorEventType = typeof EditorEvents.Type
