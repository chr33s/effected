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
import { Effect, Option, Schema } from "effect"
import { CONFIG_FILENAMES } from "../domain/config.ts"
import { resolveRedirect } from "../domain/redirects.ts"
import { HolocronSite, lookupPageByPathname } from "../domain/site.ts"
import { safeDecodePathname } from "../internal/helpers.ts"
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
  readonly watcher?:
    | {
        readonly on: (event: string, listener: (filePath: string) => void) => void
      }
    | undefined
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

const isPathWithinDir = (filePath: string, dirPath: string): boolean => {
  const resolvedFile = path.resolve(filePath)
  const resolvedDir = path.resolve(dirPath)
  return resolvedFile === resolvedDir || resolvedFile.startsWith(`${resolvedDir}${path.sep}`)
}

const isViteInternalPrefix = (urlPath: string): boolean =>
  urlPath.startsWith("/@") || urlPath.startsWith("/__") || urlPath.startsWith("/node_modules/")

const isStaticAssetExtension = (urlPath: string): boolean =>
  /\.(?:html?|js|mjs|cjs|ts|tsx|css|map|svg|png|jpe?g|webp|gif|ico|woff2?|ttf)$/i.test(urlPath)

const sanitizeHostHeader = (raw: string | ReadonlyArray<string> | undefined): string => {
  const candidate = typeof raw === "string" ? raw.trim() : ""
  if (
    /^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(candidate) ||
    /^\[[0-9a-fA-F:]+\](?::\d{1,5})?$/.test(candidate)
  ) {
    return candidate
  }
  return "localhost"
}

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
  let inFlightSite: Promise<HolocronSite> | undefined
  let siteGeneration = 0

  const invalidateSite = (): void => {
    siteGeneration += 1
    cachedSite = undefined
    inFlightSite = undefined
  }

  const isWatchedDocsFile = (filePath: string): boolean => {
    const resolvedFile = path.resolve(filePath)
    if (options?.configFile !== undefined) {
      const configPath = path.isAbsolute(options.configFile)
        ? path.resolve(options.configFile)
        : path.resolve(rootDir, options.configFile)
      if (resolvedFile === configPath) {
        return true
      }
    }
    const base = path.basename(resolvedFile)
    if (
      (CONFIG_FILENAMES as ReadonlyArray<string>).includes(base) &&
      isPathWithinDir(resolvedFile, rootDir)
    ) {
      return true
    }
    const pagesRoot =
      options?.pagesDir !== undefined ? path.resolve(rootDir, options.pagesDir) : rootDir
    return /\.(mdx?|markdown)$/i.test(base) && isPathWithinDir(resolvedFile, pagesRoot)
  }

  const getSite = async (): Promise<HolocronSite> => {
    if (cachedSite !== undefined) {
      return cachedSite
    }
    if (inFlightSite !== undefined) {
      return inFlightSite
    }
    const gen = siteGeneration
    const promise = Effect.runPromise(
      loadSiteFromDir(rootDir, {
        pagesDir: options?.pagesDir,
        configFile: options?.configFile,
        strict: options?.strict
      })
    ).then(
      (loaded) => {
        if (siteGeneration === gen) {
          cachedSite = loaded
          inFlightSite = undefined
        }
        return loaded
      },
      (error: unknown) => {
        if (siteGeneration === gen) {
          inFlightSite = undefined
        }
        throw error
      }
    )
    inFlightSite = promise
    return promise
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
      invalidateSite()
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
          `const decodePath = (p) => { try { return decodeURIComponent(p) } catch { return p } }`,
          `if (container) {`,
          `  const app = HtmlHydrate.hydrate(HolocronApp, { site, initialPathname: normalizePathname(decodePath(window.location.pathname)) }, container, state).pipe(`,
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
      invalidateSite()
      const mod = ctx.server.moduleGraph.getModuleById(RESOLVED_VIRTUAL_SITE_ID)
      if (mod !== undefined && mod !== null) {
        ctx.server.moduleGraph.invalidateModule(mod)
      }
      ctx.server.ws.send({ type: "full-reload" })
      return []
    },

    configureServer(server) {
      const onFileChange = (filePath: string): void => {
        if (!isWatchedDocsFile(filePath)) {
          return
        }
        invalidateSite()
        const mod = server.moduleGraph.getModuleById(RESOLVED_VIRTUAL_SITE_ID)
        if (mod !== undefined && mod !== null) {
          server.moduleGraph.invalidateModule(mod)
        }
        server.ws.send({ type: "full-reload" })
      }
      server.watcher?.on("add", onFileChange)
      server.watcher?.on("unlink", onFileChange)

      server.middlewares.use((req, res, next) => {
        const method = (req.method ?? "GET").toUpperCase()
        const rawUrl = req.url ?? "/"
        if (method !== "GET" && method !== "HEAD") {
          next()
          return
        }
        const pathname = safeDecodePathname(rawUrl.split("?")[0] ?? "/")
        if (isViteInternalPrefix(pathname)) {
          next()
          return
        }

        void (async () => {
          try {
            const site = await getSite()
            const hasExplicitMatch =
              Option.isSome(resolveRedirect(site.config.redirects, pathname)) ||
              Option.isSome(lookupPageByPathname(site, pathname))
            if (
              !hasExplicitMatch &&
              (pathname.startsWith("/src/") || isStaticAssetExtension(pathname))
            ) {
              next()
              return
            }
            if (!isHolocronPath(site, pathname)) {
              next()
              return
            }
            const host = sanitizeHostHeader(req.headers["host"])
            const safePath = rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`
            const headers = new Headers()
            for (const [key, val] of Object.entries(req.headers)) {
              if (typeof val === "string") {
                headers.set(key, val)
              } else if (Array.isArray(val)) {
                headers.set(key, val.join(", "))
              }
            }
            const request = new Request(`http://${host}${safePath}`, { method, headers })
            const response = await Effect.runPromise(
              handleHolocronRequest(site, request, {
                stylesheets: options?.stylesheets,
                clientEntry: resolveAssetUrl(baseUrl, `@id/__x00__${VIRTUAL_CLIENT_ID}`)
              })
            )

            res.statusCode = response.status
            response.headers.forEach((value, key) => {
              res.setHeader(key, value)
            })
            if (method === "HEAD") {
              res.end()
              return
            }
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
