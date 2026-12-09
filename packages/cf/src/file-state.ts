import { Effect, FileSystem, Layer, Option, Path, Predicate, Schema } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { StateConflict, StateError } from "./errors.ts"
import {
  StateResources,
  StateStore,
  checkKey,
  checkTtl,
  failWith,
  lockedError,
  now,
  randomId,
  sortResources
} from "./state-model.ts"
import type { ClaimedName, StageKey, StateStoreApi } from "./state-model.ts"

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

const decodeStateFile = Schema.decodeUnknownEffect(Schema.fromJsonString(StateFile))
const decodeLockFile = Schema.decodeUnknownOption(Schema.fromJsonString(LockFile))
const encodeStateFile = Schema.encodeEffect(Schema.fromJsonString(StateFile))

const isReason = (error: PlatformError, tag: "AlreadyExists" | "NotFound") =>
  Predicate.isTagged(error.reason, tag)

const makeFileStateStore = Effect.fn("effected-cf/makeFileStateStore")(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.join(cwd, ".effected-cf")
  const stateFile = (key: StageKey) => path.join(root, key.app, `${key.stage}.json`)
  const lockFile = (key: StageKey) => path.join(root, key.app, `${key.stage}.lock`)

  const readOptional = (file: string): Effect.Effect<Option.Option<string>, PlatformError> =>
    fs.readFileString(file).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) => isReason(error, "NotFound"),
        () => Effect.succeedNone
      )
    )

  const removeOptional = (file: string) =>
    fs.remove(file).pipe(
      Effect.catchIf(
        (error) => isReason(error, "NotFound"),
        () => Effect.void
      )
    )

  const writeAtomic = (file: string, body: string) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(file), { recursive: true })
      const temp = `${file}.${yield* randomId}.tmp`
      yield* fs.writeFileString(temp, body).pipe(
        Effect.andThen(fs.rename(temp, file)),
        Effect.onError(() => removeOptional(temp).pipe(Effect.ignore))
      )
    })

  const readSnapshot = (key: StageKey): Effect.Effect<Option.Option<StateFile>, StateError> =>
    readOptional(stateFile(key)).pipe(
      Effect.mapError(failWith("could not read state")),
      Effect.flatMap((text) =>
        Option.isNone(text)
          ? Effect.succeedNone
          : decodeStateFile(text.value).pipe(
              Effect.asSome,
              Effect.mapError(failWith(`state file for ${key.app}/${key.stage} is not valid`))
            )
      )
    )

  const read: StateStoreApi["read"] = (key) =>
    checkKey(key).pipe(
      Effect.andThen(readSnapshot(key)),
      Effect.map((file) =>
        Option.isNone(file)
          ? { resources: [], version: undefined }
          : { resources: file.value.resources, version: file.value.version }
      )
    )

  const write: StateStoreApi["write"] = (key, resources, expected) =>
    Effect.gen(function* () {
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
      }).pipe(Effect.mapError(failWith("could not encode state")))
      yield* writeAtomic(stateFile(key), `${body}\n`).pipe(
        Effect.mapError(failWith("could not write state"))
      )
      return version
    })

  const readLock = (
    file: string
  ): Effect.Effect<
    Option.Option<{ readonly text: string; readonly lock: Option.Option<LockFile> }>,
    PlatformError
  > =>
    readOptional(file).pipe(
      Effect.map(Option.map((text) => ({ text, lock: decodeLockFile(text) })))
    )

  /** Moves the lock aside if unchanged since read, so one caller wins. Otherwise restores it and returns the holder. */
  const claimLock = (file: string, expected: string) =>
    Effect.gen(function* () {
      const aside = `${file}.${yield* randomId}.old`
      const moved = yield* fs.rename(file, aside).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => isReason(error, "NotFound"),
          () => Effect.succeed(false)
        )
      )
      if (!moved) {
        return Option.none<LockFile>()
      }
      const text = yield* fs.readFileString(aside)
      if (text === expected) {
        yield* removeOptional(aside)
        return Option.none<LockFile>()
      }
      yield* fs.link(aside, file).pipe(
        Effect.catchIf(
          (error) => isReason(error, "AlreadyExists"),
          () => Effect.void
        )
      )
      yield* removeOptional(aside)
      const time = yield* now
      return Option.some(
        Option.getOrElse(decodeLockFile(text), () => ({ owner: "another apply", expiresAt: time }))
      )
    })

  /** `link` makes a new lock appear whole. A stale one is claimed through {@link claimLock}. */
  const takeLock = (file: string, owner: string, expiresAt: number) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(file), { recursive: true })
      const temp = `${file}.${yield* randomId}.tmp`
      yield* fs.writeFileString(temp, JSON.stringify({ owner, expiresAt }))
      const attempt = (
        tries: number
      ): Effect.Effect<Option.Option<LockFile>, PlatformError | StateError> =>
        Effect.gen(function* () {
          if (tries === 0) {
            return yield* new StateError({ message: "the lock file kept changing" })
          }
          const linked = yield* fs.link(temp, file).pipe(
            Effect.as(true),
            Effect.catchIf(
              (error) => isReason(error, "AlreadyExists"),
              () => Effect.succeed(false)
            )
          )
          if (linked) {
            return Option.none()
          }
          const current = yield* readLock(file)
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
          const replaced = yield* claimLock(file, current.value.text)
          return Option.isSome(replaced) ? replaced : yield* attempt(tries - 1)
        })
      return yield* attempt(8).pipe(Effect.ensuring(removeOptional(temp).pipe(Effect.ignore)))
    })

  const lock: StateStoreApi["lock"] = (key, owner, ttlMs) =>
    Effect.gen(function* () {
      yield* checkKey(key)
      yield* checkTtl(ttlMs)
      const expiresAt = (yield* now) + ttlMs
      const held = yield* takeLock(lockFile(key), owner, expiresAt).pipe(
        Effect.mapError(failWith("could not lock state"))
      )
      if (Option.isSome(held)) {
        return yield* lockedError(key, held.value.owner, held.value.expiresAt)
      }
    })

  const unlock: StateStoreApi["unlock"] = (key, owner) =>
    checkKey(key).pipe(
      Effect.andThen(readLock(lockFile(key))),
      Effect.flatMap((current) =>
        Option.isSome(current) && Option.exists(current.value.lock, (held) => held.owner === owner)
          ? Effect.asVoid(claimLock(lockFile(key), current.value.text))
          : Effect.void
      ),
      Effect.mapError((error) =>
        Predicate.isTagged(error, "@chr33s/effected-cf/InvalidInput")
          ? error
          : failWith("could not unlock state")(error)
      )
    )

  const forceUnlock: StateStoreApi["forceUnlock"] = (key) =>
    checkKey(key).pipe(
      Effect.andThen(
        removeOptional(lockFile(key)).pipe(Effect.mapError(failWith("could not unlock state")))
      )
    )

  const listOptional = (directory: string) =>
    fs.readDirectory(directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))

  const claimed: StateStoreApi["claimed"] = (key) =>
    Effect.gen(function* () {
      const names: Array<ClaimedName> = []
      for (const app of yield* listOptional(root)) {
        for (const name of yield* listOptional(path.join(root, app))) {
          if (!name.endsWith(".json")) {
            continue
          }
          const stage = name.slice(0, -".json".length)
          if (app === key.app && stage === key.stage) {
            continue
          }
          const file = yield* readOptional(path.join(root, app, name)).pipe(
            Effect.flatMap((text) =>
              Option.isNone(text)
                ? Effect.succeedNone
                : decodeStateFile(text.value).pipe(Effect.option)
            ),
            Effect.orElseSucceed(() => Option.none<StateFile>())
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
