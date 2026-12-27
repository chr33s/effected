import { Effect, FileSystem, Layer, Option, Path, Schema } from "effect"
import { StateConflict } from "./errors.ts"
import { fileLocks, readFileOptional, removeFileOptional, writeFileAtomic } from "./fs.ts"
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

type StateFile = typeof StateFile.Type

const StateFileJson = Schema.fromJsonString(StateFile)
const decodeStateFile = Schema.decodeUnknownEffect(StateFileJson)
const encodeStateFile = Schema.encodeEffect(StateFileJson)

const makeFileStateStore = Effect.fnUntraced(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.join(cwd, ".effected-cf")
  const stateFile = (key: StageKey) => path.join(root, key.app, `${key.stage}.json`)
  const lockFile = (key: StageKey) => path.join(root, key.app, `${key.stage}.lock`)

  // Only for its owner: state names every resource and holds hashes of Hyperdrive origins.
  const writeAtomic = (file: string, body: string) => writeFileAtomic(fs, path, file, body, 0o600)

  const readSnapshot = Effect.fnUntraced(function* (key: StageKey) {
    const text = yield* readFileOptional(fs, stateFile(key)).pipe(Effect.mapError(ioError))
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

  const locks = fileLocks(fs, path)

  const lock = Effect.fn("FileStateStore.lock")(function* (
    key: StageKey,
    owner: string,
    ttlMs: number
  ) {
    yield* checkKey(key)
    yield* checkTtl(ttlMs)
    const expiresAt = (yield* now) + ttlMs
    const held = yield* locks.take(lockFile(key), owner, expiresAt)
    if (Option.isSome(held)) {
      return yield* lockedError(key, held.value.owner, held.value.expiresAt)
    }
  })

  const unlock = Effect.fn("FileStateStore.unlock")(function* (key: StageKey, owner: string) {
    yield* checkKey(key)
    yield* locks.release(lockFile(key), owner)
  })

  const forceUnlock = Effect.fn("FileStateStore.forceUnlock")(function* (key: StageKey) {
    yield* checkKey(key)
    yield* removeFileOptional(fs, lockFile(key)).pipe(Effect.mapError(ioError))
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
