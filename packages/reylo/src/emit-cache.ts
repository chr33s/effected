import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { Option, Predicate, Schema } from "effect"
import { parseDocument } from "yaml"
import { findProject } from "./analysis.ts"
import { TARGET } from "./emit-contract.ts"
import { ENGINE_VERSION, offlineFrom, PROJECT_FILES } from "./reylo.ts"
import {
  captureSnapshotStamps,
  isSnapshotFresh,
  PGLITE_VERSION,
  schemaFilesSync,
  watchDirectoriesSync
} from "./schema-files.ts"
import type { SnapshotStamps } from "./schema-files.ts"
import { TOOLING_VERSION } from "./tooling.ts"

const SchemaSetting = Schema.Union([Schema.NonEmptyString, Schema.NonEmptyArray(Schema.String)])
const EnvList = Schema.Array(Schema.String)
const DEFAULT_ENV_FILES = [".env.local", ".env"] as const
const SCHEMA_CONTEXT_CACHE_MAX = 64
const EMITTED_MEMORY_MAX = 4096

const StoredEmitted = Schema.fromJsonString(
  Schema.Struct({
    key: Schema.String,
    code: Schema.String,
    entry: Schema.optional(Schema.String)
  })
)

export type SchemaContext = {
  readonly root: string
  readonly file: string
  readonly contextHash: string
  readonly offline: boolean
  readonly watch: ReadonlyArray<string>
  readonly watchDirs: ReadonlyArray<string>
}

export type CachedEmittedHit = {
  readonly code: string
  readonly entry: string | undefined
  readonly watch: ReadonlyArray<string>
  readonly watchDirs: ReadonlyArray<string>
}

type CachedSchemaContext = SnapshotStamps & {
  readonly context: Omit<SchemaContext, "offline">
  readonly configOffline: boolean
  readonly envHash: string
  readonly envVars: ReadonlyArray<string>
}

type MemoryEmitted = {
  readonly code: string
  readonly entry: string | undefined
}

const schemaContexts = new Map<string, CachedSchemaContext>()
const emittedMemory = new Map<string, MemoryEmitted>()

/** Drop memoized schema contexts after watcher or hot-update events. */
export function clearSchemaContextCache(): void {
  schemaContexts.clear()
}

function envVarsInConfig(text: string): ReadonlyArray<string> {
  const names = new Set<string>(["REYLO_CONFIG", "REYLO_DIRECT_URL", "DATABASE_URL"])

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

function lruSet<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  if (map.has(key)) {
    map.delete(key)
  } else if (map.size >= max) {
    const oldest = map.keys().next().value

    if (oldest !== undefined) {
      map.delete(oldest)
    }
  }

  map.set(key, value)
}

function lruGet<V>(map: Map<string, V>, key: string): V | undefined {
  const value = map.get(key)

  if (value === undefined) {
    return undefined
  }

  map.delete(key)
  map.set(key, value)
  return value
}

/**
 * Pure-Node synchronous resolution of a `schema:` project's content-addressed context.
 * Returns `undefined` for live-DB, MySQL, duplicate, invalid, or unconfigured projects.
 */
export function resolveSchemaContext(sqlPath: string): SchemaContext | undefined {
  try {
    const found = findProject(dirname(sqlPath))

    if (found.file === undefined) {
      return undefined
    }

    const cacheKey = `${found.dir}\0${found.file}`

    if (
      !process.env.REYLO_CONFIG &&
      PROJECT_FILES.every((name) => existsSync(join(found.dir, name)))
    ) {
      schemaContexts.delete(cacheKey)
      return undefined
    }

    const cached = lruGet(schemaContexts, cacheKey)

    if (
      cached !== undefined &&
      hashEnvVars(cached.envVars) === cached.envHash &&
      isSnapshotFresh(cached)
    ) {
      return {
        ...cached.context,
        offline: offlineFrom(process.env) ?? cached.configOffline
      }
    }

    // Capture before reading any file so concurrent writes fall inside the racy-clean window.
    const checkedAtNs = BigInt(Date.now()) * 1_000_000n
    const text = readFileSync(found.file, "utf8")
    const document = parseDocument(text)

    if (document.errors.length > 0 || !document.has("schema")) {
      schemaContexts.delete(cacheKey)
      return undefined
    }

    const settings: unknown = document.toJS()
    const read = (name: string) => (Predicate.isObject(settings) ? settings[name] : undefined)
    const configuredSchema = Schema.decodeUnknownOption(SchemaSetting)(read("schema"))

    if (Option.isNone(configuredSchema)) {
      schemaContexts.delete(cacheKey)
      return undefined
    }

    const patterns = Predicate.isString(configuredSchema.value)
      ? [configuredSchema.value]
      : configuredSchema.value

    if (patterns.some((pattern) => pattern.trim() === "")) {
      schemaContexts.delete(cacheKey)
      return undefined
    }

    const dialect = read("dialect")
    const directUrl = read("direct_url")

    const configuredUrl =
      process.env.REYLO_DIRECT_URL?.trim() ||
      (Predicate.isString(directUrl) ? directUrl : process.env.DATABASE_URL)

    if (dialect === "mysql" || (configuredUrl?.startsWith("mysql://") ?? false)) {
      schemaContexts.delete(cacheKey)
      return undefined
    }

    const schemaResult = schemaFilesSync(found.dir, patterns)

    if (schemaResult.error !== undefined || schemaResult.files.length === 0) {
      schemaContexts.delete(cacheKey)
      return undefined
    }

    const configuredEnv = Schema.decodeUnknownOption(EnvList)(read("env"))
    const envFiles = (Option.isSome(configuredEnv) ? configuredEnv.value : DEFAULT_ENV_FILES).map(
      (name) => resolve(found.dir, name)
    )

    const watchDirs = watchDirectoriesSync(found.dir, patterns)
    const envVars = envVarsInConfig(text)
    const envHash = hashEnvVars(envVars)
    const configOffline = read("offline") === true

    const hash = createHash("sha256").update(
      JSON.stringify([
        "schema-context/1",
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

    const contextHash = hash.digest("hex")
    const watch = [
      ...new Set([
        found.file,
        ...PROJECT_FILES.map((name) => join(found.dir, name)),
        ...envFiles,
        ...schemaResult.files
      ])
    ]

    const context: Omit<SchemaContext, "offline"> = {
      root: found.dir,
      file: found.file,
      contextHash,
      watch,
      watchDirs
    }

    const stamps = captureSnapshotStamps(
      [found.file, ...envFiles, ...schemaResult.files],
      watchDirs,
      checkedAtNs
    )

    lruSet(
      schemaContexts,
      cacheKey,
      { context, configOffline, envHash, envVars, ...stamps },
      SCHEMA_CONTEXT_CACHE_MAX
    )

    return {
      ...context,
      offline: offlineFrom(process.env) ?? configOffline
    }
  } catch {
    return undefined
  }
}

function emittedDiskKey(contextHash: string, path: string, sql: string): string {
  return createHash("sha256")
    .update(JSON.stringify(["emitted-disk/1", contextHash, path.replaceAll("\\", "/"), sql]))
    .digest("hex")
}

function emittedFilePath(root: string, key: string): string {
  return join(root, ".reylo", "emitted", `${key}.json`)
}

/**
 * Reads a persisted emitted SQL module from memory or `<root>/.reylo/emitted/`.
 * Offline mode refuses hits whose underlying `.reylo/queries/` entry no longer exists.
 */
export function readEmittedDiskCache(path: string, sql: string): CachedEmittedHit | undefined {
  const context = resolveSchemaContext(path)

  if (context === undefined) {
    return undefined
  }

  const key = emittedDiskKey(context.contextHash, path, sql)
  const memory = lruGet(emittedMemory, key)

  if (memory !== undefined) {
    if (context.offline && (memory.entry === undefined || !existsSync(memory.entry))) {
      emittedMemory.delete(key)
      return undefined
    }

    return {
      code: memory.code,
      entry: memory.entry,
      watch: context.watch,
      watchDirs: context.watchDirs
    }
  }

  let raw: string

  try {
    raw = readFileSync(emittedFilePath(context.root, key), "utf8")
  } catch {
    return undefined
  }

  const decoded = Schema.decodeOption(StoredEmitted)(raw)

  if (Option.isNone(decoded) || decoded.value.key !== key) {
    return undefined
  }

  const entry = decoded.value.entry

  if (context.offline && (entry === undefined || !existsSync(entry))) {
    return undefined
  }

  lruSet(emittedMemory, key, { code: decoded.value.code, entry }, EMITTED_MEMORY_MAX)

  return {
    code: decoded.value.code,
    entry,
    watch: context.watch,
    watchDirs: context.watchDirs
  }
}

/** Reads `path` from disk and looks up its persisted emitted SQL module. */
export function readEmittedDiskCacheFromFile(path: string): CachedEmittedHit | undefined {
  let sql: string

  try {
    sql = readFileSync(path, "utf8")
  } catch {
    return undefined
  }

  return readEmittedDiskCache(path, sql)
}

/** Persists a successful emitted SQL module atomically; read-only failures are ignored. */
export function writeEmittedDiskCache(
  path: string,
  sql: string,
  code: string,
  entry: string | undefined
): void {
  const context = resolveSchemaContext(path)

  if (context === undefined) {
    return
  }

  const key = emittedDiskKey(context.contextHash, path, sql)
  lruSet(emittedMemory, key, { code, entry }, EMITTED_MEMORY_MAX)

  const file = emittedFilePath(context.root, key)
  const temporary = `${file}.${randomUUID()}.tmp`

  try {
    const cacheDir = join(context.root, ".reylo")
    const ignore = join(cacheDir, ".gitignore")

    mkdirSync(dirname(file), { recursive: true })

    if (!existsSync(ignore)) {
      writeFileSync(
        ignore,
        "# reylo's cache: written by the type check and build steps; never committed.\n*\n"
      )
    }

    const payload = entry === undefined ? { key, code } : { key, code, entry }
    writeFileSync(temporary, JSON.stringify(payload))
    renameSync(temporary, file)
  } catch {
    // Analysis also works in read-only projects, so a failed cache write is ignored.
  } finally {
    try {
      rmSync(temporary, { force: true })
    } catch {
      // Ignore cleanup errors on read-only filesystems.
    }
  }
}

/** Vitest 5 `fsModuleCache` key for schema-file projects, or `false` to disable caching. */
export function vitestSchemaCacheKey(sqlPath: string): string | false {
  const context = resolveSchemaContext(sqlPath)

  if (context === undefined || context.offline) {
    return false
  }

  return `reylo:${context.contextHash}`
}
