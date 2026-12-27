/**
 * Vite plugin for `@chr33s/effected-holocron`.
 *
 * - Compiles `docs.json` / `docs.jsonc` and `.md` / `.mdx` pages into a
 *   `virtual:holocron/site` module and a `virtual:holocron/client` hydration
 *   entry using `effect/ui/html` `HtmlHydrate`.
 * - Watches config and Markdown files in dev mode for instant reload.
 * - Attaches dev-server middleware powered by `handleHolocronRequest` for
 *   SSR HTML, redirects, `/llms.txt`, `/llms-full.txt`, and `.md` endpoints.
 *
 * Uses structural Vite interfaces so Vite is not required at runtime.
 *
 * @since 0.1.0
 */
import path from "node:path"
import { Effect, Schema } from "effect"
import { CONFIG_FILENAMES } from "../domain/config.ts"
import { HolocronSite } from "../domain/site.ts"
import { loadSiteFromDir } from "../server/fs.ts"
import { handleHolocronRequest, isHolocronPath } from "../server/http.ts"
import { prerenderSite } from "../server/prerender.ts"

/**
 * Virtual module ID exporting the compiled `HolocronSite`.
 *
 * @since 0.1.0
 * @category constants
 */
export const VIRTUAL_SITE_ID = "virtual:holocron/site"
const RESOLVED_VIRTUAL_SITE_ID = `\0${VIRTUAL_SITE_ID}`

/**
 * Virtual module ID for the browser hydration entrypoint.
 *
 * @since 0.1.0
 * @category constants
 */
export const VIRTUAL_CLIENT_ID = "virtual:holocron/client"
const RESOLVED_VIRTUAL_CLIENT_ID = `\0${VIRTUAL_CLIENT_ID}`

/**
 * Virtual module ID for a ready-to-deploy Web Fetch server handler
 * (`export default { fetch(request) }`, compatible with Cloudflare Workers,
 * Node.js, Bun, and Deno).
 *
 * @since 0.1.0
 * @category constants
 */
export const VIRTUAL_SERVER_ID = "virtual:holocron/server"
const RESOLVED_VIRTUAL_SERVER_ID = `\0${VIRTUAL_SERVER_ID}`

/**
 * Options for the `holocron()` Vite plugin.
 *
 * @since 0.1.0
 * @category models
 */
export interface HolocronVitePluginOptions {
  /** Root directory containing `docs.json` / `docs.jsonc`. Defaults to Vite's `root`. */
  readonly root?: string | undefined
  /** Optional subdirectory containing Markdown pages. Defaults to `root`. */
  readonly pagesDir?: string | undefined
  /** Optional explicit config filename. */
  readonly configFile?: string | undefined
  /** Optional stylesheet URLs injected in SSR HTML. */
  readonly stylesheets?: ReadonlyArray<string> | undefined
  /**
   * Optional client hydration script URL injected in prerendered HTML and
   * `virtual:holocron/server`. When omitted during `vite build` with
   * `prerender` enabled, the plugin automatically discovers the built
   * `virtual:holocron/client` chunk (and its emitted CSS) from the bundle.
   */
  readonly clientEntry?: string | undefined
  /** Strict Markdown parsing (fails on unknown islands or raw HTML). */
  readonly strict?: boolean | undefined
  /**
   * Prerender static HTML, `.md`, `llms.txt`, `sitemap.xml`, and `robots.txt`
   * during `vite build` (`closeBundle`). Pass `true` to write to Vite's
   * `build.outDir`, or a custom directory path string.
   */
  readonly prerender?: boolean | string | undefined
}

/**
 * Opaque Vite module graph node handle.
 *
 * @since 0.1.0
 * @category models
 */
export interface ViteModuleNodeLike {
  readonly id?: string | null | undefined
}

/**
 * Minimal structural Vite dev server type so Vite stays an optional peer.
 *
 * @since 0.1.0
 * @category models
 */
export interface ViteDevServerLike {
  readonly middlewares: {
    readonly use: (
      fn: (
        req: {
          readonly url?: string | undefined
          readonly method?: string | undefined
          readonly headers: Readonly<Record<string, string | ReadonlyArray<string> | undefined>>
        },
        res: {
          statusCode: number
          readonly setHeader: (name: string, value: string) => void
          readonly end: (body?: string) => void
        },
        next: (err?: unknown) => void
      ) => void
    ) => void
  }
  readonly moduleGraph: {
    readonly getModuleById: (id: string) => ViteModuleNodeLike | null | undefined
    readonly invalidateModule: (mod: ViteModuleNodeLike) => void
  }
  readonly ws: {
    readonly send: (payload: { readonly type: string }) => void
  }
  readonly transformIndexHtml?: (url: string, html: string) => Promise<string>
}

/**
 * Minimal structural Rollup/Vite output chunk shape for `writeBundle`.
 *
 * @since 0.1.3
 * @category models
 */
export interface ViteOutputChunkLike {
  readonly type: "chunk"
  readonly fileName: string
  readonly isEntry?: boolean | undefined
  readonly facadeModuleId?: string | null | undefined
  readonly moduleIds?: ReadonlyArray<string> | undefined
  readonly modules?: Readonly<Record<string, { readonly renderedLength?: number }>> | undefined
  readonly viteMetadata?:
    | {
        readonly importedCss?: ReadonlySet<string> | undefined
      }
    | undefined
}

/**
 * Minimal structural Rollup/Vite output asset shape for `writeBundle`.
 *
 * @since 0.1.3
 * @category models
 */
export interface ViteOutputAssetLike {
  readonly type: "asset"
  readonly fileName: string
}

/**
 * Minimal structural Rollup/Vite output bundle map for `writeBundle`.
 *
 * @since 0.1.3
 * @category models
 */
export type ViteOutputBundleLike = Readonly<
  Record<string, ViteOutputChunkLike | ViteOutputAssetLike>
>

/**
 * Minimal Rollup/Vite plugin context for `buildStart`.
 *
 * @since 0.1.3
 * @category models
 */
export interface VitePluginContextLike {
  readonly emitFile?: (emittedFile: {
    readonly type: "chunk"
    readonly id: string
    readonly name?: string
  }) => string
}

/**
 * Structural Vite plugin shape returned by `holocron()`.
 *
 * @since 0.1.0
 * @category models
 */
export interface HolocronVitePlugin {
  readonly name: string
  readonly configResolved: (config: {
    readonly root: string
    readonly base?: string | undefined
    readonly build?:
      | {
          readonly outDir?: string | undefined
          readonly ssr?: boolean | string | undefined
          readonly rollupOptions?:
            | {
                readonly input?: unknown
              }
            | undefined
        }
      | undefined
  }) => void
  readonly buildStart: (this: VitePluginContextLike | void) => void
  readonly resolveId: (id: string) => string | undefined
  readonly load: (id: string) => Promise<string | undefined>
  readonly writeBundle: (outputOptions: unknown, bundle: ViteOutputBundleLike) => void
  readonly closeBundle: () => Promise<void>
  readonly handleHotUpdate: (ctx: {
    readonly file: string
    readonly server: ViteDevServerLike
  }) => Array<never> | undefined
  readonly configureServer: (server: ViteDevServerLike) => void
}

const encodeSite = Schema.encodeSync(HolocronSite)

const isWatchedDocsFile = (filePath: string): boolean => {
  const base = path.basename(filePath)
  if ((CONFIG_FILENAMES as ReadonlyArray<string>).includes(base)) {
    return true
  }
  return /\.(mdx?|markdown)$/i.test(base)
}

const isViteInternalPath = (urlPath: string): boolean =>
  urlPath.startsWith("/@") ||
  urlPath.startsWith("/__") ||
  urlPath.startsWith("/node_modules/") ||
  urlPath.startsWith("/src/") ||
  /\.(?:html?|js|mjs|cjs|ts|tsx|css|map|svg|png|jpe?g|webp|gif|ico|woff2?|ttf)$/i.test(urlPath)

const resolveAssetUrl = (base: string, fileName: string): string => {
  const cleanFile = fileName.replace(/^\/+/, "")
  if (base === "" || base === "./") {
    return `/${cleanFile}`
  }
  const normalizedBase = base.endsWith("/") ? base : `${base}/`
  return `${normalizedBase}${cleanFile}`
}

const rollupInputIncludesClient = (input: unknown): boolean => {
  if (typeof input === "string") {
    return input === VIRTUAL_CLIENT_ID
  }
  if (Array.isArray(input)) {
    return input.includes(VIRTUAL_CLIENT_ID)
  }
  if (typeof input === "object" && input !== null) {
    return Object.values(input).includes(VIRTUAL_CLIENT_ID)
  }
  return false
}

/**
 * Create the Holocron Vite plugin.
 *
 * @since 0.1.0
 * @category vite
 */
export const holocron = (options?: HolocronVitePluginOptions): HolocronVitePlugin => {
  let rootDir = options?.root ?? process.cwd()
  let baseUrl = "/"
  let outDir = "dist"
  let isSsrBuild = false
  let hasClientInput = false
  let builtClientEntry: string | undefined
  let builtStylesheets: ReadonlyArray<string> = []
  let cachedSite: HolocronSite | undefined

  const getSite = async (): Promise<HolocronSite> => {
    if (cachedSite !== undefined) {
      return cachedSite
    }
    const loaded = await Effect.runPromise(
      loadSiteFromDir(rootDir, {
        pagesDir: options?.pagesDir,
        configFile: options?.configFile,
        strict: options?.strict
      })
    )
    cachedSite = loaded
    return loaded
  }

  return {
    name: "@chr33s/effected-holocron",

    configResolved(config) {
      rootDir = options?.root ?? config.root
      baseUrl = config.base ?? "/"
      outDir = config.build?.outDir ?? "dist"
      isSsrBuild = Boolean(config.build?.ssr)
      hasClientInput = rollupInputIncludesClient(config.build?.rollupOptions?.input)
      builtClientEntry = undefined
      builtStylesheets = []
      cachedSite = undefined
    },

    buildStart() {
      builtClientEntry = undefined
      builtStylesheets = []
      if (
        options?.prerender !== undefined &&
        options.prerender !== false &&
        options.clientEntry === undefined &&
        !isSsrBuild &&
        !hasClientInput &&
        this !== undefined &&
        typeof this.emitFile === "function"
      ) {
        this.emitFile({
          type: "chunk",
          id: VIRTUAL_CLIENT_ID,
          name: "holocron-client"
        })
      }
    },

    resolveId(id) {
      if (id === VIRTUAL_SITE_ID) {
        return RESOLVED_VIRTUAL_SITE_ID
      }
      if (id === VIRTUAL_CLIENT_ID) {
        return RESOLVED_VIRTUAL_CLIENT_ID
      }
      if (id === VIRTUAL_SERVER_ID) {
        return RESOLVED_VIRTUAL_SERVER_ID
      }
      return undefined
    },

    async load(id) {
      if (id === RESOLVED_VIRTUAL_SITE_ID) {
        const site = await getSite()
        const encoded = encodeSite(site)
        return [
          `import { Schema } from "effect"`,
          `import { HolocronSite } from "@chr33s/effected-holocron"`,
          `export const encodedSite = ${JSON.stringify(encoded)}`,
          `export const site = Schema.decodeUnknownSync(HolocronSite)(encodedSite)`,
          `export default site`
        ].join("\n")
      }

      if (id === RESOLVED_VIRTUAL_CLIENT_ID) {
        return [
          `import "@chr33s/effected-holocron/styles.css"`,
          `import { Effect, Layer } from "effect"`,
          `import { BrowserRouter, HtmlHydrate } from "effect/ui/html"`,
          `import { HolocronApp, HolocronRoute, normalizePathname } from "@chr33s/effected-holocron"`,
          `import { site } from "${VIRTUAL_SITE_ID}"`,
          `const container = document.getElementById("app")`,
          `const stateEl = document.getElementById("state")`,
          `const state = stateEl && stateEl.textContent ? JSON.parse(stateEl.textContent) : {}`,
          `if (container) {`,
          `  const app = HtmlHydrate.hydrate(HolocronApp, { site, initialPathname: normalizePathname(window.location.pathname) }, container, state).pipe(`,
          `    Layer.provide(BrowserRouter.layer({ routes: HolocronRoute }))`,
          `  )`,
          `  void Effect.runPromise(Layer.launch(app))`,
          `}`
        ].join("\n")
      }

      if (id === RESOLVED_VIRTUAL_SERVER_ID) {
        const renderOptions = JSON.stringify({
          stylesheets: options?.stylesheets ?? [],
          ...(options?.clientEntry !== undefined ? { clientEntry: options.clientEntry } : null)
        })
        return [
          `import { Effect } from "effect"`,
          `import { handleHolocronRequest } from "@chr33s/effected-holocron"`,
          `import { site } from "${VIRTUAL_SITE_ID}"`,
          `export const fetch = (request) => Effect.runPromise(handleHolocronRequest(site, request, ${renderOptions}))`,
          `export { site }`,
          `export default { fetch }`
        ].join("\n")
      }

      return undefined
    },

    writeBundle(_outputOptions, bundle) {
      const chunks = Object.values(bundle).filter(
        (item): item is ViteOutputChunkLike => item.type === "chunk"
      )
      const clientChunk =
        chunks.find((c) => c.facadeModuleId === RESOLVED_VIRTUAL_CLIENT_ID) ??
        chunks.find(
          (c) =>
            c.isEntry === true &&
            ((c.moduleIds !== undefined && c.moduleIds.includes(RESOLVED_VIRTUAL_CLIENT_ID)) ||
              (c.modules !== undefined && RESOLVED_VIRTUAL_CLIENT_ID in c.modules))
        )
      if (clientChunk !== undefined) {
        builtClientEntry = resolveAssetUrl(baseUrl, clientChunk.fileName)
        const cssFiles = clientChunk.viteMetadata?.importedCss
        builtStylesheets =
          cssFiles !== undefined ? Array.from(cssFiles, (css) => resolveAssetUrl(baseUrl, css)) : []
      }
    },

    async closeBundle() {
      if (options?.prerender === undefined || options.prerender === false || isSsrBuild) {
        return
      }
      const targetDir =
        typeof options.prerender === "string"
          ? path.resolve(rootDir, options.prerender)
          : path.resolve(rootDir, outDir)
      const site = await getSite()
      const stylesheets = Array.from(new Set([...(options.stylesheets ?? []), ...builtStylesheets]))
      const clientEntry = options.clientEntry ?? builtClientEntry
      await Effect.runPromise(
        prerenderSite(site, targetDir, {
          ...(stylesheets.length > 0 ? { stylesheets } : null),
          ...(clientEntry !== undefined ? { clientEntry } : null)
        })
      )
    },

    handleHotUpdate(ctx) {
      if (!isWatchedDocsFile(ctx.file)) {
        return undefined
      }
      cachedSite = undefined
      const mod = ctx.server.moduleGraph.getModuleById(RESOLVED_VIRTUAL_SITE_ID)
      if (mod !== undefined && mod !== null) {
        ctx.server.moduleGraph.invalidateModule(mod)
      }
      ctx.server.ws.send({ type: "full-reload" })
      return []
    },

    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const method = req.method ?? "GET"
        const rawUrl = req.url ?? "/"
        if (method !== "GET" && method !== "HEAD") {
          next()
          return
        }
        const pathname = rawUrl.split("?")[0] ?? "/"
        if (isViteInternalPath(pathname)) {
          next()
          return
        }

        void (async () => {
          try {
            const site = await getSite()
            if (!isHolocronPath(site, pathname)) {
              next()
              return
            }
            const host = typeof req.headers["host"] === "string" ? req.headers["host"] : "localhost"
            const headers = new Headers()
            for (const [key, val] of Object.entries(req.headers)) {
              if (typeof val === "string") {
                headers.set(key, val)
              } else if (Array.isArray(val)) {
                headers.set(key, val.join(", "))
              }
            }
            const request = new Request(`http://${host}${rawUrl}`, { method, headers })
            const response = await Effect.runPromise(
              handleHolocronRequest(site, request, {
                stylesheets: options?.stylesheets,
                clientEntry: `/@id/__x00__${VIRTUAL_CLIENT_ID}`
              })
            )

            res.statusCode = response.status
            response.headers.forEach((value, key) => {
              res.setHeader(key, value)
            })
            let body = await response.text()
            const contentType = response.headers.get("content-type") ?? ""
            if (contentType.includes("text/html") && server.transformIndexHtml !== undefined) {
              body = await server.transformIndexHtml(rawUrl, body)
            }
            res.end(body)
          } catch (error) {
            next(error)
          }
        })()
      })
    }
  }
}
