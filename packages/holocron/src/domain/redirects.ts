/**
 * Config-driven URL redirects (Mintlify-compatible).
 *
 * Supported source patterns:
 * - Exact match:       `"/old"`             → `"/new"`
 * - Named parameters:  `"/users/:id"`       → `"/u/:id"`
 * - Trailing wildcard: `"/blog/*"`          → `"/posts/:splat"`
 * - Combined:          `"/docs/:section/*"` → `"/d/:section/:splat"`
 *
 * @since 0.1.0
 */
import { Array as Arr, Option, Order, Schema } from "effect"

/**
 * A single redirect rule from `docs.json`.
 *
 * @since 0.1.0
 * @category schemas
 */
export const RedirectRule = Schema.Struct({
  source: Schema.String,
  destination: Schema.String,
  permanent: Schema.optional(Schema.Boolean)
})

/**
 * @since 0.1.0
 * @category models
 */
export type RedirectRule = typeof RedirectRule.Type

/**
 * Result of matching a pathname against a list of redirect rules.
 *
 * @since 0.1.0
 * @category models
 */
export interface MatchedRedirect {
  readonly source: string
  readonly destination: string
  readonly status: 301 | 302
  readonly params: Readonly<Record<string, string>>
}

/**
 * Substitute `:name` and `:splat` placeholders in a destination template.
 * Param names must begin with an ASCII letter or underscore so numeric URL
 * ports (e.g. `https://example.com:8080/docs`) are preserved untouched.
 *
 * @since 0.1.0
 * @category utilities
 */
export const interpolateDestination = (
  template: string,
  params: Readonly<Record<string, string>>
): string =>
  template.replaceAll(/:([A-Za-z_]\w*)/g, (_, name: string) =>
    Object.hasOwn(params, name) ? (params[name] ?? "") : ""
  )

/**
 * Whether a resolved redirect destination is safe to emit in an HTTP
 * `Location` header (no CR/LF header injection, no `javascript:`/`vbscript:`/`data:`
 * scheme, and no protocol-relative open redirect unless the template itself
 * was explicitly absolute `http://` or `https://`).
 *
 * @since 0.1.5
 * @category predicates
 */
const hasAsciiControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) {
      return true
    }
  }
  return false
}

export const isSafeRedirectDestination = (destination: string, template?: string): boolean => {
  if (destination.length === 0 || hasAsciiControlChar(destination)) {
    return false
  }
  const trimmed = destination.trim()
  if (trimmed.length === 0) {
    return false
  }
  if (/^(?:javascript|vbscript|data):/i.test(trimmed)) {
    return false
  }
  if (trimmed.startsWith("//") || trimmed.startsWith("/\\") || trimmed.startsWith("\\")) {
    return false
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
  if (hasScheme) {
    const templateIsHttp = template === undefined || /^https?:\/\//i.test(template.trim())
    if (!templateIsHttp || !/^https?:\/\//i.test(trimmed)) {
      return false
    }
  }
  return true
}

/**
 * Deduplicate redirect rules — first declaration wins for the same source.
 *
 * @since 0.1.0
 * @category utilities
 */
export const deduplicateRedirects = (
  rules: ReadonlyArray<RedirectRule>
): ReadonlyArray<RedirectRule> => Arr.dedupeWith(rules, (a, b) => a.source === b.source)

/**
 * Match a single redirect `source` pattern against a concrete pathname,
 * returning extracted params (including `splat` for trailing `*`) on match.
 *
 * @since 0.1.0
 * @category matching
 */
export const matchRedirectSource = (
  source: string,
  pathname: string
): Option.Option<Readonly<Record<string, string>>> => {
  const cleanSource = source.replace(/[?#].*$/, "")
  const segments = cleanSource.split("/").filter((s) => s.length > 0)
  const target = pathname
    .replace(/[?#].*$/, "")
    .split("/")
    .filter((s) => s.length > 0)
  const params: Record<string, string> = {}

  let i = 0
  for (; i < segments.length; i++) {
    const seg = segments[i]
    if (seg === undefined) {
      break
    }
    if (seg === "*") {
      if (i !== segments.length - 1) {
        return Option.none()
      }
      params["splat"] = target.slice(i).join("/")
      return Option.some(params)
    }
    const targetSeg = target[i]
    if (targetSeg === undefined) {
      return Option.none()
    }
    if (seg.startsWith(":") && seg.length > 1) {
      Object.defineProperty(params, seg.slice(1), {
        value: targetSeg,
        enumerable: true,
        writable: true,
        configurable: true
      })
      continue
    }
    if (seg !== targetSeg) {
      return Option.none()
    }
  }

  return i === target.length ? Option.some(params) : Option.none()
}

/**
 * Whether a redirect `source` pattern matches a concrete pathname.
 *
 * @since 0.1.0
 * @category predicates
 */
export const redirectSourceMatches = (source: string, pathname: string): boolean =>
  Option.isSome(matchRedirectSource(source, pathname))

const specificity = (source: string): number => {
  const clean = source.replace(/[?#].*$/, "")
  const segments = clean.split("/").filter((s) => s.length > 0)
  let score = 0
  for (const seg of segments) {
    if (seg === "*") {
      score += 1
    } else if (seg.startsWith(":")) {
      score += 10
    } else {
      score += 100
    }
  }
  return score
}

const bySpecificityDesc: Order.Order<RedirectRule> = Order.flip(
  Order.mapInput(Order.Number, (rule: RedirectRule) => specificity(rule.source))
)

/**
 * Deduplicate and sort redirect rules by descending specificity (exact > `:param` > `*`).
 *
 * @since 0.1.5
 * @category utilities
 */
export const normalizeRedirects = (
  rules: ReadonlyArray<RedirectRule>
): ReadonlyArray<RedirectRule> => Arr.sort(deduplicateRedirects(rules), bySpecificityDesc)

/**
 * Resolve a pathname against redirect rules. Exact matches win over `:param`
 * matches, which win over `*` wildcards; ties preserve declaration order.
 *
 * @since 0.1.0
 * @category matching
 */
export const resolveRedirect = (
  rules: ReadonlyArray<RedirectRule>,
  pathname: string
): Option.Option<MatchedRedirect> => {
  const sorted = normalizeRedirects(rules)

  for (const rule of sorted) {
    const matched = matchRedirectSource(rule.source, pathname)
    if (Option.isSome(matched)) {
      const destination = interpolateDestination(rule.destination, matched.value)
      if (!isSafeRedirectDestination(destination, rule.destination)) {
        return Option.none()
      }
      return Option.some({
        source: rule.source,
        destination,
        status: rule.permanent === false ? 302 : 301,
        params: matched.value
      })
    }
  }
  return Option.none()
}
