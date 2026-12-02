/**
 * Effect `Schema` codecs for documents, selections, marks, and history snapshots.
 */

import { Schema } from "effect"
import type { ElementNode, Mark, Node, Position, Selection, TextNode } from "./node.ts"

export const AttrValueSchema = Schema.Union([Schema.String, Schema.Number])

export const AttrsSchema = Schema.Record(Schema.String, AttrValueSchema)

export const MarkSchema = Schema.Struct({
  type: Schema.String,
  attrs: AttrsSchema
})

export const MarkListSchema = Schema.Array(MarkSchema)

export const TextNodeSchema = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
  marks: MarkListSchema
})

export const ElementNodeSchema = Schema.Struct({
  type: Schema.String,
  attrs: AttrsSchema,
  content: Schema.Array(Schema.suspend((): Schema.Codec<Node> => NodeSchema))
})

export const NodeSchema: Schema.Codec<Node> = Schema.suspend(() =>
  Schema.Union([TextNodeSchema, ElementNodeSchema])
)

export const DocSchema: Schema.Codec<ElementNode> = Schema.suspend(() =>
  Schema.Struct({
    type: Schema.Literal("doc"),
    attrs: AttrsSchema,
    content: Schema.Array(NodeSchema)
  })
)

export const PositionSchema: Schema.Codec<Position> = Schema.Struct({
  path: Schema.Array(Schema.Number),
  offset: Schema.Number
})

export const SelectionSchema: Schema.Codec<Selection> = Schema.Struct({
  anchor: PositionSchema,
  head: PositionSchema,
  nodePath: Schema.optional(Schema.Array(Schema.Number))
})

export const SnapshotSchema = Schema.Struct({
  doc: DocSchema,
  selection: SelectionSchema,
  storedMarks: Schema.NullOr(MarkListSchema)
})

/** Tiptap-compatible JSON codec where `attrs`, `marks`, and `content` are optional. */
const JSONMarkSchema = Schema.Struct({
  type: Schema.String,
  attrs: Schema.optional(AttrsSchema)
})

const JSONTextNodeSchema = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
  marks: Schema.optional(Schema.Array(JSONMarkSchema))
})

interface RawJSONElement {
  readonly type: string
  readonly attrs?: Readonly<Record<string, string | number>> | undefined
  readonly content?: ReadonlyArray<RawJSONNode> | undefined
}

type RawJSONNode =
  | {
      readonly type: "text"
      readonly text: string
      readonly marks?:
        | ReadonlyArray<{
            readonly type: string
            readonly attrs?: Readonly<Record<string, string | number>> | undefined
          }>
        | undefined
    }
  | RawJSONElement

const JSONElementSchema: Schema.Codec<RawJSONElement> = Schema.Struct({
  type: Schema.String,
  attrs: Schema.optional(AttrsSchema),
  content: Schema.optional(
    Schema.Array(Schema.suspend((): Schema.Codec<RawJSONNode> => JSONNodeSchema))
  )
})

const JSONNodeSchema: Schema.Codec<RawJSONNode> = Schema.suspend(() =>
  Schema.Union([JSONTextNodeSchema, JSONElementSchema])
)

export const decodeJSONNode = Schema.decodeUnknownOption(JSONNodeSchema)
export const decodeDoc = Schema.decodeUnknownSync(DocSchema)
export const encodeDoc = Schema.encodeSync(DocSchema)

export type { ElementNode, Mark, Node, Position, RawJSONNode, Selection, TextNode }
