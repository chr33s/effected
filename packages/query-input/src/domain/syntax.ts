/**
 * The query language's punctuation and the keywords it accepts.
 *
 * @since 0.1.0
 */
import { Schema } from "effect"

/**
 * The punctuation of the query language.
 *
 * - `operators`: prefixes that modify the term or group after them, such as
 *   `-` in `-style:acid`. Each is its own AST node; `toSqlWhere` reads `-` as
 *   NOT by default.
 * - `and`, `or`: combinator words. Terms side by side are joined with AND
 *   without one. Leave `or` empty to turn alternatives off.
 * - `delimiters`: the group brackets, or `null` for no grouping.
 * - `separator`: what splits a keyword from its value. It can't contain
 *   whitespace or a delimiter, which end a word.
 *
 * @since 0.1.0
 * @category schemas
 */
export const QuerySyntax = Schema.Struct({
  operators: Schema.Array(Schema.String),
  and: Schema.Array(Schema.String),
  or: Schema.Array(Schema.String),
  delimiters: Schema.NullOr(Schema.Struct({ open: Schema.String, close: Schema.String })),
  separator: Schema.String
})

/**
 * @since 0.1.0
 * @category models
 */
export type QuerySyntax = typeof QuerySyntax.Type

/**
 * `-` negates, `AND` and `OR` combine, `(` `)` group and `:` separates.
 *
 * @since 0.1.0
 * @category constants
 */
export const defaultSyntax: QuerySyntax = {
  operators: ["-"],
  and: ["AND"],
  or: ["OR"],
  delimiters: { open: "(", close: ")" },
  separator: ":"
}

/**
 * One value a keyword suggests. `label` is what the list shows, `value`
 * what goes in the query. `image` is a URL drawn beside the label.
 *
 * @since 0.1.0
 * @category schemas
 */
export const QueryFieldOption = Schema.Struct({
  value: Schema.String,
  label: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  image: Schema.optional(Schema.String)
})

/**
 * @since 0.1.0
 * @category models
 */
export type QueryFieldOption = typeof QueryFieldOption.Type

/**
 * A keyword the query accepts.
 *
 * - `key`: what's typed before the separator, as in `year:2026`. It must
 *   be a keyword, as `isKeyword` checks; other keys are never suggested.
 * - `type`: `"number"` decodes the value as a finite decimal number.
 *   `"string"` when left out.
 * - `options`: values to suggest. With `strict`, only these values are valid;
 *   a `"number"` field compares them as numbers. Options sharing a value
 *   are suggested once.
 *
 * Props can't hold functions, so values fetched while typing go in
 * `options` from the consumer's Model.
 *
 * @since 0.1.0
 * @category schemas
 */
export const QueryField = Schema.Struct({
  key: Schema.String,
  label: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  type: Schema.optional(Schema.Literals(["string", "number"])),
  options: Schema.optional(Schema.Array(QueryFieldOption)),
  strict: Schema.optional(Schema.Boolean)
})

/**
 * @since 0.1.0
 * @category models
 */
export type QueryField = typeof QueryField.Type

/**
 * The fields by key. When two share a key, the first wins, as it does in
 * suggestions.
 *
 * @since 0.1.0
 * @category utils
 */
export const fieldsByKey = (fields: ReadonlyArray<QueryField>): ReadonlyMap<string, QueryField> => {
  const byKey = new Map<string, QueryField>()
  for (const field of fields) {
    if (!byKey.has(field.key)) {
      byKey.set(field.key, field)
    }
  }
  return byKey
}
