/**
 * Splits query text into tokens with their offsets, for highlighting,
 * suggestions and the parser. Every character belongs to exactly one token.
 *
 * @since 0.1.0
 */
import { Schema } from "effect"
import type { QuerySyntax } from "./syntax.ts"

/**
 * What a run of query text is.
 *
 * @since 0.1.0
 * @category schemas
 */
export const TokenKind = Schema.Literals([
  "whitespace",
  "open",
  "close",
  "combinator",
  "operator",
  "keyword",
  "separator",
  "value",
  "text"
])

/**
 * @since 0.1.0
 * @category models
 */
export type TokenKind = typeof TokenKind.Type

/**
 * A run of query text. `start` and `end` are UTF-16 offsets, end exclusive.
 * `keyword` names the keyword a `keyword`, `separator` or `value` token
 * belongs to. `unterminated` marks a `value` or `text` whose quote never
 * closes.
 *
 * @since 0.1.0
 * @category schemas
 */
export const QueryToken = Schema.Struct({
  kind: TokenKind,
  text: Schema.String,
  start: Schema.Int,
  end: Schema.Int,
  keyword: Schema.NullOr(Schema.String),
  unterminated: Schema.Boolean
})

/**
 * @since 0.1.0
 * @category models
 */
export type QueryToken = typeof QueryToken.Type

const KEYWORD = /^[\p{L}_][\p{L}\p{N}_.-]*$/u
const QUOTE = '"'

/**
 * Whether `key` reads back as a keyword: a letter or `_`, then letters,
 * digits, `_`, `.` or `-`. A field whose key isn't one can't be typed.
 *
 * @since 0.1.0
 * @category utils
 */
export const isKeyword = (key: string): boolean => KEYWORD.test(key)

/**
 * The group brackets, or `null` when grouping is off or a bracket is empty.
 *
 * @since 0.1.0
 * @category utils
 */
export const delimitersOf = (
  syntax: QuerySyntax
): { readonly open: string; readonly close: string } | null =>
  syntax.delimiters === null || syntax.delimiters.open === "" || syntax.delimiters.close === ""
    ? null
    : syntax.delimiters

const isSpace = (char: string | undefined): boolean => char !== undefined && /\s/.test(char)

/**
 * Removes the quotes of a word and the `\"` and `\\` escapes inside them,
 * as a shell does: `"abc"def` is `abcdef`. An unterminated quote is dropped.
 *
 * @since 0.1.0
 * @category utils
 */
export const unquote = (raw: string): string => {
  if (!raw.includes(QUOTE)) {
    return raw
  }
  let body = ""
  let quoted = false
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i]
    if (char === "\\" && quoted && i + 1 < raw.length) {
      i++
      body += raw[i]
    } else if (char === QUOTE) {
      quoted = !quoted
    } else {
      body += char
    }
  }
  return body
}

/**
 * Writes a value as the lexer reads it back: bare when it can be, quoted
 * otherwise.
 *
 * @since 0.1.0
 * @category utils
 */
export const quote = (value: string, syntax: QuerySyntax): string => {
  const delimiters = delimitersOf(syntax)
  const special =
    value === "" ||
    /[\s"\\]/.test(value) ||
    (syntax.separator !== "" && value.includes(syntax.separator)) ||
    syntax.and.includes(value) ||
    syntax.or.includes(value) ||
    syntax.operators.some((operator) => operator !== "" && value.startsWith(operator)) ||
    (delimiters !== null && (value.includes(delimiters.open) || value.includes(delimiters.close)))
  return special ? `"${value.replaceAll(/["\\]/g, String.raw`\$&`)}"` : value
}

const token = (
  kind: TokenKind,
  text: string,
  start: number,
  end: number,
  keyword: string | null = null,
  unterminated = false
): QueryToken => ({ kind, text: text.slice(start, end), start, end, keyword, unterminated })

/**
 * Splits `text` into tokens.
 *
 * **Details**
 *
 * A word is everything up to whitespace or a delimiter outside quotes. A
 * word that starts with an operator, followed by anything but whitespace,
 * splits off an `operator` token. A word that equals a combinator is a
 * `combinator`. A word whose part before the first unquoted separator
 * looks like an identifier is a `keyword`, a `separator` and, when
 * anything follows, a `value`. Any other word is `text`.
 *
 * @since 0.1.0
 * @category lexing
 */
export const tokenize = (text: string, syntax: QuerySyntax): ReadonlyArray<QueryToken> => {
  const tokens: Array<QueryToken> = []
  const delimiters = delimitersOf(syntax)
  const n = text.length
  const operators = syntax.operators
    .filter((op) => op !== "")
    .toSorted((a, b) => b.length - a.length)
  const isOpen = (at: number) => delimiters !== null && text.startsWith(delimiters.open, at)
  const isClose = (at: number) => delimiters !== null && text.startsWith(delimiters.close, at)
  const isBoundary = (at: number) => isSpace(text[at]) || isOpen(at) || isClose(at)

  let i = 0
  while (i < n) {
    if (isSpace(text[i])) {
      const start = i
      while (i < n && isSpace(text[i])) {
        i++
      }
      tokens.push(token("whitespace", text, start, i))
      continue
    }
    if (delimiters !== null && isOpen(i)) {
      tokens.push(token("open", text, i, i + delimiters.open.length))
      i += delimiters.open.length
      continue
    }
    if (delimiters !== null && isClose(i)) {
      tokens.push(token("close", text, i, i + delimiters.close.length))
      i += delimiters.close.length
      continue
    }

    const operator = operators.find(
      (op) => text.startsWith(op, i) && (i + op.length === n || !isSpace(text[i + op.length]))
    )
    if (operator !== undefined) {
      tokens.push(token("operator", text, i, i + operator.length))
      i += operator.length
      continue
    }

    const start = i
    let quoted = false
    let separatorAt = -1
    while (i < n && (quoted || !isBoundary(i))) {
      const char = text[i]
      if (char === "\\" && quoted) {
        i += 2
        continue
      }
      if (char === QUOTE) {
        quoted = !quoted
      } else if (
        !quoted &&
        separatorAt === -1 &&
        syntax.separator !== "" &&
        text.startsWith(syntax.separator, i)
      ) {
        separatorAt = i
      }
      i++
    }
    i = Math.min(i, n)
    const word = text.slice(start, i)

    if (syntax.and.includes(word) || syntax.or.includes(word)) {
      tokens.push(token("combinator", text, start, i))
      continue
    }
    const valueStart = separatorAt + syntax.separator.length
    // A separator cut short by the end of the word isn't one.
    const keyword = separatorAt > start && valueStart <= i ? text.slice(start, separatorAt) : ""
    if (isKeyword(keyword)) {
      tokens.push(
        token("keyword", text, start, separatorAt, keyword),
        token("separator", text, separatorAt, valueStart, keyword)
      )
      if (valueStart < i) {
        tokens.push(token("value", text, valueStart, i, keyword, quoted))
      }
      continue
    }
    tokens.push(token("text", text, start, i, null, quoted))
  }
  return tokens
}
