import { UiSchema } from "effect/ui"
import { Schema } from "effect"
import { DocSchema, PathSchema, PositionSchema, SelectionSchema } from "../domain/schema.ts"

const KeyFields = {
  key: Schema.String,
  shift: Schema.Boolean,
  ctrl: Schema.Boolean,
  alt: Schema.Boolean,
  meta: Schema.Boolean,
  composing: Schema.Boolean
}

export const EditorMessage = UiSchema.TaggedEnum({
  PressedKey: KeyFields,
  CommittedComposition: { text: Schema.String },
  PastedText: { text: Schema.String },
  // Pointer events on a character, a block's tail or the space below the
  // last block, at the text position they stand for.
  PressedPoint: { ...PositionSchema.fields, shift: Schema.Boolean },
  EnteredPoint: PositionSchema.fields,
  DoubleClickedChar: PositionSchema.fields,
  DoubleClickedBlockTail: { path: PathSchema },
  PressedNode: { path: PathSchema },
  ToggledTaskItem: { path: PathSchema },
  // The document's `pointerup` and `pointercancel`, heard while dragging.
  ReleasedPointer: {},
  CancelledPointer: {},
  DroppedContent: { content: Schema.String },
  FocusedSurface: {},
  BlurredSurface: {},
  // A toolbar button, by the command and args it lists. Pointer and keyboard
  // presses both send it.
  PressedTool: {
    command: Schema.String,
    args: Schema.Record(Schema.String, Schema.String)
  },
  UpdatedHref: { href: Schema.String },
  SubmittedLinkForm: {},
  // Ctrl or Cmd with C or X on a selection.
  RequestedCopy: {},
  RequestedCut: {},
  SucceededWriteClipboard: { text: Schema.String },
  FailedWriteClipboard: { reason: Schema.String }
})

export type EditorMessage = typeof EditorMessage.Type

export const EditorEvents = UiSchema.TaggedEnum({
  /** The document changed. Derive HTML or text with `toHTML` or `plainText`. */
  Changed: { doc: DocSchema },
  /** The selection moved without changing the document. */
  Selected: { selection: SelectionSchema },
  /** The text was written to the clipboard. */
  Copied: { text: Schema.String },
  Focused: {},
  Blurred: {}
})

export type EditorEvents = typeof EditorEvents.Type
