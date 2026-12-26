/**
 * Browser-safe Effect Schemas for pre-tokenized syntax highlighting.
 *
 * Server/build pipelines populate these tokens using `@pierre/highlights`
 * (`@chr33s/effected-holocron/highlight` or `@chr33s/effected-holocron/server`)
 * so no WASM highlighter is bundled into the browser client.
 *
 * @since 0.1.0
 */
import { Schema } from "effect"

/**
 * A single highlighted token span within a line of code.
 *
 * @since 0.1.0
 * @category schemas
 */
export const HighlightToken = Schema.Struct({
  content: Schema.String,
  lightColor: Schema.optional(Schema.String),
  darkColor: Schema.optional(Schema.String),
  fontStyle: Schema.optional(Schema.String),
  fontWeight: Schema.optional(Schema.String)
})

/**
 * @since 0.1.0
 * @category models
 */
export type HighlightToken = typeof HighlightToken.Type

/**
 * Tokenized lines of a code block.
 *
 * @since 0.1.0
 * @category schemas
 */
export const HighlightLines = Schema.Array(Schema.Array(HighlightToken))

/**
 * @since 0.1.0
 * @category models
 */
export type HighlightLines = typeof HighlightLines.Type

/**
 * Stable lookup key for a code block's pre-tokenized lines.
 *
 * @since 0.1.0
 * @category utilities
 */
export const codeBlockKey = (code: string, language?: string): string =>
  `${language?.trim().toLowerCase() ?? ""}\0${code.replace(/\n$/, "")}`

/**
 * Split plain code into unstyled token lines (browser fallback when no
 * precomputed tokens are provided).
 *
 * @since 0.1.0
 * @category utilities
 */
export const plainHighlightLines = (code: string): HighlightLines =>
  code
    .replace(/\n$/, "")
    .split("\n")
    .map((line) => [{ content: line }])
