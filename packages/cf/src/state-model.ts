import { Clock, Context, DateTime, Duration, Effect, Option, Random, Schema } from "effect"
import { apiError } from "./client.ts"
import { InvalidInput, Io, Malformed, StateError, StateLocked } from "./errors.ts"
import type { StateConflict } from "./errors.ts"
import { resourceKey } from "./canonical.ts"
import { ManagedKind, isAccountKind } from "./resource.ts"
import { ValidStageKey } from "./stage.ts"

/** The Worker deployment that was serving traffic when apply last looked. */
export const RecordedDeployment = Schema.Struct({
  id: Schema.String,
  createdOn: Schema.String
})
export type RecordedDeployment = typeof RecordedDeployment.Type

export const StateResource = Schema.Struct({
  kind: ManagedKind,
  logicalName: Schema.String,
  physicalName: Schema.String,
  /** Empty while `pending` is true. A Worker's id is its script name. */
  cloudflareId: Schema.String,
  /** For a Worker, the hash of its generated `cloudflare.config.ts`. */
  propsHash: Schema.String,
  /** Set before create. Lets a later apply adopt the name. */
  pending: Schema.optionalKey(Schema.Boolean),
  /**
   * Worker only. `claimed`: recorded before its first deploy started, so a script with its
   * name may not be this stack's. `deploying`: `cf deploy` started, but apply did not see the
   * deployment it made. `settled`, or absent: `deployment` is what apply last saw serving.
   */
  status: Schema.optionalKey(Schema.Literals(["claimed", "deploying", "settled"])),
  /** Worker only. Who made `deployment`: apply's own `cf deploy`, or a deploy apply only saw. */
  deployedBy: Schema.optionalKey(Schema.Literals(["apply", "external"])),
  /** Worker only. Absent until a deployment is seen. */
  deployment: Schema.optionalKey(RecordedDeployment),
  /** Worker only. Durable Object classes it exports, whose data a delete destroys. */
  durableObjects: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Worker only. Its `cloudflare.config.ts`, relative to `cwd`, removed once the Worker moves or goes. */
  configFile: Schema.optionalKey(Schema.String),
  /** Worker only. Hash of `configFile` without its leading comments, which marks the file as written for it. */
  configHash: Schema.optionalKey(Schema.String),
  /** Worker only. Logical names of the Workers it references, so dependents are deleted first. */
  dependsOn: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Worker deployed by apply only. Fingerprint of the Build Output it deployed. */
  codeHash: Schema.optionalKey(Schema.String)
})
export type StateResource = typeof StateResource.Type

export const StateResources = Schema.Array(StateResource)

/** Cloudflare ids of account resources whose create finished, by resource key. */
export const accountIds = (entries: Iterable<StateResource>): ReadonlyMap<string, string> =>
  new Map(
    [...entries].flatMap((entry): ReadonlyArray<readonly [string, string]> =>
      isAccountKind(entry.kind) && entry.pending !== true
        ? [[resourceKey(entry), entry.cloudflareId]]
        : []
    )
  )

export interface StageKey {
  readonly app: string
  readonly stage: string
}

export interface StateSnapshot {
  readonly resources: ReadonlyArray<StateResource>
  /** `undefined` before the first write. */
  readonly version: string | undefined
}

export const ClaimedName = Schema.Struct({
  app: Schema.String,
  stage: Schema.String,
  kind: Schema.String,
  physicalName: Schema.String
})
export type ClaimedName = typeof ClaimedName.Type

export interface StateStoreApi {
  readonly read: (key: StageKey) => Effect.Effect<StateSnapshot, InvalidInput | StateError>
  /** Fails with `StateConflict` unless the stored version is `expected`. */
  readonly write: (
    key: StageKey,
    resources: ReadonlyArray<StateResource>,
    expected: string | undefined
  ) => Effect.Effect<string, InvalidInput | StateError | StateConflict>
  /** Takes or renews the lock. */
  readonly lock: (
    key: StageKey,
    owner: string,
    ttlMs: number
  ) => Effect.Effect<void, InvalidInput | StateError | StateLocked>
  readonly unlock: (key: StageKey, owner: string) => Effect.Effect<void, InvalidInput | StateError>
  readonly forceUnlock: (key: StageKey) => Effect.Effect<void, InvalidInput | StateError>
  /** Names held by other apps and stages in this store. */
  readonly claimed: (key: StageKey) => Effect.Effect<ReadonlyArray<ClaimedName>, StateError>
  /** Resources the store itself uses. Stacks cannot declare them. */
  readonly reserved: ReadonlyArray<{
    readonly kind: StateResource["kind"]
    readonly physicalName: string
  }>
}

/** Where stage state is kept. Provide `FileStateStore.layer` or `D1StateStore.layer`. */
export class StateStore extends Context.Service<StateStore, StateStoreApi>()(
  "@chr33s/effected-cf/StateStore"
) {}

export const emptySnapshot: StateSnapshot = { resources: [], version: undefined }

export const sortResources = (
  resources: ReadonlyArray<StateResource>
): ReadonlyArray<StateResource> =>
  [...resources].sort((left, right) =>
    `${left.kind}:${left.logicalName}`.localeCompare(`${right.kind}:${right.logicalName}`)
  )

const formatTime = (millis: number): string =>
  Option.match(DateTime.make(millis), {
    onNone: () => `${millis} ms after the epoch`,
    onSome: DateTime.formatIso
  })

export const lockedError = (key: StageKey, owner: string, expiresAt: number) =>
  new StateLocked({
    owner,
    expiresAt,
    message: `state for ${key.app}/${key.stage} is locked by ${owner} until ${formatTime(expiresAt)}`
  })

export const ioError = (cause: unknown) => new StateError({ reason: new Io({ cause }) })

export const apiCallError = (cause: unknown) => new StateError({ reason: apiError(cause) })

export const malformed = (subject: string) => (cause: Schema.SchemaError) =>
  new StateError({ reason: new Malformed({ subject, cause }) })

const decodeKey = Schema.decodeUnknownEffect(ValidStageKey)

export const checkKey = (key: StageKey): Effect.Effect<void, InvalidInput> =>
  decodeKey(key).pipe(
    Effect.asVoid,
    Effect.mapError(
      (error) => new InvalidInput({ message: `${key.app}/${key.stage}: ${error.message}` })
    )
  )

const decodeTtl = Schema.decodeUnknownEffect(
  Schema.Number.check(
    Schema.isFinite({ message: "lock ttl must be a finite number of milliseconds" })
  )
)

export const checkTtl = (ttlMs: number): Effect.Effect<void, InvalidInput> =>
  decodeTtl(ttlMs).pipe(
    Effect.asVoid,
    Effect.mapError((error) => new InvalidInput({ message: error.message }))
  )

/** From `Random`, so a seed makes it repeatable. */
export const randomId = Effect.forEach(Array.from({ length: 16 }), () =>
  Random.nextIntBetween(0, 255)
).pipe(Effect.map((bytes) => bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("")))

export const now = Clock.currentTimeMillis

const ResourcesJson = Schema.fromJsonString(StateResources)

export const decodeResourcesJson = Schema.decodeUnknownEffect(ResourcesJson)
export const encodeResourcesJson = Schema.encodeEffect(ResourcesJson)

const toMillis = (input: Duration.Input) =>
  Option.match(Duration.fromInput(input), { onNone: () => Number.NaN, onSome: Duration.toMillis })

/** Decodes a duration to whole milliseconds from `minimum` to `maximum`, or fails with `message`. */
export const millisInRange = (minimum: number, maximum: number, message: string) => {
  const decode = Schema.decodeUnknownEffect(
    Schema.Number.check(
      Schema.isInt({ message }),
      Schema.isBetween({ minimum, maximum }, { message })
    )
  )
  return (input: Duration.Input) =>
    decode(toMillis(input)).pipe(
      Effect.mapError((error) => new InvalidInput({ message: error.message }))
    )
}
