import { createHash, randomUUID } from "node:crypto"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { dirname, join, posix, relative, resolve, sep } from "node:path"
import {
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Option,
  Path,
  Predicate,
  RcRef,
  Ref,
  Schema,
  Scope,
  Semaphore
} from "effect"
import { isMap, isNode, isScalar, parseDocument } from "yaml"
import type { Document } from "yaml"
import {
  NativeSession,
  OFFLINE_MISS,
  anyEngine,
  engine,
  freshnessOf,
  MissingEngine,
  AnswerCache,
  offlineFrom,
  resolveNativeProject,
  packageDir,
  PROJECT_FILES,
  trustedFrom
} from "./reylo.ts"
import type { Analysis, Described, Engine, Lexed, NativeProject, UrlUse } from "./reylo.ts"
import {
  captureSnapshotStamps,
  describeCause,
  isSnapshotFresh,
  openSchemaDatabase,
  schemaFiles,
  schemaFingerprint,
  SchemaLoadError,
  watchDirectories
} from "./schema-files.ts"
import type { SnapshotStamps } from "./schema-files.ts"
import { originsOf } from "./origins.ts"

export type { Dialect } from "./reylo.ts"

export type ResolvedProject = NativeProject & {
  readonly schema?: ReadonlyArray<string> | undefined
  /** How the SQLite driver carries INTEGER, when `.reylo.yaml` sets it. Omitted is `bigint`. */
  readonly integers?: "bigint" | "number" | undefined
  readonly postgresNumbers?: "number" | undefined
  readonly retryReads?: boolean | undefined
  readonly resultNames?: "camelCase" | undefined
}

export type Outcome = Awaited<ReturnType<NativeSession["analyze"]>>

export type SchemaStatus = Awaited<ReturnType<NativeSession["schema"]>>

/** Reylo's host rejected: a missing engine, an unreadable `.env`, or a configuration error. */
export class ReyloError extends Schema.TaggedError<ReyloError, { readonly brand: unique symbol }>(
  "@chr33s/effected-reylo/ReyloError"
)("ReyloError", {
  message: Schema.String,
  cause: Schema.Defect()
}) {
  static readonly from = (cause: unknown): ReyloError =>
    new ReyloError({ message: describeCause(cause), cause })
}

/** The statement could not be tokenized. */
export class LexError extends Schema.TaggedError<LexError, { readonly brand: unique symbol }>(
  "@chr33s/effected-reylo/LexError"
)("LexError", {
  message: Schema.String,
  cause: Schema.Defect()
}) {}

export type SchemaSnapshot = {
  readonly fingerprint: string
  readonly files: ReadonlyArray<string>
  readonly watchDirs: ReadonlyArray<string>
}

/** An analysis session. Methods never reject; failures are typed or reported in an `Outcome`. */
export interface Session {
  readonly project: ResolvedProject
  readonly engineFingerprint?: string | undefined
  readonly schemaSnapshot?: Effect.Effect<Option.Option<SchemaSnapshot>> | undefined
  lex(sql: string): Effect.Effect<Lexed, LexError>
  readonly schema: Effect.Effect<SchemaStatus>
  readonly describeParameters?:
    | ((sql: string, parameterTypes: ReadonlyArray<number>) => Effect.Effect<Described, ReyloError>)
    | undefined
  readonly recheck: Effect.Effect<boolean>
  analyze(sql: string, options?: { readonly reuseSnapshot?: boolean }): Effect.Effect<Outcome>
  /** Close the connection now; the next analysis opens another. */
  readonly release: Effect.Effect<void>
  readonly close: Effect.Effect<void>
}

type SessionServices = FileSystem.FileSystem | Path.Path

const SchemaSetting = Schema.Union([Schema.String, Schema.NonEmptyArray(Schema.String)])

const IntegersSetting = Schema.Literals(["bigint", "number"])

/** Keys this target reads from `.reylo.yaml`; Reylo rejects keys it does not know. */
const OWN_KEYS = [
  "schema",
  "integers",
  "postgres_numbers",
  "retry_reads",
  "result_names",
  "offline"
] as const

const StoredAnalysis = Schema.fromJsonString(
  Schema.Struct({ identity: Schema.String, analysis: Schema.Unknown })
)

type ProjectFile = { readonly dir: string; readonly file?: string | undefined }

/**
 * The nearest project file at or above `from` (a nested one may select another dialect),
 * stopping at the package's `package.json`, or, for a workspace member, at its workspace root.
 * `REYLO_CONFIG` overrides the file, not the package that resolves the engine. Files another
 * local user could have planted in a shared parent are passed over ({@link trustedFrom}).
 */
export function findProject(from: string): ProjectFile {
  const configured = process.env.REYLO_CONFIG

  if (configured) {
    return { dir: packageDir(from), file: resolve(configured) }
  }

  const home = process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME
  const stops = home
    ? [
        resolve(home),
        (() => {
          try {
            return realpathSync(home)
          } catch {
            return resolve(home)
          }
        })()
      ]
    : []

  const trusted = trustedFrom(from)
  let owner: { readonly dir: string; readonly stop: string } | undefined

  for (let dir = resolve(from); !stops.includes(dir); dir = dirname(dir)) {
    const file = PROJECT_FILES.map((name) => join(dir, name)).find(trusted)

    if (file !== undefined) {
      return { dir, file }
    }

    if (owner === undefined && trusted(join(dir, "package.json"))) {
      owner = { dir, stop: workspaceRoot(dir, trusted, stops) ?? dir }
    }

    if (dir === owner?.stop) {
      return { dir: owner.dir }
    }

    if (dirname(dir) === dir) {
      return { dir: resolve(from) }
    }
  }

  return { dir: owner?.dir ?? resolve(from) }
}

const WorkspacePatterns = Schema.Array(Schema.String)

/** npm and Bun list patterns; Yarn also takes `{ packages, nohoist }`. */
const PackageWorkspaces = Schema.Struct({
  workspaces: Schema.Union([WorkspacePatterns, Schema.Struct({ packages: WorkspacePatterns })])
})

const PnpmWorkspace = Schema.Struct({ packages: WorkspacePatterns })

/** The nearest workspace root above `member`, when its patterns list `member`. */
function workspaceRoot(
  member: string,
  trusted: (path: string) => boolean,
  stops: ReadonlyArray<string>
): string | undefined {
  for (let dir = member; dirname(dir) !== dir;) {
    dir = dirname(dir)

    if (stops.includes(dir)) {
      return undefined
    }

    const patterns = workspacePatterns(dir, trusted)

    if (patterns !== undefined) {
      return listed(relative(dir, member), patterns) ? dir : undefined
    }
  }

  return undefined
}

/** Whether a pattern lists `path` and no `!pattern` excludes it. */
function listed(path: string, patterns: ReadonlyArray<string>): boolean {
  const posixPath = path.split(sep).join("/")

  const matches = (pattern: string) =>
    posix.matchesGlob(posixPath, pattern.replace(/^\.\//u, "").replace(/\/+$/u, ""))

  return (
    patterns.some((pattern) => !pattern.startsWith("!") && matches(pattern)) &&
    !patterns.some((pattern) => pattern.startsWith("!") && matches(pattern.slice(1)))
  )
}

/**
 * A workspace root's member patterns: `pnpm-workspace.yaml`'s `packages` (none without them),
 * else `package.json`'s `workspaces`. A directory that declares neither is not a workspace root.
 */
function workspacePatterns(
  dir: string,
  trusted: (path: string) => boolean
): ReadonlyArray<string> | undefined {
  const pnpm = join(dir, "pnpm-workspace.yaml")

  if (trusted(pnpm)) {
    let parsed: unknown

    try {
      parsed = parseDocument(readFileSync(pnpm, "utf8")).toJS()
    } catch {
      return []
    }

    return Option.match(Schema.decodeUnknownOption(PnpmWorkspace)(parsed), {
      onNone: () => [],
      onSome: (workspace) => workspace.packages
    })
  }

  const manifest = join(dir, "package.json")

  if (!trusted(manifest)) {
    return undefined
  }
  let parsed: unknown

  try {
    parsed = JSON.parse(readFileSync(manifest, "utf8"))
  } catch {
    return undefined
  }

  return Option.match(Schema.decodeUnknownOption(PackageWorkspaces)(parsed), {
    onNone: () => undefined,
    onSome: ({ workspaces }) => ("packages" in workspaces ? workspaces.packages : workspaces)
  })
}

/** The directory whose project file configures queries under `from`. */
export function projectDirectory(from: string): string {
  return findProject(from).dir
}

/**
 * Reylo's settings resolve as Reylo reads them; this target's own keys are taken out first.
 * `checkOnly` reads a project file no query uses, so no `$(command)` in it runs.
 */
export function resolveProject(
  host: Engine | InstanceType<typeof MissingEngine>,
  dir: string,
  options: { readonly checkOnly?: boolean } = {}
): ResolvedProject {
  const found = findProject(dir)

  // Naming the file reads a nested one, but also skips the check for two project files.
  const both = PROJECT_FILES.map((name) => join(found.dir, name))

  const duplicate =
    !process.env.REYLO_CONFIG && both.every((path) => existsSync(path))
      ? `${both.map((path) => relative(dir, path) || path).join(" and ")} are both project files; keep one.`
      : undefined

  const env =
    found.file === undefined || process.env.REYLO_CONFIG
      ? process.env
      : { ...process.env, REYLO_CONFIG: found.file }

  if (host instanceof MissingEngine) {
    const project = resolveNativeProject(host, dir, env)

    return duplicate === undefined ? project : { ...project, error: duplicate }
  }

  let schema: ReadonlyArray<string> | undefined
  let integers: "bigint" | "number" | undefined
  let postgresNumbers: "number" | undefined
  let retryReads: boolean | undefined
  let resultNames: "camelCase" | undefined
  let offline: boolean | undefined
  let error: string | undefined

  const configText = (text: string) => {
    const document = parseDocument(text)

    if (document.errors.length > 0 || !OWN_KEYS.some((name) => document.has(name))) {
      return text
    }
    const settings: unknown = document.toJS()
    const read = (name: string) => (Predicate.isObject(settings) ? settings[name] : undefined)

    if (document.has("schema")) {
      const configured = Schema.decodeUnknownOption(SchemaSetting)(read("schema"))

      if (Option.isNone(configured)) {
        error = '"schema" in .reylo.yaml must be a nonempty list of file paths or glob patterns'
      } else if (Predicate.isString(configured.value)) {
        schema = [configured.value]
      } else {
        schema = configured.value
      }
    }

    if (document.has("integers")) {
      const configured = Schema.decodeUnknownOption(IntegersSetting)(read("integers"))

      if (Option.isNone(configured)) {
        error ??= '"integers" in .reylo.yaml must be "bigint" or "number"'
      } else {
        integers = configured.value
      }
    }

    if (document.has("postgres_numbers")) {
      if (read("postgres_numbers") !== "number") {
        error ??= '"postgres_numbers" in .reylo.yaml must be "number"'
      } else {
        postgresNumbers = "number"
      }
    }

    if (document.has("retry_reads")) {
      const configured = read("retry_reads")

      if (!Predicate.isBoolean(configured)) {
        error ??= '"retry_reads" in .reylo.yaml must be a boolean'
      } else {
        retryReads = configured
      }
    }

    if (document.has("result_names")) {
      if (read("result_names") !== "camelCase") {
        error ??= '"result_names" in .reylo.yaml must be "camelCase"'
      } else {
        resultNames = "camelCase"
      }
    }

    if (document.has("offline")) {
      const configured = read("offline")

      if (!Predicate.isBoolean(configured)) {
        error ??= '"offline" in .reylo.yaml must be a boolean'
      } else {
        offline = configured
      }
    }

    return withoutOwnKeys(text, document)
  }

  const isOffline = () => offlineFrom(env) ?? offline ?? false

  const urlUse = (): UrlUse => {
    if (options.checkOnly) {
      return "none"
    }

    // Schema files are analyzed without the URL, which still names their dialect.
    if (schema !== undefined) {
      return "dialect"
    }

    return isOffline() ? "none" : "connect"
  }

  const project = resolveNativeProject(host, dir, env, configText, urlUse)

  // Without the URL nothing may name the dialect, so a mismatch cannot be told.
  const dialectKnown = project.url !== undefined || urlUse() !== "none"

  // Reylo's own error explains a fallback dialect, so it outranks the SQLite-only check.
  const dialect =
    dialectKnown && integers !== undefined && project.dialect !== "sqlite"
      ? `"integers: ${integers}" in .reylo.yaml applies to SQLite; this project is ${project.dialect}`
      : undefined

  const numbers =
    dialectKnown && postgresNumbers !== undefined && project.dialect !== "postgres"
      ? '"postgres_numbers" in .reylo.yaml applies only to PostgreSQL'
      : undefined

  return {
    ...project,
    schema,
    integers,
    postgresNumbers,
    retryReads,
    resultNames,
    // The environment decides over the file, so one checkout serves CI and production.
    offline: isOffline(),
    error: duplicate ?? error ?? project.error ?? dialect ?? numbers
  }
}

const utf8 = new TextEncoder()

/** Blank this target's keys (and a flow mapping's comma) in place, so Reylo's error offsets still hold. */
function withoutOwnKeys(text: string, document: Document): string {
  const contents = document.contents

  if (!isMap(contents)) {
    return text
  }

  let blanked = text

  // AST ranges are UTF-16 offsets and byte-preserving blanks can grow the string: work backwards.
  for (const pair of contents.items.toReversed()) {
    const key = pair.key

    if (!isScalar(key) || !OWN_KEYS.some((name) => name === key.value)) {
      continue
    }
    let start = key.range?.[0]
    let end = isNode(pair.value) ? pair.value.range?.[1] : undefined

    if (start === undefined) {
      continue
    }

    if (end === undefined) {
      const keyEnd = key.range?.[1]

      if (keyEnd === undefined) {
        continue
      }

      const colon = /^[ \t]*:/u.exec(blanked.slice(keyEnd))

      end = keyEnd + (colon?.[0].length ?? 0)
    }

    if (contents.flow === true) {
      // The comma after the pair, else (for the last pair) the one before it.
      const after = /^\s*,/u.exec(blanked.slice(end))
      const before = /,\s*$/u.exec(blanked.slice(0, start))

      if (after) {
        end += after[0].length
      } else if (before) {
        start = before.index
      }
    }

    const spaced = blanked
      .slice(start, end)
      .replaceAll(/[^\n]/gu, (char) => " ".repeat(utf8.encode(char).length))

    blanked = blanked.slice(0, start) + spaced + blanked.slice(end)
  }

  return blanked
}

/** Reylo's host functions reject with plain exceptions; type them at the boundary. */
export const anyEngineFor = (from: string) =>
  Effect.tryPromise({ try: () => anyEngine(from), catch: ReyloError.from })

const engineFor = (project: ResolvedProject) =>
  Effect.tryPromise({ try: () => engine(project.dialect, project.root), catch: ReyloError.from })

/** Built from the project this module resolved, without this target's keys. */
const nativeSession = Effect.fn("Analysis.nativeSession")(function* (
  project: ResolvedProject,
  idle: number
) {
  const own = yield* engineFor(project).pipe(
    Effect.catch((error) =>
      Effect.succeed(
        error.cause instanceof MissingEngine ? error.cause : new MissingEngine(error.message)
      )
    )
  )

  const native = new NativeSession(own, project, idle)

  const session: Session = {
    project,
    lex: (sql) =>
      Effect.try({
        try: () => native.lex(sql),
        catch: (cause) => new LexError({ message: describeCause(cause), cause })
      }),
    schema: Effect.promise(() => native.schema()),
    recheck: Effect.promise(() => native.recheck()),
    analyze: (sql) => Effect.promise(() => native.analyze(sql)),
    release: Effect.promise(() => native.release()),
    close: Effect.promise(() => native.close())
  }

  return session
})

/** Idle time before a cached build session releases its connection, as Reylo's build steps do. */
const BUILD_IDLE = 250

const sessions = new Map<string, Session>()
const openingSessions = new Map<string, Deferred.Deferred<Session, ReyloError>>()

const sessionFor = Effect.fn("Analysis.session")(function* (
  project: ResolvedProject,
  idle: number
) {
  if (project.schema === undefined) {
    return yield* nativeSession(project, idle)
  }

  return yield* fileSession(project, yield* engineFor(project))
})

export const Session = {
  open: Effect.fn("Analysis.Session.open")(function* (from: string) {
    return yield* sessionFor(resolveProject(yield* anyEngineFor(from), from), Infinity)
  }),
  /** Not cached process-wide, nor released by `releaseConnections`. */
  owned: Effect.fn("Analysis.Session.owned")(function* (from: string) {
    const root = projectDirectory(from)

    return yield* sessionFor(resolveProject(yield* anyEngineFor(root), root), 2000)
  }),
  for: Effect.fn("Analysis.Session.for")(function* (from: string) {
    const root = projectDirectory(from)
    const project = resolveProject(yield* anyEngineFor(root), root)
    const key = JSON.stringify(project)
    const existing = sessions.get(key)

    if (existing !== undefined) {
      return existing
    }

    const pending = openingSessions.get(key)

    if (pending !== undefined) {
      return yield* Deferred.await(pending)
    }

    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const cached = sessions.get(key)

        if (cached !== undefined) {
          return cached
        }

        const inFlight = openingSessions.get(key)

        if (inFlight !== undefined) {
          return yield* restore(Deferred.await(inFlight))
        }

        const deferred = Deferred.makeUnsafe<Session, ReyloError>()

        openingSessions.set(key, deferred)

        return yield* restore(sessionFor(project, BUILD_IDLE)).pipe(
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              if (openingSessions.get(key) === deferred) {
                openingSessions.delete(key)
              }

              if (Exit.isSuccess(exit)) {
                sessions.set(key, exit.value)
              }

              yield* Deferred.done(deferred, exit)
            })
          )
        )
      })
    )
  })
} satisfies Record<string, (from: string) => Effect.Effect<Session, ReyloError, SessionServices>>

export const releaseConnections: Effect.Effect<void> = Effect.suspend(() =>
  Effect.forEach([...sessions.values()], (session) => session.release, { discard: true })
)

/** Schema files loaded into a disposable database; it closes two seconds after its last analysis. */
const fileSession = Effect.fn("Analysis.fileSession")(function* (
  project: ResolvedProject,
  engine: Engine
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const scope = yield* Scope.make()
  const fingerprint = yield* Ref.make<string | undefined>(undefined)
  const snapshot = yield* Ref.make<(SchemaSnapshot & SnapshotStamps) | undefined>(undefined)
  const gate = Semaphore.makeUnsafe(1)
  const answers = new AnswerCache()

  const database = yield* RcRef.make({
    acquire: Effect.gen(function* () {
      const current = yield* Ref.get(snapshot)

      if (current !== undefined) {
        return yield* openSchemaDatabase(project.dialect, current.files, project.root)
      }

      const found = yield* schemaFiles(project.root, project.schema ?? [])

      if (found.error !== undefined) {
        return yield* new SchemaLoadError({ message: found.error, cause: undefined })
      }

      return yield* openSchemaDatabase(project.dialect, found.files, project.root)
    }),
    idleTimeToLive: "2 seconds"
  }).pipe(Scope.provide(scope))

  const release = RcRef.invalidate(database)

  const platform = <A, E>(effect: Effect.Effect<A, E, SessionServices>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path)
    )

  const checkSchema: Effect.Effect<SchemaStatus> = Effect.gen(function* () {
    if (project.error !== undefined) {
      return yield* Effect.fail(project.error)
    }

    if (project.dialect === "mysql") {
      return yield* Effect.fail(
        '"schema" requires SQLite or Postgres; MySQL needs its server: use a MySQL 8.4 server'
      )
    }

    const current = yield* Ref.get(snapshot)

    if (current !== undefined && isSnapshotFresh(current)) {
      return { value: current.fingerprint } satisfies SchemaStatus
    }

    // Capture before globbing/reading so any file written during discovery triggers the racy window.
    const checkedAtNs = BigInt(Date.now()) * 1_000_000n
    const found = yield* schemaFiles(project.root, project.schema ?? [])

    if (found.error !== undefined) {
      return yield* Effect.fail(found.error)
    }

    const value = yield* schemaFingerprint(project.root, found.files, project.dialect)
    const watchDirs = yield* watchDirectories(project)
    const stamps = captureSnapshotStamps(found.files, watchDirs, checkedAtNs)

    if (value !== (yield* Ref.get(fingerprint))) {
      yield* release
      answers.clear()
      yield* Ref.set(fingerprint, value)
    }

    yield* Ref.set(snapshot, { fingerprint: value, files: found.files, watchDirs, ...stamps })

    return { value } satisfies SchemaStatus
  }).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        yield* release
        yield* Ref.set(fingerprint, undefined)
        yield* Ref.set(snapshot, undefined)

        return { value: null, fatal: true, error: messageOf(error) } satisfies SchemaStatus
      })
    ),
    platform
  )

  const schema: Effect.Effect<SchemaStatus> = gate.withPermits(1)(checkSchema)

  const recheck = gate.withPermits(1)(
    Effect.gen(function* () {
      const previous = yield* Ref.get(fingerprint)

      return (yield* checkSchema).value !== previous
    })
  )

  /** Absence, corruption or another identity means analyze again. */
  const cached = (entry: string, identity: string): Effect.Effect<Option.Option<Analysis>> =>
    fs.readFileString(entry).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(StoredAnalysis)),
      Effect.flatMap((stored) =>
        stored.identity === identity
          ? // SAFETY: only `store` writes this file, keyed by engine, dialect, schema, and SQL.
            Effect.succeed(stored.analysis as Analysis)
          : Effect.fail("stale")
      ),
      Effect.option
    )

  /** Analysis also works in read-only projects, so a failed write is ignored. */
  const store = (
    entry: string,
    value: { readonly identity: string; readonly analysis: Analysis }
  ) => {
    const temporary = `${entry}.${randomUUID()}.tmp`

    return Effect.gen(function* () {
      const cacheDir = path.join(project.root, ".reylo")
      const ignore = path.join(cacheDir, ".gitignore")

      yield* fs.makeDirectory(path.dirname(entry), { recursive: true })

      if (!(yield* fs.exists(ignore))) {
        yield* fs.writeFileString(
          ignore,
          "# reylo's cache: written by the type check and build steps; never committed.\n*\n"
        )
      }

      yield* fs.writeFileString(temporary, JSON.stringify(value))
      yield* fs.rename(temporary, entry)
    }).pipe(Effect.ensuring(Effect.ignore(fs.remove(temporary, { force: true }))), Effect.ignore)
  }

  const analyze = (
    sql: string,
    options?: { readonly reuseSnapshot?: boolean }
  ): Effect.Effect<Outcome> =>
    gate.withPermits(1)(
      Effect.gen(function* () {
        const current = options?.reuseSnapshot === true ? yield* Ref.get(snapshot) : undefined

        const status =
          current !== undefined
            ? ({ value: current.fingerprint } satisfies SchemaStatus)
            : yield* checkSchema

        if (status.value === null) {
          return { ok: false, code: 5, message: status.error ?? "Cannot load schema" } as const
        }

        const identity = createHash("sha256")
          .update(
            JSON.stringify(["schema/3", engine.fingerprint, project.dialect, status.value, sql])
          )
          .digest("hex")

        const entry = path.join(project.root, ".reylo", "queries", `${identity}.json`)
        const stored = yield* cached(entry, identity)

        if (Option.isSome(stored)) {
          return { ok: true, analysis: stored.value, source: "cache", entry } as const
        }

        // Cache-only analysis never loads the schema into a database.
        if (project.offline) {
          return { ok: false, code: 4, message: OFFLINE_MISS } as const
        }

        const io = yield* RcRef.get(database)

        const analysis = yield* Effect.tryPromise({
          try: async () => {
            const analyzed = await engine.analyze(sql, project.dialect, io, answers)
            const origins = await originsOf(io, project.dialect, analyzed)
            const fresh = analyzed.fresh ?? (await freshnessOf(io, project.dialect, analyzed))

            return fresh === undefined ? { ...analyzed, origins } : { ...analyzed, origins, fresh }
          },
          catch: ReyloError.from
        })

        yield* store(entry, { identity, analysis })

        return { ok: true, analysis, source: "database", entry } as const
      }).pipe(
        Effect.scoped,
        Effect.catch((error) =>
          Effect.succeed({ ok: false, code: 5, message: messageOf(error) } as const)
        )
      )
    )

  const session: Session = {
    project,
    engineFingerprint: engine.fingerprint,
    schemaSnapshot: Effect.map(Ref.get(snapshot), (current) =>
      current === undefined
        ? Option.none()
        : Option.some({
            fingerprint: current.fingerprint,
            files: current.files,
            watchDirs: current.watchDirs
          })
    ),
    lex: (sql) =>
      Effect.try({
        try: () => engine.lex(sql, project.dialect),
        catch: (cause) => new LexError({ message: describeCause(cause), cause })
      }),
    schema,
    recheck,
    analyze,
    describeParameters:
      project.dialect === "postgres"
        ? (sql, parameterTypes) =>
            gate.withPermits(1)(
              Effect.gen(function* () {
                if (project.offline) {
                  return yield* new ReyloError({
                    message: `${OFFLINE_MISS} Native JSON parameter descriptions are not cached.`,
                    cause: undefined
                  })
                }

                const status = yield* checkSchema

                if (status.value === null) {
                  return yield* new ReyloError({
                    message: status.error ?? "Cannot load schema",
                    cause: undefined
                  })
                }

                const io = yield* RcRef.get(database).pipe(Effect.mapError(ReyloError.from))
                const describe = io.describeParameters

                if (!describe) {
                  return yield* new ReyloError({
                    message: "Explicit PostgreSQL parameter types are unavailable",
                    cause: undefined
                  })
                }

                return yield* Effect.tryPromise({
                  try: () => describe(sql, parameterTypes),
                  catch: ReyloError.from
                })
              }).pipe(Effect.scoped, platform)
            )
        : undefined,
    release,
    close: Effect.suspend(() => {
      for (const [key, entry] of sessions) {
        if (entry === session) {
          sessions.delete(key)
        }
      }

      return Scope.close(scope, Exit.void)
    })
  }

  return session
})

function messageOf(failure: string | { readonly message: string }): string {
  return Predicate.isString(failure) ? failure : failure.message
}
