import { Duration, Effect, Option, Predicate, Ref, Schedule } from "effect"
import { Account } from "./account.ts"
import type { AccountApi } from "./account.ts"
import {
  adoptOf,
  apiPropsHash,
  isAccountKind,
  isLocationHint,
  locationHintOf,
  locationHints,
  originOf,
  parseOrigin,
  physicalNameProblem,
  rateLimitProblem,
  resourceKey,
  retentionOf,
  retentionOutOfRange
} from "./canonical.ts"
import { writeWorkerConfigs } from "./config.ts"
import {
  AccountOperationFailed,
  InvalidInput,
  MissingAccount,
  MultipleWorkers,
  ResourceRejected,
  StateError
} from "./errors.ts"
import type { Resource } from "./resource.ts"
import { StateStore, checkKey, randomId, sortResources } from "./state-model.ts"
import type { StageKey, StateResource, StateSnapshot, StateStoreApi } from "./state-model.ts"

export interface ReconcileReport {
  readonly created: number
  readonly updated: number
  readonly deleted: number
}

export interface ReconcileOptions {
  readonly mode: "plan" | "apply"
  /** Directory for `cloudflare.config.ts`. */
  readonly cwd: string
  /** Apply lock lifetime, renewed every fifth of it. 1 s to 24 h, default 5 min. */
  readonly lockTtlMs?: number
}

const defaultLockTtlMs = 300_000

interface AccountDiff {
  readonly create: ReadonlyArray<Resource>
  readonly update: ReadonlyArray<{ readonly id: string; readonly resource: Resource }>
  readonly keep: ReadonlyArray<StateResource>
  readonly remove: ReadonlyArray<StateResource>
  /** The store's own resources: dropped from state, never deleted. */
  readonly forget: ReadonlyArray<StateResource>
}

const nameKey = (resource: { readonly kind: string; readonly physicalName: string }) =>
  `${resource.kind}:${resource.physicalName}`

const diffAccount = (
  resources: ReadonlyArray<Resource>,
  state: StateSnapshot,
  store: StateStoreApi
) =>
  Effect.gen(function* () {
    const previous = new Map(state.resources.map((resource) => [resourceKey(resource), resource]))
    const reserved = new Set(store.reserved.map(nameKey))
    const names = new Map<string, string>()
    const create: Array<Resource> = []
    const update: Array<{ id: string; resource: Resource }> = []
    const keep: Array<StateResource> = []
    const desired = new Set<string>()
    for (const resource of resources) {
      if (!isAccountKind(resource.kind)) {
        continue
      }
      const key = resourceKey(resource)
      desired.add(key)
      const existing = previous.get(key)
      const nameProblem = physicalNameProblem(resource.kind, resource.physicalName)
      if (nameProblem !== undefined) {
        return yield* new ResourceRejected({
          kind: resource.kind,
          logicalName: resource.logicalName,
          message: nameProblem
        })
      }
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
      if (resource.kind === "r2") {
        const hint = locationHintOf(resource)
        if (hint !== undefined && !isLocationHint(hint)) {
          return yield* new ResourceRejected({
            kind: resource.kind,
            logicalName: resource.logicalName,
            message: `locationHint must be one of ${locationHints.join(", ")}`
          })
        }
      }
      if (resource.kind === "queue") {
        const retention = retentionOf(resource)
        if (retention !== undefined && retentionOutOfRange(retention)) {
          return yield* new ResourceRejected({
            kind: resource.kind,
            logicalName: resource.logicalName,
            message: "messageRetentionSeconds must be an integer between 60 and 1209600"
          })
        }
      }
      if (existing === undefined || existing.pending === true) {
        create.push(resource)
        continue
      }
      if (existing.physicalName !== resource.physicalName) {
        return yield* new AccountOperationFailed({
          kind: resource.kind,
          logicalName: resource.logicalName,
          operation: "update",
          message: `physical name changed from ${existing.physicalName} to ${resource.physicalName}. Refusing to replace it.`
        })
      }
      const hash = apiPropsHash(resource)
      if (hash === existing.propsHash) {
        keep.push(existing)
        continue
      }
      if (resource.kind === "r2") {
        return yield* new AccountOperationFailed({
          kind: resource.kind,
          logicalName: resource.logicalName,
          operation: "update",
          message: "locationHint cannot be changed after the bucket is created"
        })
      }
      if (resource.kind === "queue") {
        if (retentionOf(resource) === undefined) {
          return yield* new AccountOperationFailed({
            kind: resource.kind,
            logicalName: resource.logicalName,
            operation: "update",
            message: "messageRetentionSeconds cannot be cleared after the queue is created"
          })
        }
        update.push({ id: existing.cloudflareId, resource })
        continue
      }
      if (resource.kind === "hyperdrive") {
        update.push({ id: existing.cloudflareId, resource })
        continue
      }
      keep.push({ ...existing, propsHash: hash })
    }
    const gone = state.resources.filter((resource) => !desired.has(resourceKey(resource)))
    const remove = gone.filter((resource) => !reserved.has(nameKey(resource)))
    const forget = gone.filter((resource) => reserved.has(nameKey(resource)))
    const diff: AccountDiff = { create, update, keep, remove, forget }
    return diff
  })

const checkClaims = (diff: AccountDiff, key: StageKey, store: StateStoreApi) =>
  Effect.gen(function* () {
    if (diff.create.length === 0) {
      return
    }
    const claimed = new Map((yield* store.claimed(key)).map((claim) => [nameKey(claim), claim]))
    for (const resource of diff.create) {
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

/** Checks that need no state. Shared by apply and `writeConfig`. */
export const checkStack = Effect.fn("effected-cf/checkStack")(function* (
  resources: ReadonlyArray<Resource>
) {
  yield* validate(resources)
  const workers = resources.filter((resource) => resource.kind === "worker")
  if (workers.length > 1) {
    return yield* new MultipleWorkers({
      message: `cf deploy reads cloudflare.config.ts, so a stack can declare one Worker. This stack declares ${workers.length}.`
    })
  }
})

const validate = (resources: ReadonlyArray<Resource>) =>
  Effect.gen(function* () {
    for (const resource of resources) {
      if (resource.kind === "worker") {
        const nameProblem = physicalNameProblem(resource.kind, resource.physicalName)
        if (nameProblem !== undefined) {
          return yield* new ResourceRejected({
            kind: resource.kind,
            logicalName: resource.logicalName,
            message: nameProblem
          })
        }
      }
      if (resource.kind === "hyperdrive") {
        const origin = originOf(resource)
        if (origin === undefined || parseOrigin(origin) === undefined) {
          return yield* new ResourceRejected({
            kind: resource.kind,
            logicalName: resource.logicalName,
            message:
              "origin must be a postgres or mysql connection string with a user, password, host, and database"
          })
        }
      }
      if (resource.kind === "rateLimit") {
        const problem = rateLimitProblem(resource)
        if (problem !== undefined) {
          return yield* new ResourceRejected({
            kind: resource.kind,
            logicalName: resource.logicalName,
            message: problem
          })
        }
      }
    }
  })

const entryOf = (resource: Resource, cloudflareId: string): StateResource | undefined =>
  isAccountKind(resource.kind)
    ? {
        kind: resource.kind,
        logicalName: resource.logicalName,
        physicalName: resource.physicalName,
        cloudflareId,
        propsHash: apiPropsHash(resource)
      }
    : undefined

const sameState = (left: ReadonlyArray<StateResource>, right: ReadonlyArray<StateResource>) =>
  JSON.stringify(sortResources(left)) === JSON.stringify(sortResources(right))

const minLockTtlMs = 1000
const maxLockTtlMs = 86_400_000
const lockedTag = "@chr33s/effected-cf/StateLocked"

/**
 * Retries until the lock would expire. Renewals are uninterruptible, so one in flight
 * cannot recreate the lock after release.
 */
const renewLock = (store: StateStoreApi, key: StageKey, owner: string, ttl: number) => {
  const interval = Duration.millis(Math.floor(ttl / 5))
  const renewOnce = Effect.uninterruptible(store.lock(key, owner, ttl)).pipe(
    Effect.tapError((error) =>
      Predicate.isTagged(error, lockedTag)
        ? Effect.void
        : Effect.logWarning(
            `Could not renew the lock for ${key.app}/${key.stage}. Retrying. ${error.message}`
          )
    ),
    Effect.retry({
      schedule: Schedule.spaced(interval),
      times: 3,
      while: (error) => !Predicate.isTagged(error, lockedTag)
    }),
    Effect.catchIf(
      (error) => !Predicate.isTagged(error, lockedTag),
      (error) =>
        Effect.fail(
          new StateError({
            message: `could not renew the lock for ${key.app}/${key.stage} before it expired: ${error.message}`,
            cause: error
          })
        )
    )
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
  resources: ReadonlyArray<Resource>,
  key: StageKey,
  store: StateStoreApi,
  client: AccountApi
) {
  const state = yield* store.read(key)
  const diff = yield* diffAccount(resources, state, store)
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

  for (const resource of diff.create) {
    const entry = entryOf(resource, "")
    if (entry !== undefined) {
      yield* setEntry(resourceKey(resource), { ...entry, pending: true })
    }
  }
  if (diff.create.length > 0) {
    yield* save
  }

  const dropUnusedPending = Effect.gen(function* () {
    const steps = yield* Ref.get(progress)
    const unused = diff.create.map(resourceKey).filter((name) => {
      const step = steps.get(name)
      const neverTried = step === undefined && !pendingBefore.has(name)
      return neverTried || step === "conflicted"
    })
    if (unused.length > 0) {
      yield* Effect.forEach(unused, dropEntry, { discard: true })
      yield* save.pipe(Effect.ignore)
    }
  })

  const adoptExisting = (resource: Resource, name: string) =>
    Effect.gen(function* () {
      const granted = pendingBefore.has(name)
      if (!granted) {
        yield* mark(name, "conflicted")
      }
      if (!granted && !adoptOf(resource)) {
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

  const createOne = (resource: Resource) =>
    Effect.gen(function* () {
      const name = resourceKey(resource)
      const entry = entryOf(resource, "")
      if (entry === undefined) {
        return false
      }
      yield* mark(name, "attempted")
      const outcome = yield* client.create(resource)
      const id = outcome.exists ? yield* adoptExisting(resource, name) : outcome.id
      yield* setEntry(name, { ...entry, cloudflareId: id })
      yield* mark(name, "settled")
      yield* save
      return !outcome.exists
    })

  const created = yield* Effect.forEach(diff.create, createOne).pipe(
    Effect.map((results) => results.filter(Boolean).length),
    Effect.onError(() => dropUnusedPending)
  )

  const updated = yield* Effect.forEach(diff.update, (change) =>
    Effect.gen(function* () {
      const entry = entryOf(change.resource, change.id)
      if (entry === undefined) {
        return false
      }
      yield* client.update(change.id, change.resource)
      yield* setEntry(resourceKey(change.resource), entry)
      yield* save
      return true
    })
  ).pipe(Effect.map((results) => results.filter(Boolean).length))

  const deleted = yield* Effect.forEach(diff.remove, (entry) =>
    Effect.gen(function* () {
      if (entry.pending === true) {
        yield* Effect.logWarning(
          `Dropped ${entry.kind} ${entry.physicalName} from state. Its create did not finish, so check whether it exists.`
        )
      } else {
        yield* client.remove(entry.kind, entry.cloudflareId, entry.logicalName)
      }
      yield* dropEntry(resourceKey(entry))
      yield* save
      return entry.pending !== true
    })
  ).pipe(Effect.map((results) => results.filter(Boolean).length))

  for (const entry of diff.forget) {
    yield* Effect.logWarning(
      `Dropped ${entry.kind} ${entry.physicalName} from state without deleting it, because the state store uses it.`
    )
    yield* dropEntry(resourceKey(entry))
  }

  const final = yield* Ref.get(ledger)
  const next = [...final.entries.values()]
  if (!sameState(next, final.saved)) {
    yield* save
  }
  return { created, updated, deleted, next }
})

/** Plan writes nothing. Apply holds the lock, saves state after each call, then writes the config. */
export const reconcile = Effect.fn("effected-cf/reconcile")(function* (
  resources: ReadonlyArray<Resource>,
  key: StageKey,
  options: ReconcileOptions
) {
  yield* checkKey(key)
  if (options.mode === "apply") {
    yield* checkStack(resources)
  } else {
    yield* validate(resources)
  }
  const ttl = options.lockTtlMs ?? defaultLockTtlMs
  if (!Number.isInteger(ttl) || ttl < minLockTtlMs || ttl > maxLockTtlMs) {
    return yield* new InvalidInput({
      message: `lockTtlMs must be a whole number of milliseconds from ${minLockTtlMs} to ${maxLockTtlMs}`
    })
  }
  const store = yield* StateStore
  const label = `${key.app}/${key.stage}`

  if (options.mode === "plan") {
    const state = yield* store.read(key)
    const diff = yield* diffAccount(resources, state, store)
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
        "mode is apply, but no Account layer is provided. Install cloudflare and provide Account.layer(new Cloudflare({ apiToken }), accountId)."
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
        applyChanges(resources, key, store, account.value),
        renewLock(store, key, owner, ttl)
      )
    ),
    Effect.scoped
  )

  const ids = new Map(next.map((entry) => [resourceKey(entry), entry.cloudflareId]))
  const files = yield* writeWorkerConfigs(options.cwd, resources, ids)
  const report: ReconcileReport = { created, updated, deleted }
  yield* Effect.logInfo(
    `Applied ${label}: created ${created}, updated ${updated}, deleted ${deleted}${
      files.length === 0 ? "" : `. Wrote ${files.join(", ")}`
    }`
  )
  return report
})
