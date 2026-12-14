/**
 * Completions for the token at the caret.
 *
 * @since 0.1.0
 */
import { Schema } from "effect"
import { defaultSyntax, fieldsByKey } from "./syntax.ts"
import type { QueryField, QuerySyntax } from "./syntax.ts"
import { isKeyword, quote, tokenize, unquote } from "./tokens.ts"
import type { QueryToken } from "./tokens.ts"

/**
 * What a suggestion completes.
 *
 * @since 0.1.0
 * @category schemas
 */
export const SuggestionKind = Schema.Literals(["keyword", "value", "combinator"])

/**
 * @since 0.1.0
 * @category models
 */
export type SuggestionKind = typeof SuggestionKind.Type

/**
 * One completion.
 *
 * - `id`: unique among the suggestions of one call.
 * - `label`, `description`, `image`: what the list shows.
 * - `keyword`: the field a `keyword` or `value` suggestion belongs to.
 * - `insert`: the text that replaces `from`..`to`.
 * - `text`, `caret`: the whole query once picked, and where the caret goes.
 *
 * @since 0.1.0
 * @category schemas
 */
export const QuerySuggestion = Schema.Struct({
  id: Schema.String,
  kind: SuggestionKind,
  label: Schema.String,
  description: Schema.NullOr(Schema.String),
  image: Schema.NullOr(Schema.String),
  keyword: Schema.NullOr(Schema.String),
  insert: Schema.String,
  from: Schema.Int,
  to: Schema.Int,
  text: Schema.String,
  caret: Schema.Int
})

/**
 * @since 0.1.0
 * @category models
 */
export type QuerySuggestion = typeof QuerySuggestion.Type

/**
 * What `suggest` reads.
 *
 * @since 0.1.0
 * @category models
 */
export interface SuggestInput {
  readonly text: string
  readonly caret: number
  readonly fields: ReadonlyArray<QueryField>
  readonly syntax?: QuerySyntax | undefined
  /** `tokenize(text, syntax)`, when already at hand. */
  readonly tokens?: ReadonlyArray<QueryToken> | undefined
}

type Context =
  | {
      readonly mode: "keyword"
      readonly partial: string
      readonly from: number
      readonly to: number
      readonly combinators: boolean
    }
  | {
      readonly mode: "value"
      readonly keyword: string
      readonly partial: string
      readonly from: number
      readonly to: number
    }
  | { readonly mode: "none" }

/**
 * Where a completion of `token` stops replacing. An unterminated quote runs
 * to the end of the text, swallowing the terms after it, so a completion
 * stops at the caret instead.
 */
const endAt =
  (caret: number) =>
  (token: QueryToken): number =>
    token.unterminated ? Math.max(caret, token.start) : token.end

const contextAt = (tokens: ReadonlyArray<QueryToken>, text: string, caret: number): Context => {
  const index = tokens.findIndex(
    (token) => token.kind !== "whitespace" && token.start < caret && caret <= token.end
  )
  const token = tokens[index]
  const end = endAt(caret)
  if (token === undefined) {
    return { mode: "keyword", partial: "", from: caret, to: caret, combinators: false }
  }
  const previous = tokens.slice(0, index).findLast((t) => t.kind !== "whitespace")
  const afterTerm =
    previous !== undefined &&
    (previous.kind === "value" || previous.kind === "text" || previous.kind === "close")
  switch (token.kind) {
    case "open":
    case "operator":
      return { mode: "keyword", partial: "", from: caret, to: caret, combinators: false }
    case "close":
      return { mode: "none" }
    case "combinator":
    case "text": {
      if (token.text.startsWith('"')) {
        return { mode: "none" }
      }
      return {
        mode: "keyword",
        partial: text.slice(token.start, caret),
        from: token.start,
        to: end(token),
        combinators: afterTerm
      }
    }
    case "keyword": {
      const next = tokens[index + 1]
      const to = next?.kind === "separator" ? next.end : token.end
      return {
        mode: "keyword",
        partial: text.slice(token.start, caret),
        from: token.start,
        to,
        combinators: false
      }
    }
    case "separator": {
      const next = tokens[index + 1]
      const to = next?.kind === "value" ? end(next) : token.end
      return { mode: "value", keyword: token.keyword ?? "", partial: "", from: token.end, to }
    }
    case "value":
      return {
        mode: "value",
        keyword: token.keyword ?? "",
        partial: unquote(text.slice(token.start, caret)),
        from: token.start,
        to: end(token)
      }
    default:
      return { mode: "none" }
  }
}

const uniqueBy = <A>(items: ReadonlyArray<A>, key: (item: A) => string): ReadonlyArray<A> => {
  const seen = new Set<string>()
  return items.filter((item) => {
    const k = key(item)
    if (seen.has(k)) {
      return false
    }
    seen.add(k)
    return true
  })
}

const rank = (partial: string, ...candidates: ReadonlyArray<string | undefined>): number => {
  const needle = partial.toLowerCase()
  if (needle === "") {
    return 1
  }
  let best = 0
  for (const candidate of candidates) {
    const hay = candidate?.toLowerCase()
    if (hay?.startsWith(needle) === true) {
      return 2
    }
    if (hay?.includes(needle) === true) {
      best = 1
    }
  }
  return best
}

const byRank = <A extends { readonly rank: number }>(items: ReadonlyArray<A>): ReadonlyArray<A> =>
  items.filter((item) => item.rank > 0).toSorted((a, b) => b.rank - a.rank)

/**
 * The completions for the token at `caret`, best match first.
 *
 * **Details**
 *
 * At a gap, after an operator or a group's opening bracket, or in a word,
 * it suggests keywords whose key or label match the word, and after a term
 * also combinators. Picking a keyword replaces the word with `key:` and
 * leaves the caret after the separator. After a separator or in a value it
 * suggests the field's options, matched on label and value; picking one
 * replaces the value, quoted when needed, and adds a space. Quoted text
 * suggests nothing. Inside an unterminated quote, a pick replaces up to the
 * caret only, keeping the rest of the text. Ids are unique: a field key or
 * option value given twice is suggested once.
 *
 * @since 0.1.0
 * @category suggestions
 */
export const suggest = (input: SuggestInput): ReadonlyArray<QuerySuggestion> => {
  const syntax = input.syntax ?? defaultSyntax
  const { text } = input
  const caret = Math.max(0, Math.min(input.caret, text.length))
  const context = contextAt(input.tokens ?? tokenize(text, syntax), text, caret)

  const make = (
    fields: Omit<QuerySuggestion, "insert" | "from" | "to" | "text" | "caret">,
    insert: string,
    from: number,
    to: number,
    trailing: boolean
  ): QuerySuggestion => {
    const rest = text.slice(to)
    const space = trailing && !/^\s/.test(rest) ? " " : ""
    const before = text.slice(0, from) + insert + space
    return {
      ...fields,
      insert,
      from,
      to,
      text: before + rest,
      caret: before.length + (trailing && space === "" && rest !== "" ? 1 : 0)
    }
  }

  switch (context.mode) {
    case "none":
      return []
    case "keyword": {
      const { partial, from, to } = context
      const keywords = byRank(
        [...fieldsByKey(input.fields).values()].flatMap((field) =>
          isKeyword(field.key) ? [{ field, rank: rank(partial, field.key, field.label) }] : []
        )
      ).map(({ field }) =>
        make(
          {
            id: `keyword:${field.key}`,
            kind: "keyword",
            label: field.label ?? field.key,
            description: field.description ?? null,
            image: null,
            keyword: field.key
          },
          `${field.key}${syntax.separator}`,
          from,
          to,
          false
        )
      )
      if (!context.combinators || partial === "") {
        return keywords
      }
      const combinators = byRank(
        [...syntax.and, ...syntax.or].map((word) => ({ word, rank: rank(partial, word) }))
      ).map(({ word }) =>
        make(
          {
            id: `combinator:${word}`,
            kind: "combinator",
            label: word,
            description: null,
            image: null,
            keyword: null
          },
          word,
          from,
          to,
          true
        )
      )
      return [...keywords, ...combinators]
    }
    case "value": {
      const field = fieldsByKey(input.fields).get(context.keyword)
      if (field === undefined) {
        return []
      }
      const { partial, from, to } = context
      return byRank(
        uniqueBy(field.options ?? [], (option) => option.value).map((option) => ({
          option,
          rank: rank(partial, option.label, option.value)
        }))
      ).map(({ option }) =>
        make(
          {
            id: `value:${field.key}:${option.value}`,
            kind: "value",
            label: option.label ?? option.value,
            description: option.description ?? null,
            image: option.image ?? null,
            keyword: field.key
          },
          quote(option.value, syntax),
          from,
          to,
          true
        )
      )
    }
  }
}
