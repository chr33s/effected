/**
 * Folds a query tree, and compiles it to a parameterized SQL `WHERE`
 * clause for D1, SQLite, MySQL or Postgres.
 *
 * @since 0.1.0
 */
import { Effect, Match, Schema } from "effect"
import type { Filter, Operator, QueryNode, Text } from "./ast.ts"

/**
 * One function per node, each given its children already folded.
 *
 * @since 0.1.0
 * @category models
 */
export interface QueryFolder<A> {
  readonly Filter: (node: Filter) => A
  readonly Text: (node: Text) => A
  readonly Operator: (operator: string, operand: A, node: Operator) => A
  readonly And: (nodes: ReadonlyArray<A>) => A
  readonly Or: (nodes: ReadonlyArray<A>) => A
}

/**
 * Folds a tree bottom-up, as for an in-memory predicate or another query
 * language.
 *
 * @since 0.1.0
 * @category folding
 */
export const foldQuery = <A>(node: QueryNode, folder: QueryFolder<A>): A =>
  Match.typeTags<QueryNode, A>()({
    Filter: (filter) => folder.Filter(filter),
    Text: (text) => folder.Text(text),
    Operator: (operator) =>
      folder.Operator(operator.operator, foldQuery(operator.operand, folder), operator),
    And: ({ nodes }) => folder.And(nodes.map((child) => foldQuery(child, folder))),
    Or: ({ nodes }) => folder.Or(nodes.map((child) => foldQuery(child, folder)))
  })(node)

/**
 * A SQL fragment and its parameters, in placeholder order.
 *
 * @since 0.1.0
 * @category models
 */
export interface SqlFragment {
  readonly sql: string
  readonly params: ReadonlyArray<string | number>
}

/**
 * How `toSqlWhere` writes SQL.
 *
 * - `columns`: the column for each keyword. Columns are written as given, so
 *   they must come from your code, never from the query.
 * - `textColumns`: the columns free text is matched against with `LIKE`.
 *   Free text fails to compile without them.
 * - `negate`: the operators that mean NOT. `["-"]` when left out; any other
 *   operator fails to compile.
 * - `placeholder`: writes the placeholder for the 1-based parameter `n`.
 *   `?` when left out; pass `(n) => "$" + n` for Postgres.
 * - `like`: `"ILIKE"` for case-insensitive Postgres. `"LIKE"` when left out.
 * - `maxParams`: the most parameters the SQL may have, one per filter and
 *   one per text column for each free-text term. A longer query fails to
 *   compile, so a small request can't ask for thousands of `LIKE` scans.
 *   256 when left out.
 *
 * @since 0.1.0
 * @category models
 */
export interface ToSqlOptions {
  readonly columns: Readonly<Record<string, string>>
  readonly textColumns?: ReadonlyArray<string> | undefined
  readonly negate?: ReadonlyArray<string> | undefined
  readonly placeholder?: ((n: number) => string) | undefined
  readonly like?: "LIKE" | "ILIKE" | undefined
  readonly maxParams?: number | undefined
}

/**
 * A query tree `toSqlWhere` can't write with its options.
 *
 * @since 0.1.0
 * @category errors
 */
export class QueryCompileError extends Schema.TaggedError<
  QueryCompileError,
  { readonly brand: unique symbol }
>()("@chr33s/effected-query-input/QueryCompileError", {
  reason: Schema.Literals([
    "UnmappedKeyword",
    "UnsupportedOperator",
    "NoTextColumns",
    "TooManyParams"
  ]),
  detail: Schema.String
}) {
  override get message(): string {
    switch (this.reason) {
      case "UnmappedKeyword":
        return `No column for keyword "${this.detail}"`
      case "UnsupportedOperator":
        return `Operator "${this.detail}" has no SQL meaning`
      case "NoTextColumns":
        return "Free text needs textColumns"
      case "TooManyParams":
        return `The query needs more than ${this.detail} SQL parameters`
    }
  }
}

const DEFAULT_MAX_PARAMS = 256

const sum = (counts: ReadonlyArray<number>): number =>
  counts.reduce((total, count) => total + count, 0)

/** How many parameters `node` compiles to. */
const countParams = (node: QueryNode, textColumns: number): number =>
  foldQuery<number>(node, {
    Filter: () => 1,
    Text: () => textColumns,
    Operator: (_operator, operand) => operand,
    And: sum,
    Or: sum
  })

// `!` needs no escaping in a string literal in any dialect, unlike `\`,
// which MySQL reads as an escape.
const escapeLike = (value: string) => value.replaceAll(/[!%_]/g, "!$&")

/**
 * Compiles a tree to a `WHERE` condition. `null`, the empty query, matches
 * every row.
 *
 * **Details**
 *
 * A filter compares its column with `=`; free text matches any text column
 * with `LIKE '%text%'`, its wildcards escaped. Every value is a parameter.
 * Negation is `(...) IS NOT TRUE`, so a row whose column is NULL counts as
 * not matching, as it does without the operator, rather than dropping out.
 * A query that needs more than `maxParams` parameters fails.
 *
 * **Example** (A D1 query)
 *
 * ```ts
 * const where = yield* toSqlWhere(ast, {
 *   columns: { label: "label", year: "year" },
 *   textColumns: ["title"]
 * })
 * db.prepare(`SELECT * FROM releases WHERE ${where.sql}`).bind(...where.params)
 * ```
 *
 * @since 0.1.0
 * @category compiling
 */
export const toSqlWhere = Effect.fnUntraced(function* (
  node: QueryNode | null,
  options: ToSqlOptions
): Effect.fn.Return<SqlFragment, QueryCompileError> {
  if (node === null) {
    return { sql: "1 = 1", params: [] }
  }
  const maxParams = options.maxParams ?? DEFAULT_MAX_PARAMS
  if (countParams(node, options.textColumns?.length ?? 0) > maxParams) {
    return yield* new QueryCompileError({ reason: "TooManyParams", detail: String(maxParams) })
  }
  const negate = options.negate ?? ["-"]
  const placeholder = options.placeholder ?? (() => "?")
  const like = options.like ?? "LIKE"
  const params: Array<string | number> = []
  const param = (value: string | number) => {
    params.push(value)
    return placeholder(params.length)
  }

  const join =
    (joiner: string, empty: string) =>
    (parts: ReadonlyArray<Effect.Effect<string, QueryCompileError>>) =>
      Effect.map(Effect.all(parts), (sqls) => {
        if (sqls.length === 0) {
          return empty
        }
        if (sqls.length === 1) {
          return sqls[0] ?? empty
        }
        return `(${sqls.join(joiner)})`
      })

  // Leaves add their parameters as the fold reaches them, left to right,
  // which is the order their placeholders appear in the SQL.
  const compiled = foldQuery<Effect.Effect<string, QueryCompileError>>(node, {
    Filter: ({ keyword, value }) => {
      const column = Object.hasOwn(options.columns, keyword) ? options.columns[keyword] : undefined
      return column === undefined
        ? Effect.fail(new QueryCompileError({ reason: "UnmappedKeyword", detail: keyword }))
        : Effect.succeed(`${column} = ${param(value)}`)
    },
    Text: ({ value }) => {
      const columns = options.textColumns ?? []
      if (columns.length === 0) {
        return Effect.fail(new QueryCompileError({ reason: "NoTextColumns", detail: value }))
      }
      const pattern = `%${escapeLike(value)}%`
      const parts = columns.map((column) => `${column} ${like} ${param(pattern)} ESCAPE '!'`)
      return Effect.succeed(parts.length === 1 ? (parts[0] ?? "") : `(${parts.join(" OR ")})`)
    },
    Operator: (operator, operand) =>
      negate.includes(operator)
        ? Effect.map(operand, (sql) => `(${sql}) IS NOT TRUE`)
        : Effect.fail(new QueryCompileError({ reason: "UnsupportedOperator", detail: operator })),
    And: join(" AND ", "1 = 1"),
    Or: join(" OR ", "1 = 0")
  })

  const sql = yield* compiled
  return { sql, params }
})
