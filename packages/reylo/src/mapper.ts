import { createHash } from "node:crypto"
import { dirname, join, resolve } from "node:path"
import { Deferred, Effect, Exit, FileSystem, Predicate, Schema, Semaphore } from "effect"
import { anyEngineFor, projectDirectory, Session, resolveProject } from "./analysis.ts"
import type { Dialect, ReyloError } from "./analysis.ts"
import { PROJECT_FILES, serve } from "./reylo.ts"
import { schemaFiles, schemaFingerprint } from "./schema-files.ts"
import type { SchemaFiles } from "./schema-files.ts"
import { emitModule, TARGET, unsupportedModule, watchFiles } from "./emit.ts"
import { exclusive, host } from "./host.ts"
import { reportDiagnostics } from "./mapper-diagnostics.ts"
import { redactSecrets } from "./sql-request.ts"

type Project = {
  /**
   * One session per project file directory, the root's and each nested `.reylo.yaml`'s. Those
   * found by openProject are open before the project is registered; one for a directory added
   * since settles once it opens, so transforms for it share the one open.
   */
  readonly sessions: Map<string, Deferred.Deferred<Session, ReyloError>>
  readonly schemaFiles: ReadonlySet<string>
}

type Sessions = Iterable<Deferred.Deferred<Session, ReyloError>>

const projects = new Map<string, Project>()
const projectLocks = new Map<string, { readonly lock: Semaphore.Semaphore; refs: number }>()

const withProjectLock = <A, E, R>(
  handle: string,
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    let entry = projectLocks.get(handle)

    if (entry === undefined) {
      entry = { lock: Semaphore.makeUnsafe(1), refs: 0 }
      projectLocks.set(handle, entry)
    }

    entry.refs += 1
    const owned = entry

    return owned.lock
      .withPermits(1)(effect)
      .pipe(
        Effect.ensuring(
          Effect.sync(() => {
            owned.refs -= 1

            if (owned.refs === 0 && !projects.has(handle) && projectLocks.get(handle) === owned) {
              projectLocks.delete(handle)
            }
          })
        )
      )
  })

const normalizePath = (value: string): string => value.replaceAll("\\", "/")

const InitializeRequest = Schema.NullishOr(
  Schema.Struct({ protocolVersion: Schema.optionalKey(Schema.Unknown) })
)

const OpenProjectRequest = Schema.Struct({
  projectHandle: Schema.String,
  configFileName: Schema.String,
  options: Schema.optionalKey(Schema.Unknown)
})

const TransformRequest = Schema.Struct({
  projectHandle: Schema.String,
  fileName: Schema.String,
  content: Schema.String
})

const CloseProjectRequest = Schema.Struct({ projectHandle: Schema.String })

const closeSessions = (sessions: Sessions) =>
  Effect.forEach(
    [...sessions],
    (session) =>
      Effect.flatMap(Deferred.await(session), (opened) => opened.close).pipe(
        // A session that never opened has nothing to close.
        Effect.ignore
      ),
    { discard: true }
  )

const closeProject = (handle: string) =>
  Effect.suspend(() => {
    const project = projects.get(handle)
    projects.delete(handle)

    return project === undefined ? Effect.void : closeSessions(project.sessions.values())
  })

/** Build output and the analysis cache hold no project files or queries. */
const UNLISTED = ["!**/node_modules", "!**/.git", "!**/.reylo"]

const list = (fs: FileSystem.FileSystem, projectDir: string, pattern: string) =>
  fs.glob([pattern, ...UNLISTED], { root: projectDir }).pipe(
    Effect.map((names) => names.map((name) => resolve(projectDir, name))),
    // A project file that cannot be listed now is picked up by the transform that needs it.
    Effect.orElseSucceed(() => [])
  )

/**
 * Directories whose `.reylo.yaml` configures a query (sorted, for a stable `configIdentity`), and the project
 * files that would reconfigure a query if written, so a nested one added later reopens the project.
 */
const configDirectories = Effect.fn("Mapper.configDirectories")(function* (projectDir: string) {
  const root = projectDirectory(projectDir)

  if (process.env.REYLO_CONFIG) {
    return { dirs: [root], unused: [], candidates: [] }
  }
  const fs = yield* FileSystem.FileSystem

  const [nested, queries] = yield* Effect.all(
    [
      Effect.forEach(PROJECT_FILES, (name) => list(fs, projectDir, `**/${name}`)),
      list(fs, projectDir, "**/*.sql")
    ],
    { concurrency: "unbounded" }
  )

  const configured = new Set([root, ...nested.flat().map((file) => dirname(file))])
  // A project file no query uses (a vendored sample's, say) is neither resolved nor connected to.
  const dirs = new Set([root])
  const candidates = new Set<string>()

  // Each directory from a query up to the one configuring it, which watches its own files. That
  // can sit above `projectDir`: a workspace member without a project file uses its root's.
  for (const from of new Set(queries.map((query) => dirname(query)))) {
    const used = projectDirectory(from)

    if (configured.has(used)) {
      dirs.add(used)
    }

    for (let dir = from; !configured.has(dir) && dirname(dir) !== dir;) {
      for (const name of PROJECT_FILES) {
        candidates.add(join(dir, name))
      }

      dir = dirname(dir)
    }
  }

  return {
    dirs: [...dirs].sort(),
    unused: [...configured].filter((dir) => !dirs.has(dir)).sort(),
    candidates: [...candidates]
  }
})

/** A Deferred that already holds `session`, so waiters and `closeSessions` treat it like any other. */
function settled(session: Session): Deferred.Deferred<Session, ReyloError> {
  const deferred = Deferred.makeUnsafe<Session, ReyloError>()

  Deferred.doneUnsafe(deferred, Exit.succeed(session))

  return deferred
}

/**
 * What TypeScript caches a project file's queries by, and the files that invalidate them. The
 * session is registered in `sessions` as soon as it opens, so a failure elsewhere can close it.
 */
const configOf = Effect.fn("Mapper.config")(function* (
  dir: string,
  sessions: Map<string, Deferred.Deferred<Session, ReyloError>>
) {
  const resolved = yield* exclusive(
    Effect.map(anyEngineFor(dir), (hostEngine) => resolveProject(hostEngine, dir))
  )

  const found =
    resolved.schema === undefined ? undefined : yield* schemaFiles(resolved.root, resolved.schema)

  // Uninterruptible so a sibling's failure cannot leave this session open and unregistered.
  const opened = yield* Effect.uninterruptible(
    exclusive(
      Effect.tap(Session.open(dir), (session) =>
        Effect.sync(() => {
          sessions.set(dir, settled(session))
        })
      )
    )
  )

  // TypeScript caches by configIdentity, so it carries the fingerprint for migrations to invalidate.
  const live = yield* exclusive(opened.schema)

  const schema =
    found === undefined ? null : yield* schemaText(resolved.root, found, resolved.dialect)

  return {
    identity: [
      resolved.file ?? null,
      resolved.dialect,
      resolved.strictParams,
      resolved.allowNestedArrays,
      resolved.integers ?? null,
      resolved.postgresNumbers ?? null,
      resolved.retryReads ?? null,
      resolved.resultNames ?? null,
      resolved.url ?? null,
      resolved.offline,
      resolved.error ?? null,
      schema,
      live.value ?? null,
      live.error ?? null
    ],
    schemaFiles: found?.files ?? [],
    watchedFiles: yield* watchFiles(resolved)
  }
})

/** The schema files of a project file no query uses: they are still not queries. */
const unusedConfig = Effect.fn("Mapper.unusedConfig")(function* (dir: string) {
  const resolved = yield* exclusive(
    Effect.map(anyEngineFor(dir), (hostEngine) =>
      resolveProject(hostEngine, dir, { checkOnly: true })
    )
  )

  const found =
    resolved.schema === undefined ? undefined : yield* schemaFiles(resolved.root, resolved.schema)

  return { schemaFiles: found?.files ?? [], watchedFiles: resolved.watched }
})

const openProject = Effect.fn("Mapper.openProject")(function* ({
  projectHandle,
  configFileName,
  options
}: (typeof OpenProjectRequest)["Type"]) {
  const projectDir = dirname(configFileName)

  const optionDiagnostics = (Predicate.isObject(options) ? Object.keys(options) : []).map(
    (key) => ({
      path: [key],
      messageText: `@chr33s/effected-reylo reads its settings from .reylo.yaml, not from the content mapper's options; move "${key}" there.`,
      code: 104
    })
  )

  yield* closeProject(projectHandle)

  const { dirs, unused, candidates } = yield* configDirectories(projectDir)
  const sessions = new Map<string, Deferred.Deferred<Session, ReyloError>>()

  // Every directory resolves before the project is registered, so a transform never waits on a
  // session nothing will open, and a schema file is known before any query is transformed.
  const configs = yield* Effect.forEach(dirs, (dir) => configOf(dir, sessions), {
    concurrency: "unbounded"
  }).pipe(Effect.onError(() => closeSessions(sessions.values())))

  const others = yield* Effect.forEach(unused, unusedConfig, { concurrency: "unbounded" }).pipe(
    Effect.onError(() => closeSessions(sessions.values()))
  )

  const known = [...configs, ...others]

  projects.set(projectHandle, {
    sessions,
    schemaFiles: new Set(known.flatMap((config) => config.schemaFiles).map(normalizePath))
  })

  const configIdentity = createHash("sha1")
    .update(JSON.stringify([configs.map((config) => config.identity), TARGET]))
    .digest("hex")

  const watchedFiles = [
    ...new Set([...known.flatMap((config) => config.watchedFiles), ...candidates])
  ]

  return { configIdentity, watchedFiles, optionDiagnostics }
})

const transform = Effect.fn("Mapper.transform")(function* ({
  fileName,
  content: sql,
  projectHandle
}: (typeof TransformRequest)["Type"]) {
  const project = projects.get(projectHandle)

  if (project === undefined) {
    const message =
      "The content mapper has no project for this file; restart the TypeScript server."

    const emitted = unsupportedModule(message)

    return {
      extension: ".ts" as const,
      ...reportDiagnostics([diag(message, 0, 1, 9)]),
      text: emitted,
      mappings: mapToStatement(emitted, sql)
    }
  }

  if (
    PROJECT_FILES.some(
      (name) => fileName === name || fileName.endsWith(`/${name}`) || fileName.endsWith(`\\${name}`)
    )
  ) {
    const dir = resolve(dirname(fileName))
    const resolved = yield* exclusive(
      Effect.map(anyEngineFor(dir), (hostEngine) =>
        resolveProject(hostEngine, dir, {
          checkOnly: !project.sessions.has(dir)
        })
      )
    )

    return {
      extension: ".ts" as const,
      ...reportDiagnostics(
        resolved.error === undefined ? [] : [diag(redactSecrets(resolved.error), 0, 1, 11)]
      ),
      text: "export {};\n",
      mappings: []
    }
  }

  if (project.schemaFiles.has(normalizePath(fileName))) {
    return { extension: ".ts" as const, diagnostics: [], text: "export {};\n", mappings: [] }
  }

  const dir = projectDirectory(dirname(fileName))
  let session = project.sessions.get(dir)

  // A project file added since openProject: owned here, so closeProject still releases it. Its
  // own files are watched from the next openProject, which a change to the query also triggers.
  if (session === undefined) {
    const opening = yield* Deferred.make<Session, ReyloError>()

    project.sessions.set(dir, opening)
    yield* Deferred.into(exclusive(Session.open(dir)), opening)
    session = opening
  }

  const pending = session

  const opened = yield* Deferred.await(pending).pipe(
    // A failed open is not kept: the next transform tries again, once the project file is fixed.
    Effect.tapError(() =>
      Effect.sync(() => {
        if (project.sessions.get(dir) === pending) {
          project.sessions.delete(dir)
        }
      })
    )
  )

  const emitted = yield* emitModule(fileName, sql, opened)

  return {
    extension: ".ts" as const,
    ...reportDiagnostics(
      emitted.diagnostics.map((item) =>
        diag(redactSecrets(item.message), item.start, item.length, item.code)
      )
    ),
    text: emitted.code,
    mappings: mapToStatement(emitted.code, sql)
  }
})

serve({
  initialize(params) {
    const requested = Schema.decodeUnknownSync(InitializeRequest)(params)?.protocolVersion
    const protocolVersion = Predicate.isNumber(requested) ? requested : 1

    return {
      protocolVersion,
      // oxlint-disable-next-line unicorn/text-encoding-identifier-case
      positionEncoding: "utf-8",
      diagnosticSource: "@chr33s/effected-reylo"
    }
  },
  // Each request is parsed at this boundary; a malformed one is a JSON-RPC error.
  openProject: (params) =>
    host.runPromise(
      Effect.flatMap(Schema.decodeUnknownEffect(OpenProjectRequest)(params), (request) =>
        withProjectLock(request.projectHandle, openProject(request))
      )
    ),
  transform: (params) =>
    host.runPromise(
      Effect.flatMap(Schema.decodeUnknownEffect(TransformRequest)(params), (request) =>
        withProjectLock(request.projectHandle, transform(request))
      )
    ),
  closeProject: (params) =>
    host.runPromise(
      Effect.flatMap(Schema.decodeUnknownEffect(CloseProjectRequest)(params), (request) =>
        withProjectLock(request.projectHandle, Effect.as(closeProject(request.projectHandle), {}))
      )
    )
})

/** The schema fingerprint, or the reason it cannot be taken, for `configIdentity`. */
const schemaText = (root: string, found: SchemaFiles, dialect: Dialect) =>
  found.error !== undefined
    ? Effect.succeed(found.error)
    : schemaFingerprint(root, found.files, dialect).pipe(
        Effect.catch((error) => Effect.succeed(error.message))
      )

function diag(messageText: string, start: number, length: number, code: number) {
  return { messageText, start, length, code }
}

function isAsciiWhitespace(byte: number): boolean {
  return (
    byte === 0x20 ||
    byte === 0x09 ||
    byte === 0x0a ||
    byte === 0x0d ||
    byte === 0x0b ||
    byte === 0x0c
  )
}

/** Maps the virtual module onto the statement so go-to-definition opens the `.sql` file. */
function mapToStatement(text: string, sql: string): Array<Array<number>> {
  const bytes = Buffer.from(sql, "utf8")
  let start = 0
  let end = bytes.length

  while (start < end && isAsciiWhitespace(bytes[start] ?? 0)) {
    start++
  }

  while (end > start && isAsciiWhitespace(bytes[end - 1] ?? 0)) {
    end--
  }
  const ATOM = 1
  const DEFINITION = 8
  const TYPE_DEFINITION = 16
  const IMPLEMENTATION = 32

  return [
    [
      0,
      Buffer.byteLength(text),
      start,
      Math.max(1, end - start),
      ATOM,
      DEFINITION | TYPE_DEFINITION | IMPLEMENTATION
    ]
  ]
}
