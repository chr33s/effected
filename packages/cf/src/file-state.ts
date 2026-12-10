import { Effect, FileSystem, Layer, Option, Path, Schema } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { LockContention, StateConflict, StateError } from "./errors.ts"
import {
  StateResources,
  StateStore,
  checkKey,
  checkTtl,
  emptySnapshot,
  ioError,
  lockedError,
  malformed,
  now,
  randomId,
  sortResources
} from "./state-model.ts"
import type { ClaimedName, StageKey, StateResource, StateStoreApi } from "./state-model.ts"

const StateFile = Schema.Struct({
  app: Schema.String,
  stage: Schema.String,
  version: Schema.String,
  resources: StateResources
})

const LockFile = Schema.Struct({
  owner: Schema.String,
  expiresAt: Schema.Finite
})
type LockFile = typeof LockFile.Type
type StateFile = typeof StateFile.Type

const StateFileJson = Schema.fromJsonString(StateFile)
const LockFileJson = Schema.fromJsonString(LockFile)
const decodeStateFile = Schema.decodeUnknownEffect(StateFileJson)
const encodeStateFile = Schema.encodeEffect(StateFileJson)
const decodeLockFile = Schema.decodeUnknownOption(LockFileJson)
const encodeLockFile = Schema.encodeEffect(LockFileJson)

const makeFileStateStore = Effect.fnUntraced(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.join(cwd, ".effected-cf")
  const stateFile = (key: StageKey) => path.join(root, key.app, `${key.stage}.json`)
  const lockFile = (key: StageKey) => path.join(root, key.app, `${key.stage}.lock`)

  const readOptional = (file: string): Effect.Effect<Option.Option<string>, PlatformError> =>
    fs.readFileString(file).pipe(
      Effect.asSome,
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone)
    )

  const removeOptional = (file: string) =>
    fs.remove(file).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.void))

  const writeAtomic = Effect.fnUntraced(function* (file: string, body: string) {
    yield* fs.makeDirectory(path.dirname(file), { recursive: true })
    const temp = `${file}.${yield* randomId}.tmp`
    yield* fs.writeFileString(temp, body).pipe(
      Effect.andThen(fs.rename(temp, file)),
      Effect.onError(() => removeOptional(temp).pipe(Effect.ignore))
    )
  })

  const readSnapshot = Effect.fnUntraced(function* (key: StageKey) {
    const text = yield* readOptional(stateFile(key)).pipe(Effect.mapError(ioError))
    if (Option.isNone(text)) {
      return Option.none<StateFile>()
    }
    const file = yield* decodeStateFile(text.value).pipe(
      Effect.mapError(malformed(`state file for ${key.app}/${key.stage}`))
    )
    return Option.some(file)
  })

  const read = Effect.fn("FileStateStore.read")(function* (key: StageKey) {
    yield* checkKey(key)
    return Option.match(yield* readSnapshot(key), {
      onNone: () => emptySnapshot,
      onSome: (file) => ({ resources: file.resources, version: file.version })
    })
  })

  const write = Effect.fn("FileStateStore.write")(function* (
    key: StageKey,
    resources: ReadonlyArray<StateResource>,
    expected: string | undefined
  ) {
    yield* checkKey(key)
    const current = yield* readSnapshot(key)
    const currentVersion = Option.getOrUndefined(Option.map(current, (file) => file.version))
    if (currentVersion !== expected) {
      return yield* new StateConflict({
        message: `state for ${key.app}/${key.stage} changed since it was read`
      })
    }
    const version = yield* randomId
    const body = yield* encodeStateFile({
      app: key.app,
      stage: key.stage,
      version,
      resources: sortResources(resources)
    }).pipe(Effect.mapError(malformed(`state for ${key.app}/${key.stage}`)))
    yield* writeAtomic(stateFile(key), `${body}\n`).pipe(Effect.mapError(ioError))
    return version
  })

  const readLock = (file: string) =>
    readOptional(file).pipe(
      Effect.map(Option.map((text) => ({ text, lock: decodeLockFile(text) })))
    )

  /** Moves the lock aside if unchanged since read, so one caller wins. Otherwise restores it and returns the holder. */
  const claimLock = Effect.fnUntraced(function* (file: string, expected: string) {
    const aside = `${file}.${yield* randomId}.old`
    const moved = yield* fs.rename(file, aside).pipe(
      Effect.as(true),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false))
    )
    if (!moved) {
      return Option.none<LockFile>()
    }
    const text = yield* fs.readFileString(aside)
    if (text === expected) {
      yield* removeOptional(aside)
      return Option.none<LockFile>()
    }
    yield* fs
      .link(aside, file)
      .pipe(Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.void))
    yield* removeOptional(aside)
    const time = yield* now
    return Option.some(
      Option.getOrElse(decodeLockFile(text), () => ({ owner: "another apply", expiresAt: time }))
    )
  })

  /** `link` makes a new lock appear whole. A stale one is claimed through {@link claimLock}. */
  const takeLock = Effect.fnUntraced(function* (file: string, owner: string, expiresAt: number) {
    const body = yield* encodeLockFile({ owner, expiresAt }).pipe(
      Effect.mapError(malformed("lock file"))
    )
    yield* fs.makeDirectory(path.dirname(file), { recursive: true }).pipe(Effect.mapError(ioError))
    const temp = `${file}.${yield* randomId}.tmp`
    yield* fs.writeFileString(temp, body).pipe(Effect.mapError(ioError))
    const attempt: (tries: number) => Effect.Effect<Option.Option<LockFile>, StateError> =
      Effect.fnUntraced(function* (tries: number) {
        if (tries === 0) {
          return yield* new StateError({ reason: new LockContention({}) })
        }
        const linked = yield* fs.link(temp, file).pipe(
          Effect.as(true),
          Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.succeed(false)),
          Effect.mapError(ioError)
        )
        if (linked) {
          return Option.none<LockFile>()
        }
        const current = yield* readLock(file).pipe(Effect.mapError(ioError))
        if (Option.isNone(current)) {
          return yield* attempt(tries - 1)
        }
        const time = yield* now
        const held = Option.filter(
          current.value.lock,
          (lock) => lock.owner !== owner && lock.expiresAt >= time
        )
        if (Option.isSome(held)) {
          return held
        }
        const replaced = yield* claimLock(file, current.value.text).pipe(Effect.mapError(ioError))
        return Option.isSome(replaced) ? replaced : yield* attempt(tries - 1)
      })
    return yield* attempt(8).pipe(Effect.ensuring(removeOptional(temp).pipe(Effect.ignore)))
  })

  const lock = Effect.fn("FileStateStore.lock")(function* (
    key: StageKey,
    owner: string,
    ttlMs: number
  ) {
    yield* checkKey(key)
    yield* checkTtl(ttlMs)
    const expiresAt = (yield* now) + ttlMs
    const held = yield* takeLock(lockFile(key), owner, expiresAt)
    if (Option.isSome(held)) {
      return yield* lockedError(key, held.value.owner, held.value.expiresAt)
    }
  })

  const unlock = Effect.fn("FileStateStore.unlock")(function* (key: StageKey, owner: string) {
    yield* checkKey(key)
    const file = lockFile(key)
    const current = yield* readLock(file).pipe(Effect.mapError(ioError))
    if (
      Option.isSome(current) &&
      Option.exists(current.value.lock, (held) => held.owner === owner)
    ) {
      yield* claimLock(file, current.value.text).pipe(Effect.mapError(ioError))
    }
  })

  const forceUnlock = Effect.fn("FileStateStore.forceUnlock")(function* (key: StageKey) {
    yield* checkKey(key)
    yield* removeOptional(lockFile(key)).pipe(Effect.mapError(ioError))
  })

  /** A missing root has no apps. Any other failure means names cannot be checked, so it fails. */
  const listApps = fs.readDirectory(root).pipe(
    Effect.catchReason("PlatformError", "NotFound", () =>
      Effect.succeed<ReadonlyArray<string>>([])
    ),
    Effect.mapError(ioError)
  )

  /** An entry that is gone, or is a file rather than a directory, holds no state. */
  const listStages = (app: string) =>
    fs.readDirectory(path.join(root, app)).pipe(
      Effect.catchReasons("PlatformError", {
        NotFound: () => Effect.succeed<ReadonlyArray<string>>([]),
        BadResource: () => Effect.succeed<ReadonlyArray<string>>([])
      }),
      Effect.mapError(ioError)
    )

  const claimed = Effect.fn("FileStateStore.claimed")(function* (key: StageKey) {
    const names: Array<ClaimedName> = []
    for (const app of yield* listApps) {
      for (const name of yield* listStages(app)) {
        if (!name.endsWith(".json")) {
          continue
        }
        const stage = name.slice(0, -".json".length)
        if (app === key.app && stage === key.stage) {
          continue
        }
        const file = yield* readSnapshot({ app, stage }).pipe(
          Effect.catchReason(
            "@chr33s/effected-cf/StateError",
            "Malformed",
            () => Effect.succeedNone
          )
        )
        for (const resource of Option.match(file, {
          onNone: () => [],
          onSome: (state) => state.resources
        })) {
          names.push({ app, stage, kind: resource.kind, physicalName: resource.physicalName })
        }
      }
    }
    return names
  })

  const store: StateStoreApi = {
    read,
    write,
    lock,
    unlock,
    forceUnlock,
    claimed,
    reserved: []
  }
  return store
})

/** State under `<cwd>/.effected-cf`, for one machine. Needs `FileSystem` and `Path`. */
export const layer = (cwd = ".") => Layer.effect(StateStore, makeFileStateStore(cwd))
