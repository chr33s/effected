import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { Match, Option, Predicate, Schema } from "effect"
import { parseDocument } from "yaml"
import { findProject } from "./analysis.ts"
import { TARGET } from "./emit-contract.ts"
import { ENGINE_VERSION, offlineFrom, PROJECT_FILES } from "./reylo.ts"
import {
  captureSnapshotStamps,
  describeCause,
  isSnapshotFresh,
  PGLITE_VERSION,
  schemaFilesSync,
  watchDirectoriesSync
} from "./schema-files.ts"
import type { SnapshotStamps } from "./schema-files.ts"
import type { DevEnvironment, Environment, Plugin, ResolvedConfig } from "vite"
import { classifySqlRequest, redactSecrets, sqlLocation } from "./sql-request.ts"
import type { SqlRequest } from "./sql-request.ts"
import { TOOLING_VERSION } from "./tooling.ts"
import { AnalysisOwner, SqlReadError } from "./vite-owner.ts"
import type { Compilation } from "./vite-owner.ts"

function accepted(option: string): string {
  return `${option} must be a nonempty list of distinct configured environment names, excluding environments with consumer: "client". The default is ["ssr"].`
}

const Names = Schema.NonEmptyArray(Schema.NonEmptyString)

/** Carried through `this.resolve` so another plugin's `.sql` filter does not claim the import. */
const MARK = "effected-reylo-query"

/** Query modules load as JS under this prefix, so no other plugin's `.sql` handling claims them. */
const QUERY_ID = "\0effected-reylo-query:"

export type ReyloEffectViteOptions = {
  /**
   * Server environments allowed to compile SQL, on Node or on Workers
   * (such as a `@cloudflare/vite-plugin` environment). Replaces the default `["ssr"]`.
   */
  readonly serverEnvironments?: ReadonlyArray<string>
  /** @deprecated Use `serverEnvironments`. */
  readonly nodeEnvironments?: ReadonlyArray<string>
}

type NameCheck =
  | { readonly ok: true; readonly names: ReadonlyArray<string> }
  | { readonly ok: false; readonly message: string }

export type VitestPluginHook = {
  configureVitest?(context: {
    defineCacheKeyGenerator?(
      generate: (mod: { readonly id: string }) => string | false | undefined
    ): void
    experimental_defineCacheKeyGenerator?(
      generate: (mod: { readonly id: string }) => string | false | undefined
    ): void
  }): void
}

const SchemaSetting = Schema.Union([Schema.NonEmptyString, Schema.NonEmptyArray(Schema.String)])
const EnvList = Schema.Array(Schema.String)
const DEFAULT_ENV_FILES = [".env.local", ".env"] as const
const VITEST_KEY_CACHE_MAX = 64

type CachedVitestKey = SnapshotStamps & {
  readonly key: string
  readonly envHash: string
  readonly envVars: ReadonlyArray<string>
}

/** Compiles `.sql` imports for selected server environments. */
export default function reyloEffect(options?: ReyloEffectViteOptions): Plugin & VitestPluginHook {
  const owners = new WeakMap<Environment, AnalysisOwner>()
  const failedQueries = new WeakMap<Environment, Set<string>>()
  const vitestKeys = new Map<string, CachedVitestKey>()
  let names: ReadonlyArray<string> = ["ssr"]

  const vitestSqlCacheKey = ({ id }: { readonly id: string }): string | false | undefined => {
    const sqlPath = vitestSqlPath(id)

    if (sqlPath === undefined) {
      return undefined
    }

    return vitestSchemaCacheKey(sqlPath, vitestKeys)
  }

  const ownerFor = (environment: Environment, watch: boolean): AnalysisOwner => {
    let owner = owners.get(environment)

    if (owner === undefined) {
      owner = new AnalysisOwner(watch)
      owners.set(environment, owner)
    }

    if (environment.mode === "dev") {
      owner.invalidate = (paths) => reload(environment, paths)
    }

    return owner
  }

  const settle = (environment: Environment, watchMode: boolean, final: boolean): Promise<void> => {
    const owner = owners.get(environment)

    if (owner === undefined) {
      return Promise.resolve()
    }

    if (final || environment.mode !== "build" || !watchMode) {
      owners.delete(environment)

      return owner.close()
    }

    return owner.releaseIteration()
  }

  return {
    name: "@chr33s/effected-reylo",
    enforce: "pre",
    perEnvironmentStartEndDuringDev: true,
    perEnvironmentWatchChangeDuringDev: true,
    configResolved(config) {
      const checked = checkNames(options, config)

      if (!checked.ok) {
        this.error(checked.message)
      }

      names = checked.names
    },
    resolveId: {
      // @cloudflare/vite-plugin resolves `.sql` as a Text module. Claiming every bare `.sql`
      // import keeps it on `load`, which compiles it or rejects an unselected environment.
      // Unfiltered: imports in generated code resolve from the .sql file, not the Vite root.
      order: "pre",
      async handler(source, importer, resolveOptions) {
        const from = (importer === undefined ? undefined : queryPath(importer)) ?? importer

        if (!source.endsWith(".sql")) {
          if (from === importer || source.startsWith("\0")) {
            return null
          }

          return this.resolve(source, from, { ...resolveOptions, skipSelf: true })
        }

        const resolved = await this.resolve(`${source}?${MARK}`, from, {
          ...resolveOptions,
          skipSelf: true
        })

        if (resolved === null || (resolved.external ?? false) !== false) {
          return null
        }

        const id = unmarked(resolved.id)
        const request = classifySqlRequest(id)

        // Another plugin's virtual or non-filesystem id stays with the plugin that loads it.
        if (request.kind !== "query") {
          return { ...resolved, id }
        }

        // The classified path, so a transport query or hash on the id cannot reach `queryPath`.
        return { ...resolved, id: QUERY_ID + request.path + ".js" }
      }
    },
    async watchChange(id) {
      vitestKeys.clear()
      const owner = owners.get(this.environment)
      const path = watchedPath(id)

      if (owner === undefined || path === undefined) {
        return
      }

      owner.note(path)
    },
    hotUpdate({ modules }) {
      vitestKeys.clear()
      const owner = owners.get(this.environment)

      if (owner === undefined) {
        return
      }

      return modules.filter((mod) => {
        const request = mod.id === null ? undefined : queryRequest(mod.id)
        const path = request?.kind === "query" ? request.path : mod.file

        if (path !== null && path !== undefined) {
          owner.note(path)
        }

        if (request?.kind === "query") {
          return failedQueries.get(this.environment)?.has(request.path) === true
        }

        return true
      })
    },
    async load(id) {
      const request = queryRequest(id)

      if (request.kind === "skip" || request.kind === "asset" || request.kind === "virtual") {
        return null
      }

      if (request.kind === "unsupported") {
        this.error(
          `Unsupported SQL import mode "?${request.mode}". Import the .sql file as a query, or use ?raw or ?url for an asset.`
        )
      }

      const rejected = rejection(this.environment, names, request.path)

      if (rejected !== undefined) {
        this.error(rejected)
      }

      const mode: string = this.environment.mode
      const watch = mode === "dev" || this.meta.watchMode
      const owner = ownerFor(this.environment, watch && mode !== "scan")

      let compiled: Compilation

      try {
        compiled = await owner.compile(request.path)
        failedQueries.get(this.environment)?.delete(request.path)
      } catch (error) {
        let failed = failedQueries.get(this.environment)

        if (failed === undefined) {
          failed = new Set()
          failedQueries.set(this.environment, failed)
        }
        failed.add(request.path)
        this.addWatchFile(request.path)

        // The owner rejects with the typed failure itself; a read failure already names the file.
        const message = Match.value(error).pipe(
          Match.when(Match.instanceOf(SqlReadError), (failure) => failure.message),
          Match.orElse((failure) => `Failed to analyze ${request.path}: ${describeCause(failure)}`)
        )

        this.error(redactSecrets(message))
      }

      const emitted = compiled.emitted

      this.addWatchFile(request.path)

      for (const file of emitted.watch) {
        if (isAnalysisOutput(file) || isLiveDatabase(file, compiled.sqlite)) {
          continue
        }

        this.addWatchFile(file)
      }

      for (const dir of emitted.watchDirs ?? []) {
        this.addWatchFile(dir)
      }

      if (emitted.ok) {
        return { code: emitted.code }
      }

      const first = emitted.diagnostics[0]

      const loc =
        first === undefined
          ? { file: request.path, line: 1, column: 0 }
          : { file: request.path, ...sqlLocation(compiled.sql, first.start) }

      this.error({ message: redactSecrets(diagnosticText(request.path, compiled)), loc })
    },
    async buildEnd() {
      await settle(this.environment, this.meta.watchMode, false)
    },
    async closeBundle() {
      await settle(this.environment, this.meta.watchMode, false)
    },
    async closeWatcher() {
      vitestKeys.clear()
      await settle(this.environment, true, true)
    },
    // Vitest 5's fsModuleCache keys transformed modules by the .sql file alone, missing schema
    // and config changes. Schema-file projects return a composite key covering schema, config,
    // env, and engine versions; live-DB, offline, and unconfigured paths return false.
    configureVitest(context: {
      defineCacheKeyGenerator?(
        generate: (mod: { readonly id: string }) => string | false | undefined
      ): void
      experimental_defineCacheKeyGenerator?(
        generate: (mod: { readonly id: string }) => string | false | undefined
      ): void
    }) {
      if (context.defineCacheKeyGenerator) {
        context.defineCacheKeyGenerator(vitestSqlCacheKey)
      } else {
        context.experimental_defineCacheKeyGenerator?.(vitestSqlCacheKey)
      }
    }
  }
}

function vitestSqlPath(id: string): string | undefined {
  const virtualPath = queryPath(id)

  if (virtualPath !== undefined) {
    return virtualPath
  }

  const hash = id.indexOf("#")
  const withoutHash = hash < 0 ? id : id.slice(0, hash)
  const query = withoutHash.indexOf("?")
  const pathname = query < 0 ? withoutHash : withoutHash.slice(0, query)

  if (!pathname.endsWith(".sql")) {
    return undefined
  }

  const request = classifySqlRequest(id)

  return request.kind === "query" ? request.path : undefined
}

function envVarsInConfig(text: string): ReadonlyArray<string> {
  const names = new Set<string>([
    "REYLO_CONFIG",
    "REYLO_DIRECT_URL",
    "DATABASE_URL",
    "REYLO_OFFLINE"
  ])

  for (const match of text.matchAll(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/gu
  )) {
    const name = match[1] ?? match[2]

    if (name !== undefined) {
      names.add(name)
    }
  }

  return [...names].sort()
}

function hashEnvVars(names: ReadonlyArray<string>): string {
  const hash = createHash("sha256")

  for (const name of names) {
    const value = process.env[name]
    hash.update(name).update("\0")

    if (value === undefined) {
      hash.update("u\0")
    } else {
      hash
        .update(`s${Buffer.byteLength(value)}:`)
        .update(value)
        .update("\0")
    }
  }

  return hash.digest("hex")
}

function vitestSchemaCacheKey(
  sqlPath: string,
  cache: Map<string, CachedVitestKey>
): string | false {
  try {
    const found = findProject(dirname(sqlPath))

    if (found.file === undefined) {
      return false
    }

    const cacheKey = `${found.dir}\0${found.file}`

    if (
      !process.env.REYLO_CONFIG &&
      PROJECT_FILES.every((name) => existsSync(join(found.dir, name)))
    ) {
      cache.delete(cacheKey)
      return false
    }

    const cached = cache.get(cacheKey)

    if (
      cached !== undefined &&
      hashEnvVars(cached.envVars) === cached.envHash &&
      isSnapshotFresh(cached)
    ) {
      cache.delete(cacheKey)
      cache.set(cacheKey, cached)
      return cached.key
    }

    // Capture before reading any file so concurrent writes fall inside the racy-clean window.
    const checkedAtNs = BigInt(Date.now()) * 1_000_000n
    const text = readFileSync(found.file, "utf8")
    const document = parseDocument(text)

    if (document.errors.length > 0 || !document.has("schema")) {
      cache.delete(cacheKey)
      return false
    }

    const settings: unknown = document.toJS()
    const read = (name: string) => (Predicate.isObject(settings) ? settings[name] : undefined)
    const configuredSchema = Schema.decodeUnknownOption(SchemaSetting)(read("schema"))

    if (Option.isNone(configuredSchema)) {
      cache.delete(cacheKey)
      return false
    }

    const patterns = Predicate.isString(configuredSchema.value)
      ? [configuredSchema.value]
      : configuredSchema.value

    if (
      patterns.some((pattern) => pattern.trim() === "") ||
      offlineFrom(process.env) === true ||
      read("offline") === true
    ) {
      cache.delete(cacheKey)
      return false
    }

    const dialect = read("dialect")
    const directUrl = read("direct_url")

    const configuredUrl =
      process.env.REYLO_DIRECT_URL?.trim() ||
      (Predicate.isString(directUrl) ? directUrl : process.env.DATABASE_URL)

    if (dialect === "mysql" || (configuredUrl?.startsWith("mysql://") ?? false)) {
      cache.delete(cacheKey)
      return false
    }

    const schemaResult = schemaFilesSync(found.dir, patterns)

    if (schemaResult.error !== undefined || schemaResult.files.length === 0) {
      cache.delete(cacheKey)
      return false
    }

    const configuredEnv = Schema.decodeUnknownOption(EnvList)(read("env"))
    const envFiles = (Option.isSome(configuredEnv) ? configuredEnv.value : DEFAULT_ENV_FILES).map(
      (name) => resolve(found.dir, name)
    )

    const watchDirs = watchDirectoriesSync(found.dir, patterns)
    const envVars = envVarsInConfig(text)
    const envHash = hashEnvVars(envVars)

    const hash = createHash("sha256").update(
      JSON.stringify([
        "vitest-reylo/1",
        TARGET,
        TOOLING_VERSION,
        ENGINE_VERSION,
        process.versions.sqlite,
        PGLITE_VERSION,
        found.dir.replaceAll("\\", "/"),
        found.file.replaceAll("\\", "/"),
        text,
        envHash
      ])
    )

    for (const envFile of envFiles) {
      hash.update(relative(found.dir, envFile).replaceAll("\\", "/")).update("\0")

      if (existsSync(envFile)) {
        const bytes = readFileSync(envFile)
        hash.update(`f${bytes.byteLength}:`).update(bytes).update("\0")
      } else {
        hash.update("m\0")
      }
    }

    for (const file of schemaResult.files) {
      const bytes = readFileSync(file)
      hash
        .update(relative(found.dir, file).replaceAll("\\", "/"))
        .update(`\0${bytes.byteLength}:`)
        .update(bytes)
        .update("\0")
    }

    const key = `reylo:${hash.digest("hex")}`
    const stamps = captureSnapshotStamps(
      [found.file, ...envFiles, ...schemaResult.files],
      watchDirs,
      checkedAtNs
    )

    if (cache.has(cacheKey)) {
      cache.delete(cacheKey)
    } else if (cache.size >= VITEST_KEY_CACHE_MAX) {
      const oldest = cache.keys().next().value

      if (oldest !== undefined) {
        cache.delete(oldest)
      }
    }

    cache.set(cacheKey, { key, envHash, envVars, ...stamps })

    return key
  } catch {
    return false
  }
}

function checkNames(
  options: ReyloEffectViteOptions | undefined,
  config: ResolvedConfig
): NameCheck {
  if (options?.serverEnvironments !== undefined && options.nodeEnvironments !== undefined) {
    return {
      ok: false,
      message:
        "Set serverEnvironments or nodeEnvironments, not both. nodeEnvironments is deprecated."
    }
  }

  const option = options?.nodeEnvironments === undefined ? "serverEnvironments" : "nodeEnvironments"
  const supplied = options?.serverEnvironments ?? options?.nodeEnvironments ?? ["ssr"]
  const decoded = Schema.decodeUnknownOption(Names)(supplied)

  if (Option.isNone(decoded)) {
    return { ok: false, message: `Invalid ${option}. ${accepted(option)}` }
  }

  const names = decoded.value
  const seen = new Set<string>()

  for (const name of names) {
    if (seen.has(name)) {
      return { ok: false, message: `Invalid ${option}. ${accepted(option)}` }
    }

    seen.add(name)
  }

  const missing: Array<string> = []
  const clients: Array<string> = []

  for (const name of names) {
    const environment = config.environments[name]

    if (environment === undefined) {
      missing.push(name)
    } else if (environment.consumer === "client") {
      clients.push(name)
    }
  }

  if (missing.length === 0 && clients.length === 0) {
    return { ok: true, names }
  }

  const details: Array<string> = []

  if (missing.length > 0) {
    details.push(`unknown environment ${missing.join(", ")}`)
  }

  if (clients.length > 0) {
    details.push(`${clients.join(", ")} has consumer: "client"`)
  }

  return {
    ok: false,
    message: `Invalid ${option} (${details.join("; ")}). ${accepted(option)}`
  }
}

function rejection(
  environment: Environment,
  names: ReadonlyArray<string>,
  path: string
): string | undefined {
  if (environment.config.consumer !== "server") {
    return `Cannot import ${path} in the ${environment.name} environment. Move this SQL query into server code. Selected server environments: ${names.join(", ")}.`
  }

  if (!names.includes(environment.name)) {
    return `Cannot import ${path} in environment "${environment.name}". Add "${environment.name}" to serverEnvironments to compile SQL for it. Selected environments: ${names.join(", ")}.`
  }

  return undefined
}

function unmarked(id: string): string {
  return id.replace(new RegExp(`\\?${MARK}(?=#|$)|${MARK}&|&${MARK}(?=[&#]|$)`, "u"), "")
}

function reload(environment: DevEnvironment, paths: ReadonlyArray<string>): void {
  let invalidated = false

  for (const path of paths) {
    const direct =
      environment.moduleGraph.getModuleById(QUERY_ID + path + ".js") ??
      environment.moduleGraph.getModuleById(path)

    if (direct !== undefined) {
      environment.moduleGraph.invalidateModule(direct)

      invalidated = true
    }

    const mods = environment.moduleGraph.getModulesByFile(path)

    if (mods === undefined) {
      continue
    }

    for (const mod of mods) {
      environment.moduleGraph.invalidateModule(mod)

      invalidated = true
    }
  }

  if (!invalidated) {
    return
  }

  // A triggeredBy path limits the runner to that file's entrypoints, even when
  // other queries changed. Omitting it reexecutes every loaded entrypoint.
  environment.hot.send({ type: "full-reload" })
}

function diagnosticText(path: string, compiled: Compilation): string {
  const lines: Array<string> = []

  for (const diagnostic of compiled.emitted.diagnostics) {
    const loc = sqlLocation(compiled.sql, diagnostic.start)

    lines.push(`${path}:${loc.line}:${loc.column + 1}: [${diagnostic.code}] ${diagnostic.message}`)
  }

  if (lines.length === 0) {
    lines.push(`${path}: SQL analysis failed`)
  }

  return lines.join("\n")
}

function watchedPath(id: string): string | undefined {
  const request = queryRequest(id)

  if (request.kind === "query") {
    return request.path
  }

  if (request.kind !== "skip") {
    return undefined
  }

  const hash = id.indexOf("#")
  const withoutHash = hash < 0 ? id : id.slice(0, hash)
  const query = withoutHash.indexOf("?")
  const pathname = (query < 0 ? withoutHash : withoutHash.slice(0, query)).replaceAll("\\", "/")

  if (pathname.startsWith("/") || /^[A-Za-z]:\//u.test(pathname)) {
    return pathname
  }

  return undefined
}

/** The .sql path behind a query module id, ignoring any query or hash a tool appended. */
function queryPath(id: string): string | undefined {
  if (!id.startsWith(QUERY_ID)) {
    return undefined
  }

  const inner = id.slice(QUERY_ID.length)
  const suffix = inner.search(/[?#]/u)
  const path = suffix < 0 ? inner : inner.slice(0, suffix)

  return path.endsWith(".sql.js") ? path.slice(0, -3) : undefined
}

function queryRequest(id: string): SqlRequest {
  if (!id.startsWith(QUERY_ID)) {
    return classifySqlRequest(id)
  }

  const path = queryPath(id)

  return path === undefined ? { kind: "virtual" } : classifySqlRequest(path)
}

function isLiveDatabase(file: string, sqlite: string | undefined): boolean {
  if (sqlite === undefined) {
    return false
  }

  return file === sqlite || file === `${sqlite}-wal` || file === `${sqlite}-shm`
}

function isAnalysisOutput(path: string): boolean {
  const normalized = path.replaceAll("\\", "/")

  return normalized.includes("/.reylo/")
}
