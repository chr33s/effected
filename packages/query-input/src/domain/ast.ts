/**
 * The parsed query and what's wrong with it.
 *
 * @since 0.1.0
 */
import { Schema } from "effect"
import { QueryToken } from "./tokens.ts"

/**
 * Where a node or an issue sits in the text, as UTF-16 offsets.
 *
 * @since 0.1.0
 * @category schemas
 */
export const Span = Schema.Struct({ start: Schema.Int, end: Schema.Int })

/**
 * @since 0.1.0
 * @category models
 */
export type Span = typeof Span.Type

/**
 * `keyword:value`. `value` is a number for a `"number"` field.
 *
 * @since 0.1.0
 * @category models
 */
export interface Filter {
  readonly _tag: "Filter"
  readonly keyword: string
  readonly value: string | number
  readonly span: Span
}

/**
 * A free-text term or quoted phrase.
 *
 * @since 0.1.0
 * @category models
 */
export interface Text {
  readonly _tag: "Text"
  readonly value: string
  readonly span: Span
}

/**
 * A prefix operator applied to a term or group, such as `-` in `-style:acid`.
 *
 * @since 0.1.0
 * @category models
 */
export interface Operator {
  readonly _tag: "Operator"
  readonly operator: string
  readonly operand: QueryNode
}

/**
 * Every node must match. Two or more nodes.
 *
 * @since 0.1.0
 * @category models
 */
export interface And {
  readonly _tag: "And"
  readonly nodes: ReadonlyArray<QueryNode>
}

/**
 * Any node may match. Two or more nodes.
 *
 * @since 0.1.0
 * @category models
 */
export interface Or {
  readonly _tag: "Or"
  readonly nodes: ReadonlyArray<QueryNode>
}

/**
 * @since 0.1.0
 * @category models
 */
export type QueryNode = Filter | Text | Operator | And | Or

/**
 * @since 0.1.0
 * @category schemas
 */
export const Filter = Schema.TaggedStruct("Filter", {
  keyword: Schema.String,
  value: Schema.Union([Schema.String, Schema.Finite]),
  span: Span
})

/**
 * @since 0.1.0
 * @category schemas
 */
export const Text = Schema.TaggedStruct("Text", { value: Schema.String, span: Span })

const Node = Schema.suspend((): Schema.Codec<QueryNode> => QueryNode)

/**
 * @since 0.1.0
 * @category schemas
 */
export const Operator = Schema.TaggedStruct("Operator", { operator: Schema.String, operand: Node })

/**
 * @since 0.1.0
 * @category schemas
 */
export const And = Schema.TaggedStruct("And", { nodes: Schema.Array(Node) })

/**
 * @since 0.1.0
 * @category schemas
 */
export const Or = Schema.TaggedStruct("Or", { nodes: Schema.Array(Node) })

/**
 * @since 0.1.0
 * @category schemas
 */
export const QueryNode: Schema.Codec<QueryNode> = Schema.Union([Filter, Text, Operator, And, Or])

const at = { start: Schema.Int, end: Schema.Int }

/**
 * What's wrong with a query, with where it is.
 *
 * - `UnknownKeyword`: no field has the key.
 * - `MissingValue`: a keyword and separator with nothing after them.
 * - `InvalidNumber`: a `"number"` field's value isn't a finite number.
 * - `UnknownOption`: a `strict` field's value isn't one of its options.
 * - `UnterminatedQuote`: a quote never closes.
 * - `UnmatchedOpen`, `UnmatchedClose`: a group bracket without its pair.
 * - `EmptyGroup`: brackets with nothing inside.
 * - `DanglingOperator`: an operator with no term after it.
 * - `MisplacedCombinator`: a combinator with no term on one side.
 * - `NestingTooDeep`: groups and operators nested deeper than the parser
 *   reads; the rest of the query is left out.
 *
 * @since 0.1.0
 * @category schemas
 */
export const QueryIssue = Schema.TaggedUnion({
  UnknownKeyword: { keyword: Schema.String, ...at },
  MissingValue: { keyword: Schema.String, ...at },
  InvalidNumber: { keyword: Schema.String, value: Schema.String, ...at },
  UnknownOption: { keyword: Schema.String, value: Schema.String, ...at },
  UnterminatedQuote: at,
  UnmatchedOpen: at,
  UnmatchedClose: at,
  EmptyGroup: at,
  DanglingOperator: { operator: Schema.String, ...at },
  MisplacedCombinator: { combinator: Schema.String, ...at },
  NestingTooDeep: at
})

/**
 * @since 0.1.0
 * @category models
 */
export type QueryIssue = typeof QueryIssue.Type

/**
 * The parse of a query: its tokens, the tree of what parsed (`null` for an
 * empty query) and every issue. The tree skips what couldn't parse, so it
 * stays usable while the user types; treat it as valid only when `issues`
 * is empty.
 *
 * @since 0.1.0
 * @category schemas
 */
export const ParsedQuery = Schema.Struct({
  tokens: Schema.Array(QueryToken),
  ast: Schema.NullOr(QueryNode),
  issues: Schema.Array(QueryIssue)
})

/**
 * @since 0.1.0
 * @category models
 */
export type ParsedQuery = typeof ParsedQuery.Type

/**
 * A query that didn't parse cleanly, from `decodeQuery`.
 *
 * @since 0.1.0
 * @category errors
 */
export class QueryParseError extends Schema.TaggedError<
  QueryParseError,
  { readonly brand: unique symbol }
>()("@chr33s/effected-query-input/QueryParseError", {
  input: Schema.String,
  issues: Schema.Array(QueryIssue)
}) {
  override get message(): string {
    return this.issues.map(formatIssue).join("; ")
  }
}

/**
 * An English description of an issue. Map `_tag` yourself for other
 * languages.
 *
 * @since 0.1.0
 * @category utils
 */
export const formatIssue = (issue: QueryIssue): string =>
  QueryIssue.match(issue, {
    UnknownKeyword: ({ keyword }) => `Unknown keyword "${keyword}"`,
    MissingValue: ({ keyword }) => `"${keyword}" needs a value`,
    InvalidNumber: ({ keyword, value }) => `"${keyword}" expects a number, got "${value}"`,
    UnknownOption: ({ keyword, value }) => `"${value}" isn't a valid ${keyword}`,
    UnterminatedQuote: () => "Unterminated quote",
    UnmatchedOpen: () => "Unclosed group",
    UnmatchedClose: () => "Unopened group",
    EmptyGroup: () => "Empty group",
    DanglingOperator: ({ operator }) => `"${operator}" needs a term after it`,
    MisplacedCombinator: ({ combinator }) => `"${combinator}" needs a term on both sides`,
    NestingTooDeep: () => "Nested too deeply"
  })
