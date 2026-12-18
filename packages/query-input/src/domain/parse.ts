/**
 * Parses query text into a tree, validates it against the fields, and
 * prints a tree back to text.
 *
 * @since 0.1.0
 */
import { Effect, Match, Predicate, Schema, SchemaGetter, SchemaIssue } from "effect"
import { QueryIssue, QueryNode, QueryParseError, formatIssue } from "./ast.ts"
import type { ParsedQuery } from "./ast.ts"
import { defaultSyntax, fieldsByKey } from "./syntax.ts"
import type { QueryField, QuerySyntax } from "./syntax.ts"
import { foldQuery } from "./sql.ts"
import { delimitersOf, isKeyword, quote, tokenize, unquote } from "./tokens.ts"
import type { QueryToken } from "./tokens.ts"

/**
 * The syntax and the fields a query is read with. `defaultSyntax` and no
 * fields when left out; with no fields every keyword is unknown.
 *
 * @since 0.1.0
 * @category models
 */
export interface QueryOptions {
  readonly syntax?: QuerySyntax | undefined
  readonly fields?: ReadonlyArray<QueryField> | undefined
}

const Issue = QueryIssue.cases

/**
 * How deep groups and operators may nest. Every function that walks a tree
 * recurses, so a parsed tree stays well inside the stack.
 */
const MAX_DEPTH = 64

const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/

/** A finite decimal number, or `NaN`. */
const decimal = (raw: string): number => {
  const number = DECIMAL.test(raw) ? Number(raw) : Number.NaN
  return Number.isFinite(number) ? number : Number.NaN
}

// oxlint-disable anti-slop-effect/no-manual-tagged-construction -- nodes are built as plain objects: a Schema `make` parses the whole subtree it's given, even with `disableChecks`, which is quadratic over a parse

const combine = (tag: "And" | "Or", nodes: ReadonlyArray<QueryNode>): QueryNode | null => {
  const flat = nodes.flatMap((node) => (Predicate.isTagged(node, tag) ? node.nodes : [node]))
  if (flat.length <= 1) {
    return flat[0] ?? null
  }
  return { _tag: tag, nodes: flat }
}

const isCombinator = (
  words: ReadonlyArray<string>,
  token: QueryToken | undefined
): token is QueryToken =>
  token !== undefined && token.kind === "combinator" && words.includes(token.text)

const startsTerm = (token: QueryToken | undefined): token is QueryToken =>
  token !== undefined &&
  (token.kind === "operator" ||
    token.kind === "open" ||
    token.kind === "keyword" ||
    token.kind === "text")

/**
 * Parses `text`.
 *
 * **Details**
 *
 * Operators bind tightest, then terms side by side or joined with an AND
 * combinator, then OR: `a b OR c` is `(a AND b) OR c`. Parsing never fails:
 * what doesn't parse is reported in `issues` and left out of `ast`. An
 * issue is reported once, where it is: a term that fails doesn't also make
 * the operator or combinator around it an issue.
 *
 * @since 0.1.0
 * @category parsing
 */
export const parseQuery = (text: string, options: QueryOptions = {}): ParsedQuery => {
  const syntax = options.syntax ?? defaultSyntax
  const fields = fieldsByKey(options.fields ?? [])
  const tokens = tokenize(text, syntax)
  const significant = tokens.filter((token) => token.kind !== "whitespace")
  const issues: Array<QueryIssue> = []
  let pos = 0
  let depth = 0
  let aborted = false

  const peek = (): QueryToken | undefined => significant[pos]
  const misplaced = (token: QueryToken) =>
    aborted ||
    issues.push(
      Issue.MisplacedCombinator.make({ combinator: token.text, start: token.start, end: token.end })
    )

  const parseFilter = (keyword: QueryToken): QueryNode | null => {
    const separator = significant[pos++]
    const value = peek()?.kind === "value" ? significant[pos++] : undefined
    const key = keyword.text
    const field = fields.get(key)
    if (field === undefined) {
      issues.push(
        Issue.UnknownKeyword.make({ keyword: key, start: keyword.start, end: keyword.end })
      )
    }
    if (value === undefined) {
      issues.push(
        Issue.MissingValue.make({
          keyword: key,
          start: keyword.start,
          end: separator?.end ?? keyword.end
        })
      )
      return null
    }
    if (value.unterminated) {
      issues.push(Issue.UnterminatedQuote.make({ start: value.start, end: value.end }))
    }
    const raw = unquote(value.text)
    const span = { start: keyword.start, end: value.end }
    const number = field?.type === "number" ? decimal(raw) : undefined
    // A number field's options match by value, so `2026.0` is `2026`.
    const matches = (option: string) =>
      number === undefined ? option === raw : decimal(option) === number
    if (field?.strict === true && !(field.options ?? []).some((option) => matches(option.value))) {
      issues.push(
        Issue.UnknownOption.make({ keyword: key, value: raw, start: value.start, end: value.end })
      )
    }
    if (number !== undefined) {
      if (!Number.isNaN(number)) {
        return { _tag: "Filter", keyword: key, value: number, span }
      }
      issues.push(
        Issue.InvalidNumber.make({ keyword: key, value: raw, start: value.start, end: value.end })
      )
    }
    return { _tag: "Filter", keyword: key, value: raw, span }
  }

  const parseGroup = (open: QueryToken): QueryNode | null => {
    const start = pos
    const inner = parseOr()
    const close = peek()
    if (aborted) {
      return inner
    }
    if (close?.kind !== "close") {
      issues.push(Issue.UnmatchedOpen.make({ start: open.start, end: open.end }))
      return inner
    }
    // Something inside that failed reported its own issue.
    const empty = pos === start
    pos++
    if (empty) {
      issues.push(Issue.EmptyGroup.make({ start: open.start, end: close.end }))
    }
    return inner
  }

  const nest = (token: QueryToken, parse: () => QueryNode | null): QueryNode | null => {
    if (depth >= MAX_DEPTH) {
      issues.push(Issue.NestingTooDeep.make({ start: token.start, end: token.end }))
      aborted = true
      pos = significant.length
      return null
    }
    depth++
    const node = parse()
    depth--
    return node
  }

  const parseTerm = (): QueryNode | null => {
    const token = significant[pos++]
    switch (token?.kind) {
      case "operator":
        return nest(token, () => parseOperator(token))
      case "open":
        return nest(token, () => parseGroup(token))
      case "keyword":
        return parseFilter(token)
      case "text":
        if (token.unterminated) {
          issues.push(Issue.UnterminatedQuote.make({ start: token.start, end: token.end }))
        }
        return {
          _tag: "Text",
          value: unquote(token.text),
          span: { start: token.start, end: token.end }
        }
      default:
        return null
    }
  }

  const parseOperator = (token: QueryToken): QueryNode | null => {
    // A term that fails reports its own issue.
    const attempted = startsTerm(peek())
    const operand = attempted ? parseTerm() : null
    if (operand === null) {
      if (attempted || aborted) {
        return null
      }
      issues.push(
        Issue.DanglingOperator.make({
          operator: token.text,
          start: token.start,
          end: token.end
        })
      )
      return null
    }
    return { _tag: "Operator", operator: token.text, operand }
  }

  // `terms` counts the terms tried, parsed or not, so a combinator next to
  // a failed term isn't misplaced.
  const parseAnd = () => {
    const nodes: Array<QueryNode> = []
    let terms = 0
    for (;;) {
      const token = peek()
      if (isCombinator(syntax.and, token)) {
        pos++
        if (terms === 0 || !startsTerm(peek())) {
          misplaced(token)
        }
        continue
      }
      if (!startsTerm(token)) {
        break
      }
      terms++
      const node = parseTerm()
      if (node !== null) {
        nodes.push(node)
      }
    }
    return { node: combine("And", nodes), terms }
  }

  function parseOr(): QueryNode | null {
    const nodes: Array<QueryNode> = []
    const first = parseAnd()
    if (first.node !== null) {
      nodes.push(first.node)
    }
    let left = first.terms > 0
    for (let token = peek(); isCombinator(syntax.or, token); token = peek()) {
      pos++
      const right = parseAnd()
      if (!left || right.terms === 0) {
        misplaced(token)
      }
      if (right.node !== null) {
        nodes.push(right.node)
      }
      left = right.terms > 0
    }
    return combine("Or", nodes)
  }

  const roots: Array<QueryNode> = []
  while (pos < significant.length) {
    const node = parseOr()
    if (node !== null) {
      roots.push(node)
    }
    const stray = peek()
    if (stray === undefined) {
      break
    }
    if (stray.kind === "close") {
      issues.push(Issue.UnmatchedClose.make({ start: stray.start, end: stray.end }))
    }
    pos++
  }

  issues.sort((a, b) => a.start - b.start)
  return { tokens, ast: combine("And", roots), issues }
}

/** A tree as a string, spans aside, so two trees compare as strings. */
const shape = (node: QueryNode | null): string =>
  node === null
    ? "null"
    : foldQuery<string>(node, {
        Filter: ({ keyword, value }) => JSON.stringify(["Filter", keyword, value]),
        Text: ({ value }) => JSON.stringify(["Text", value]),
        Operator: (operator, operand) => `["Operator",${JSON.stringify(operator)},${operand}]`,
        And: (nodes) => `["And",${nodes.join(",")}]`,
        Or: (nodes) => `["Or",${nodes.join(",")}]`
      })

const fail = (message: string): never => {
  throw new QueryPrintError({ message })
}

const isGroup = (node: QueryNode): boolean =>
  Predicate.isTagged(node, "And") || Predicate.isTagged(node, "Or")

/**
 * A tree `printQuery` can't write with its syntax, as one with an OR when
 * `or` is empty.
 *
 * @since 0.1.0
 * @category errors
 */
export class QueryPrintError extends Schema.TaggedError<
  QueryPrintError,
  { readonly brand: unique symbol }
>()("@chr33s/effected-query-input/QueryPrintError", {
  message: Schema.String
}) {}

const isQueryPrintError = (error: unknown): error is QueryPrintError =>
  Predicate.isTagged(error, "@chr33s/effected-query-input/QueryPrintError")

/**
 * Prints a tree as query text that parses back to the same tree, spans
 * aside. Prints `null` as `""`.
 *
 * **Details**
 *
 * Throws `QueryPrintError` when the syntax can't write the tree: it needs a
 * group and there are no delimiters, it has an OR and `or` is empty, an
 * operator the syntax doesn't have, or a keyword `isKeyword` rejects. Trees
 * `parseQuery` returns with the same syntax always print.
 *
 * Values print as text, so a number reads back as a number only on a
 * `"number"` field, and a string of digits on one reads back as a number.
 * `QueryFromString` checks this against its fields.
 *
 * @since 0.1.0
 * @category printing
 */
export const printQuery = (node: QueryNode | null, syntax: QuerySyntax = defaultSyntax): string => {
  const delimiters = delimitersOf(syntax)
  const group = (inner: string) => {
    if (delimiters === null) {
      throw new QueryPrintError({
        message: "The tree needs a group, and the syntax has no delimiters"
      })
    }
    return `${delimiters.open}${inner}${delimiters.close}`
  }
  const print = (node: QueryNode): string =>
    Match.value(node).pipe(
      Match.tagsExhaustive({
        Filter: ({ keyword, value }) =>
          !isKeyword(keyword) || syntax.separator === ""
            ? fail(`"${keyword}" can't be written as a keyword`)
            : `${keyword}${syntax.separator}${quote(String(value), syntax)}`,
        Text: ({ value }) => quote(value, syntax),
        Operator: ({ operator, operand }) =>
          operator === "" || !syntax.operators.includes(operator)
            ? fail(`The syntax has no operator "${operator}"`)
            : `${operator}${isGroup(operand) ? group(print(operand)) : print(operand)}`,
        And: ({ nodes }) =>
          nodes
            .map((child) => (Predicate.isTagged(child, "Or") ? group(print(child)) : print(child)))
            .join(" "),
        Or: ({ nodes }) => {
          const or = syntax.or[0]
          return or === undefined || or === ""
            ? fail("The tree has an OR, and the syntax has no OR combinator")
            : nodes.map(print).join(` ${or} `)
        }
      })
    )
  return node === null ? "" : print(node)
}

/**
 * Parses `text` and fails with every issue unless it parsed cleanly.
 * Succeeds with `null` for an empty query.
 *
 * @since 0.1.0
 * @category parsing
 */
export const decodeQuery = Effect.fnUntraced(function* (
  text: string,
  options: QueryOptions = {}
): Effect.fn.Return<QueryNode | null, QueryParseError> {
  const { ast, issues } = parseQuery(text, options)
  if (issues.length > 0) {
    return yield* new QueryParseError({ input: text, issues })
  }
  return ast
})

/**
 * A Schema from query text to its tree, for query strings in URLs, forms
 * and `HttpApi` parameters. Decoding fails on any issue; encoding prints
 * the tree with `printQuery`, and fails unless the text decodes back to the
 * same tree.
 *
 * @since 0.1.0
 * @category schemas
 */
export const QueryFromString = (options: QueryOptions = {}) =>
  Schema.String.pipe(
    Schema.decodeTo(Schema.NullOr(QueryNode), {
      decode: SchemaGetter.transformEffect((text: string, parseOptions) => {
        const { ast, issues } = parseQuery(text, options)
        return issues.length === 0
          ? Effect.succeed(ast)
          : Effect.fail(
              new SchemaIssue.InvalidValue(
                { message: issues.map(formatIssue).join("; ") },
                text,
                parseOptions
              )
            )
      }),
      encode: SchemaGetter.transformEffect((node: QueryNode | null, parseOptions) => {
        const invalid = (message: string) =>
          Effect.fail(new SchemaIssue.InvalidValue({ message }, node, parseOptions))
        return Effect.try({
          try: () => printQuery(node, options.syntax),
          catch: (error) =>
            new SchemaIssue.InvalidValue(
              { message: isQueryPrintError(error) ? error.message : String(error) },
              node,
              parseOptions
            )
        }).pipe(
          Effect.flatMap((text) => {
            // Encoding must decode back: a value of the wrong type for its
            // field, or an unknown keyword, would not.
            const reparsed = parseQuery(text, options)
            if (reparsed.issues.length > 0) {
              return invalid(reparsed.issues.map(formatIssue).join("; "))
            }
            return shape(reparsed.ast) === shape(node)
              ? Effect.succeed(text)
              : invalid(`"${text}" doesn't decode to the same query`)
          })
        )
      })
    })
  )
