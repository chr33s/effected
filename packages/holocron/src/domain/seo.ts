/**
 * SEO generators for Holocron documentation sites:
 * - `/sitemap.xml` (XML sitemap of all indexable visible pages)
 * - `/robots.txt` (crawler rules + Sitemap pointer)
 *
 * @since 0.1.0
 */
import type { HolocronConfig } from "./config.ts"
import { collectVisiblePages } from "./navigation.ts"
import type { NavPage, Navigation } from "./navigation.ts"

const escapeXml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")

const resolveOrigin = (config: HolocronConfig, fallbackOrigin = ""): string => {
  const configured = config.seo.siteUrl
  const raw = configured !== undefined && configured.length > 0 ? configured : fallbackOrigin
  return raw.replace(/\/+$/, "")
}

/**
 * Whether a page should be included in `/sitemap.xml`.
 *
 * @since 0.1.0
 * @category predicates
 */
export const isIndexablePage = (page: NavPage): boolean => {
  if (page.frontmatter.hidden === true) {
    return false
  }
  const robots = page.frontmatter.robots?.toLowerCase()
  if (robots !== undefined && robots.includes("noindex")) {
    return false
  }
  return true
}

/**
 * Generate `/sitemap.xml` for all indexable pages.
 *
 * When `config.seo.indexing === "all"` and `allPages` is supplied, standalone
 * indexable pages outside the navigation tree are included as well.
 *
 * @since 0.1.0
 * @category seo
 */
export const generateSitemapXml = (
  config: HolocronConfig,
  navigation: Navigation,
  origin = "",
  allPages?: ReadonlyArray<NavPage>,
  hiddenSlugs?: ReadonlySet<string>
): string => {
  const baseOrigin = resolveOrigin(config, origin)
  const navPages = collectVisiblePages(navigation).filter(isIndexablePage)
  const seen = new Set(navPages.map((p) => p.href))
  const pages: Array<NavPage> = [...navPages]

  if (config.seo.indexing === "all" && allPages !== undefined) {
    for (const page of allPages) {
      if (
        !seen.has(page.href) &&
        !(hiddenSlugs?.has(page.slug) ?? false) &&
        isIndexablePage(page)
      ) {
        seen.add(page.href)
        pages.push(page)
      }
    }
  }

  const urls = pages
    .map((page) => {
      const loc =
        page.frontmatter.canonical !== undefined && page.frontmatter.canonical.length > 0
          ? page.frontmatter.canonical
          : `${baseOrigin}${page.href}`
      return `  <url>\n    <loc>${escapeXml(loc)}</loc>\n  </url>`
    })
    .join("\n")

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`
}

/**
 * Generate `/robots.txt` pointing crawlers to `/sitemap.xml` when an absolute
 * origin is known.
 *
 * @since 0.1.0
 * @category seo
 */
export const generateRobotsTxt = (config: HolocronConfig, origin = ""): string => {
  const baseOrigin = resolveOrigin(config, origin)
  const lines = ["User-agent: *", "Allow: /"]
  if (/^https?:\/\//i.test(baseOrigin)) {
    lines.push("", `Sitemap: ${baseOrigin}${config.basePath}/sitemap.xml`)
  }
  return `${lines.join("\n")}\n`
}
