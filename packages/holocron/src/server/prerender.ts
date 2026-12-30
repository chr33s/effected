/**
 * Production static prerenderer for Holocron documentation sites.
 *
 * Emits:
 * - SSR HTML for every page (`index.html`, `<slug>/index.html`, and `404.html`)
 * - Raw Markdown per page (`index.md`, `<slug>.md`)
 * - AI discovery files (`llms.txt`, `llms-full.txt`, `.well-known/agent-skills/index.json`)
 * - SEO files (`sitemap.xml`, `robots.txt`)
 *
 * Output can be deployed directly to any static host (Cloudflare Pages,
 * Vercel, Netlify, GitHub Pages, S3) or served alongside `handleHolocronRequest`.
 *
 * @since 0.1.0
 */
import fs from "node:fs"
import path from "node:path"
import { Effect, Schema } from "effect"
import {
  formatPageMarkdown,
  generateAgentSkillsIndex,
  generateLlmsFullTxt,
  generateLlmsTxt
} from "../domain/ai-exports.ts"
import { generateRobotsTxt, generateSitemapXml } from "../domain/seo.ts"
import { collectHiddenNavSlugs } from "../domain/site.ts"
import type { HolocronSite } from "../domain/site.ts"
import { renderHolocronHtml } from "./http.ts"
import type { RenderPageOptions } from "./http.ts"

/**
 * Error raised when prerendering fails to write static files to disk.
 *
 * @since 0.1.0
 * @category errors
 */
export class PrerenderError extends Schema.TaggedError<
  PrerenderError,
  { readonly brand: unique symbol }
>()("@chr33s/effected-holocron/PrerenderError", {
  message: Schema.String,
  path: Schema.String
}) {}

/**
 * Options for `prerenderSite`.
 *
 * @since 0.1.0
 * @category models
 */
export interface PrerenderOptions extends RenderPageOptions {
  /** Site origin used for absolute URLs in `sitemap.xml`, `robots.txt`, and `llms.txt`. Falls back to `config.seo.siteUrl`. */
  readonly origin?: string | undefined
}

/**
 * Summary of files written by `prerenderSite`.
 *
 * @since 0.1.0
 * @category models
 */
export interface PrerenderResult {
  readonly outDir: string
  readonly files: ReadonlyArray<string>
}

const writeOutFile = (
  outDir: string,
  relPath: string,
  content: string,
  written: Array<string>
): Effect.Effect<void, PrerenderError> =>
  Effect.try({
    try: () => {
      const cleanRel = relPath.replace(/^\/+/, "")
      const resolvedOut = path.resolve(outDir)
      const full = path.resolve(resolvedOut, cleanRel)
      if (full !== resolvedOut && !full.startsWith(`${resolvedOut}${path.sep}`)) {
        throw new Error(`Output path "${relPath}" escapes target directory "${outDir}"`)
      }
      fs.mkdirSync(path.dirname(full), { recursive: true })
      fs.writeFileSync(full, content, "utf8")
      written.push(cleanRel)
    },
    catch: (error) =>
      new PrerenderError({
        message: `Failed to write "${relPath}": ${error instanceof Error ? error.message : String(error)}`,
        path: relPath
      })
  })

/**
 * Prerender an entire `HolocronSite` (HTML, raw `.md`, AI exports, SEO
 * `sitemap.xml` & `robots.txt`, and `404.html`) into `outDir`.
 *
 * @since 0.1.0
 * @category build
 */
export const prerenderSite = (
  site: HolocronSite,
  outDir: string,
  options?: PrerenderOptions
): Effect.Effect<PrerenderResult, PrerenderError> =>
  Effect.gen(function* () {
    const written: Array<string> = []
    const origin = options?.origin ?? site.config.seo.siteUrl ?? ""
    const base = site.config.basePath
    const basePrefix = base.length > 0 ? `${base.slice(1)}/` : ""
    const staticRenderOptions: RenderPageOptions = { ...options, static: true }

    // 1. Render every compiled page's HTML and raw `.md` (deduplicated by href)
    const rawBySlug: Record<string, string> = {}
    const allPages = Object.values(site.pagesBySlug).map((p) => p.meta)
    const renderedHrefs = new Set<string>()
    for (const [slug, page] of Object.entries(site.pagesBySlug)) {
      rawBySlug[slug] = page.raw
      if (site.slugByHref[page.meta.href] !== slug || renderedHrefs.has(page.meta.href)) {
        continue
      }
      renderedHrefs.add(page.meta.href)
      const { html } = yield* renderHolocronHtml(site, page.meta.href, staticRenderOptions)
      const relHref = page.meta.href.replace(/^\/+/, "")
      const htmlRel = relHref.length === 0 ? "index.html" : `${relHref}/index.html`
      yield* writeOutFile(outDir, htmlRel, html, written)

      const mdRel =
        page.meta.href === "/" || page.meta.href === base
          ? `${basePrefix}index.md`
          : `${relHref}.md`
      yield* writeOutFile(outDir, mdRel, formatPageMarkdown(page.meta, page.raw), written)
    }

    // 2. Render 404.html scoped to basePath (using `/__404__` sentinel which `notFoundView` hides cleanly)
    const { html: notFoundHtml } = yield* renderHolocronHtml(site, "/__404__", staticRenderOptions)
    yield* writeOutFile(outDir, `${basePrefix}404.html`, notFoundHtml, written)

    // 3. AI discovery files (scoped to basePath)
    yield* writeOutFile(
      outDir,
      `${basePrefix}llms.txt`,
      generateLlmsTxt(site.config, site.navigation, origin),
      written
    )
    yield* writeOutFile(
      outDir,
      `${basePrefix}llms-full.txt`,
      generateLlmsFullTxt(site.config, site.navigation, rawBySlug),
      written
    )
    yield* writeOutFile(
      outDir,
      `${basePrefix}.well-known/agent-skills/index.json`,
      `${JSON.stringify(generateAgentSkillsIndex(site.config, origin), null, 2)}\n`,
      written
    )

    // 4. SEO files (scoped to basePath so root site files are never overwritten)
    const hiddenSlugs = collectHiddenNavSlugs(site)
    yield* writeOutFile(
      outDir,
      `${basePrefix}sitemap.xml`,
      generateSitemapXml(site.config, site.navigation, origin, allPages, hiddenSlugs),
      written
    )
    yield* writeOutFile(
      outDir,
      `${basePrefix}robots.txt`,
      generateRobotsTxt(site.config, origin),
      written
    )

    return { outDir, files: written }
  })
