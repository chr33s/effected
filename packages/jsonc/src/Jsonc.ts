import { Effect, Option, Schema, SchemaGetter, SchemaIssue, Stream } from "effect"
import { applyEdits as applyEditsImpl, modify as modifyImpl } from "./internal/edit.ts"
import { format as formatImpl, stripComments as stripCommentsImpl } from "./internal/format.ts"
import {
  findNodeAtLocation,
  findNodeAtOffset,
  getLocation,
  getNodePath,
  getNodeValue,
  parseTreeWithErrors,
  parseWithErrors,
  printParseErrorCode,
  visit
} from "./internal/parser.ts"
import { createScanner } from "./internal/scanner.ts"
import {
  ParseError,
  ParseErrorCodeSchema,
  ParseErrors,
  ScanErrorSchema,
  SyntaxKindSchema
} from "./internal/types.ts"
import type {
  Edit,
  FormattingOptions,
  JSONPath,
  Location,
  ModificationOptions,
  Node,
  NodeType,
  ParseErrorCode,
  ParseOptions,
  Range,
  ScanError,
  Scanner,
  Segment,
  SyntaxKind,
  Token,
  Value,
  Visitor
} from "./internal/types.ts"
import type { ParseTreeWithErrorsResult, ParseWithErrorsResult } from "./internal/parser.ts"

export {
  ParseError,
  ParseErrorCodeSchema,
  ParseErrors,
  ScanErrorSchema,
  SyntaxKindSchema,
  createScanner,
  findNodeAtLocation,
  findNodeAtOffset,
  getLocation,
  getNodePath,
  getNodeValue,
  parseTreeWithErrors,
  parseWithErrors,
  printParseErrorCode,
  visit
}

export type {
  Edit,
  FormattingOptions,
  JSONPath,
  Location,
  ModificationOptions,
  Node,
  NodeType,
  ParseErrorCode,
  ParseOptions,
  ParseTreeWithErrorsResult,
  ParseWithErrorsResult,
  Range,
  ScanError,
  Scanner,
  Segment,
  SyntaxKind,
  Token,
  Value,
  Visitor
}

export class EditError extends Schema.TaggedError<EditError, { readonly brand: unique symbol }>()(
  "@chr33s/effected-jsonc/EditError",
  {
    message: Schema.String
  }
) {}

const formatErrorMessage = (errors: ReadonlyArray<ParseError>): string =>
  errors
    .map((e) => `${e.error} at line ${e.startLine + 1}, column ${e.startCharacter + 1}`)
    .join("; ")

const toParseErrors = (errors: ReadonlyArray<ParseError>): ParseErrors =>
  new ParseErrors({
    message: formatErrorMessage(errors),
    errors: [...errors]
  })

const emptyValueError = (): ParseErrors =>
  toParseErrors([
    new ParseError({
      error: "ValueExpected",
      offset: 0,
      length: 0,
      startLine: 0,
      startCharacter: 0
    })
  ])

const readToken = (scanner: Scanner, kind: SyntaxKind): Token => ({
  kind,
  value: scanner.getTokenValue(),
  offset: scanner.getTokenOffset(),
  length: scanner.getTokenLength(),
  startLine: scanner.getTokenStartLine(),
  startCharacter: scanner.getTokenStartCharacter(),
  error: scanner.getTokenError()
})

export const tokenize = (
  text: string,
  options?: { readonly ignoreTrivia?: boolean }
): ReadonlyArray<Token> => {
  const scanner = createScanner(text, options?.ignoreTrivia ?? false)
  const tokens: Array<Token> = []
  for (;;) {
    const kind = scanner.scan()
    if (kind === "EOF") {
      break
    }
    tokens.push(readToken(scanner, kind))
  }
  return tokens
}

export const tokenStream = (
  text: string,
  options?: { readonly ignoreTrivia?: boolean }
): Stream.Stream<Token> =>
  Stream.unfold(createScanner(text, options?.ignoreTrivia ?? false), (scanner) =>
    Effect.sync(() => {
      const kind = scanner.scan()
      if (kind === "EOF") {
        return undefined
      }
      return [readToken(scanner, kind), scanner] as const
    })
  )

export const parseOption = (
  text: string,
  options?: ParseOptions
): Effect.Effect<Option.Option<Value>, ParseErrors> =>
  Effect.suspend(() => {
    const { value, errors } = parseWithErrors(text, options)
    return errors.length > 0 ? Effect.fail(toParseErrors(errors)) : Effect.succeed(value)
  })

export const parse = (text: string, options?: ParseOptions): Effect.Effect<Value, ParseErrors> =>
  Effect.suspend(() => {
    const { value, errors } = parseWithErrors(text, options)
    if (errors.length > 0) {
      return Effect.fail(toParseErrors(errors))
    }
    if (Option.isNone(value)) {
      return Effect.fail(emptyValueError())
    }
    return Effect.succeed(value.value)
  })

export const parseTreeOption = (
  text: string,
  options?: ParseOptions
): Effect.Effect<Option.Option<Node>, ParseErrors> =>
  Effect.suspend(() => {
    const { root, errors } = parseTreeWithErrors(text, options)
    return errors.length > 0 ? Effect.fail(toParseErrors(errors)) : Effect.succeed(root)
  })

export const parseTree = (text: string, options?: ParseOptions): Effect.Effect<Node, ParseErrors> =>
  Effect.suspend(() => {
    const { root, errors } = parseTreeWithErrors(text, options)
    if (errors.length > 0) {
      return Effect.fail(toParseErrors(errors))
    }
    if (Option.isNone(root)) {
      return Effect.fail(emptyValueError())
    }
    return Effect.succeed(root.value)
  })

export const stripComments = (text: string, replaceCh?: string): string =>
  stripCommentsImpl(text, replaceCh)

export const format = (
  documentText: string,
  range?: Range,
  options: FormattingOptions = {}
): ReadonlyArray<Edit> => formatImpl(documentText, range, options)

export const applyEdits = (text: string, edits: ReadonlyArray<Edit>): string =>
  applyEditsImpl(text, edits)

export const applyEditsEffect = (
  text: string,
  edits: ReadonlyArray<Edit>
): Effect.Effect<string, EditError> =>
  Effect.try({
    try: () => applyEditsImpl(text, edits),
    catch: (error) =>
      new EditError({
        message: error instanceof Error ? error.message : String(error)
      })
  })

export const formatDocument = (text: string, options: FormattingOptions = {}): string =>
  applyEditsImpl(text, formatImpl(text, undefined, options))

export const modify = (
  text: string,
  path: JSONPath,
  value: unknown,
  options?: ModificationOptions
): ReadonlyArray<Edit> => modifyImpl(text, path, value, options)

export const update = (
  text: string,
  path: JSONPath,
  value: unknown,
  options?: ModificationOptions
): string => applyEditsImpl(text, modifyImpl(text, path, value, options))

export const remove = (text: string, path: JSONPath, options?: ModificationOptions): string =>
  applyEditsImpl(text, modifyImpl(text, path, undefined, options))

export const stringify = (value: Value, options?: FormattingOptions): string => {
  if (options !== undefined) {
    return formatDocument(JSON.stringify(value), options)
  }
  return JSON.stringify(value, null, 2)
}

export const fromString = (options?: ParseOptions): Schema.Codec<unknown, string> =>
  Schema.String.pipe(
    Schema.decodeTo(Schema.Unknown, {
      decode: SchemaGetter.transformEffect((text: string) => {
        const { value, errors } = parseWithErrors(text, options)
        if (errors.length > 0) {
          return Effect.fail(new SchemaIssue.InvalidValue({ message: formatErrorMessage(errors) }))
        }
        if (Option.isNone(value)) {
          return Effect.fail(
            new SchemaIssue.InvalidValue({ message: "ValueExpected at line 1, column 1" })
          )
        }
        return Effect.succeed(value.value)
      }),
      encode: SchemaGetter.transformEffect((value: unknown) =>
        Effect.try({
          try: () => {
            const encoded = JSON.stringify(value, null, 2)
            if (encoded === undefined) {
              throw new Error("Value cannot be serialized to JSON")
            }
            return encoded
          },
          catch: (error) =>
            new SchemaIssue.InvalidValue({
              message: error instanceof Error ? error.message : String(error)
            })
        })
      )
    })
  )

export const Tree: Schema.Codec<unknown, string> = fromString({ allowTrailingComma: true })

export const document = <S extends Schema.Top>(schema: S, options?: ParseOptions) =>
  (options === undefined ? Tree : fromString(options)).pipe(Schema.decodeTo(schema))
