import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { dirname } from "node:path"
import { Effect, Option } from "effect"
import { releaseConnections, Session } from "./analysis.ts"
import type { ResolvedProject, SchemaSnapshot } from "./analysis.ts"
import { exclusive } from "./host.ts"
import { sqlitePath } from "./reylo.ts"
import { schemaFiles, watchDirectories } from "./schema-files.ts"
import { readEmittedDiskCache, writeEmittedDiskCache } from "./emit-cache.ts"
import { analyzeContract, render, TARGET } from "./emit-contract.ts"
import type { AnalyzedContract, SqlDiagnostic } from "./emit-contract.ts"
import { repeatedContract } from "./emit-repeated.ts"
import { parseRepeatedSql } from "./repeated-sql.ts"
import { hasNativeJson, nativeJsonContract } from "./emit-native-json.ts"

export { watchDirectories }

export const releaseAnalysis = exclusive(releaseConnections)

/** Opens a session the caller closes. Does not join the process-wide cache. */
export const openOwnedSession = (from: string) => exclusive(Session.owned(from))

export const closeOwnedSession = (session: Session) => exclusive(session.close)

export const recheckOwnedSession = (session: Session) => exclusive(session.recheck)

/** Fresh catalog fingerprint. `recheck` drops the TTL so a WAL write is visible. */
export const catalogOwnedSession = (session: Session) =>
  exclusive(
    Effect.andThen(
      session.recheck,
      Effect.map(session.schema, (status) => status.value)
    )
  )

export { TARGET, type SqlDiagnostic } from "./emit-contract.ts"

export type EmittedModule = {
  readonly ok: boolean
  readonly code: string
  readonly diagnostics: ReadonlyArray<SqlDiagnostic>
  /** `.reylo/` entry to watch, when analysis wrote one. */
  readonly entry?: string | undefined
  readonly watch: ReadonlyArray<string>
  readonly watchDirs?: ReadonlyArray<string> | undefined
}

type CachedEmitted = {
  readonly code: string
  readonly entry: string | undefined
}

const EMITTED_CACHE_MAX = 4096
const emittedCache = new Map<string, CachedEmitted>()

function emittedCacheKey(
  project: ResolvedProject,
  engineFingerprint: string,
  schemaFingerprint: string,
  path: string,
  sql: string
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "emit/1",
        TARGET,
        engineFingerprint,
        project.root,
        project.dialect,
        schemaFingerprint,
        project.integers ?? null,
        project.postgresNumbers ?? null,
        project.retryReads ?? null,
        project.resultNames ?? null,
        path,
        sql
      ])
    )
    .digest("hex")
}

function lookupEmittedCache(
  owned: Session,
  snapshot: SchemaSnapshot,
  path: string,
  sql: string
): EmittedModule | undefined {
  if (
    owned.engineFingerprint === undefined ||
    owned.project.error !== undefined ||
    owned.project.schema === undefined
  ) {
    return undefined
  }

  const key = emittedCacheKey(
    owned.project,
    owned.engineFingerprint,
    snapshot.fingerprint,
    path,
    sql
  )
  const cached = emittedCache.get(key)

  if (cached === undefined) {
    return undefined
  }

  if (owned.project.offline && (cached.entry === undefined || !existsSync(cached.entry))) {
    emittedCache.delete(key)
    return undefined
  }

  emittedCache.delete(key)
  emittedCache.set(key, cached)

  return {
    ok: true,
    code: cached.code,
    diagnostics: [],
    entry: cached.entry,
    watch: watchFilesFrom(owned.project, snapshot.files),
    watchDirs: snapshot.watchDirs
  }
}

function storeEmittedCache(
  owned: Session,
  snapshot: SchemaSnapshot,
  path: string,
  sql: string,
  emitted: EmittedModule
): void {
  if (
    !emitted.ok ||
    owned.engineFingerprint === undefined ||
    owned.project.error !== undefined ||
    owned.project.schema === undefined
  ) {
    return
  }

  const key = emittedCacheKey(
    owned.project,
    owned.engineFingerprint,
    snapshot.fingerprint,
    path,
    sql
  )

  if (emittedCache.has(key)) {
    emittedCache.delete(key)
  } else if (emittedCache.size >= EMITTED_CACHE_MAX) {
    const oldest = emittedCache.keys().next().value

    if (oldest !== undefined) {
      emittedCache.delete(oldest)
    }
  }

  emittedCache.set(key, { code: emitted.code, entry: emitted.entry })
}

export const emitModule = (path: string, sql: string, session?: Session) => {
  const snapshotEffect = session?.schemaSnapshot

  if (session !== undefined && snapshotEffect !== undefined) {
    return Effect.gen(function* () {
      // Schema sessions validate their snapshot with pure Node stat checks; cache hits skip EngineLock.
      yield* session.recheck
      const snap = yield* snapshotEffect

      if (Option.isSome(snap)) {
        const hit = lookupEmittedCache(session, snap.value, path, sql)

        if (hit !== undefined) {
          return hit
        }

        const diskHit = readEmittedDiskCache(path, sql)

        if (diskHit !== undefined) {
          const restored: EmittedModule = {
            ok: true,
            code: diskHit.code,
            diagnostics: [],
            entry: diskHit.entry,
            watch: watchFilesFrom(session.project, snap.value.files),
            watchDirs: snap.value.watchDirs
          }

          storeEmittedCache(session, snap.value, path, sql, restored)

          return restored
        }
      }

      return yield* exclusive(emitModuleWithSession(path, sql, session, true))
    })
  }

  if (session === undefined) {
    const diskHit = readEmittedDiskCache(path, sql)

    if (diskHit !== undefined) {
      return Effect.succeed({
        ok: true,
        code: diskHit.code,
        diagnostics: [],
        entry: diskHit.entry,
        watch: diskHit.watch,
        watchDirs: diskHit.watchDirs
      } satisfies EmittedModule)
    }
  }

  return exclusive(
    Effect.gen(function* () {
      const owned = session ?? (yield* Session.for(dirname(path)))
      return yield* emitModuleWithSession(path, sql, owned, false)
    })
  )
}

const emitModuleWithSession = Effect.fn("Emit.withSession")(function* (
  path: string,
  sql: string,
  owned: Session,
  rechecked: boolean
) {
  if (!rechecked) {
    // Every emission is a rebuild boundary, including successful cached analyses.
    yield* owned.recheck
  }

  const snap =
    owned.schemaSnapshot === undefined ? Option.none<SchemaSnapshot>() : yield* owned.schemaSnapshot

  if (Option.isSome(snap)) {
    const hit = lookupEmittedCache(owned, snap.value, path, sql)

    if (hit !== undefined) {
      return hit
    }
  }

  const watch = Option.isSome(snap)
    ? watchFilesFrom(owned.project, snap.value.files)
    : yield* watchFiles(owned.project)

  const reusing: Session = Option.isSome(snap)
    ? {
        ...owned,
        analyze: (statement) => owned.analyze(statement, { reuseSnapshot: true })
      }
    : owned

  const emitted = yield* emitModuleExclusive(path, sql, reusing, watch)

  const afterSnap =
    owned.schemaSnapshot === undefined ? Option.none<SchemaSnapshot>() : yield* owned.schemaSnapshot

  const finalWatch = Option.isSome(afterSnap)
    ? watchFilesFrom(owned.project, afterSnap.value.files)
    : emitted.watch

  const finalWatchDirs = Option.isSome(afterSnap)
    ? afterSnap.value.watchDirs
    : yield* watchDirectories(owned.project)

  if (emitted.ok && Option.isSome(afterSnap)) {
    storeEmittedCache(owned, afterSnap.value, path, sql, emitted)
    writeEmittedDiskCache(path, sql, emitted.code, emitted.entry)
  }

  return { ...emitted, watch: finalWatch, watchDirs: finalWatchDirs }
})

const emitModuleExclusive = Effect.fn("Emit.module")(function* (
  path: string,
  sql: string,
  owned: Session,
  watch: ReadonlyArray<string>
) {
  const dialect = owned.project.dialect

  const contract = hasNativeJson(sql, dialect)
    ? yield* nativeJsonContract(sql, owned)
    : yield* ordinaryContract(sql, owned)

  if (!contract.ok) {
    return fail(
      contract.diagnostics.map((diagnostic) => diagnostic.message).join("\n"),
      contract.diagnostics,
      watch,
      contract.entry
    )
  }

  return {
    ok: true,
    code: render(path, contract.value),
    diagnostics: [],
    entry: contract.entry,
    watch
  } satisfies EmittedModule
})

const ordinaryContract = Effect.fn("Emit.ordinaryContract")(function* (
  sql: string,
  owned: Session
): Effect.fn.Return<AnalyzedContract> {
  const repeated = parseRepeatedSql(sql, owned.project.dialect)

  if (!repeated.ok) {
    return { ...repeated, entry: undefined }
  }

  if (repeated.value !== undefined) {
    return yield* repeatedContract(repeated.value, owned)
  }

  return yield* analyzeContract(sql, owned)
})

function fail(
  message: string,
  diagnostics: ReadonlyArray<SqlDiagnostic>,
  watch: ReadonlyArray<string>,
  entry?: string
): EmittedModule {
  return {
    ok: false,
    code: unsupportedModule(message),
    diagnostics,
    entry,
    watch
  }
}

export function unsupportedModule(message: string): string {
  return [
    `import { Effect, Schema } from "effect";`,
    ``,
    `export const Input = Schema.Never;`,
    `export const Row = Schema.Never;`,
    `export const DeclaredRow = Schema.Never;`,
    ``,
    `export default function unsupported(_input: never): Effect.Effect<never> {`,
    `  return Effect.die(new Error(${JSON.stringify(message)}));`,
    `}`,
    ``
  ].join("\n")
}

function watchFilesFrom(
  project: ResolvedProject,
  files: ReadonlyArray<string>
): ReadonlyArray<string> {
  const watch = [...project.watched, ...files]

  if (project.dialect === "sqlite" && project.url !== undefined && project.schema === undefined) {
    const database = sqlitePath(project.url, project.root)

    if (database !== ":memory:" && !watch.includes(database)) {
      watch.push(database)
    }
  }

  return [...new Set(watch)]
}

/** Adds a file database to Reylo's watch list so a migration retriggers analysis. */
export const watchFiles = Effect.fn("Emit.watchFiles")(function* (project: ResolvedProject) {
  const files =
    project.schema === undefined ? [] : (yield* schemaFiles(project.root, project.schema)).files

  return watchFilesFrom(project, files)
})
