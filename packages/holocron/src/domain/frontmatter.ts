/**
 * Page frontmatter schema and parsing helpers for Holocron documentation pages.
 *
 * Compatible with `effect/ui/html` `MarkdownParser` frontmatter (flat `key: value`
 * string fields) and Mintlify frontmatter conventions (`title`, `description`,
 * `sidebarTitle`, `icon`, `tag`, `mode`, `hidden`, `deprecated`, `keywords`, etc.).
 *
 * @since 0.1.0
 */
import { Option, Schema } from "effect"
import { parseBool } from "../internal/helpers.ts"

/**
 * Page layout mode from frontmatter.
 *
 * @since 0.1.0
 * @category schemas
 */
export const PageMode = Schema.Literals(["default", "wide", "custom", "center"])

/**
 * @since 0.1.0
 * @category models
 */
export type PageMode = typeof PageMode.Type

/**
 * Raw frontmatter schema accepted by `MarkdownParser.parseMarkdownWithFrontmatter`.
 * All fields are optional strings because `effect/ui/html`'s MarkdownParser
 * validates flat `key: value` string fields.
 *
 * @since 0.1.0
 * @category schemas
 */
export const RawPageFrontmatter = Schema.Struct({
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  sidebarTitle: Schema.optional(Schema.String),
  icon: Schema.optional(Schema.String),
  tag: Schema.optional(Schema.String),
  mode: Schema.optional(Schema.String),
  hidden: Schema.optional(Schema.String),
  deprecated: Schema.optional(Schema.String),
  keywords: Schema.optional(Schema.String),
  robots: Schema.optional(Schema.String),
  canonical: Schema.optional(Schema.String),
  $schema: Schema.optional(Schema.String)
})

/**
 * Normalized page frontmatter stored on enriched navigation pages.
 *
 * @since 0.1.0
 * @category schemas
 */
export const PageFrontmatter = Schema.Struct({
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  sidebarTitle: Schema.optional(Schema.String),
  icon: Schema.optional(Schema.String),
  tag: Schema.optional(Schema.String),
  mode: Schema.optional(PageMode),
  hidden: Schema.optional(Schema.Boolean),
  deprecated: Schema.optional(Schema.Boolean),
  keywords: Schema.optional(Schema.Array(Schema.String)),
  robots: Schema.optional(Schema.String),
  canonical: Schema.optional(Schema.String)
})

/**
 * @since 0.1.0
 * @category models
 */
export type PageFrontmatter = typeof PageFrontmatter.Type

const nonEmpty = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim()
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined
}

const parseMode = (value: string | undefined): PageMode | undefined =>
  value === "default" || value === "wide" || value === "custom" || value === "center"
    ? value
    : undefined

const parseKeywords = (value: string | undefined): ReadonlyArray<string> | undefined => {
  const trimmed = nonEmpty(value)
  if (trimmed === undefined) {
    return undefined
  }
  const stripped = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed
  const parts = stripped
    .split(",")
    .map((part) => part.trim().replaceAll(/^["']|["']$/g, ""))
    .filter((part) => part.length > 0)
  return parts.length > 0 ? parts : undefined
}

/**
 * Normalize raw string frontmatter fields (as returned by `MarkdownParser`)
 * into a typed `PageFrontmatter`.
 *
 * @since 0.1.0
 * @category constructors
 */
export const normalizeFrontmatter = (
  raw:
    | Option.Option<Readonly<Record<string, string | undefined>>>
    | Readonly<Record<string, string | undefined>>
    | undefined
): PageFrontmatter => {
  const record =
    raw === undefined ? undefined : Option.isOption(raw) ? Option.getOrUndefined(raw) : raw
  if (record === undefined) {
    return {}
  }

  const title = nonEmpty(record["title"])
  const description = nonEmpty(record["description"])
  const sidebarTitle = nonEmpty(record["sidebarTitle"])
  const icon = nonEmpty(record["icon"])
  const tag = nonEmpty(record["tag"])
  const mode = parseMode(nonEmpty(record["mode"]))
  const hidden = parseBool(record["hidden"])
  const deprecated = parseBool(record["deprecated"])
  const keywords = parseKeywords(record["keywords"])
  const robots = nonEmpty(record["robots"])
  const canonical = nonEmpty(record["canonical"])

  return {
    ...(title !== undefined ? { title } : null),
    ...(description !== undefined ? { description } : null),
    ...(sidebarTitle !== undefined ? { sidebarTitle } : null),
    ...(icon !== undefined ? { icon } : null),
    ...(tag !== undefined ? { tag } : null),
    ...(mode !== undefined ? { mode } : null),
    ...(hidden !== undefined ? { hidden } : null),
    ...(deprecated !== undefined ? { deprecated } : null),
    ...(keywords !== undefined ? { keywords } : null),
    ...(robots !== undefined ? { robots } : null),
    ...(canonical !== undefined ? { canonical } : null)
  }
}

const unquoteYamlScalar = (value: string): string => {
  const trimmed = value.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/**
 * Extract a leading YAML frontmatter block (`---` ... `---` or `...`) into a
 * raw key/value map and remaining Markdown body, preserving unknown Mintlify
 * fields instead of discarding the entire block.
 *
 * @since 0.1.5
 * @category parsing
 */
export const extractFrontmatterBlock = (
  source: string
): {
  readonly rawFields: Readonly<Record<string, string>> | undefined
  readonly body: string
  readonly bodyLineOffset: number
} => {
  const cleaned = source.startsWith("\uFEFF") ? source.slice(1) : source
  const lines = cleaned.split(/\r?\n/)
  if (lines[0] === undefined || !/^---[ \t]*$/.test(lines[0])) {
    return { rawFields: undefined, body: cleaned, bodyLineOffset: 0 }
  }

  let closeIndex = -1
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i] ?? "")) {
      closeIndex = i
      break
    }
  }
  if (closeIndex === -1) {
    return { rawFields: undefined, body: cleaned, bodyLineOffset: 0 }
  }

  const rawFields: Record<string, string> = {}
  for (let i = 1; i < closeIndex; i++) {
    const line = lines[i] ?? ""
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue
    }
    const colon = line.indexOf(":")
    if (colon <= 0) {
      continue
    }
    const key = line.slice(0, colon).trim()
    if (key.length === 0 || key === "__proto__" || key === "constructor" || key === "prototype") {
      continue
    }
    rawFields[key] = unquoteYamlScalar(line.slice(colon + 1))
  }

  return {
    rawFields,
    body: lines.slice(closeIndex + 1).join("\n"),
    bodyLineOffset: closeIndex + 1
  }
}
