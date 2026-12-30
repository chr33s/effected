/**
 * Local full-text search index for Holocron documentation sites.
 *
 * Indexes every visible page and its headings/body text with weighted scoring
 * (title > headings > description > body), prefix matching, and snippet
 * extraction — zero external dependencies, runs identically on server and browser.
 *
 * @since 0.1.0
 */
import { Array as Arr, Order, Schema } from "effect"

/**
 * A single searchable document entry (serializable for client hydration).
 *
 * @since 0.1.0
 * @category schemas
 */
export const SearchEntry = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  href: Schema.String,
  title: Schema.String,
  section: Schema.optional(Schema.String),
  description: Schema.String,
  headings: Schema.Array(
    Schema.Struct({
      text: Schema.String,
      slug: Schema.String
    })
  ),
  body: Schema.String
})

/**
 * @since 0.1.0
 * @category models
 */
export type SearchEntry = typeof SearchEntry.Type

/**
 * A ranked search result returned by `searchDocs`.
 *
 * @since 0.1.0
 * @category schemas
 */
export const SearchResult = Schema.Struct({
  id: Schema.String,
  href: Schema.String,
  title: Schema.String,
  section: Schema.optional(Schema.String),
  heading: Schema.optional(Schema.String),
  snippet: Schema.String,
  score: Schema.Finite
})

/**
 * @since 0.1.0
 * @category models
 */
export type SearchResult = typeof SearchResult.Type

const tokenize = (input: string): ReadonlyArray<string> =>
  input
    .toLowerCase()
    .split(/[^\p{L}\p{N}_-]+/u)
    .filter((token) => token.length > 0)

const buildSnippet = (body: string, description: string, terms: ReadonlyArray<string>): string => {
  const source = body.length > 0 ? body : description
  if (source.length === 0) {
    return ""
  }
  const clean = source.replaceAll(/\s+/g, " ").trim()
  if (clean.length === 0) {
    return ""
  }
  const lower = clean.toLowerCase()
  let matchIndex = -1
  for (const term of terms) {
    const idx = lower.indexOf(term)
    if (idx !== -1 && (matchIndex === -1 || idx < matchIndex)) {
      matchIndex = idx
    }
  }
  if (matchIndex === -1) {
    return clean.length > 140 ? `${clean.slice(0, 140).trimEnd()}…` : clean
  }
  const start = Math.max(0, matchIndex - 48)
  const end = Math.min(clean.length, matchIndex + 110)
  const prefix = start > 0 ? "…" : ""
  const suffix = end < clean.length ? "…" : ""
  return `${prefix}${clean.slice(start, end).trim()}${suffix}`
}

const scoreField = (field: string, terms: ReadonlyArray<string>, weight: number): number => {
  if (field.length === 0) {
    return 0
  }
  const lower = field.toLowerCase()
  const words = tokenize(lower)
  let score = 0
  for (const term of terms) {
    if (lower === term) {
      score += weight * 4
    } else if (words.includes(term)) {
      score += weight * 2.5
    } else if (words.some((w) => w.startsWith(term))) {
      score += weight * 1.5
    } else if (lower.includes(term)) {
      score += weight
    }
  }
  return score
}

/**
 * Search indexed documentation entries by query string.
 *
 * @since 0.1.0
 * @category search
 */
export const searchDocs = (
  entries: ReadonlyArray<SearchEntry>,
  query: string,
  options?: { readonly limit?: number }
): ReadonlyArray<SearchResult> => {
  const limit = Math.max(0, options?.limit ?? 12)
  const terms = tokenize(query)
  if (terms.length === 0) {
    return entries.slice(0, limit).map((entry) => ({
      id: entry.id,
      href: entry.href,
      title: entry.title,
      ...(entry.section !== undefined ? { section: entry.section } : null),
      snippet: entry.description || entry.body.slice(0, 120),
      score: 1
    }))
  }

  const results: Array<SearchResult> = []

  for (const entry of entries) {
    const titleScore = scoreField(entry.title, terms, 10)
    const descScore = scoreField(entry.description, terms, 4)
    const bodyScore = scoreField(entry.body, terms, 1)

    let bestHeadingScore = 0
    let bestHeading: { readonly text: string; readonly slug: string } | undefined
    for (const h of entry.headings) {
      const hs = scoreField(h.text, terms, 6)
      if (hs > bestHeadingScore) {
        bestHeadingScore = hs
        bestHeading = h
      }
    }

    const total = titleScore + descScore + bodyScore + bestHeadingScore
    if (total <= 0) {
      continue
    }

    const href =
      bestHeading !== undefined && bestHeadingScore >= titleScore
        ? `${entry.href}#${bestHeading.slug}`
        : entry.href

    results.push({
      id: entry.id,
      href,
      title: entry.title,
      ...(entry.section !== undefined ? { section: entry.section } : null),
      ...(bestHeading !== undefined && bestHeadingScore > 0 ? { heading: bestHeading.text } : null),
      snippet: buildSnippet(entry.body, entry.description, terms),
      score: total
    })
  }

  const byScoreDesc: Order.Order<SearchResult> = Order.flip(
    Order.mapInput(Order.Number, (r: SearchResult) => r.score)
  )
  return Arr.sort(results, byScoreDesc).slice(0, limit)
}
