/**
 * Effect SSR HTTP handler and HTML document renderer for Holocron sites.
 *
 * Uses Web-standard `Request` / `Response`, `effect/ui` `Router.static`, and
 * `effect/ui/html` `HtmlServer.renderToHtml` + `HtmlServer.document`, so the
 * same handler runs in Node.js, Cloudflare Workers, and Vite dev server.
 *
 * @since 0.1.0
 */
import { Router } from "effect/ui"
import { HtmlServer } from "effect/ui/html"
import { Effect, Option } from "effect"
import { HolocronApp, HolocronRoute } from "../components/HolocronApp.ts"
import {
  formatPageMarkdown,
  generateAgentSkillsIndex,
  generateLlmsFullTxt,
  generateLlmsTxt,
  isAgentMarkdownRequest
} from "../domain/ai-exports.ts"
import { isWithinBasePath, normalizePathname } from "../domain/navigation.ts"
import { resolveRedirect } from "../domain/redirects.ts"
import { generateRobotsTxt, generateSitemapXml } from "../domain/seo.ts"
import { lookupPageByPathname } from "../domain/site.ts"
import type { HolocronSite } from "../domain/site.ts"

/**
 * Options for rendering a full Holocron HTML page.
 *
 * @since 0.1.0
 * @category models
 */
export interface RenderPageOptions {
  /** Optional stylesheet URL(s) to link in `<head>`. */
  readonly stylesheets?: ReadonlyArray<string> | undefined
  /** Optional client hydration module `<script type="module" src="...">`. */
  readonly clientEntry?: string | undefined
  /** Optional extra raw HTML to inject at the end of `<head>`. */
  readonly extraHead?: string | undefined
  /** Optional CSP nonce forwarded to `HtmlServer.document`. */
  readonly nonce?: string | undefined
  /** ID of the root mount container. Defaults to `"app"`. */
  readonly mountId?: string | undefined
}

const escapeAttr = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")

const THEME_INIT_SCRIPT = `(function(){try{var t=localStorage.getItem("holocron-theme");if(t==="dark"||((!t||t==="system")&&window.matchMedia("(prefers-color-scheme:dark)").matches)){document.documentElement.classList.add("dark")}}catch(e){}})();`

/**
 * Render a Holocron page to a complete HTML5 document string with SSR markup,
 * head tags, anti-FOUC theme script, and serialized `effect/ui` hydration state
 * via `HtmlServer.document`.
 *
 * @since 0.1.0
 * @category rendering
 */
export const renderHolocronHtml = (
  site: HolocronSite,
  pathname: string,
  options?: RenderPageOptions
): Effect.Effect<{ readonly html: string; readonly status: 200 | 404 }> =>
  Effect.gen(function* () {
    const normalized = normalizePathname(pathname)
    const found = Option.isSome(lookupPageByPathname(site, normalized))
    const rendered = yield* HtmlServer.renderToHtml(
      HolocronApp,
      { site, initialPathname: normalized },
      options?.nonce !== undefined ? { nonce: options.nonce } : undefined
    ).pipe(Effect.provide(Router.static({ routes: HolocronRoute, url: normalized })))

    const mountId = options?.mountId ?? "app"
    const styleLinks = (options?.stylesheets ?? [])
      .map((href) => `<link rel="stylesheet" href="${escapeAttr(href)}">`)
      .join("")
    const clientScript =
      options?.clientEntry !== undefined
        ? `<script type="module" src="${escapeAttr(options.clientEntry)}"></script>`
        : ""
    const extraHead = options?.extraHead ?? ""
    const scriptNonce =
      options?.nonce !== undefined && options.nonce.length > 0
        ? ` nonce="${escapeAttr(options.nonce)}"`
        : ""

    const template = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    ${styleLinks}${extraHead}
    <script${scriptNonce}>${THEME_INIT_SCRIPT}</script>
  </head>
  <body>
    <div id="${escapeAttr(mountId)}"><!--app-html--></div>
    ${clientScript}
  </body>
</html>`

    const html = HtmlServer.document(
      template,
      rendered,
      options?.nonce !== undefined ? { nonce: options.nonce } : undefined
    )

    return { html, status: found ? 200 : 404 } as const
  })

/**
 * Whether `pathname` belongs to `site` (falls within `site.config.basePath`
 * or matches a configured redirect rule). Useful when mounting Holocron
 * under a subpath like `"/docs"` alongside root HTML pages (`index.html`,
 * `privacy.html`, `terms.html`).
 *
 * @since 0.1.0
 * @category predicates
 */
export const isHolocronPath = (site: HolocronSite, pathname: string): boolean => {
  const normalized = normalizePathname(pathname)
  if (isWithinBasePath(normalized, site.config.basePath)) {
    return true
  }
  return Option.isSome(resolveRedirect(site.config.redirects, normalized))
}

/**
 * Handle an incoming Web `Request` for a `HolocronSite`:
 * - Config redirects (`301`/`302`)
 * - `/llms.txt`, `/llms-full.txt`, `/.well-known/agent-skills/index.json`
 * - Per-page `.md` endpoints & `Accept: text/markdown` negotiation
 * - SSR HTML pages (200 or 404)
 *
 * @since 0.1.0
 * @category http
 */
export const handleHolocronRequest = (
  site: HolocronSite,
  request: Request,
  options?: RenderPageOptions
): Effect.Effect<Response> =>
  Effect.gen(function* () {
    const url = new URL(request.url)
    const pathname = normalizePathname(url.pathname)
    const origin = url.origin === "null" ? "" : url.origin
    const base = site.config.basePath

    // 1. Config redirects
    const matchedRedirect = resolveRedirect(site.config.redirects, pathname)
    if (Option.isSome(matchedRedirect)) {
      return new Response(null, {
        status: matchedRedirect.value.status,
        headers: { Location: matchedRedirect.value.destination }
      })
    }

    // 2. AI export endpoints (respecting basePath)
    if (pathname === `${base}/llms.txt`) {
      return new Response(generateLlmsTxt(site.config, site.navigation, origin), {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8" }
      })
    }

    if (pathname === `${base}/llms-full.txt`) {
      const rawBySlug: Record<string, string> = {}
      for (const [slug, page] of Object.entries(site.pagesBySlug)) {
        rawBySlug[slug] = page.raw
      }
      return new Response(generateLlmsFullTxt(site.config, site.navigation, rawBySlug), {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8" }
      })
    }

    if (pathname === `${base}/.well-known/agent-skills/index.json`) {
      return new Response(JSON.stringify(generateAgentSkillsIndex(site.config, origin), null, 2), {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8" }
      })
    }

    // 2b. SEO routes (/sitemap.xml and /robots.txt, scoped to basePath)
    if (pathname === `${base}/sitemap.xml`) {
      const allPages = Object.values(site.pagesBySlug).map((p) => p.meta)
      return new Response(generateSitemapXml(site.config, site.navigation, origin, allPages), {
        status: 200,
        headers: { "Content-Type": "application/xml; charset=utf-8" }
      })
    }

    if (pathname === `${base}/robots.txt`) {
      return new Response(generateRobotsTxt(site.config, origin), {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8" }
      })
    }

    // 3. Per-page raw `.md` routes (e.g. `/index.md`, `/docs/index.md`, `/guides/install.md`)
    if (pathname.endsWith(".md")) {
      const indexMdPath = `${base}/index.md`
      const targetPath =
        pathname === indexMdPath
          ? base.length > 0
            ? base
            : "/"
          : normalizePathname(pathname.slice(0, -3))
      const pageOpt = lookupPageByPathname(site, targetPath)
      if (Option.isSome(pageOpt)) {
        const md = formatPageMarkdown(pageOpt.value.meta, pageOpt.value.raw)
        return new Response(md, {
          status: 200,
          headers: { "Content-Type": "text/markdown; charset=utf-8" }
        })
      }
      return new Response("Not Found", {
        status: 404,
        headers: { "Content-Type": "text/plain; charset=utf-8" }
      })
    }

    // 4. Content negotiation for AI agents (`Accept: text/markdown`)
    if (isAgentMarkdownRequest(request.headers.get("accept"))) {
      const pageOpt = lookupPageByPathname(site, pathname)
      if (Option.isSome(pageOpt)) {
        const md = formatPageMarkdown(pageOpt.value.meta, pageOpt.value.raw)
        return new Response(md, {
          status: 200,
          headers: {
            "Content-Type": "text/markdown; charset=utf-8",
            Vary: "Accept"
          }
        })
      }
    }

    // 5. SSR HTML response
    const { html, status } = yield* renderHolocronHtml(site, pathname, options)
    return new Response(html, {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        Vary: "Accept"
      }
    })
  })
