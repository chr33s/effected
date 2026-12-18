/**
 * Effect `Schema` codecs for documents, selections, marks, and history
 * snapshots. The document types are derived from these Schemas.
 *
 * The document codecs are also the Tiptap JSON codec: they decode JSON whose
 * `attrs`, `marks` and `content` may be missing, check each built-in node's
 * attrs and children, and encode back to JSON without the empty ones.
 */

import { Effect, Option, Schema, SchemaGetter, SchemaTransformation } from "effect"
import type { Result } from "effect"

export const builtInBlockTypes = [
  "doc",
  "paragraph",
  "heading",
  "blockquote",
  "bulletList",
  "orderedList",
  "listItem",
  "codeBlock",
  "horizontalRule"
] as const

export type BuiltInBlockType = (typeof builtInBlockTypes)[number]

/** Any built-in block type or a custom extension node type. */
export type BlockType = BuiltInBlockType | (string & {})

/** Types an extension node can't take: the built-in ones and `text`. */
const reservedTypes: ReadonlySet<string> = new Set<string>([...builtInBlockTypes, "text"])

export const AttrValueSchema = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
  Schema.Null
])

export type AttrValue = typeof AttrValueSchema.Type

export const AttrsSchema = Schema.Record(Schema.String, AttrValueSchema)

export type Attrs = typeof AttrsSchema.Type

/**
 * A key JSON may leave out: decoded as `empty` when missing, and left out of
 * the JSON again when it is empty.
 */
const optionalWhenEmpty = <S extends Schema.Top>(
  schema: S,
  empty: S["Encoded"],
  isEmpty: (value: S["Encoded"]) => boolean
) =>
  Schema.optionalKey(Schema.toEncoded(schema)).pipe(
    Schema.decodeTo(schema, {
      decode: SchemaGetter.transformOptional((value: Option.Option<S["Encoded"]>) =>
        Option.some(Option.getOrElse(value, () => empty))
      ),
      encode: SchemaGetter.transformOptional((value: Option.Option<S["Encoded"]>) =>
        Option.filter(value, (present) => !isEmpty(present))
      )
    })
  )

const optionalAttrs = <S extends Schema.Top & { readonly Encoded: object }>(schema: S) =>
  optionalWhenEmpty(schema, {}, (value) => Object.keys(value).length === 0)

const optionalArray = <S extends Schema.Top>(item: S) =>
  optionalWhenEmpty(Schema.Array(item), [], (value) => value.length === 0)

export const MarkSchema = Schema.Struct({
  type: Schema.String,
  attrs: optionalAttrs(AttrsSchema)
})

export type Mark = typeof MarkSchema.Type

/** A mark as Tiptap JSON writes it, `attrs` left out when empty. */
export type JSONMark = typeof MarkSchema.Encoded

export const MarkListSchema = Schema.Array(MarkSchema)

export const TextNodeSchema = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
  marks: optionalArray(MarkSchema)
})

export type TextNode = typeof TextNodeSchema.Type

/** A text node as Tiptap JSON writes it, `marks` left out when empty. */
export type JSONTextNode = typeof TextNodeSchema.Encoded

/** Tiptap's inline line break. The document holds it as a `"\n"` in a paragraph's or heading's text. */
export const HardBreakSchema = Schema.Struct({
  type: Schema.Literal("hardBreak"),
  marks: optionalArray(MarkSchema)
})

/** A hard break as Tiptap JSON writes it, `marks` left out when empty. */
export type JSONHardBreakNode = typeof HardBreakSchema.Encoded

export const attrsEqual = (left: Attrs, right: Attrs): boolean => {
  if (left === right) {
    return true
  }
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  return leftKeys.length === rightKeys.length && leftKeys.every((key) => left[key] === right[key])
}

export const marksEqual = (left: ReadonlyArray<Mark>, right: ReadonlyArray<Mark>): boolean => {
  if (left === right) {
    return true
  }
  return (
    left.length === right.length &&
    left.every((item, index) => {
      const other = right[index]
      return other !== undefined && item.type === other.type && attrsEqual(item.attrs, other.attrs)
    })
  )
}

type HardBreakNode = typeof HardBreakSchema.Type
type InlineInputNode = TextNode | HardBreakNode | ElementNode

const isInlineText = (node: InlineInputNode | Node): node is TextNode =>
  node.type === "text" && "text" in node

const isHardBreak = (node: InlineInputNode): node is HardBreakNode =>
  node.type === "hardBreak" && !("content" in node)

const foldInline = (nodes: ReadonlyArray<InlineInputNode>): ReadonlyArray<Node> => {
  const folded: Array<Node> = []
  let joinNext = false
  for (const node of nodes) {
    if (!isInlineText(node) && !isHardBreak(node)) {
      folded.push(node)
      joinNext = false
      continue
    }
    const isBreak = isHardBreak(node)
    const piece: TextNode = {
      type: "text",
      text: isBreak ? "\n" : node.text,
      marks: node.marks
    }
    const last = folded.at(-1)
    if (
      last !== undefined &&
      isInlineText(last) &&
      (isBreak || joinNext) &&
      marksEqual(last.marks, piece.marks)
    ) {
      folded[folded.length - 1] = { ...last, text: last.text + piece.text }
    } else {
      folded.push(piece)
    }
    joinNext = isBreak
  }
  return folded
}

const unfoldInline = (nodes: ReadonlyArray<Node>): ReadonlyArray<InlineInputNode> =>
  nodes.flatMap((node): ReadonlyArray<InlineInputNode> => {
    if (!isInlineText(node)) {
      return [node]
    }
    return node.text
      .split("\n")
      .flatMap((line, index): ReadonlyArray<InlineInputNode> => [
        ...(index === 0 ? [] : [{ type: "hardBreak" as const, marks: node.marks }]),
        ...(line === "" ? [] : [{ ...node, text: line }])
      ])
  })

/**
 * A paragraph's or heading's children: text, hard breaks (held as `"\n"`),
 * and inline atom/extension element nodes (e.g. `mention`, inline `image`).
 */
const makeInlineContentSchema = (inlineElement: ElementCodec) =>
  Schema.Array(Schema.Union([TextNodeSchema, HardBreakSchema, inlineElement])).pipe(
    Schema.decodeTo(
      Schema.Array(Schema.Union([Schema.toType(TextNodeSchema), Schema.toType(inlineElement)])),
      SchemaTransformation.transform({ decode: foldInline, encode: unfoldInline })
    )
  )

export const HeadingLevelSchema = Schema.Literals([1, 2, 3, 4, 5, 6])

export type HeadingLevel = typeof HeadingLevelSchema.Type

/** A heading level as a number, or as a numeric string such as a toolbar's `"2"`. */
export const HeadingLevelInputSchema = Schema.Union([
  HeadingLevelSchema,
  Schema.FiniteFromString.pipe(Schema.decodeTo(HeadingLevelSchema))
])

/** A heading's attrs: `level` is always a number from 1 to 6, and 1 when missing. */
export const HeadingAttrsSchema = Schema.StructWithRest(
  Schema.Struct({
    level: HeadingLevelInputSchema.pipe(Schema.withDecodingDefaultKey(Effect.succeed(1)))
  }),
  [AttrsSchema]
)

const decodeHeadingAttrs = Schema.decodeUnknownResult(HeadingAttrsSchema)
const decodeAnyAttrs = Schema.decodeUnknownResult(AttrsSchema)

/** Decodes the attrs of a node of `type` with that node's attrs Schema. */
export const decodeAttrs = (
  type: BlockType,
  attrs: unknown
): Result.Result<Attrs, Schema.SchemaError> =>
  type === "heading" ? decodeHeadingAttrs(attrs) : decodeAnyAttrs(attrs)

// A recursive Schema needs its type declared, so `ElementNode` and its JSON
// form are interfaces. Their fields come from the Schemas above.

/**
 * An element node: a block, a list item, the document, or an extension's
 * node. A type alias, not an interface, so a node is plain JSON data and can
 * be passed as a command arg.
 */
export type ElementNode = {
  readonly type: BlockType
  readonly attrs: Attrs
  readonly content: ReadonlyArray<Node>
}

export type Node = TextNode | ElementNode

/** An element node as Tiptap JSON writes it, `attrs` and `content` left out when empty. */
export interface JSONElementNode {
  readonly type: BlockType
  readonly attrs?: typeof AttrsSchema.Encoded
  readonly content?: ReadonlyArray<JSONNode>
}

export type JSONNode = JSONTextNode | JSONHardBreakNode | JSONElementNode

type ElementCodec = Schema.Codec<ElementNode, JSONElementNode>

const elementOf = <
  T extends Schema.Top,
  A extends Schema.Top & { readonly Encoded: object },
  C extends Schema.Top
>(
  type: T,
  attrs: A,
  child: C
) =>
  Schema.Struct({
    type,
    attrs: optionalAttrs(attrs),
    content: optionalArray(child)
  })

/** A textblock whose children are text, hard breaks, and inline extension nodes. */
const inlineBlockOf = <
  T extends Schema.Top,
  A extends Schema.Top & { readonly Encoded: object },
  I extends Schema.Top & { readonly Encoded: ReadonlyArray<JSONNode> }
>(
  type: T,
  attrs: A,
  inlineContent: I
) =>
  Schema.Struct({
    type,
    attrs: optionalAttrs(attrs),
    content: optionalWhenEmpty(inlineContent, [], (value) => value.length === 0)
  })

const CodeBlockSchema = elementOf(Schema.Literal("codeBlock"), AttrsSchema, TextNodeSchema)
const HorizontalRuleSchema = elementOf(Schema.Literal("horizontalRule"), AttrsSchema, Schema.Never)

export interface DocumentSchemas {
  readonly node: Schema.Codec<Node, JSONNode>
  /** Any element node, the document and list items included. */
  readonly element: ElementCodec
  readonly doc: ElementCodec
}

/**
 * Builds the document codecs. A built-in node has its own attrs Schema and children: a textblock holds
 * text (and inline extension nodes), a list holds list items, and the document, a blockquote or a list
 * item holds blocks. Any other type is an extension's node, which takes any
 * attrs and children. With `nodeTypes`, only the extension types it lists
 * decode.
 */
export const documentSchemas = (nodeTypes?: ReadonlySet<string>): DocumentSchemas => {
  const ExtensionType = Schema.String.check(
    Schema.makeFilter(
      (type: string) =>
        !reservedTypes.has(type) && (nodeTypes === undefined || nodeTypes.has(type)),
      { expected: nodeTypes === undefined ? "an extension node type" : "a registered node type" }
    )
  )
  const ExtensionNodeSchema: ElementCodec = Schema.suspend(() =>
    elementOf(ExtensionType, AttrsSchema, node)
  )
  const InlineContentSchema = makeInlineContentSchema(ExtensionNodeSchema)
  const ParagraphSchema = inlineBlockOf(
    Schema.Literal("paragraph"),
    AttrsSchema,
    InlineContentSchema
  )
  const HeadingSchema = inlineBlockOf(
    Schema.Literal("heading"),
    HeadingAttrsSchema,
    InlineContentSchema
  )
  const block: ElementCodec = Schema.suspend(() =>
    Schema.Union([
      ParagraphSchema,
      HeadingSchema,
      CodeBlockSchema,
      BlockquoteSchema,
      ListSchema,
      HorizontalRuleSchema,
      ExtensionNodeSchema
    ])
  )
  const node: Schema.Codec<Node, JSONNode> = Schema.suspend(() =>
    Schema.Union([TextNodeSchema, element])
  )
  const BlockquoteSchema = elementOf(Schema.Literal("blockquote"), AttrsSchema, block)
  const ListItemSchema = elementOf(Schema.Literal("listItem"), AttrsSchema, block)
  const ListSchema = elementOf(
    Schema.Literals(["bulletList", "orderedList"]),
    AttrsSchema,
    ListItemSchema
  )
  const doc: ElementCodec = elementOf(Schema.Literal("doc"), AttrsSchema, block)
  const element: ElementCodec = Schema.suspend(() => Schema.Union([doc, ListItemSchema, block]))
  return { node, element, doc }
}

const openSchemas = documentSchemas()

/** Any node, with extension nodes of any type. */
export const NodeSchema: Schema.Codec<Node, JSONNode> = openSchemas.node

/** Any element node, with extension nodes of any type. */
export const ElementNodeSchema: ElementCodec = openSchemas.element

/** A whole document, with extension nodes of any type. */
export const DocSchema: ElementCodec = openSchemas.doc

const IndexSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** The child indexes from the document down to a node. */
export const PathSchema = Schema.Array(IndexSchema)

export const PositionSchema = Schema.Struct({
  path: PathSchema,
  /** A Unicode code point offset into the textblock at `path`. */
  offset: IndexSchema
})

export type Position = typeof PositionSchema.Type

export const SelectionSchema = Schema.Struct({
  anchor: PositionSchema,
  head: PositionSchema,
  /** When set, selects the whole element node at this path (e.g. a horizontalRule). */
  nodePath: Schema.optional(PathSchema)
})

export type Selection = typeof SelectionSchema.Type

export const SnapshotSchema = Schema.Struct({
  doc: DocSchema,
  selection: SelectionSchema,
  storedMarks: Schema.NullOr(MarkListSchema)
})

/** A document, its selection and the marks typed text takes next. */
export type Snapshot = typeof SnapshotSchema.Type

export const EditorStateSchema = Schema.Struct({
  ...SnapshotSchema.fields,
  undo: Schema.Array(SnapshotSchema),
  redo: Schema.Array(SnapshotSchema)
})

export type EditorState = typeof EditorStateSchema.Type

/** Decodes a document, Tiptap JSON included, with extension nodes of any type. */
export const decodeDoc: (input: unknown) => Result.Result<ElementNode, Schema.SchemaError> =
  Schema.decodeUnknownResult(DocSchema)

/** Encodes a document as Tiptap JSON. */
export const encodeDoc: (doc: ElementNode) => Result.Result<JSONElementNode, Schema.SchemaError> =
  Schema.encodeResult(DocSchema)

export interface FromJSONOptions {
  /** Extension node types allowed beyond the built-in StarterKit types. */
  readonly allowedTypes?: ReadonlySet<string>
}

const noExtensionTypes: ReadonlySet<string> = new Set()
const restrictedDecoders = new WeakMap<
  ReadonlySet<string>,
  (input: unknown) => Result.Result<ElementNode, Schema.SchemaError>
>()

const decoderFor = (allowedTypes: ReadonlySet<string>) => {
  let decode = restrictedDecoders.get(allowedTypes)
  if (decode === undefined) {
    decode = Schema.decodeUnknownResult(documentSchemas(allowedTypes).doc)
    restrictedDecoders.set(allowedTypes, decode)
  }
  return decode
}

/**
 * Decodes Tiptap JSON into a document. Extension nodes decode only when
 * `allowedTypes` lists their type.
 */
export const fromJSON = (
  value: unknown,
  options?: FromJSONOptions
): Result.Result<ElementNode, Schema.SchemaError> =>
  decoderFor(options?.allowedTypes ?? noExtensionTypes)(value)

/** Encodes a node as Tiptap JSON, leaving out empty attrs, marks, and content. */
export const toJSON: (node: Node) => Result.Result<JSONNode, Schema.SchemaError> =
  Schema.encodeResult(NodeSchema)
