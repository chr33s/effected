import { statSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FiberHandle,
  FiberSet,
  FileSystem,
  MutableHashMap,
  MutableHashSet,
  MutableRef,
  Option,
  Predicate,
  Ref,
  Schedule,
  Schema,
  Scope,
  Semaphore,
  Stream
} from "effect"
import type { PlatformError } from "effect/PlatformError"
import type { ReyloError, Session } from "./analysis.ts"
import { describeCause } from "./schema-postgres.ts"
import { catalogOwnedSession, closeOwnedSession, emitModule, openOwnedSession } from "./emit.ts"
import type { EmittedModule } from "./emit.ts"
import { host } from "./host.ts"
import type { HostServices } from "./host.ts"
import { PROJECT_FILES, sqlitePath } from "./reylo.ts"
import { projectDirectory } from "./analysis.ts"
import { schemaFiles } from "./schema-files.ts"

const ATTEMPTS = 5
const DEBOUNCE = "40 millis"
const SQLITE_POLL = "100 millis"

export type Compilation = {
  readonly sql: string
  readonly emitted: EmittedModule
  /** Live SQLite file, when this project analyzes one. Vite must not watch it directly. */
  readonly sqlite?: string | undefined
}

export type InvalidateQueries = (paths: ReadonlyArray<string>) => void

export class SqlReadError extends Schema.TaggedError<
  SqlReadError,
  { readonly brand: unique symbol }
>("@chr33s/effected-reylo/SqlReadError")("SqlReadError", {
  path: Schema.String,
  cause: Schema.Defect()
}) {
  override get message(): string {
    return `Failed to read SQL file ${this.path}: ${describeCause(this.cause)}`
  }
}

/** `compile` was called after `close`. */
export class AnalysisClosed extends Schema.TaggedError<
  AnalysisClosed,
  { readonly brand: unique symbol }
>("@chr33s/effected-reylo/AnalysisClosed")("AnalysisClosed", {}) {
  override get message(): string {
    return "@chr33s/effected-reylo analysis is closed"
  }
}

/** The SQL, the session, or the catalog moved while an attempt was in flight. */
class InputsChanged extends Schema.TaggedError<InputsChanged, { readonly brand: unique symbol }>(
  "@chr33s/effected-reylo/InputsChanged"
)("InputsChanged", {}) {}

export class UnsettledAnalysis extends Schema.TaggedError<
  UnsettledAnalysis,
  { readonly brand: unique symbol }
>("@chr33s/effected-reylo/UnsettledAnalysis")("UnsettledAnalysis", { path: Schema.String }) {
  override get message(): string {
    return `@chr33s/effected-reylo could not settle analysis for ${this.path} because its inputs kept changing`
  }
}

type ProjectWatch = {
  /** Resolved configuration root; the containing map uses the query package's session key. */
  readonly root: string
  readonly watched: ReadonlyArray<string>
  readonly watchDirs: ReadonlyArray<string>
  readonly schema: ReadonlyArray<string> | undefined
  readonly schemaFiles: MutableRef.MutableRef<ReadonlyArray<string>>
  readonly sqlite: string | undefined
  /** `undefined` until a catalog has been read; `null` when the session cannot read one. */
  readonly catalog: MutableRef.MutableRef<string | null | undefined>
  readonly queries: MutableHashSet.MutableHashSet<string>
}

type Primitives = {
  readonly scope: Scope.Closeable
  readonly inflight: FiberSet.FiberSet<unknown, unknown>
  readonly debounce: FiberHandle.FiberHandle<void, never>
  readonly retiring: FiberHandle.FiberHandle<void, never>
  readonly lifecycle: Semaphore.Semaphore
  readonly fs: FileSystem.FileSystem
}

const norm = (value: string) => value.replaceAll("\\", "/")

const normDir = (value: string) => {
  const normalized = norm(value)
  return normalized.endsWith("/") ? normalized : `${normalized}/`
}

type OpeningSession = {
  readonly revision: number
  readonly deferred: Deferred.Deferred<Session, ReyloError>
}

/** Sessions, watches, and revisions for one Vite environment instance. */
export class AnalysisOwner {
  invalidate: InvalidateQueries | undefined
  readonly #watch: boolean
  readonly #scope: Scope.Closeable
  /** Compiles and flushes in flight. Close and release wait for it to empty. */
  readonly #inflight: FiberSet.FiberSet<unknown, unknown>
  /** The pending debounce sleep, bounded from its first event. The flush itself runs tracked. */
  readonly #debounce: FiberHandle.FiberHandle<void, never>
  readonly #scheduled = MutableRef.make(false)
  /** One waiter that closes retired sessions once nothing is in flight. */
  readonly #retire: FiberHandle.FiberHandle<void, never>
  /** Close and release run one at a time. */
  readonly #lifecycle: Semaphore.Semaphore
  /** Watcher reconciliation runs one pass at a time so concurrent projects cannot close each other's watchers. */
  readonly #watcherSync = Semaphore.makeUnsafe(1)
  readonly #fs: FileSystem.FileSystem
  readonly #accepting = MutableRef.make(true)
  readonly #closed = MutableRef.make(false)
  readonly #closedTask = MutableRef.make(Option.none<Promise<void>>())
  readonly #queued = MutableHashSet.empty<string>()
  readonly #revisions = MutableHashMap.empty<string, number>()
  readonly #sessions = MutableHashMap.empty<string, Session>()
  /** Weak on purpose: a session's identity is forgotten with the session. */
  readonly #sqliteIdentities = new WeakMap<Session, string | undefined>()
  readonly #opening = MutableHashMap.empty<string, OpeningSession>()
  readonly #retiring = MutableHashSet.empty<Session>()
  /** Weak on purpose: closed sessions must not be retained by the guard. */
  readonly #closedSessions = new WeakSet<Session>()
  readonly #projects = MutableHashMap.empty<string, ProjectWatch>()
  readonly #queries = MutableHashMap.empty<string, string>()
  readonly #seen = MutableHashMap.empty<string, string>()
  readonly #watchers = MutableHashMap.empty<string, Scope.Closeable>()
  readonly #sqliteWatchers = MutableHashMap.empty<string, Scope.Closeable>()
  readonly #watchersDirty = MutableRef.make(true)

  constructor(watchFiles: boolean) {
    this.#watch = watchFiles

    const primitives: Primitives = host.runSync(
      Effect.gen(function* () {
        const scope = yield* Scope.make()
        const inflight = yield* FiberSet.make().pipe(Scope.provide(scope))
        const debounce = yield* FiberHandle.make<void, never>().pipe(Scope.provide(scope))
        const retiring = yield* FiberHandle.make<void, never>().pipe(Scope.provide(scope))
        const lifecycle = yield* Semaphore.make(1)
        const fs = yield* FileSystem.FileSystem

        return { scope, inflight, debounce, retiring, lifecycle, fs }
      })
    )

    this.#scope = primitives.scope
    this.#inflight = primitives.inflight
    this.#debounce = primitives.debounce
    this.#retire = primitives.retiring
    this.#lifecycle = primitives.lifecycle
    this.#fs = primitives.fs
  }

  compile(path: string): Promise<Compilation> {
    return host.runPromise(this.#tracked(this.#compile(path)))
  }

  /** A filesystem or Vite watch event. Ignored once the owner is closed. */
  note(path: string): void {
    if (!this.#accepting.current || !this.#watch || this.#ignored(path)) {
      return
    }

    MutableHashSet.add(this.#queued, path)

    if (this.#scheduled.current) {
      return
    }

    this.#scheduled.current = true
    host.runFork(FiberHandle.run(this.#debounce, this.#flushLater))
  }

  releaseIteration(): Promise<void> {
    const closed = this.#closedTask.current

    if (Option.isSome(closed)) {
      return closed.value
    }

    return host.runPromise(
      this.#lifecycle.withPermits(1)(
        Effect.suspend(() => {
          if (this.#closed.current) {
            return Effect.void
          }

          return Effect.andThen(this.#drain, this.#closeSessions)
        })
      )
    )
  }

  close(): Promise<void> {
    const closed = this.#closedTask.current

    if (Option.isSome(closed)) {
      return closed.value
    }

    this.#accepting.current = false
    this.#closed.current = true

    const closing = host.runPromise(
      Effect.gen({ self: this }, function* () {
        yield* FiberHandle.clear(this.#debounce)
        yield* this.#stopWatchers

        yield* this.#lifecycle.withPermits(1)(
          Effect.gen({ self: this }, function* () {
            yield* this.#drain
            yield* this.#stopWatchers
            yield* this.#closeSessions
            MutableHashMap.clear(this.#projects)
            MutableHashMap.clear(this.#queries)
            MutableHashSet.clear(this.#queued)
          })
        )

        yield* Scope.close(this.#scope, Exit.void)
      })
    )

    this.#closedTask.current = Option.some(closing)

    return closing
  }

  /** Run work the owner accounts for, so close and release can wait for it. */
  #tracked<A, E>(
    effect: Effect.Effect<A, E, HostServices>
  ): Effect.Effect<A, E | AnalysisClosed, HostServices> {
    return Effect.suspend((): Effect.Effect<A, E | AnalysisClosed, HostServices> => {
      if (!this.#accepting.current) {
        return Effect.fail(new AnalysisClosed())
      }

      return FiberSet.run(this.#inflight, effect).pipe(
        Effect.flatMap(Fiber.join),
        Effect.ensuring(
          // Retired sessions close once nothing is in flight; one waiter is enough.
          FiberHandle.run(this.#retire, this.#closeRetiringWhenIdle, { onlyIfMissing: true })
        )
      )
    })
  }

  get #drain(): Effect.Effect<void> {
    return FiberSet.awaitEmpty(this.#inflight)
  }

  /** Repeats until none remain, so a session retired during a pass is not left for the next compile. */
  get #closeRetiringWhenIdle(): Effect.Effect<void, never, HostServices> {
    const pass = Effect.andThen(this.#drain, this.#lifecycle.withPermits(1)(this.#closeRetiring))

    return Effect.repeat(pass, { while: () => MutableHashSet.size(this.#retiring) > 0 })
  }

  /**
   * After the debounce, take the queued paths and flush them in a tracked fiber of their own,
   * so an event that arrives during the flush schedules the next one instead of being held.
   */
  get #flushLater(): Effect.Effect<void, never, HostServices> {
    const takeAndFlush = Effect.suspend(() => {
      this.#scheduled.current = false

      if (!this.#accepting.current) {
        return Effect.void
      }
      const paths = [...this.#queued]

      MutableHashSet.clear(this.#queued)

      return Effect.forkIn(
        this.#tracked(this.#flush(paths)).pipe(
          Effect.catchTag("AnalysisClosed", () => Effect.void),
          // Nothing joins this fiber, so a failure must be reported here or it is lost. An
          // interruption is the owner closing, not a failure.
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterrupts(cause),
            (cause) =>
              Effect.sync(() => {
                process.emitWarning(
                  `@chr33s/effected-reylo could not process file events: ${Cause.pretty(cause)}`,
                  {
                    code: "REYLO_WATCH_ERROR"
                  }
                )
              })
          )
        ),
        this.#scope
      )
    })

    return Effect.sleep(DEBOUNCE).pipe(
      // Once paths are taken they must reach a flush, so the fork cannot be interrupted away.
      Effect.andThen(Effect.uninterruptible(takeAndFlush)),
      Effect.asVoid
    )
  }

  #compile(path: string): Effect.Effect<Compilation, CompileError, HostServices> {
    const from = dirname(path)

    return Effect.gen({ self: this }, function* () {
      const sql = yield* Ref.make(yield* this.#readSql(path))

      const attempt = Effect.gen({ self: this }, function* () {
        const root = projectDirectory(from)
        const revision = this.#revision(root)
        const session = yield* this.#session(root)

        if (this.#revision(root) !== revision || projectDirectory(from) !== root) {
          return yield* new InputsChanged()
        }

        const expected = yield* Ref.get(sql)
        const latest = yield* this.#readSql(path)

        if (latest !== expected) {
          yield* Ref.set(sql, latest)

          return yield* new InputsChanged()
        }

        const sqlite = sqliteDatabase(session.project)
        const before = sqlite === undefined ? undefined : yield* catalogOwnedSession(session)
        const emitted = yield* emitModule(path, expected, session)

        if (this.#revision(root) !== revision) {
          return yield* new InputsChanged()
        }

        const after = yield* this.#readSql(path)

        if (after !== expected) {
          yield* Ref.set(sql, after)

          return yield* new InputsChanged()
        }

        let catalog: string | null | undefined = Option.getOrUndefined(
          Option.map(MutableHashMap.get(this.#projects, root), (project) => project.catalog.current)
        )

        if (sqlite !== undefined) {
          catalog = yield* catalogOwnedSession(session)

          if ((yield* fileIdentity(this.#fs, sqlite)) !== this.#sqliteIdentities.get(session)) {
            this.#bump(root, true)

            return yield* new InputsChanged()
          }
        }

        if (this.#revision(root) !== revision) {
          return yield* new InputsChanged()
        }

        const previous = Option.getOrUndefined(MutableHashMap.get(this.#projects, root))

        if (previous?.catalog.current !== undefined && catalog !== previous.catalog.current) {
          // A compile can beat the debounced database watcher. Do not let it
          // advance the baseline while older query contracts remain installed.
          previous.catalog.current = catalog
          this.#bump(root, false)
          this.#notify(previous.queries)

          // The DDL may also have landed between this emission and the catalog read.
          return yield* new InputsChanged()
        }

        // The first compilation has no stored baseline. Verify the catalog on
        // both sides of emission so DDL cannot pair an old contract with a new one.
        if (sqlite !== undefined && before !== catalog) {
          return yield* new InputsChanged()
        }

        yield* this.#remember(root, path, session, emitted, expected, catalog)

        return { sql: expected, emitted, sqlite } satisfies Compilation
      })

      return yield* attempt.pipe(
        Effect.retry({ while: Predicate.isTagged("InputsChanged"), times: ATTEMPTS - 1 }),
        Effect.catchTag("InputsChanged", () => new UnsettledAnalysis({ path }))
      )
    })
  }

  #session(root: string): Effect.Effect<Session, ReyloError, HostServices> {
    return Effect.gen({ self: this }, function* () {
      const existing = Option.getOrUndefined(MutableHashMap.get(this.#sessions, root))

      if (existing !== undefined) {
        const sqlite = sqliteDatabase(existing.project)

        if (
          sqlite === undefined ||
          (yield* fileIdentity(this.#fs, sqlite)) === this.#sqliteIdentities.get(existing)
        ) {
          return existing
        }

        // An open SQLite connection follows its inode across an atomic replacement.
        this.#bump(root, true)
      }

      const revision = this.#revision(root)
      const pending = MutableHashMap.get(this.#opening, root)

      if (Option.isSome(pending) && pending.value.revision === revision) {
        return yield* Deferred.await(pending.value.deferred)
      }

      const opening: OpeningSession = {
        revision,
        deferred: yield* Deferred.make<Session, ReyloError>()
      }

      MutableHashMap.set(this.#opening, root, opening)

      const open = Effect.gen({ self: this }, function* () {
        const session = yield* openOwnedSession(root)
        const sqlite = sqliteDatabase(session.project)
        const identity = sqlite === undefined ? undefined : yield* fileIdentity(this.#fs, sqlite)

        if (this.#revision(root) !== revision || !this.#accepting.current) {
          MutableHashSet.add(this.#retiring, session)

          return session
        }

        const current = MutableHashMap.get(this.#sessions, root)

        if (Option.isSome(current)) {
          MutableHashSet.add(this.#retiring, session)

          return current.value
        }

        if (sqlite !== undefined) {
          this.#sqliteIdentities.set(session, identity)
        }

        MutableHashMap.set(this.#sessions, root, session)

        return session
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (Option.contains(MutableHashMap.get(this.#opening, root), opening)) {
              MutableHashMap.remove(this.#opening, root)
            }
          })
        )
      )

      yield* Deferred.into(open, opening.deferred)

      return yield* Deferred.await(opening.deferred)
    })
  }

  #remember(
    key: string,
    path: string,
    session: Session,
    emitted: EmittedModule,
    sql: string,
    catalog: string | null | undefined
  ): Effect.Effect<void, PlatformError, HostServices> {
    return Effect.gen({ self: this }, function* () {
      const project = session.project
      const root = project.root
      // Resolve schema files before touching shared state so concurrent compiles do not overwrite `queries`.
      let files: ReadonlyArray<string> = []

      if (project.schema !== undefined) {
        const snap =
          session.schemaSnapshot === undefined ? Option.none() : yield* session.schemaSnapshot

        files = Option.isSome(snap)
          ? snap.value.files
          : (yield* schemaFiles(root, project.schema)).files
      }

      const previousKey = MutableHashMap.get(this.#queries, path)

      if (Option.isSome(previousKey) && previousKey.value !== key) {
        const oldProject = MutableHashMap.get(this.#projects, previousKey.value)

        if (Option.isSome(oldProject)) {
          MutableHashSet.remove(oldProject.value.queries, path)
        }
      }

      const previous = MutableHashMap.get(this.#projects, key)

      const queries = Option.match(previous, {
        onNone: () => MutableHashSet.empty<string>(),
        onSome: (entry) => entry.queries
      })

      const watchDirs = emitted.watchDirs ?? []
      const sqlite = sqliteDatabase(project)

      const watchChanged =
        Option.isNone(previous) ||
        previous.value.root !== root ||
        previous.value.sqlite !== sqlite ||
        !samePaths(previous.value.watched, emitted.watch) ||
        !samePaths(previous.value.watchDirs, watchDirs)

      MutableHashSet.add(queries, path)
      MutableHashMap.set(this.#queries, path, key)
      MutableHashMap.set(this.#seen, path, sql)
      MutableHashMap.set(this.#projects, key, {
        root,
        watched: emitted.watch,
        watchDirs,
        schema: project.schema,
        schemaFiles: MutableRef.make(files),
        sqlite,
        catalog: MutableRef.make(catalog),
        queries
      })

      if (this.#watch && (watchChanged || this.#watchersDirty.current)) {
        yield* this.#syncWatchers
      }
    })
  }

  #bump(root: string, dropSession: boolean): void {
    MutableHashMap.set(this.#revisions, root, this.#revision(root) + 1)

    if (!dropSession) {
      return
    }

    MutableHashMap.remove(this.#opening, root)

    const session = MutableHashMap.get(this.#sessions, root)

    if (Option.isNone(session)) {
      return
    }

    MutableHashMap.remove(this.#sessions, root)
    MutableHashSet.add(this.#retiring, session.value)
  }

  #revision(root: string): number {
    return Option.getOrElse(MutableHashMap.get(this.#revisions, root), () => 0)
  }

  #flush(paths: ReadonlyArray<string>): Effect.Effect<void, never, HostServices> {
    return Effect.gen({ self: this }, function* () {
      const changed = MutableHashSet.empty<string>()
      const catalogs = MutableHashSet.empty<string>()

      for (const path of paths) {
        if (this.#ignored(path)) {
          continue
        }

        const normalizedPath = norm(path)
        let matched = false

        for (const [key, project] of this.#projects) {
          const sqlite = project.sqlite === undefined ? undefined : norm(project.sqlite)

          if (sqlite !== undefined && normalizedPath === `${sqlite}-shm`) {
            matched = true
            continue
          }

          if (
            sqlite !== undefined &&
            (normalizedPath === sqlite || normalizedPath === `${sqlite}-wal`)
          ) {
            MutableHashSet.add(catalogs, key)
            matched = true
            continue
          }

          // A nested project file added or removed under the key moves its queries to another root.
          if (
            project.watched.some((watched) => norm(watched) === normalizedPath) ||
            nestedProjectFile(key, path)
          ) {
            this.#bump(key, true)
            collect(project, changed)
            matched = true
            continue
          }

          if (yield* schemaChanged(project, path)) {
            this.#bump(key, false)
            collect(project, changed)
            matched = true
          }
        }

        if (matched) {
          continue
        }

        const directRoot = MutableHashMap.get(this.#queries, path)
        const queryKey = Option.isSome(directRoot) ? path : normalizedPath
        const root = Option.isSome(directRoot)
          ? directRoot
          : MutableHashMap.get(this.#queries, normalizedPath)

        if (Option.isNone(root)) {
          continue
        }

        const text = yield* readSqlText(this.#fs, queryKey)

        if (
          text !== undefined &&
          text === Option.getOrUndefined(MutableHashMap.get(this.#seen, queryKey))
        ) {
          continue
        }

        if (text === undefined) {
          MutableHashMap.remove(this.#seen, queryKey)
        } else {
          MutableHashMap.set(this.#seen, queryKey, text)
        }

        this.#bump(root.value, false)
        MutableHashSet.add(changed, queryKey)
      }

      for (const root of catalogs) {
        if (!(yield* this.#catalogChanged(root))) {
          continue
        }

        this.#bump(root, false)
        const project = MutableHashMap.get(this.#projects, root)

        if (Option.isSome(project)) {
          collect(project.value, changed)
        }
      }

      this.#notify(changed)
    })
  }

  #notify(changed: MutableHashSet.MutableHashSet<string>): void {
    if (!this.#watch || !this.#accepting.current || MutableHashSet.size(changed) === 0) {
      return
    }

    if (this.invalidate === undefined) {
      host.runFork(this.#stamp(changed))

      return
    }

    this.invalidate([...changed])
  }

  /** Production watch has no module graph. A timestamp bump rebuilds the query Vite already watches. */
  #stamp(paths: Iterable<string>): Effect.Effect<void> {
    const now = new Date()

    // A removed query fails the next load on its own.
    return Effect.forEach(paths, (path) => Effect.ignore(this.#fs.utimes(path, now, now)), {
      discard: true
    })
  }

  #catalogChanged(root: string): Effect.Effect<boolean, never, HostServices> {
    return Effect.gen({ self: this }, function* () {
      const found = MutableHashMap.get(this.#projects, root)

      if (Option.isNone(found) || found.value.sqlite === undefined) {
        return false
      }
      const project = found.value
      const first = Option.fromIterable(project.queries)

      if (Option.isNone(first)) {
        return true
      }

      const session = yield* this.#session(root)
      const value = yield* catalogOwnedSession(session)
      const previous = MutableRef.getAndSet(project.catalog, value)

      return previous !== undefined && value !== previous
    }).pipe(
      // A session that cannot open now is treated as changed, so its queries recompile.
      Effect.catchTag("ReyloError", () => Effect.succeed(true))
    )
  }

  #ignored(path: string): boolean {
    if (ignored(path)) {
      return true
    }

    const normalizedPath = norm(path)

    if (!normalizedPath.includes("/node_modules/")) {
      return false
    }

    if (
      MutableHashMap.has(this.#queries, path) ||
      MutableHashMap.has(this.#queries, normalizedPath)
    ) {
      return false
    }

    for (const project of MutableHashMap.values(this.#projects)) {
      if (
        project.watched.some((watched) => norm(watched) === normalizedPath) ||
        underWatch(project, normalizedPath)
      ) {
        return false
      }

      const sqlite = project.sqlite === undefined ? undefined : norm(project.sqlite)

      if (
        sqlite !== undefined &&
        (normalizedPath === sqlite ||
          normalizedPath === `${sqlite}-wal` ||
          normalizedPath === `${sqlite}-shm`)
      ) {
        return false
      }
    }

    return true
  }

  get #syncWatchers(): Effect.Effect<void, never, HostServices> {
    return this.#watcherSync.withPermits(1)(
      Effect.gen({ self: this }, function* () {
        if (this.#closed.current) {
          return
        }

        this.#watchersDirty.current = false
        const dirs = MutableHashSet.empty<string>()
        const databases = MutableHashSet.empty<string>()

        for (const project of MutableHashMap.values(this.#projects)) {
          MutableHashSet.add(dirs, yield* directoryOf(this.#fs, project.root))

          if (project.sqlite !== undefined) {
            MutableHashSet.add(dirs, yield* directoryOf(this.#fs, dirname(project.sqlite)))
            MutableHashSet.add(databases, project.sqlite)
          }

          for (const file of project.watched) {
            MutableHashSet.add(dirs, yield* directoryOf(this.#fs, dirname(file)))
          }

          for (const dir of project.watchDirs) {
            MutableHashSet.add(dirs, yield* directoryOf(this.#fs, dir))
          }
        }

        yield* this.#reconcile(this.#sqliteWatchers, databases, (database) =>
          this.#watchSqlite(database)
        )

        yield* this.#reconcile(this.#watchers, dirs, (dir) => this.#watchDirectory(dir))
      })
    )
  }

  #reconcile(
    watchers: MutableHashMap.MutableHashMap<string, Scope.Closeable>,
    wanted: MutableHashSet.MutableHashSet<string>,
    start: (key: string) => Effect.Effect<void, never, HostServices>
  ): Effect.Effect<void, never, HostServices> {
    return Effect.gen(function* () {
      // Snapshot first: the map is edited while its stale entries are closed.
      const stale = Array.from(watchers).filter(([key]) => !MutableHashSet.has(wanted, key))

      for (const [key, scope] of stale) {
        MutableHashMap.remove(watchers, key)
        yield* Scope.close(scope, Exit.void)
      }

      for (const key of wanted) {
        if (MutableHashMap.has(watchers, key)) {
          continue
        }

        yield* start(key)
      }
    })
  }

  /**
   * Recursive, so a schema file in a later-created directory still invalidates. Installed before
   * this returns, so a compile never resolves ahead of its watcher. A failed watcher warns and is
   * replaced on the next compile.
   */
  #watchDirectory(dir: string): Effect.Effect<void, never, HostServices> {
    return Effect.gen({ self: this }, function* () {
      if (this.#closed.current) {
        return
      }

      const scope = yield* Scope.make()
      const ready = yield* Deferred.make<void>()

      MutableHashMap.set(this.#watchers, dir, scope)

      const events = this.#fs.watch(dir, {
        recursive: true,
        onReady: () => {
          Deferred.doneUnsafe(ready, Exit.void)
        }
      })

      yield* Stream.runForEach(events, (event) =>
        Effect.sync(() => {
          this.note(join(dir, event.path))
        })
      ).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            if (Option.contains(MutableHashMap.get(this.#watchers, dir), scope)) {
              MutableHashMap.remove(this.#watchers, dir)
            }

            this.#watchersDirty.current = true
            reportWatchError(dir, platformMessage(error))
          })
        ),
        // A watch that fails before it is ready must still release the waiter.
        Effect.ensuring(Deferred.done(ready, Exit.void)),
        Effect.forkIn(scope)
      )

      yield* Deferred.await(ready)

      if (this.#closed.current && Option.contains(MutableHashMap.get(this.#watchers, dir), scope)) {
        MutableHashMap.remove(this.#watchers, dir)
        yield* Scope.close(scope, Exit.void)
      }
    })
  }

  /** FSEvents can omit writes to an open WAL. Poll only the two live database files. */
  #watchSqlite(database: string): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      if (this.#closed.current) {
        return
      }

      const scope = yield* Scope.make()

      MutableHashMap.set(this.#sqliteWatchers, database, scope)

      // Capture synchronously: an async baseline can miss the first WAL write.
      const files = [database, `${database}-wal`].map((path) => ({
        path,
        stamp: MutableRef.make(fileStamp(path))
      }))

      const poll = Effect.sync(() => {
        for (const file of files) {
          const stamp = fileStamp(file.path)

          if (MutableRef.getAndSet(file.stamp, stamp) !== stamp) {
            this.note(file.path)
          }
        }
      })

      yield* Effect.repeat(poll, Schedule.spaced(SQLITE_POLL)).pipe(Effect.forkIn(scope))
    })
  }

  get #stopWatchers(): Effect.Effect<void> {
    return Effect.suspend(() => {
      const scopes = [
        ...MutableHashMap.values(this.#watchers),
        ...MutableHashMap.values(this.#sqliteWatchers)
      ]

      MutableHashMap.clear(this.#watchers)
      MutableHashMap.clear(this.#sqliteWatchers)
      this.#watchersDirty.current = true

      return Effect.forEach(scopes, (scope) => Scope.close(scope, Exit.void), { discard: true })
    })
  }

  get #closeSessions(): Effect.Effect<void, never, HostServices> {
    return Effect.suspend(() => {
      const sessions = [...MutableHashMap.values(this.#sessions), ...this.#retiring]

      MutableHashMap.clear(this.#sessions)
      MutableHashSet.clear(this.#retiring)
      MutableHashMap.clear(this.#opening)

      return Effect.forEach(sessions, (session) => this.#closeSession(session), { discard: true })
    })
  }

  get #closeRetiring(): Effect.Effect<void, never, HostServices> {
    return Effect.suspend(() => {
      const sessions = [...this.#retiring]

      MutableHashSet.clear(this.#retiring)

      return Effect.forEach(sessions, (session) => this.#closeSession(session), { discard: true })
    })
  }

  #closeSession(session: Session): Effect.Effect<void, never, HostServices> {
    if (this.#closedSessions.has(session)) {
      return Effect.void
    }

    this.#closedSessions.add(session)

    return closeOwnedSession(session)
  }

  #readSql(path: string): Effect.Effect<string, SqlReadError> {
    return Effect.mapError(
      this.#fs.readFileString(path),
      (cause) => new SqlReadError({ path, cause })
    )
  }
}

type CompileError = SqlReadError | ReyloError | UnsettledAnalysis | PlatformError

/** The driver's own text when the platform wrapped one, as `fs.watch` reports `EMFILE`. */
function platformMessage(failure: PlatformError): string {
  const cause = failure.reason.cause

  return cause instanceof Error ? cause.message : failure.message
}

function reportWatchError(dir: string, message: string): void {
  process.emitWarning(`@chr33s/effected-reylo stopped watching ${dir}: ${message}`, {
    code: "REYLO_WATCH_ERROR"
  })
}

/** Device and inode, which an atomic replacement changes while the path stays the same. */
function fileIdentity(fs: FileSystem.FileSystem, path: string): Effect.Effect<string | undefined> {
  return fs.stat(path).pipe(
    Effect.map((info) => `${info.dev}:${Option.getOrUndefined(info.ino)}`),
    Effect.orElseSucceed(() => undefined)
  )
}

/**
 * A change stamp with nanosecond times. The platform `File.Info` rounds to milliseconds,
 * which can miss two WAL writes inside one millisecond, so this one reads `node:fs` directly.
 */
function fileStamp(path: string): string | undefined {
  try {
    const stat = statSync(path, { bigint: true })

    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
  } catch {
    return undefined
  }
}

function readSqlText(fs: FileSystem.FileSystem, path: string): Effect.Effect<string | undefined> {
  return Effect.orElseSucceed(fs.readFileString(path), () => undefined)
}

function sqliteDatabase(project: Session["project"]): string | undefined {
  if (project.dialect !== "sqlite" || project.schema !== undefined || project.url === undefined) {
    return undefined
  }

  const database = sqlitePath(project.url, project.root)

  if (database === ":memory:") {
    return undefined
  }

  return database
}

/** Whether `path` changed the set of schema files; the set is refreshed when it did. */
function schemaChanged(
  project: ProjectWatch,
  path: string
): Effect.Effect<boolean, never, HostServices> {
  if (project.schema === undefined) {
    return Effect.succeed(false)
  }

  const normalizedPath = norm(path)

  if (project.schemaFiles.current.some((file) => norm(file) === normalizedPath)) {
    return Effect.succeed(true)
  }

  if (!normalizedPath.endsWith(".sql") && !underWatch(project, normalizedPath)) {
    return Effect.succeed(false)
  }

  return schemaFiles(project.root, project.schema).pipe(
    Effect.map((found) => {
      if (samePaths(found.files, project.schemaFiles.current)) {
        return false
      }

      project.schemaFiles.current = found.files

      return true
    }),
    // A glob that cannot be read now is a change: the next compile reports the reason.
    Effect.orElseSucceed(() => true)
  )
}

function collect(project: ProjectWatch, changed: MutableHashSet.MutableHashSet<string>): void {
  for (const path of project.queries) {
    MutableHashSet.add(changed, path)
  }
}

function nestedProjectFile(key: string, path: string): boolean {
  const name = basename(path)

  return PROJECT_FILES.some((file) => file === name) && norm(path).startsWith(normDir(key))
}

function underWatch(project: ProjectWatch, path: string): boolean {
  const normalizedPath = norm(path)

  for (const dir of project.watchDirs) {
    const normalizedDir = norm(dir)

    if (normalizedPath === normalizedDir || normalizedPath.startsWith(normDir(normalizedDir))) {
      return true
    }
  }

  return false
}

function samePaths(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  if (left.length !== right.length) {
    return false
  }

  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) {
      return false
    }
  }

  return true
}

function ignored(path: string): boolean {
  const normalized = path.replaceAll("\\", "/")

  return (
    normalized.includes("/.reylo/") ||
    normalized.endsWith("/.reylo") ||
    normalized.includes("/.git/")
  )
}

/** The nearest existing directory at or above `path`. */
function directoryOf(fs: FileSystem.FileSystem, path: string): Effect.Effect<string> {
  const climb = (current: string): Effect.Effect<string> =>
    fs.stat(current).pipe(
      Effect.map((info) => (info.type === "Directory" ? current : dirname(current))),
      Effect.catch(() => {
        const parent = dirname(current)

        return parent === current ? Effect.succeed(path) : climb(parent)
      })
    )

  return climb(path)
}
