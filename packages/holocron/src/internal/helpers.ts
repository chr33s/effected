/**
 * Internal shared helpers for `@chr33s/effected-holocron`.
 *
 * @since 0.1.0
 */
import { Markdown } from "effect/ui/html"
import type { Html } from "effect/ui/html"

/**
 * Normalize a URL pathname for matching (strip query/hash, remove trailing
 * slash except root `/`).
 *
 * @since 0.1.0
 * @category utilities
 */
export const normalizePathname = (pathname: string): string => {
  const withoutQuery = pathname.replace(/[?#].*$/, "")
  if (withoutQuery.length === 0 || withoutQuery === "/") {
    return "/"
  }
  const leading = withoutQuery.startsWith("/") ? withoutQuery : `/${withoutQuery}`
  return leading.length > 1 && leading.endsWith("/") ? leading.slice(0, -1) : leading
}

/**
 * Whether `pathname` falls inside `basePath` (e.g. `"/docs"` matches `"/docs"`
 * and `"/docs/guides/install"`, but not `"/"`, `"/privacy.html"`, or `"/docs-v2"`).
 * When `basePath` is empty (`""`), every pathname is within scope.
 *
 * @since 0.1.0
 * @category predicates
 */
export const isWithinBasePath = (pathname: string, basePath: string): boolean => {
  if (basePath.length === 0) {
    return true
  }
  const normalized = normalizePathname(pathname)
  return normalized === basePath || normalized.startsWith(`${basePath}/`)
}

/**
 * Whether a URL is external (`http:`, `https:`, `mailto:`, `tel:`).
 *
 * @internal
 */
export const isExternalHref = (href: string): boolean => /^(https?:|mailto:|tel:)/i.test(href)

/**
 * Parse a string/boolean attribute value into a boolean.
 * Treats `""` (bare attribute) and `"true"` as `true`, `"false"` as `false`.
 *
 * @internal
 */
export const parseBool = (
  value: string | boolean | undefined,
  options?: { readonly allowEmptyAsTrue?: boolean }
): boolean | undefined => {
  if (value === undefined) {
    return undefined
  }
  if (typeof value === "boolean") {
    return value
  }
  const lower = value.trim().toLowerCase()
  if (lower === "true" || (options?.allowEmptyAsTrue === true && lower === "")) {
    return true
  }
  if (lower === "false") {
    return false
  }
  return undefined
}

/**
 * Build an `<a>` element builder with consistent external `target`/`rel`
 * handling and SPA `onNavigate` click interception for internal links.
 *
 * @internal
 */
export const docLink = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly href: string
    readonly className?: string | undefined
    readonly key?: string | undefined
    readonly title?: string | undefined
    readonly active?: boolean | undefined
    readonly ariaCurrent?: "page" | "true" | undefined
    readonly basePath?: string | undefined
    readonly onNavigate?: ((href: string) => Msg) | undefined
  }
) => {
  const { onNavigate } = options
  const href = Markdown.isAllowedUrl(options.href) ? options.href : "#"
  const external = isExternalHref(href)
  const isHash = href.startsWith("#")
  const inScope =
    options.basePath === undefined || options.basePath.length === 0
      ? true
      : isWithinBasePath(href, options.basePath)
  const base = (options.key !== undefined ? h.a.key(options.key) : h.a)
    .attr("href", href)
    .attr("title", options.title)
    .attr("target", external ? "_blank" : undefined)
    .attr("rel", external ? "noopener noreferrer" : undefined)
    .attr("aria-current", options.active === true ? (options.ariaCurrent ?? "page") : undefined)
    .attr("data-active", options.active === true ? "" : undefined)

  const styled = options.className !== undefined ? base.class(options.className) : base

  if (!external && !isHash && inScope && onNavigate !== undefined) {
    return styled.on("click", () => onNavigate(href), { preventDefault: true })
  }
  return styled
}
