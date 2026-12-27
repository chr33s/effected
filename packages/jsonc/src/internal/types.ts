import { Schema } from "effect"
import type { Option } from "effect"

export const ScanErrorSchema = Schema.Literals([
  "None",
  "UnexpectedEndOfComment",
  "UnexpectedEndOfString",
  "UnexpectedEndOfNumber",
  "InvalidUnicode",
  "InvalidEscapeCharacter",
  "InvalidCharacter"
])

export type ScanError = typeof ScanErrorSchema.Type

export const SyntaxKindSchema = Schema.Literals([
  "OpenBraceToken",
  "CloseBraceToken",
  "OpenBracketToken",
  "CloseBracketToken",
  "CommaToken",
  "ColonToken",
  "NullKeyword",
  "TrueKeyword",
  "FalseKeyword",
  "StringLiteral",
  "NumericLiteral",
  "LineCommentTrivia",
  "BlockCommentTrivia",
  "LineBreakTrivia",
  "Trivia",
  "Unknown",
  "EOF"
])

export type SyntaxKind = typeof SyntaxKindSchema.Type

export const ParseErrorCodeSchema = Schema.Literals([
  "InvalidSymbol",
  "InvalidNumberFormat",
  "PropertyNameExpected",
  "ValueExpected",
  "ColonExpected",
  "CommaExpected",
  "CloseBraceExpected",
  "CloseBracketExpected",
  "EndOfFileExpected",
  "InvalidCommentToken",
  "UnexpectedEndOfComment",
  "UnexpectedEndOfString",
  "UnexpectedEndOfNumber",
  "InvalidUnicode",
  "InvalidEscapeCharacter",
  "InvalidCharacter",
  "NestingTooDeep"
])

export type ParseErrorCode = typeof ParseErrorCodeSchema.Type

export class ParseError extends Schema.Class<ParseError, { readonly brand: unique symbol }>(
  "@chr33s/effected-jsonc/ParseError"
)({
  error: ParseErrorCodeSchema,
  offset: Schema.Int,
  length: Schema.Int,
  startLine: Schema.Int,
  startCharacter: Schema.Int
}) {}

export class ParseErrors extends Schema.TaggedError<
  ParseErrors,
  { readonly brand: unique symbol }
>()("@chr33s/effected-jsonc/ParseErrors", {
  message: Schema.String,
  errors: Schema.Array(ParseError)
}) {}

export interface ParseOptions {
  readonly disallowComments?: boolean
  readonly allowTrailingComma?: boolean
  readonly allowEmptyContent?: boolean
  /**
   * Deepest nesting of arrays and objects to read. A deeper one is reported as `NestingTooDeep` and
   * read as empty. Parsing recurses, so a much higher limit can overflow the stack. Default 500.
   */
  readonly maxDepth?: number
}

export type NodeType = "object" | "array" | "property" | "string" | "number" | "boolean" | "null"

export type Segment = string | number

export type JSONPath = ReadonlyArray<Segment>

export type Value =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<Value>
  | { readonly [key: string]: Value }

export interface Node {
  readonly type: NodeType
  readonly value?: Value
  readonly offset: number
  readonly length: number
  readonly colonOffset?: number
  readonly parent?: Node
  readonly children?: ReadonlyArray<Node>
}

export interface Location {
  readonly path: JSONPath
  readonly previousNode: Option.Option<Node>
  readonly isAtPropertyKey: boolean
  matches(patterns: ReadonlyArray<Segment>): boolean
}

export interface Range {
  readonly offset: number
  readonly length: number
}

export interface FormattingOptions {
  readonly tabSize?: number
  readonly insertSpaces?: boolean
  readonly eol?: string
  readonly keepLines?: boolean
  readonly insertFinalNewline?: boolean
  /**
   * Most characters that formatting may insert. A document that needs more is left as it is, since
   * indentation grows with the square of the nesting depth. Default 16,777,216, or 16 times the
   * length of the document if that is more.
   */
  readonly maxInsertedLength?: number
}

export interface ModificationOptions {
  readonly formattingOptions?: FormattingOptions
  readonly isArrayInsertion?: boolean
  readonly getInsertionIndex?: (properties: ReadonlyArray<string>) => number
}

export interface Edit {
  readonly offset: number
  readonly length: number
  readonly content: string
}

export interface Token {
  readonly kind: SyntaxKind
  readonly value: string
  readonly offset: number
  readonly length: number
  readonly startLine: number
  readonly startCharacter: number
  readonly error: ScanError
}

export interface Scanner {
  setPosition(pos: number): void
  scan(): SyntaxKind
  getPosition(): number
  getToken(): SyntaxKind
  getTokenValue(): string
  getTokenOffset(): number
  getTokenLength(): number
  getTokenStartLine(): number
  getTokenStartCharacter(): number
  getTokenError(): ScanError
}

export interface Visitor {
  readonly onObjectBegin?: (
    offset: number,
    length: number,
    startLine: number,
    startCharacter: number,
    pathSupplier: () => JSONPath
  ) => boolean | void
  readonly onObjectProperty?: (
    property: string,
    offset: number,
    length: number,
    startLine: number,
    startCharacter: number,
    pathSupplier: () => JSONPath
  ) => void
  readonly onObjectEnd?: (
    offset: number,
    length: number,
    startLine: number,
    startCharacter: number
  ) => void
  readonly onArrayBegin?: (
    offset: number,
    length: number,
    startLine: number,
    startCharacter: number,
    pathSupplier: () => JSONPath
  ) => boolean | void
  readonly onArrayEnd?: (
    offset: number,
    length: number,
    startLine: number,
    startCharacter: number
  ) => void
  readonly onLiteralValue?: (
    value: Value,
    offset: number,
    length: number,
    startLine: number,
    startCharacter: number,
    pathSupplier: () => JSONPath
  ) => void
  readonly onSeparator?: (
    character: string,
    offset: number,
    length: number,
    startLine: number,
    startCharacter: number
  ) => void
  readonly onComment?: (
    offset: number,
    length: number,
    startLine: number,
    startCharacter: number
  ) => void
  readonly onError?: (
    error: ParseErrorCode,
    offset: number,
    length: number,
    startLine: number,
    startCharacter: number
  ) => void
}
