import { dirname, join, resolve } from "node:path"
import { Effect, FileSystem, Option } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { releaseConnections, Session } from "./analysis.ts"
import { exclusive } from "./host.ts"
import type { ResolvedProject } from "./analysis.ts"
import { sqlitePath } from "./reylo.ts"
import { schemaFiles } from "./schema-files.ts"
import { analyzeContract, render } from "./emit-contract.ts"
import type { AnalyzedContract, SqlDiagnostic } from "./emit-contract.ts"
import { repeatedContract } from "./emit-repeated.ts"
import { parseRepeatedSql } from "./repeated-sql.ts"
import { hasNativeJson, nativeJsonContract } from "./emit-native-json.ts"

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

export const emitModule = (path: string, sql: string, session?: Session) =>
  exclusive(
    Effect.gen(function* () {
      const owned = session ?? (yield* Session.for(dirname(path)))
      // Every emission is a rebuild boundary, including successful cached analyses.
      yield* owned.recheck
      const emitted = yield* emitModuleExclusive(path, sql, owned)

      return { ...emitted, watchDirs: yield* watchDirectories(owned.project) }
    })
  )

const emitModuleExclusive = Effect.fn("Emit.module")(function* (
  path: string,
  sql: string,
  owned: Session
) {
  const watch = yield* watchFiles(owned.project)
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

/** Adds a file database to Reylo's watch list so a migration retriggers analysis. */
export const watchFiles = Effect.fn("Emit.watchFiles")(function* (project: ResolvedProject) {
  const watch = [...project.watched]

  if (project.schema !== undefined) {
    watch.push(...(yield* schemaFiles(project.root, project.schema)).files)
  }

  if (project.dialect === "sqlite" && project.url !== undefined && project.schema === undefined) {
    const database = sqlitePath(project.url, project.root)

    if (database !== ":memory:" && !watch.includes(database)) {
      watch.push(database)
    }
  }

  return [...new Set(watch)]
})

/** esbuild watches directory entries, so recursive globs need each existing directory. */
export const watchDirectories = Effect.fn("Emit.watchDirectories")(function* (
  project: ResolvedProject
) {
  const fs = yield* FileSystem.FileSystem
  const directories = new Set<string>()

  for (const pattern of project.schema ?? []) {
    const magic = pattern.search(/[*?[\]{}()\\]|^!/u)

    if (magic < 0) {
      // Missing explicit files still need a watch so creating them repairs analysis.
      directories.add(dirname(resolve(project.root, pattern)))
      continue
    }

    const prefix = pattern.slice(0, magic)
    const root = resolve(project.root, prefix.slice(0, prefix.lastIndexOf("/") + 1) || ".")
    directories.add(dirname(root))

    const visited = new Set<string>()

    const visit = (directory: string): Effect.Effect<void, PlatformError> =>
      Effect.gen(function* () {
        const canonical = Option.getOrElse(yield* Effect.option(fs.realPath(directory)), () =>
          resolve(directory)
        )

        if (visited.has(canonical)) {
          return
        }

        visited.add(canonical)
        directories.add(directory)
        const entries = yield* fs.readDirectory(directory)

        for (const name of entries) {
          if (name === "node_modules" || name === ".git") {
            continue
          }
          const child = join(directory, name)
          const info = yield* Effect.option(fs.stat(child))

          if (Option.isSome(info) && info.value.type === "Directory") {
            yield* visit(child)
          }
        }
      }).pipe(
        // A root that does not exist yet is still watched, so its creation is seen;
        // unreadable entries in unrelated subtrees are skipped.
        Effect.catchReason("PlatformError", "NotFound", () => Effect.void),
        Effect.catchReason("PlatformError", "PermissionDenied", () => Effect.void)
      )

    yield* visit(root)
  }

  return [...directories]
})
