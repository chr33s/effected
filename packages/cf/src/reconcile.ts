import { Duration, Effect, Option, Ref, Schedule, Schema } from "effect"
import { Digest } from "effect/crypto"
import { Account } from "./account.ts"
import type { AccountApi } from "./account.ts"
import { apiPropsHash, resourceKey } from "./canonical.ts"
import { writeWorkerConfigs } from "./config.ts"
import {
  AccountOperationFailed,
  ImmutableProp,
  InvalidInput,
  LockRenewal,
  MissingAccount,
  MultipleWorkers,
  ResourceRejected,
  StateError,
  StateLocked
} from "./errors.ts"
import { decodeResource } from "./props.ts"
import type { AccountResource, DeclaredResource } from "./props.ts"
import { isAccountKind } from "./resource.ts"
import type { Resource } from "./resource.ts"
import { StateResources, StateStore, checkKey, randomId, sortResources } from "./state-model.ts"
import type { StageKey, StateResource, StateSnapshot, StateStoreApi } from "./state-model.ts"

export interface ReconcileReport {
  readonly created: number
  readonly updated: number
  readonly deleted: number
}

export interface ReconcileOptions {
  readonly mode: "plan" | "apply"
  readonly cwd: string
  /** Renewed every fifth of its lifetime. */
  readonly lockTtl?: Duration.Input
}

const defaultLockTtl = Duration.minutes(5)

const lockTtlMessage = "lockTtl must be a whole number of milliseconds from 1 second to 24 hours"

const decodeLockTtl = Schema.decodeUnknownEffect(
  Schema.Number.check(
    Schema.isInt({ message: lockTtlMessage }),
    Schema.isBetween({ minimum: 1000, maximum: 86_400_000 }, { message: lockTtlMessage })
  )
)

const lockTtlMillis = (ttl: Duration.Input) =>
  decodeLockTtl(
    Option.match(Duration.fromInput(ttl), { onNone: () => Number.NaN, onSome: Duration.toMillis })
  ).pipe(Effect.mapError((error) => new InvalidInput({ message: error.message })))

/** An account resource with the hash of the props the API sees. */
interface Planned {
  readonly resource: AccountResource
  readonly hash: string
}

interface AccountDiff {
  readonly create: ReadonlyArray<Planned>
  readonly update: ReadonlyArray<Planned & { readonly id: string }>
  readonly keep: ReadonlyArray<StateResource>
  readonly remove: ReadonlyArray<StateResource>
  /** The store's own resources: dropped from state, never deleted. */
  readonly forget: ReadonlyArray<StateResource>
}

const nameKey = (resource: { readonly kind: string; readonly physicalName: string }) =>
  `${resource.kind}:${resource.physicalName}`

const isAccountResource = (resource: DeclaredResource): resource is AccountResource =>
  isAccountKind(resource.kind)

const immutable = (resource: AccountResource, prop: ImmutableProp["prop"]) =>
  new AccountOperationFailed({
    kind: resource.kind,
    logicalName: resource.logicalName,
    operation: "update",
    reason: new ImmutableProp({ prop })
  })

const diffAccount = Effect.fnUntraced(function* (
  resources: ReadonlyArray<DeclaredResource>,
  declarations: ReadonlyArray<Resource>,
  state: StateSnapshot,
  store: StateStoreApi
) {
  const previous = new Map(state.resources.map((resource) => [resourceKey(resource), resource]))
  const reserved = new Set(store.reserved.map(nameKey))
  const names = new Map<string, string>()
  const create: Array<Planned> = []
  const update: Array<Planned & { readonly id: string }> = []
  const keep: Array<StateResource> = []
  const desired = new Set<string>()
  for (const [index, resource] of resources.entries()) {
    if (!isAccountResource(resource)) {
      continue
    }
    const key = resourceKey(resource)
    desired.add(key)
    if (reserved.has(nameKey(resource))) {
      return yield* new ResourceRejected({
        kind: resource.kind,
        logicalName: resource.logicalName,
        message: `${resource.physicalName} is the state store's own ${resource.kind}`
      })
    }
    const sameName = names.get(nameKey(resource))
    if (sameName !== undefined) {
      return yield* new ResourceRejected({
        kind: resource.kind,
        logicalName: resource.logicalName,
        message: `${resource.physicalName} is also the physical name of ${sameName}`
      })
    }
    names.set(nameKey(resource), resource.logicalName)
    const hash = yield* apiPropsHash(resource, declarations[index])
    const existing = previous.get(key)
    if (existing === undefined || existing.pending === true) {
      create.push({ resource, hash })
      continue
    }
    if (existing.physicalName !== resource.physicalName) {
      return yield* immutable(resource, "physicalName")
    }
    if (hash === existing.propsHash) {
      keep.push(existing)
      continue
    }
    switch (resource.kind) {
      case "r2":
        return yield* immutable(resource, "locationHint")
      case "queue":
        if (resource.props.messageRetentionSeconds === undefined) {
          return yield* immutable(resource, "messageRetentionSeconds")
        }
        update.push({ id: existing.cloudflareId, resource, hash })
        break
      case "hyperdrive":
        update.push({ id: existing.cloudflareId, resource, hash })
        break
      case "d1":
      case "kv":
        keep.push({ ...existing, propsHash: hash })
    }
  }
  const gone = state.resources.filter((resource) => !desired.has(resourceKey(resource)))
  const remove = gone.filter((resource) => !reserved.has(nameKey(resource)))
  const forget = gone.filter((resource) => reserved.has(nameKey(resource)))
  const diff: AccountDiff = { create, update, keep, remove, forget }
  return diff
}, Effect.provide(Digest.layerWebCrypto))

const checkClaims = Effect.fnUntraced(function* (
  diff: AccountDiff,
  key: StageKey,
  store: StateStoreApi
) {
  if (diff.create.length === 0) {
    return
  }
  const claimed = new Map((yield* store.claimed(key)).map((claim) => [nameKey(claim), claim]))
  for (const { resource } of diff.create) {
    const claim = claimed.get(nameKey(resource))
    if (claim !== undefined) {
      return yield* new ResourceRejected({
        kind: resource.kind,
        logicalName: resource.logicalName,
        message: `${resource.physicalName} is managed by app ${claim.app}, stage ${claim.stage}`
      })
    }
  }
})

const counts = (diff: AccountDiff): ReconcileReport => ({
  created: diff.create.length,
  updated: diff.update.length,
  deleted: diff.remove.length
})

const decodeAll = (resources: ReadonlyArray<Resource>) => Effect.forEach(resources, decodeResource)

/** Checks that need no state, and returns the decoded declarations. Shared by apply and `writeConfig`. */
export const checkStack = Effect.fn("effected-cf/checkStack")(function* (
  resources: ReadonlyArray<Resource>
) {
  const declared = yield* decodeAll(resources)
  const workers = declared.filter((resource) => resource.kind === "worker")
  if (workers.length > 1) {
    return yield* new MultipleWorkers({
      message: `cf deploy reads cloudflare.config.ts, so a stack can declare one Worker. This stack declares ${workers.length}.`
    })
  }
  return declared
})

const entryOf = ({ resource, hash }: Planned, cloudflareId: string): StateResource => ({
  kind: resource.kind,
  logicalName: resource.logicalName,
  physicalName: resource.physicalName,
  cloudflareId,
  propsHash: hash
})

const sameState = Schema.toEquivalence(StateResources)

const isLocked = Schema.is(StateLocked)

/**
 * Retries until the lock would expire. Renewals are uninterruptible, so one in flight
 * cannot recreate the lock after release.
 */
const renewLock = (store: StateStoreApi, key: StageKey, owner: string, ttl: number) => {
  const interval = Duration.millis(Math.floor(ttl / 5))
  const lost = (cause: InvalidInput | StateError) =>
    Effect.fail(
      new StateError({ reason: new LockRenewal({ app: key.app, stage: key.stage, cause }) })
    )
  const renewOnce = Effect.uninterruptible(store.lock(key, owner, ttl)).pipe(
    Effect.tapError((error) =>
      isLocked(error)
        ? Effect.void
        : Effect.logWarning(
            `Could not renew the lock for ${key.app}/${key.stage}. Retrying. ${error.message}`
          )
    ),
    Effect.retry({
      schedule: Schedule.spaced(interval),
      times: 3,
      while: (error) => !isLocked(error)
    }),
    Effect.catchTags({
      "@chr33s/effected-cf/InvalidInput": lost,
      "@chr33s/effected-cf/StateError": lost
    })
  )
  return Effect.sleep(interval).pipe(Effect.andThen(renewOnce), Effect.forever)
}

type CreateProgress = "attempted" | "settled" | "conflicted"

interface Ledger {
  readonly entries: ReadonlyMap<string, StateResource>
  readonly version: string | undefined
  readonly saved: ReadonlyArray<StateResource>
}

const applyChanges = Effect.fn("effected-cf/applyChanges")(function* (
  declared: ReadonlyArray<DeclaredResource>,
  declarations: ReadonlyArray<Resource>,
  key: StageKey,
  store: StateStoreApi,
  client: AccountApi
) {
  const state = yield* store.read(key)
  const diff = yield* diffAccount(declared, declarations, state, store)
  yield* checkClaims(diff, key, store)

  const initial = new Map(state.resources.map((entry) => [resourceKey(entry), entry]))
  for (const kept of diff.keep) {
    initial.set(resourceKey(kept), kept)
  }
  const ledger = yield* Ref.make<Ledger>({
    entries: initial,
    version: state.version,
    saved: state.resources
  })
  const setEntry = (name: string, entry: StateResource) =>
    Ref.update(ledger, (current) => ({
      ...current,
      entries: new Map(current.entries).set(name, entry)
    }))
  const dropEntry = (name: string) =>
    Ref.update(ledger, (current) => {
      const entries = new Map(current.entries)
      entries.delete(name)
      return { ...current, entries }
    })
  const save = Effect.gen(function* () {
    const current = yield* Ref.get(ledger)
    const written = [...current.entries.values()]
    const version = yield* store.write(key, written, current.version)
    yield* Ref.update(ledger, (latest) => ({ ...latest, version, saved: written }))
  })

  // A pending marker lets a later apply adopt the name, unless a call showed it was already taken.
  const pendingBefore = new Set(
    state.resources.filter((entry) => entry.pending === true).map(resourceKey)
  )
  const progress = yield* Ref.make<ReadonlyMap<string, CreateProgress>>(new Map())
  const mark = (name: string, step: CreateProgress) =>
    Ref.update(progress, (current) => new Map(current).set(name, step))

  for (const planned of diff.create) {
    yield* setEntry(resourceKey(planned.resource), { ...entryOf(planned, ""), pending: true })
  }
  if (diff.create.length > 0) {
    yield* save
  }

  const dropUnusedPending = Effect.gen(function* () {
    const steps = yield* Ref.get(progress)
    const unused = diff.create
      .map(({ resource }) => resourceKey(resource))
      .filter((name) => {
        const step = steps.get(name)
        const neverTried = step === undefined && !pendingBefore.has(name)
        return neverTried || step === "conflicted"
      })
    if (unused.length > 0) {
      yield* Effect.forEach(unused, dropEntry, { discard: true })
      yield* save.pipe(Effect.ignore)
    }
  })

  const adoptExisting = Effect.fnUntraced(function* (resource: AccountResource, name: string) {
    const granted = pendingBefore.has(name)
    if (!granted) {
      yield* mark(name, "conflicted")
    }
    if (!granted && resource.props.adopt !== true) {
      return yield* new ResourceRejected({
        kind: resource.kind,
        logicalName: resource.logicalName,
        message: `${resource.physicalName} already exists and was not created by this stack. Declare it with { adopt: true } to manage it. Removing an adopted resource from the stack deletes it.`
      })
    }
    const id = yield* client.adopt(resource)
    yield* Effect.logInfo(`Adopted ${resource.kind} ${resource.physicalName}`)
    return id
  })

  const createOne = Effect.fnUntraced(function* (planned: Planned) {
    const name = resourceKey(planned.resource)
    yield* mark(name, "attempted")
    const outcome = yield* client.create(planned.resource)
    const id = outcome.exists ? yield* adoptExisting(planned.resource, name) : outcome.id
    yield* setEntry(name, entryOf(planned, id))
    yield* mark(name, "settled")
    yield* save
    return !outcome.exists
  })

  const updateOne = Effect.fnUntraced(function* (change: Planned & { readonly id: string }) {
    yield* client.update(change.id, change.resource)
    yield* setEntry(resourceKey(change.resource), entryOf(change, change.id))
    yield* save
  })

  const deleteOne = Effect.fnUntraced(function* (entry: StateResource) {
    const pending = entry.pending === true
    if (pending) {
      yield* Effect.logWarning(
        `Dropped ${entry.kind} ${entry.physicalName} from state. Its create did not finish, so check whether it exists.`
      )
    } else {
      yield* client.remove(entry.kind, entry.cloudflareId, entry.logicalName)
    }
    yield* dropEntry(resourceKey(entry))
    yield* save
    return !pending
  })

  const created = yield* Effect.forEach(diff.create, createOne).pipe(
    Effect.map((results) => results.filter(Boolean).length),
    Effect.onError(() => dropUnusedPending)
  )

  yield* Effect.forEach(diff.update, updateOne, { discard: true })

  const deleted = yield* Effect.forEach(diff.remove, deleteOne).pipe(
    Effect.map((results) => results.filter(Boolean).length)
  )

  for (const entry of diff.forget) {
    yield* Effect.logWarning(
      `Dropped ${entry.kind} ${entry.physicalName} from state without deleting it, because the state store uses it.`
    )
    yield* dropEntry(resourceKey(entry))
  }

  const final = yield* Ref.get(ledger)
  const next = [...final.entries.values()]
  if (!sameState(sortResources(next), sortResources(final.saved))) {
    yield* save
  }
  return { created, updated: diff.update.length, deleted, next }
})

/** Plan writes nothing. Apply holds the lock, saves state after each call, then writes the config. */
export const reconcile = Effect.fn("effected-cf/reconcile")(function* (
  resources: ReadonlyArray<Resource>,
  key: StageKey,
  options: ReconcileOptions
) {
  yield* checkKey(key)
  const declared =
    options.mode === "apply" ? yield* checkStack(resources) : yield* decodeAll(resources)
  const ttl = yield* lockTtlMillis(options.lockTtl ?? defaultLockTtl)
  const store = yield* StateStore
  const label = `${key.app}/${key.stage}`

  if (options.mode === "plan") {
    const state = yield* store.read(key)
    const diff = yield* diffAccount(declared, resources, state, store)
    yield* checkClaims(diff, key, store)
    const report = counts(diff)
    yield* Effect.logInfo(
      `Plan for ${label}: create ${report.created}, update ${report.updated}, delete ${report.deleted}`
    )
    return report
  }

  const account = yield* Effect.serviceOption(Account)
  if (Option.isNone(account)) {
    return yield* new MissingAccount({
      message:
        "mode is apply, but no Account layer is provided. Install cloudflare and provide Account.layer with CloudflareClient.layerConfig((apiToken) => new Cloudflare({ apiToken }))."
    })
  }
  const owner = yield* randomId

  const { created, updated, deleted, next } = yield* Effect.acquireRelease(
    store.lock(key, owner, ttl),
    () =>
      store
        .unlock(key, owner)
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning(`Could not unlock ${label}. It expires on its own. ${error.message}`)
          )
        )
  ).pipe(
    Effect.andThen(
      Effect.raceFirst(
        applyChanges(declared, resources, key, store, account.value),
        renewLock(store, key, owner, ttl)
      )
    ),
    Effect.scoped
  )

  const ids = new Map(next.map((entry) => [resourceKey(entry), entry.cloudflareId]))
  const files = yield* writeWorkerConfigs(options.cwd, declared, ids)
  const report: ReconcileReport = { created, updated, deleted }
  yield* Effect.logInfo(
    `Applied ${label}: created ${created}, updated ${updated}, deleted ${deleted}${
      files.length === 0 ? "" : `. Wrote ${files.join(", ")}`
    }`
  )
  return report
})
