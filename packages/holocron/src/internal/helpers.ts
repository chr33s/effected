/**
 * Internal shared helpers for `@chr33s/effected-holocron`.
 *
 * @since 0.1.0
 */
import { Markdown } from "effect/ui/html"
import type { Html } from "effect/ui/html"

/**
 * Safely percent-decode a URL pathname without throwing on malformed sequences.
 *
 * @internal
 */
export const safeDecodePathname = (pathname: string): string => {
  try {
    return decodeURIComponent(pathname)
  } catch {
    return pathname
  }
}

/**
 * Normalize a URL pathname for matching (strip query/hash, collapse repeated
 * slashes, remove trailing slashes except root `/`).
 *
 * @since 0.1.0
 * @category utilities
 */
export const normalizePathname = (pathname: string): string => {
  const withoutQuery = pathname.replace(/[?#].*$/, "")
  if (withoutQuery.length === 0) {
    return "/"
  }
  const collapsed = withoutQuery.replaceAll(/\/+/g, "/")
  const leading = collapsed.startsWith("/") ? collapsed : `/${collapsed}`
  const trimmed = leading.replace(/\/+$/, "")
  return trimmed.length === 0 ? "/" : trimmed
}

/**
 * Resolve a relative Markdown href (`./install`, `../api`, `guide#sec`)
 * against the current page pathname. Absolute paths, hash-only links, and
 * external URLs are returned as-is.
 *
 * @internal
 */
export const resolveRelativeHref = (href: string, currentPathname?: string): string => {
  const trimmed = href.trim()
  if (
    currentPathname === undefined ||
    trimmed.length === 0 ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("\\") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
  ) {
    return href
  }
  try {
    const base = normalizePathname(currentPathname)
    const dir = base === "/" ? "/" : `${base.slice(0, base.lastIndexOf("/") + 1)}`
    const resolved = new URL(href, `https://holocron.local${dir}`)
    return `${resolved.pathname}${resolved.search}${resolved.hash}`
  } catch {
    return href
  }
}

/**
 * Whether a CSS color value from config is safe to emit inside an inline
 * `style` declaration (blocks `;`, `{`, `}`, `url(`, comments, and backslashes).
 *
 * @internal
 */
export const isSafeCssColor = (value: string): boolean => {
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 128) {
    return false
  }
  if (/[;{}<>\\]|\/\*|\*\/|url\s*\(|expression\s*\(|@import/i.test(trimmed)) {
    return false
  }
  return /^[#a-zA-Z0-9(),.%\s/+_-]+$/.test(trimmed)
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
export const isExternalHref = (href: string): boolean =>
  /^(?:https?:|mailto:|tel:|\/\/)/i.test(href.trim())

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
    readonly currentPathname?: string | undefined
    readonly forceFullReload?: boolean | undefined
    readonly onNavigate?: ((href: string) => Msg) | undefined
  }
) => {
  const { onNavigate } = options
  const rawHref = resolveRelativeHref(options.href, options.currentPathname)
  const href = Markdown.isAllowedUrl(rawHref) ? rawHref : "#"
  const external = isExternalHref(href)
  const isHash = href.startsWith("#")
  const inScope =
    options.forceFullReload === true
      ? false
      : options.basePath === undefined || options.basePath.length === 0
        ? true
        : isWithinBasePath(href, options.basePath)
  const rel = external ? "noopener noreferrer" : !isHash && !inScope ? "external" : undefined
  const base = (options.key !== undefined ? h.a.key(options.key) : h.a)
    .attr("href", href)
    .attr("title", options.title)
    .attr("target", external ? "_blank" : undefined)
    .attr("rel", rel)
    .attr("aria-current", options.active === true ? (options.ariaCurrent ?? "page") : undefined)
    .attr("data-active", options.active === true ? "" : undefined)

  const styled = options.className !== undefined ? base.class(options.className) : base

  if (!external && !isHash && inScope && onNavigate !== undefined) {
    return styled.on(
      "click",
      (e) =>
        e.button === 0 && !e.meta && !e.ctrl && !e.shift && !e.alt ? onNavigate(href) : undefined,
      { preventDefault: true }
    )
  }
  return styled
}
