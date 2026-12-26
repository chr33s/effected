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
 *
 * @since 0.1.0
 * @category utilities
 */
export const interpolateDestination = (
  template: string,
  params: Readonly<Record<string, string>>
): string => template.replaceAll(/:(\w+)/g, (_, name: string) => params[name] ?? "")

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
    if (seg.startsWith(":")) {
      params[seg.slice(1)] = targetSeg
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
  const sorted = Arr.sort(deduplicateRedirects(rules), bySpecificityDesc)

  for (const rule of sorted) {
    const matched = matchRedirectSource(rule.source, pathname)
    if (Option.isSome(matched)) {
      return Option.some({
        source: rule.source,
        destination: interpolateDestination(rule.destination, matched.value),
        status: rule.permanent === false ? 302 : 301,
        params: matched.value
      })
    }
  }
  return Option.none()
}
