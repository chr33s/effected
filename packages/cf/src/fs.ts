import { Effect, Option, Schema } from "effect"
import type { FileSystem, Path } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { LockContention, StateError } from "./errors.ts"
import { ioError, malformed, now, randomId } from "./state-model.ts"

/** A file's text, or `None` when it does not exist. Other failures are kept. */
export const readFileOptional = (
  fs: FileSystem.FileSystem,
  file: string
): Effect.Effect<Option.Option<string>, PlatformError> =>
  fs.readFileString(file).pipe(
    Effect.asSome,
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone)
  )

/** Removes a file. One that does not exist counts as removed. */
export const removeFileOptional = (
  fs: FileSystem.FileSystem,
  file: string
): Effect.Effect<void, PlatformError> =>
  fs.remove(file).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.void))

/** Writes through a temp file and a rename, so readers never see half a file. `mode` is the new file's. */
export const writeFileAtomic = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  file: string,
  body: string,
  mode?: number
) {
  yield* fs.makeDirectory(path.dirname(file), { recursive: true })
  const temp = `${file}.${yield* randomId}.tmp`
  yield* fs.writeFileString(temp, body, { mode }).pipe(
    Effect.andThen(fs.rename(temp, file)),
    Effect.onError(() => removeFileOptional(fs, temp).pipe(Effect.ignore))
  )
})

export const LockFile = Schema.Struct({
  owner: Schema.String,
  expiresAt: Schema.Finite,
  /** Who holds a Worker directory lock, for takeover rules and errors. */
  app: Schema.optionalKey(Schema.String),
  stage: Schema.optionalKey(Schema.String),
  // Any string, so a lock a later version writes with a new kind still reads, and holds.
  kind: Schema.optionalKey(Schema.String)
})
export type LockFile = typeof LockFile.Type

const LockFileJson = Schema.fromJsonString(LockFile)
const decodeLockFile = Schema.decodeUnknownOption(LockFileJson)
const encodeLockFile = Schema.encodeEffect(LockFileJson)

export interface FileLocks {
  /**
   * Takes the lock in `file` unless another owner holds it and it has not expired, and
   * returns that holder.
   */
  readonly take: (
    file: string,
    owner: string,
    expiresAt: number,
    labels?: Pick<LockFile, "app" | "stage" | "kind">
  ) => Effect.Effect<Option.Option<LockFile>, StateError>
  /**
   * Extends a lock `owner` holds by replacing the file in one rename, so there is no moment
   * without a lock for anyone else to take. `Some` is whoever holds it instead.
   */
  readonly renew: (
    file: string,
    owner: string,
    expiresAt: number,
    labels?: Pick<LockFile, "app" | "stage" | "kind">
  ) => Effect.Effect<Option.Option<LockFile>, StateError>
  /** Removes the lock if `owner` holds it. */
  readonly release: (file: string, owner: string) => Effect.Effect<void, StateError>
}

/**
 * A lock closer than this to expiring is not renewed, since another caller may take it
 * meanwhile: a tenth of its lifetime, at most a second.
 */
const renewMargin = (lifetime: number) => Math.max(0, Math.min(1000, lifetime / 10))

/** The longest any lock lasts: the largest `lockTtl`. */
const longestLock = 86_400_000

/** Whether `lock` expires within the margin of a renewal to `expiresAt`. */
const nearExpiry = (lock: LockFile, now: number, expiresAt: number) =>
  lock.expiresAt < now + renewMargin(expiresAt - now)

/** Lock files that appear whole and that one caller at a time can claim. */
export const fileLocks = (fs: FileSystem.FileSystem, path: Path.Path): FileLocks => {
  const removeOptional = (file: string) => removeFileOptional(fs, file)

  const readLock = (file: string) =>
    readFileOptional(fs, file).pipe(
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
    const restore = fs
      .link(aside, file)
      .pipe(Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.void))
    const outcome = Effect.gen(function* () {
      // Put the lock back if it cannot be read, rather than leave its path empty.
      const text = yield* fs
        .readFileString(aside)
        .pipe(Effect.onError(() => Effect.ignore(restore)))
      if (text === expected) {
        return Option.none<LockFile>()
      }
      yield* restore
      const time = yield* now
      return Option.some(
        Option.getOrElse(decodeLockFile(text), () => ({ owner: "another apply", expiresAt: time }))
      )
    })
    // Whatever happens, the copy moved aside is removed, so none is left beside the lock.
    return yield* outcome.pipe(Effect.ensuring(Effect.ignore(removeOptional(aside))))
  })

  /**
   * The lock a file that does not decode stands for. An empty one, which a crash mid-write can
   * leave, holds nothing. Any other, such as one a later version wrote, holds as long as the
   * longest lock could from when it was written, so it never blocks for good.
   */
  const unreadable = (file: string, text: string, time: number) =>
    text.trim() === ""
      ? Effect.succeed<LockFile>({ owner: "an empty lock file", expiresAt: 0 })
      : fs.stat(file).pipe(
          Effect.map((info): LockFile => ({
            owner: "a lock this version cannot read",
            expiresAt:
              Option.getOrElse(
                Option.map(info.mtime, (date) => date.getTime()),
                () => time
              ) + longestLock
          })),
          Effect.catchReason("PlatformError", "NotFound", () =>
            Effect.succeed<LockFile>({ owner: "a lock file now gone", expiresAt: 0 })
          )
        )

  const renew: FileLocks["renew"] = Effect.fnUntraced(function* (
    file: string,
    owner: string,
    expiresAt: number,
    labels?: Pick<LockFile, "app" | "stage" | "kind">
  ) {
    const current = yield* readLock(file).pipe(Effect.mapError(ioError))
    const held = Option.flatMap(current, ({ lock }) => lock)
    // A lock about to expire may be taken over meanwhile, so it counts as lost, not renewed.
    const time = yield* now
    if (
      Option.isNone(held) ||
      held.value.owner !== owner ||
      nearExpiry(held.value, time, expiresAt)
    ) {
      return Option.some(
        Option.getOrElse(held, () => ({ owner: "another apply", expiresAt: time }))
      )
    }
    const body = yield* encodeLockFile({ ...labels, owner, expiresAt }).pipe(
      Effect.mapError(malformed("lock file"))
    )
    yield* writeFileAtomic(fs, path, file, body).pipe(Effect.mapError(ioError))
    return Option.none<LockFile>()
  })

  /** `link` makes a new lock appear whole. A stale one is claimed through {@link claimLock}. */
  const take: FileLocks["take"] = Effect.fnUntraced(function* (
    file: string,
    owner: string,
    expiresAt: number,
    labels?: Pick<LockFile, "app" | "stage" | "kind">
  ) {
    const held = (lock: LockFile, time: number) => lock.owner !== owner && lock.expiresAt >= time
    const body = yield* encodeLockFile({ ...labels, owner, expiresAt }).pipe(
      Effect.mapError(malformed("lock file"))
    )
    const temp = `${file}.${yield* randomId}.tmp`
    // Twice, as a release elsewhere may remove an empty folder between the two steps.
    yield* fs
      .makeDirectory(path.dirname(file), { recursive: true })
      .pipe(
        Effect.andThen(fs.writeFileString(temp, body)),
        Effect.retry({ times: 1 }),
        Effect.mapError(ioError)
      )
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
        const lock = Option.isSome(current.value.lock)
          ? current.value.lock.value
          : yield* unreadable(file, current.value.text, time).pipe(Effect.mapError(ioError))
        // Its own live lock is extended in place by renew: moving it aside would leave a moment
        // without one. An expired one is claimed like any other, so a takeover is seen.
        if (lock.owner === owner) {
          const renewed = yield* renew(file, owner, expiresAt, labels)
          if (Option.isNone(renewed)) {
            return renewed
          }
          if (held(renewed.value, time)) {
            return renewed
          }
        }
        if (held(lock, time)) {
          return Option.some(lock)
        }
        const replaced = yield* claimLock(file, current.value.text).pipe(Effect.mapError(ioError))
        return Option.isSome(replaced) ? replaced : yield* attempt(tries - 1)
      })
    return yield* attempt(8).pipe(Effect.ensuring(removeOptional(temp).pipe(Effect.ignore)))
  })

  const release: FileLocks["release"] = Effect.fnUntraced(function* (file: string, owner: string) {
    const current = yield* readLock(file)
    if (
      Option.isSome(current) &&
      Option.exists(current.value.lock, (held) => held.owner === owner)
    ) {
      yield* claimLock(file, current.value.text)
    }
  }, Effect.mapError(ioError))

  return { take, renew, release }
}
