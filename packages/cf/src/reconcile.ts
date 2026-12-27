import { Array as Arr, Duration, Effect, Option, Order, Path, Ref, Schedule, Schema } from "effect"
import { Account } from "./account.ts"
import type { AccountApi, ListedKind } from "./account.ts"
import {
  apiPropsHash,
  createdPropsHash,
  layerHashing,
  matchesLegacyHash,
  resourceKey
} from "./canonical.ts"
import {
  checkConfigTargets,
  configDirectory,
  resolveIn,
  workerConfigFile,
  exportedNames,
  findStaleConfigs,
  lockDirectories,
  removeStaleConfigs,
  renderWorkerConfigs,
  workerDirectory,
  workerLayout,
  writeWorkerConfigs
} from "./config.ts"
import type { ConfigFile, WorkerConfigFile, WorkerLayout } from "./config.ts"
import { Deployer } from "./deployer.ts"
import type { DeployerApi } from "./deployer.ts"
import {
  AccountOperationFailed,
  ApiError,
  ImmutableProp,
  LockRenewal,
  MissingAccount,
  MissingWorkerScripts,
  MissingDeployer,
  ResourceRejected,
  StateError,
  StateLocked,
  WorkerOperationFailed,
  workerFailed
} from "./errors.ts"
import type { InvalidInput } from "./errors.ts"
import { decodeResource } from "./props.ts"
import type { AccountResource, DeclaredResource, WorkerResource } from "./props.ts"
import { isAccountKind } from "./resource.ts"
import type { AccountKind, Mutable, Resource } from "./resource.ts"
import {
  StateResources,
  StateStore,
  accountIds,
  checkKey,
  millisInRange,
  randomId,
  sortResources
} from "./state-model.ts"
import type {
  RecordedDeployment,
  StageKey,
  StateResource,
  StateSnapshot,
  StateStoreApi
} from "./state-model.ts"
import { physicalNameOf } from "./stage.ts"
import { WorkerScripts } from "./workers.ts"
import type { LiveWorker, WorkerScriptsApi } from "./workers.ts"

/** A Worker whose deployment serving traffic is not the one state recorded. */
export interface WorkerDrift {
  readonly logicalName: string
  readonly physicalName: string
  /** The deployment id in state, if one was recorded. */
  readonly recorded: string | undefined
  /** The deployment id serving traffic, if any. */
  readonly live: string | undefined
  /** `false` when the script no longer exists. */
  readonly exists: boolean
}

export interface ReconcileReport {
  readonly created: number
  readonly updated: number
  /** Account resources and Workers deleted. A Worker that was already gone leaves state uncounted. */
  readonly deleted: number
  /** Declared Workers in state whose live deployment differs from the recorded one. */
  readonly drifted: ReadonlyArray<WorkerDrift>
  /** Workers with `deploy: "apply"` that were deployed. Plan counts config and drift, not code. */
  readonly deployed: number
}

export interface ReconcileOptions {
  /** `plan` writes nothing. */
  readonly mode: "plan" | "apply"
  /** Where each Worker's `directory` starts. */
  readonly cwd: string
  /** Apply lock lifetime, such as `"5 minutes"`: 1 second to 24 hours, default 5 minutes. Renewed every fifth of it. */
  readonly lockTtl?: Duration.Input
  /**
   * Lets apply delete a removed Worker that exports Durable Objects, stop exporting a class from
   * a kept Worker, or adopt a Worker whose live classes the stack drops. Each deletes the classes'
   * data. `true` allows it for every Worker; a list allows it for those logical names only.
   */
  readonly deleteDurableObjects?: boolean | ReadonlyArray<string>
  /**
   * Passes `--force` to `cf deploy` for a Worker whose live deployment apply cannot vouch for:
   * one that drifted, is being adopted, whose last deploy did not finish, or that was last
   * deployed outside apply.
   */
  readonly force?: boolean
  /**
   * Physical names apply may delete although they are not `<app>-<logical name>-<stage>`. Only
   * needed after `reconcile` was given resources with names of their own.
   */
  readonly allowDelete?: ReadonlyArray<string>
  /** How long apply waits for a new deployment to be listed after `cf deploy`. Default 30 seconds. */
  readonly deploymentTimeout?: Duration.Input
}

const defaultLockTtl = Duration.minutes(5)

const lockTtlMillis = millisInRange(
  1000,
  86_400_000,
  "lockTtl must be a whole number of milliseconds from 1 second to 24 hours"
)

const defaultDeploymentTimeout = Duration.seconds(30)

const deploymentTimeoutMillis = millisInRange(
  1000,
  600_000,
  "deploymentTimeout must be a whole number of milliseconds from 1 second to 10 minutes"
)

/** An account resource with the hash of the props the API sees. */
interface Planned {
  readonly resource: AccountResource
  readonly hash: string
}

type AccountEntry = StateResource & { readonly kind: AccountKind }

const isAccountEntry = (entry: StateResource): entry is AccountEntry => isAccountKind(entry.kind)

const isWorkerEntry = (entry: StateResource) => entry.kind === "worker"

interface AccountDiff {
  readonly create: ReadonlyArray<Planned>
  readonly update: ReadonlyArray<Planned & { readonly id: string }>
  readonly keep: ReadonlyArray<StateResource>
  readonly remove: ReadonlyArray<AccountEntry>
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

const decodeR2Hash = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ locationHint: Schema.NullOr(Schema.String) }))
)

/** The location hint an R2 props hash recorded. `undefined` when the hash cannot be read. */
const previousLocationHint = (propsHash: string) =>
  Option.getOrUndefined(Option.map(decodeR2Hash(propsHash), (props) => props.locationHint))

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
    const existing = previous.get(key)
    const hash = yield* apiPropsHash(resource, declarations[index], existing?.propsHash)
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
        // Only CORS and lifecycle rules can change in place.
        if (previousLocationHint(existing.propsHash) !== (resource.props.locationHint ?? null)) {
          return yield* immutable(resource, "locationHint")
        }
        update.push({ id: existing.cloudflareId, resource, hash })
        break
      case "vectorize":
        return yield* immutable(resource, "indexConfig")
      case "queue":
        if (resource.props.messageRetentionSeconds === undefined) {
          return yield* immutable(resource, "messageRetentionSeconds")
        }
        update.push({ id: existing.cloudflareId, resource, hash })
        break
      case "hyperdrive":
        if (yield* matchesLegacyHash(resource, declarations[index], existing.propsHash)) {
          keep.push({ ...existing, propsHash: hash })
          break
        }
        update.push({ id: existing.cloudflareId, resource, hash })
        break
      case "d1":
      case "kv":
        keep.push({ ...existing, propsHash: hash })
    }
  }
  const gone = state.resources
    .filter(isAccountEntry)
    .filter((resource) => !desired.has(resourceKey(resource)))
  const remove = gone.filter((resource) => !reserved.has(nameKey(resource)))
  const forget = gone.filter((resource) => reserved.has(nameKey(resource)))
  const diff: AccountDiff = { create, update, keep, remove, forget }
  return diff
}, Effect.provide(layerHashing))

/** A declared Worker and its entry in state, if any. */
interface PlannedWorker {
  readonly worker: WorkerResource
  /** Its entry, or the entry of a removed Worker with the same script name, such as after a case change. */
  readonly existing: StateResource | undefined
}

interface WorkerDiff {
  readonly declared: ReadonlyArray<PlannedWorker>
  /** Removed Workers apply deletes, in order: Workers before the Workers they reference. */
  readonly remove: ReadonlyArray<StateResource>
  /** Removed Workers only claimed, never deployed: dropped from state, never deleted. */
  readonly drop: ReadonlyArray<StateResource>
}

const dataLoss = (
  entry: { readonly kind: string; readonly logicalName: string },
  message: string
) =>
  new ResourceRejected({
    kind: entry.kind,
    logicalName: entry.logicalName,
    message: `${message} and their data. Pass deleteDurableObjects: ["${entry.logicalName}"] to allow it.`
  })

/** Whether `deleteDurableObjects` lets this Worker lose Durable Object classes. */
type Allowed = ReconcileOptions["deleteDurableObjects"]

const allowsDataLoss = (allowed: Allowed, logicalName: string) =>
  allowed === true || (Array.isArray(allowed) && allowed.includes(logicalName))

/** Each item after the items it depends on. A cycle is broken at its first member in order. */
const dependencyOrder = <A>(
  items: ReadonlyArray<A>,
  name: (item: A) => string,
  dependsOn: (item: A) => ReadonlyArray<string>
): ReadonlyArray<A> => {
  const byName = new Map(items.map((item) => [name(item), item]))
  const waiting = [...items]
  const done = new Set<string>()
  const order: Array<A> = []
  const unmet = (item: A) =>
    dependsOn(item).filter((other) => byName.has(other) && !done.has(other))
  /** Whether following unmet dependencies from `start` leads back to it. */
  const onCycle = (start: A) => {
    const seen = new Set<string>()
    const pending = [...unmet(start)]
    while (pending.length > 0) {
      const current = pending.pop() ?? ""
      if (current === name(start)) {
        return true
      }
      const item = byName.get(current)
      if (!seen.has(current) && item !== undefined) {
        seen.add(current)
        pending.push(...unmet(item))
      }
    }
    return false
  }
  while (waiting.length > 0) {
    const ready = waiting.findIndex((item) => unmet(item).length === 0)
    const index = ready === -1 ? waiting.findIndex(onCycle) : ready
    const [next] = waiting.splice(Math.max(index, 0), 1)
    if (next !== undefined) {
      order.push(next)
      done.add(name(next))
    }
  }
  return order
}

/** Each Worker before the Workers it references. */
const deleteOrder = (entries: ReadonlyArray<StateResource>) =>
  [
    ...dependencyOrder(
      entries,
      (entry) => entry.logicalName,
      (entry) => entry.dependsOn ?? []
    )
  ].reverse()

const diffWorkers = Effect.fnUntraced(function* (layout: WorkerLayout, state: StateSnapshot) {
  const previous = new Map(
    state.resources.filter(isWorkerEntry).map((entry) => [resourceKey(entry), entry])
  )
  const claimed = new Set(layout.workers.map(resourceKey))
  const declared: Array<PlannedWorker> = []
  for (const worker of layout.workers) {
    const existing =
      previous.get(resourceKey(worker)) ??
      [...previous.values()].find(
        (entry) => entry.physicalName === worker.physicalName && !claimed.has(resourceKey(entry))
      )
    if (existing !== undefined && existing.physicalName !== worker.physicalName) {
      return yield* workerFailed(worker, "update", new ImmutableProp({ prop: "physicalName" }))
    }
    if (existing !== undefined) {
      previous.delete(resourceKey(existing))
    }
    declared.push({ worker, existing })
  }
  const removed = [...previous.values()]
  const diff: WorkerDiff = {
    declared,
    remove: deleteOrder(removed.filter((entry) => !claimedOnly(entry))),
    drop: removed.filter(claimedOnly)
  }
  return diff
})

type WorkerStatus = "claimed" | "deploying" | "settled"

const statusOf = (entry: StateResource): WorkerStatus => entry.status ?? "settled"

/** Claimed before its first deploy started: a script with its name may not be this stack's. */
const claimedOnly = (entry: StateResource) => statusOf(entry) === "claimed"

/** Workers that apply builds and deploys. */
const isManaged = (worker: WorkerResource) => worker.props.deploy === "apply"

const liveId = (live: LiveWorker) => (live.exists ? live.deployment?.id : undefined)

/** A settled entry whose recorded deployment is not the one serving traffic. */
const hasDrifted = (existing: StateResource | undefined, live: LiveWorker | undefined) =>
  existing !== undefined &&
  statusOf(existing) === "settled" &&
  live !== undefined &&
  existing.deployment?.id !== liveId(live)

/**
 * Whether apply can vouch for what serves traffic: nothing does, or the deployment apply
 * recorded does, and for a Worker apply deploys, apply made it.
 */
const vouched = (worker: WorkerResource, existing: StateResource | undefined, live: LiveWorker) =>
  !live.exists ||
  (existing !== undefined &&
    statusOf(existing) === "settled" &&
    existing.deployment?.id === liveId(live) &&
    (!isManaged(worker) || existing.deployedBy === "apply"))

/** Whether a managed Worker's state, config, or live deployment says to deploy it. */
const needsDeploy = (
  existing: StateResource | undefined,
  propsHash: string,
  live: LiveWorker | undefined
) =>
  existing === undefined ||
  statusOf(existing) !== "settled" ||
  existing.deployedBy !== "apply" ||
  existing.propsHash !== propsHash ||
  existing.codeHash === undefined ||
  hasDrifted(existing, live)

/** Classes in `had` that `kept` does not list. */
const droppedClasses = (had: ReadonlyArray<string>, kept: ReadonlyArray<string>) =>
  had.filter((name) => !kept.includes(name))

/**
 * Refuses losing the classes in `had` that `kept` does not list, unless `deleteDurableObjects`
 * allows it for this Worker. `describe` words the loss for the error.
 */
const guardClasses = (
  target: { readonly kind: string; readonly logicalName: string },
  had: ReadonlyArray<string>,
  kept: ReadonlyArray<string>,
  allowed: Allowed,
  describe: (dropped: string) => string
) => {
  const dropped = droppedClasses(had, kept)
  return dropped.length === 0 || allowsDataLoss(allowed, target.logicalName)
    ? Effect.void
    : Effect.fail(dataLoss(target, describe(dropped.join(", "))))
}

/**
 * Refuses a config that stops exporting a Durable Object class state recorded for a Worker
 * apply deploys. A claimed Worker never deployed its classes, and one known not to exist holds
 * no data. Without `live`, every Worker is assumed to exist. With it, a Worker apply cannot
 * vouch for is left to {@link checkLiveClasses}: its live classes decide, as recorded ones may
 * include classes an unfinished deploy never made live. For a Worker apply does not deploy,
 * the recorded classes are only the config apply last wrote, so it warns instead.
 */
const checkKeptClasses = Effect.fnUntraced(function* (
  declared: ReadonlyArray<PlannedWorker>,
  live: ReadonlyMap<string, LiveWorker> | undefined,
  layout: WorkerLayout,
  allowed: Allowed
) {
  for (const { worker, existing } of declared) {
    const current = live?.get(resourceKey(worker))
    if (
      existing === undefined ||
      claimedOnly(existing) ||
      current?.exists === false ||
      (current !== undefined && !vouched(worker, existing, current))
    ) {
      continue
    }
    if (!isManaged(worker)) {
      const kept = exportedNames(layout, worker)
      const dropped = droppedClasses(existing.durableObjects ?? [], kept)
      if (dropped.length > 0) {
        yield* Effect.logWarning(
          `Worker ${worker.physicalName}'s config no longer exports Durable Object classes ${dropped.join(", ")}. Deploying it deletes them, if they are live.`
        )
      }
      continue
    }
    yield* guardClasses(
      worker,
      existing.durableObjects ?? [],
      exportedNames(layout, worker),
      allowed,
      (dropped) =>
        `Worker ${worker.physicalName} would stop exporting Durable Object classes ${dropped}, which deletes them`
    )
  }
})

/**
 * Refuses a change that deletes Durable Object classes a Worker may hold data in: recorded
 * classes a kept Worker stops exporting, or a removed Worker's recorded classes.
 */
const checkRecordedClasses = Effect.fnUntraced(function* (
  workers: WorkerDiff,
  live: ReadonlyMap<string, LiveWorker> | undefined,
  layout: WorkerLayout,
  options: ReconcileOptions
) {
  yield* checkKeptClasses(workers.declared, live, layout, options.deleteDurableObjects)
  // With live reads, the live classes of a removed Worker decide (checkLiveClasses), not the
  // ones state recorded, which may never have been deployed.
  if (live !== undefined) {
    return
  }
  for (const entry of workers.remove) {
    yield* guardClasses(
      entry,
      entry.durableObjects ?? [],
      [],
      options.deleteDurableObjects,
      (dropped) =>
        `removing Worker ${entry.physicalName} deletes its Durable Object classes ${dropped}`
    )
  }
})

type Claimant = {
  readonly kind: string
  readonly logicalName: string
  readonly physicalName: string
}

const checkClaims = Effect.fnUntraced(function* (
  claimants: ReadonlyArray<Claimant>,
  key: StageKey,
  store: StateStoreApi
) {
  if (claimants.length === 0) {
    return
  }
  const claimed = new Map((yield* store.claimed(key)).map((claim) => [nameKey(claim), claim]))
  for (const resource of claimants) {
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

/** Recorded resources apply deletes. A pending one is only dropped from state. */
const deletions = (diff: AccountDiff, workers: WorkerDiff): ReadonlyArray<StateResource> => [
  ...workers.remove,
  ...diff.remove.filter((entry) => entry.pending !== true)
]

/**
 * Resources whose names no other stage may hold: those that will be new in state, meaning account
 * creates and Workers not yet recorded, and those apply deletes.
 */
const claimants = (diff: AccountDiff, workers: WorkerDiff): ReadonlyArray<Claimant> => [
  ...diff.create.map(({ resource }) => resource),
  ...workers.declared.filter(({ existing }) => existing === undefined).map(({ worker }) => worker),
  ...deletions(diff, workers)
]

const isListedKind = (kind: AccountKind): kind is ListedKind =>
  kind !== "r2" && kind !== "vectorize"

const notOwned = (entry: Claimant, problem: string) =>
  new ResourceRejected({
    kind: entry.kind,
    logicalName: entry.logicalName,
    message: `${problem}. State may have been changed outside apply, so nothing was changed. Correct or remove the ${entry.kind} entry ${JSON.stringify(entry.logicalName)} in state.`
  })

/**
 * State can be written by people who may not touch the resources it names, so a delete needs more
 * than an entry: the name this stack gives the resource, and an id that agrees with it. This
 * covers what can be told without Cloudflare. {@link checkLiveNames} covers the rest.
 */
const checkRecordedNames = Effect.fnUntraced(function* (
  diff: AccountDiff,
  workers: WorkerDiff,
  key: StageKey,
  allowDelete: ReadonlyArray<string>
) {
  const removed = deletions(diff, workers)
  for (const entry of removed) {
    const expected = physicalNameOf(key, entry.logicalName)
    if (entry.physicalName !== expected && !allowDelete.includes(entry.physicalName)) {
      return yield* notOwned(
        entry,
        `refusing to delete ${entry.kind} ${JSON.stringify(entry.physicalName)}, which is not named ${JSON.stringify(expected)} as this stack would name it. If it is this stack's, pass allowDelete with its name`
      )
    }
  }
  const recorded = [
    ...removed,
    ...diff.keep,
    ...diff.update.map(({ id, resource }) => ({ ...resource, cloudflareId: id }))
  ]
  for (const entry of recorded) {
    const idIsName = !isAccountKind(entry.kind) || !isListedKind(entry.kind)
    if (idIsName && entry.cloudflareId !== entry.physicalName) {
      return yield* notOwned(
        entry,
        `state records ${entry.kind} ${JSON.stringify(entry.physicalName)} with the id of another, ${JSON.stringify(entry.cloudflareId)}`
      )
    }
  }
  yield* Effect.forEach(
    removed,
    (entry) =>
      Effect.logInfo(
        `To delete: ${entry.kind} ${JSON.stringify(entry.physicalName)}, id ${JSON.stringify(entry.cloudflareId)}`
      ),
    { discard: true }
  )
})

/**
 * Looks up every recorded id apply would delete, update, or write into a binding, and refuses one
 * whose live name is not the recorded name. Returns the keys of the removed entries whose id was
 * not listed, which are already gone.
 */
const checkLiveNames = Effect.fnUntraced(function* (diff: AccountDiff, client: AccountApi) {
  type Use = "delete" | "update" | "bind"
  type Target = Claimant & { readonly id: string; readonly use: Use }
  const byKind = new Map<ListedKind, Array<Target>>()
  const add = (entry: Claimant, id: string, use: Use) => {
    // A queue is bound by name, so the id of a kept one is not used.
    if (
      !isAccountKind(entry.kind) ||
      !isListedKind(entry.kind) ||
      (use === "bind" && entry.kind === "queue")
    ) {
      return
    }
    const targets = byKind.get(entry.kind) ?? []
    targets.push({
      kind: entry.kind,
      logicalName: entry.logicalName,
      physicalName: entry.physicalName,
      id,
      use
    })
    byKind.set(entry.kind, targets)
  }
  for (const entry of diff.remove.filter(({ pending }) => pending !== true)) {
    add(entry, entry.cloudflareId, "delete")
  }
  for (const { id, resource } of diff.update) {
    add(resource, id, "update")
  }
  for (const entry of diff.keep) {
    add(entry, entry.cloudflareId, "bind")
  }
  const gone = new Set<string>()
  for (const [kind, targets] of byKind) {
    const [first] = targets
    if (first === undefined) {
      continue
    }
    if (client.names === undefined) {
      return yield* notOwned(
        first,
        `cannot check which ${kind} the recorded id ${JSON.stringify(first.id)} is, because the Account service has no names method`
      )
    }
    const live = yield* client.names(kind, first.logicalName)
    for (const target of targets) {
      const name = live.get(target.id)
      const what = `${kind} ${JSON.stringify(target.physicalName)}`
      if (name !== undefined && name !== target.physicalName) {
        return yield* notOwned(
          target,
          `refusing to ${target.use} ${what}: its recorded id ${JSON.stringify(target.id)} is ${JSON.stringify(name)}. If it was renamed, rename it back`
        )
      }
      if (name === undefined && target.use === "update") {
        return yield* notOwned(
          target,
          `refusing to update ${what}: its recorded id ${JSON.stringify(target.id)} is not in the account`
        )
      }
      if (name === undefined) {
        yield* Effect.logWarning(
          `The recorded id ${JSON.stringify(target.id)} of ${what} is not in the account.`
        )
        if (target.use === "delete") {
          gone.add(resourceKey(target))
        }
      }
    }
  }
  return gone
})

/** In state and not only claimed, so a live script with its name is this stack's. */
const ours = (existing: StateResource | undefined) =>
  existing !== undefined && !claimedOnly(existing)

/** Refuses a live script under a declared Worker's name that is not this stack's, unless adopted. */
const refuseForeign = (
  worker: WorkerResource,
  existing: StateResource | undefined,
  live: LiveWorker,
  when: string
) =>
  !ours(existing) && live.exists && worker.props.adopt !== true
    ? Effect.fail(
        new ResourceRejected({
          kind: worker.kind,
          logicalName: worker.logicalName,
          message: `Worker ${worker.physicalName} ${when} and was not created by this stack. Declare it with { adopt: true } to manage it, as you must too for a Worker you deployed from this stack's config while apply could not read Workers. Removing an adopted Worker from the stack deletes it.`
        })
      )
    : Effect.void

/** Refuses deploying a managed Worker without the live classes the stack does not declare. */
const guardLiveClasses = (
  worker: WorkerResource,
  live: ReadonlyArray<string>,
  layout: WorkerLayout,
  allowed: Allowed
) =>
  guardClasses(
    worker,
    live,
    exportedNames(layout, worker),
    allowed,
    (dropped) =>
      `Worker ${worker.physicalName} exports Durable Object classes ${dropped}, which the stack does not, so deploying it deletes them`
  )

/**
 * Reads declared and removed Workers. Fails if a declared one exists but is not this stack's,
 * meaning not in state or only claimed, and is not adopted.
 */
const readLive = Effect.fnUntraced(function* (workers: WorkerDiff, scripts: WorkerScriptsApi) {
  const targets = [...workers.declared.map(({ worker }) => worker), ...workers.remove]
  const live = yield* Effect.forEach(targets, (target) => scripts.live(target), {
    concurrency: 4
  })
  const found = new Map<string, LiveWorker>()
  for (const [index, target] of targets.entries()) {
    found.set(resourceKey(target), live[index] ?? { exists: false })
  }
  for (const { worker, existing } of workers.declared) {
    yield* refuseForeign(
      worker,
      existing,
      found.get(resourceKey(worker)) ?? { exists: false },
      "already exists"
    )
  }
  return found
})

const driftOf = (
  workers: WorkerDiff,
  live: ReadonlyMap<string, LiveWorker>
): ReadonlyArray<WorkerDrift> =>
  workers.declared.flatMap(({ worker, existing }) => {
    const current = live.get(resourceKey(worker))
    if (current === undefined || !hasDrifted(existing, current)) {
      return []
    }
    return [
      {
        logicalName: worker.logicalName,
        physicalName: worker.physicalName,
        recorded: existing?.deployment?.id,
        live: liveId(current),
        exists: current.exists
      }
    ]
  })

const logDrift = (drifted: ReadonlyArray<WorkerDrift>) =>
  Effect.forEach(
    drifted,
    (drift) =>
      Effect.logWarning(
        drift.exists
          ? `Worker ${drift.physicalName} is serving deployment ${drift.live ?? "none"}, but state recorded ${drift.recorded ?? "none"}`
          : `Worker ${drift.physicalName} no longer exists, but state recorded deployment ${drift.recorded ?? "none"}`
      ),
    { discard: true }
  )

/** Each Worker after the Workers it depends on. */
const deployOrder = (configs: ReadonlyArray<WorkerConfigFile>) =>
  dependencyOrder(
    configs,
    (config) => config.worker.logicalName,
    (config) => config.dependsOn
  )

const decodeAll = (resources: ReadonlyArray<Resource>) => Effect.forEach(resources, decodeResource)

/**
 * Refuses a config that stops exporting a Durable Object class state recorded for its Worker,
 * as apply does, for `writeConfig`, which cannot see what is live.
 */
export const checkWrittenClasses = Effect.fnUntraced(function* (
  layout: WorkerLayout,
  state: StateSnapshot,
  deleteDurableObjects: Allowed
) {
  const workers = yield* diffWorkers(layout, state)
  yield* checkKeptClasses(workers.declared, undefined, layout, deleteDurableObjects)
})

/** Decodes the declarations and checks the Workers' layout. Needs no state. */
export const checkDeclarations = Effect.fnUntraced(function* (resources: ReadonlyArray<Resource>) {
  const declared = yield* decodeAll(resources)
  const layout = yield* workerLayout(declared)
  return { declared, layout }
})

/** Checks that need no state, and returns the decoded declarations. */
export const checkStack = Effect.fn("effected-cf/checkStack")(function* (
  resources: ReadonlyArray<Resource>
) {
  const { declared } = yield* checkDeclarations(resources)
  return declared
})

const entryOf = ({ resource, hash }: Planned, cloudflareId: string): StateResource => ({
  kind: resource.kind,
  logicalName: resource.logicalName,
  physicalName: resource.physicalName,
  cloudflareId,
  propsHash: hash
})

const workerEntry = (
  config: WorkerConfigFile,
  live: LiveWorker,
  deployedBy: "apply" | "external"
): StateResource => {
  const { worker, durableObjects, dependsOn } = config
  const entry: Mutable<StateResource> = {
    kind: "worker",
    logicalName: worker.logicalName,
    physicalName: worker.physicalName,
    cloudflareId: worker.physicalName,
    propsHash: config.hash,
    configFile: config.file,
    configHash: config.hash,
    status: "settled"
  }
  if (live.exists && live.deployment !== undefined) {
    entry.deployment = live.deployment
    entry.deployedBy = deployedBy
  }
  if (durableObjects.length > 0) {
    entry.durableObjects = durableObjects
  }
  if (dependsOn.length > 0) {
    entry.dependsOn = dependsOn
  }
  return entry
}

const union = (
  left: ReadonlyArray<string> | undefined,
  right: ReadonlyArray<string> | undefined
): ReadonlyArray<string> => Arr.sort(Arr.union(left ?? [], right ?? []), Order.String)

/**
 * Adds the classes and references of `previous`, so after a deploy that may have shipped either
 * config, state still guards the data and delete order of both.
 */
const withPrevious = (
  entry: StateResource,
  previous: StateResource | undefined,
  keepClasses = true
): StateResource => {
  const merged: Mutable<StateResource> = { ...entry }
  const durableObjects = keepClasses
    ? union(previous?.durableObjects, entry.durableObjects)
    : (entry.durableObjects ?? [])
  if (durableObjects.length > 0) {
    merged.durableObjects = durableObjects
  }
  const dependsOn = union(previous?.dependsOn, entry.dependsOn)
  if (dependsOn.length > 0) {
    merged.dependsOn = dependsOn
  }
  return merged
}

/** Written when a new managed Worker is claimed, before anything is built or deployed. */
const claimEntry = (config: WorkerConfigFile): StateResource => ({
  ...workerEntry(config, { exists: false }, "apply"),
  status: "claimed"
})

/**
 * Written before `cf deploy`. Keeps the deployment apply last recorded, never the live one.
 * Classes `allowed` lets the Worker lose are not kept: their loss was already accepted.
 */
const deployingEntry = (
  config: WorkerConfigFile,
  existing: StateResource | undefined,
  allowed: Allowed
) => {
  const entry: Mutable<StateResource> = {
    ...workerEntry(config, { exists: false }, "apply"),
    status: "deploying"
  }
  if (existing?.deployment !== undefined) {
    entry.deployment = existing.deployment
  }
  if (existing?.deployedBy !== undefined) {
    entry.deployedBy = existing.deployedBy
  }
  return withPrevious(entry, existing, !allowsDataLoss(allowed, config.worker.logicalName))
}

const sameState = Schema.toEquivalence(StateResources)

const isLocked = Schema.is(StateLocked)

/** Locks apply takes after the state lock, renewed with it. */
type Renewal = Effect.Effect<void, StateError | StateLocked>

/**
 * Retries until the lock would expire. Renewals are uninterruptible, so one in flight
 * cannot recreate the lock after release.
 */
const renewLock = (
  store: StateStoreApi,
  key: StageKey,
  owner: string,
  ttl: number,
  renewals: Ref.Ref<Renewal>
) => {
  const interval = Duration.millis(Math.floor(ttl / 5))
  const lost = (cause: InvalidInput | StateError) =>
    Effect.fail(
      new StateError({ reason: new LockRenewal({ app: key.app, stage: key.stage, cause }) })
    )
  /** Uninterruptible, so a renewal in flight cannot recreate a lock after release, and retried while it might yet succeed. */
  const withRetry = <E extends { readonly message: string }>(
    renew: Effect.Effect<void, E>,
    what: string
  ) =>
    Effect.uninterruptible(renew).pipe(
      Effect.tapError((error) =>
        isLocked(error)
          ? Effect.void
          : Effect.logWarning(`Could not renew ${what}. Retrying. ${error.message}`)
      ),
      Effect.retry({
        schedule: Schedule.spaced(interval),
        times: 3,
        while: (error) => !isLocked(error)
      })
    )
  const renewOnce = withRetry(
    store.lock(key, owner, ttl),
    `the lock for ${key.app}/${key.stage}`
  ).pipe(
    Effect.catchTags({
      "@chr33s/effected-cf/InvalidInput": lost,
      "@chr33s/effected-cf/StateError": lost
    })
  )
  // The directory locks too, in the same race with apply, so losing one stops apply rather
  // than letting it run unlocked. Each loop retries on its own clock, so one lock's retries
  // never delay the other's renewal past its lifetime.
  const renewOthers = withRetry(
    Effect.flatten(Ref.get(renewals)),
    `the Worker directory locks for ${key.app}/${key.stage}`
  ).pipe(
    Effect.mapError(
      (cause) =>
        new StateError({ reason: new LockRenewal({ app: key.app, stage: key.stage, cause }) })
    )
  )
  const loop = <E>(renew: Effect.Effect<void, E>) =>
    Effect.sleep(interval).pipe(Effect.andThen(renew), Effect.forever)
  return Effect.raceFirst(loop(renewOnce), loop(renewOthers))
}

type CreateProgress = "attempted" | "settled" | "conflicted"

interface Ledger {
  readonly entries: ReadonlyMap<string, StateResource>
  readonly version: string | undefined
  readonly saved: ReadonlyArray<StateResource>
}

/** Worker reads, when they can be made. */
type WorkerAccess =
  | {
      readonly readable: true
      readonly reader: WorkerScriptsApi
      /** Declared and removed Workers. */
      readonly live: ReadonlyMap<string, LiveWorker>
      /** Durable Object classes live scripts export, by script name, where apply listed them. */
      readonly classes: ReadonlyMap<string, ReadonlyArray<string>>
    }
  | { readonly readable: false }

interface Inspection {
  readonly state: StateSnapshot
  readonly diff: AccountDiff
  readonly workers: WorkerDiff
  /** Readable whenever apply has to deploy or delete a Worker. */
  readonly access: WorkerAccess
  readonly drifted: ReadonlyArray<WorkerDrift>
}

const isDenied = (status: number | undefined) => status === 401 || status === 403

/** A Worker read the token is not allowed to make. */
const denied = (error: unknown): error is WorkerOperationFailed =>
  Schema.is(WorkerOperationFailed)(error) &&
  Schema.is(ApiError)(error.reason) &&
  isDenied(error.reason.status)

const missingScripts = () =>
  new MissingWorkerScripts({
    message:
      "the stack declares or records Workers, but no WorkerScripts layer is provided. Account.layer provides it."
  })

/**
 * Refuses to delete Durable Object classes that live scripts export but the stack does not
 * keep: a declared Worker apply cannot vouch for (adopted, drifted, or unfinished) whose live
 * classes the stack does not declare, or a removed Worker with any live classes.
 */
const checkLiveClasses = Effect.fnUntraced(function* (
  workers: WorkerDiff,
  live: ReadonlyMap<string, LiveWorker>,
  layout: WorkerLayout,
  scripts: WorkerScriptsApi,
  options: ReconcileOptions
) {
  const exists = (target: { readonly kind: string; readonly logicalName: string }) =>
    live.get(resourceKey(target))?.exists === true
  const declared = workers.declared
    .filter(
      ({ worker, existing }) =>
        exists(worker) &&
        !vouched(worker, existing, live.get(resourceKey(worker)) ?? { exists: false }) &&
        !allowsDataLoss(options.deleteDurableObjects, worker.logicalName)
    )
    .map(({ worker }) => worker)
  // Every live removed Worker is listed, so its delete knows to force out its classes.
  const removed = workers.remove.filter(exists)
  if (declared.length === 0 && removed.length === 0) {
    return new Map<string, ReadonlyArray<string>>()
  }
  const classes = yield* scripts.classes([...declared, ...removed])
  for (const worker of declared) {
    const had = classes.get(worker.physicalName) ?? []
    const kept = exportedNames(layout, worker)
    if (isManaged(worker)) {
      yield* guardLiveClasses(worker, had, layout, options.deleteDurableObjects)
      continue
    }
    // Apply does not deploy this Worker, so it only warns about the config it writes.
    const dropped = droppedClasses(had, kept)
    if (dropped.length > 0) {
      yield* Effect.logWarning(
        `Worker ${worker.physicalName} exports Durable Object classes ${dropped.join(", ")}, which its generated config does not. Deploying that config deletes them.`
      )
    }
  }
  for (const entry of removed) {
    yield* guardClasses(
      entry,
      classes.get(entry.physicalName) ?? [],
      [],
      options.deleteDurableObjects,
      (dropped) =>
        `removing Worker ${entry.physicalName} deletes its live Durable Object classes ${dropped}`
    )
  }
  return classes
})

/**
 * Reads state and Worker deployments, and checks everything that changes nothing. This is the
 * one place that decides whether Workers can be read: without `WorkerScripts`, or with a token
 * that gets 401 or 403, drift is not reported and apply leaves Workers in state as they are,
 * unless it has to deploy or delete one, which fails.
 */
const inspect = Effect.fnUntraced(function* (
  declared: ReadonlyArray<DeclaredResource>,
  declarations: ReadonlyArray<Resource>,
  layout: WorkerLayout,
  key: StageKey,
  store: StateStoreApi,
  options: ReconcileOptions,
  scripts: Option.Option<WorkerScriptsApi>
) {
  const state = yield* store.read(key)
  const diff = yield* diffAccount(declared, declarations, state, store)
  const workers = yield* diffWorkers(layout, state)
  yield* checkRecordedNames(diff, workers, key, options.allowDelete ?? [])
  yield* checkClaims(claimants(diff, workers), key, store)
  yield* checkConfigTargets(options.cwd, layout)
  const changesWorkers =
    workers.remove.length > 0 || workers.declared.some(({ worker }) => isManaged(worker))
  const required = options.mode === "apply" && changesWorkers
  type Read = {
    readonly reader: WorkerScriptsApi
    readonly live: ReadonlyMap<string, LiveWorker>
  }
  /** Without Worker reads: fails when apply needs them, and otherwise warns, saying when apply will fail. */
  const unread = <E>(failure: E, warning: string): Effect.Effect<Read | undefined, E> =>
    required
      ? Effect.fail(failure)
      : Effect.logWarning(
          changesWorkers
            ? `${warning} Apply will fail, because it has to deploy or delete a Worker.`
            : warning
        ).pipe(Effect.as(undefined))
  const hasWorkers =
    workers.declared.length > 0 || workers.remove.length > 0 || workers.drop.length > 0
  const read: Read | undefined = Option.isNone(scripts)
    ? hasWorkers
      ? yield* unread(
          missingScripts(),
          "Worker deployments were not checked, because no WorkerScripts layer is provided. Account.layer provides it."
        )
      : undefined
    : yield* readLive(workers, scripts.value).pipe(
        Effect.map((live): Read | undefined => ({ reader: scripts.value, live })),
        // Apply fails on any read error when it has to change Workers. Otherwise reads only
        // report drift, so any read error is a warning.
        Effect.catchIf(
          (error): error is WorkerOperationFailed =>
            Schema.is(WorkerOperationFailed)(error) && (denied(error) || !required),
          (error) =>
            unread(
              error,
              `Worker deployments were not checked${denied(error) ? ", because the token cannot read them" : ""}. ${error.message}`
            )
        )
      )
  yield* checkRecordedClasses(workers, read?.live, layout, options)
  const access: WorkerAccess =
    read === undefined
      ? { readable: false }
      : {
          readable: true,
          ...read,
          classes: yield* checkLiveClasses(workers, read.live, layout, read.reader, options).pipe(
            Effect.catchIf(
              // Apply needs the classes only to deploy or delete a Worker.
              (error): error is WorkerOperationFailed =>
                Schema.is(WorkerOperationFailed)(error) && !required,
              (error) =>
                Effect.logWarning(
                  `Durable Object classes of live Workers were not checked, because the token cannot list them. Apply checks them before it deploys or deletes a Worker. ${error.message}`
                ).pipe(Effect.as(new Map<string, ReadonlyArray<string>>()))
            )
          )
        }
  const drifted = access.readable ? driftOf(workers, access.live) : []
  yield* logDrift(drifted)
  const inspection: Inspection = { state, diff, workers, access, drifted }
  return inspection
})

interface ApplyServices {
  /** Identifies this apply in the state and directory locks. */
  readonly owner: string
  /** Lifetime of the state and directory locks, renewed every fifth of it. */
  readonly lockTtl: number
  /** Where apply puts the renewal of the locks it takes after the state lock. */
  readonly renewals: Ref.Ref<Renewal>
  readonly store: StateStoreApi
  readonly client: AccountApi
  readonly scripts: Option.Option<WorkerScriptsApi>
  readonly deployer: Option.Option<DeployerApi>
}

const missingDeployer = () =>
  new MissingDeployer({
    message:
      'a Worker is declared with deploy: "apply", but no Deployer layer is provided. Provide Deployer.layerCli().'
  })

/** Between reads of the deployment list while waiting for a deploy to show up. */
const confirmInterval = Duration.millis(500)

/**
 * Waits up to `timeoutMillis` for a deployment other than `previous` to be listed, since the
 * list can lag behind `cf deploy`. `None` when none appeared in time, or the list could not be
 * read: `cf deploy` already succeeded, so that leaves the Worker deploying, not failed.
 */
const confirmDeployment = Effect.fnUntraced(function* (
  scripts: WorkerScriptsApi,
  worker: WorkerResource,
  previous: RecordedDeployment | undefined,
  timeoutMillis: number
) {
  // Newer than what served before, so a stale list that shows an older deployment does not count.
  const isNew = (after: LiveWorker) => {
    const deployment = after.exists ? after.deployment : undefined
    if (deployment === undefined || previous === undefined) {
      return deployment !== undefined
    }
    const created = Date.parse(deployment.createdOn)
    const before = Date.parse(previous.createdOn)
    // A time that does not parse cannot order them, so a different id has to do.
    const newer = Number.isNaN(created) || Number.isNaN(before) || created >= before
    return deployment.id !== previous.id && newer
  }
  return yield* scripts.live(worker).pipe(
    Effect.retry({ schedule: Schedule.spaced(confirmInterval), times: 2 }),
    Effect.repeat({ schedule: Schedule.spaced(confirmInterval), until: isNew }),
    Effect.timeoutOption(Duration.millis(timeoutMillis)),
    Effect.catch((error) =>
      Effect.logWarning(
        `Could not read the deployments of ${worker.physicalName} after cf deploy. ${error.message}`
      ).pipe(Effect.as(Option.none<LiveWorker>()))
    )
  )
})

const applyChanges = Effect.fn("effected-cf/applyChanges")(function* (
  declared: ReadonlyArray<DeclaredResource>,
  declarations: ReadonlyArray<Resource>,
  layout: WorkerLayout,
  key: StageKey,
  services: ApplyServices,
  options: ReconcileOptions,
  timeoutMillis: number
) {
  const { store, client } = services
  const { state, diff, workers, access, drifted } = yield* inspect(
    declared,
    declarations,
    layout,
    key,
    store,
    options,
    services.scripts
  )
  const deployer = workers.declared.some(({ worker }) => isManaged(worker))
    ? yield* Effect.fromOption(services.deployer).pipe(Effect.mapError(missingDeployer))
    : undefined
  // Before any change, so an id that is not this stack's stops apply before it starts.
  const gone = yield* checkLiveNames(diff, client)
  const path = yield* Path.Path
  const recorded = state.resources.filter(isWorkerEntry)
  // Configs a Worker left behind, other than a path a Worker writes now. 0.2 wrote the config to
  // the root and recorded no Workers, so on the first apply that does, the root is a candidate.
  const current = new Set(layout.workers.map(workerConfigFile))
  const staleCandidates = [
    ...recorded.flatMap(({ configFile, physicalName, configHash }): ReadonlyArray<ConfigFile> =>
      configFile === undefined
        ? []
        : [
            configHash === undefined
              ? { file: configFile, physicalName }
              : { file: configFile, physicalName, hash: configHash }
          ]
    ),
    ...(recorded.length === 0
      ? layout.workers.map((worker) => ({
          file: "cloudflare.config.ts",
          physicalName: worker.physicalName
        }))
      : [])
  ]
  // Only configs that still name their script, so apply locks no directory it would not touch.
  const stale = yield* findStaleConfigs(
    options.cwd,
    staleCandidates.filter(({ file }) => !current.has(file))
  )
  // Before any change, so a stage holding a shared directory stops apply before it starts.
  // Directories stale configs are removed from are locked too. A live lock is never taken over,
  // not even one this stage left: it expires within lockTtl, as the state lock does.
  const directoryLocks = yield* lockDirectories(
    options.cwd,
    [...layout.workers.map(workerDirectory), ...stale.map(({ file }) => configDirectory(file))],
    {
      app: key.app,
      stage: key.stage,
      owner: services.owner,
      kind: "apply",
      ttlMillis: services.lockTtl
    }
  )
  // Renewed with the state lock, so a crash blocks other stages only for one lock lifetime.
  yield* Ref.set(services.renewals, directoryLocks.renew)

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
  const saveIfChanged = Effect.gen(function* () {
    const current = yield* Ref.get(ledger)
    if (!sameState(sortResources([...current.entries.values()]), sortResources(current.saved))) {
      yield* save
    }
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
    const unapplied = outcome.exists ? undefined : outcome.unapplied
    // Created, but a follow-up call failed: recorded as created, so a removal deletes it and
    // the next apply finishes it as an update.
    const hash = unapplied === undefined ? planned.hash : createdPropsHash(planned.resource)
    yield* setEntry(name, entryOf({ ...planned, hash }, id))
    yield* mark(name, "settled")
    yield* save
    if (unapplied !== undefined) {
      return yield* unapplied
    }
    return !outcome.exists
  })

  const updateOne = Effect.fnUntraced(function* (change: Planned & { readonly id: string }) {
    yield* client.update(change.id, change.resource)
    yield* setEntry(resourceKey(change.resource), entryOf(change, change.id))
    yield* save
  })

  const deleteOne = Effect.fnUntraced(function* (entry: AccountEntry) {
    const pending = entry.pending === true
    if (pending) {
      yield* Effect.logWarning(
        `Dropped ${entry.kind} ${entry.physicalName} from state. Its create did not finish, so check whether it exists.`
      )
    } else if (!gone.has(resourceKey(entry))) {
      yield* client.remove(entry.kind, entry.cloudflareId, entry.logicalName)
    }
    yield* dropEntry(resourceKey(entry))
    yield* save
    return !pending
  })

  const planned = new Map(workers.declared.map((item) => [resourceKey(item.worker), item]))
  const existingOf = (worker: WorkerResource) => planned.get(resourceKey(worker))?.existing

  /** Records a Worker under its key, dropping the entry it took over from another key. */
  const recordWorker = Effect.fnUntraced(function* (worker: WorkerResource, entry: StateResource) {
    const existing = existingOf(worker)
    if (existing !== undefined && resourceKey(existing) !== resourceKey(worker)) {
      yield* dropEntry(resourceKey(existing))
    }
    yield* setEntry(resourceKey(worker), entry)
  })

  const targetOf = (worker: WorkerResource) => ({
    logicalName: worker.logicalName,
    physicalName: worker.physicalName,
    directory: path.resolve(resolveIn(path, options.cwd, workerDirectory(worker)))
  })

  /** Deploys unless the config, the code, and the live deployment all match state. */
  const deployWorker = Effect.fnUntraced(function* (
    config: WorkerConfigFile,
    codeHash: string,
    builder: DeployerApi,
    reader: WorkerScriptsApi,
    live: ReadonlyMap<string, LiveWorker>
  ) {
    const { worker } = config
    const existing = existingOf(worker)
    const before = live.get(resourceKey(worker)) ?? { exists: false }
    if (!needsDeploy(existing, config.hash, before) && existing?.codeHash === codeHash) {
      yield* recordWorker(worker, { ...workerEntry(config, before, "apply"), codeHash })
      return false
    }
    // Read again right before the deploy, and before state says a deploy started: builds take
    // time. A script that appeared meanwhile under a name this stack does not own yet is
    // refused, as at inspect, and a deployment made meanwhile must not be taken for this one.
    const justBefore = yield* reader.live(worker)
    yield* refuseForeign(worker, existing, justBefore, "appeared while apply was building")
    // A deployment made since inspect, which apply cannot vouch for, may have brought classes
    // inspect did not list. One inspect already checked needs no second listing.
    const changed = liveId(justBefore) !== liveId(before)
    if (changed && justBefore.exists && !vouched(worker, existing, justBefore)) {
      const classes = yield* reader.classes([worker])
      yield* guardLiveClasses(
        worker,
        classes.get(worker.physicalName) ?? [],
        layout,
        options.deleteDurableObjects
      )
    }
    yield* recordWorker(worker, deployingEntry(config, existing, options.deleteDurableObjects))
    yield* saveIfChanged
    yield* builder.deploy(targetOf(worker), {
      force: options.force === true && !vouched(worker, existing, justBefore),
      // Within Cloudflare's 100 characters: app and stage fit in a 63-character script name.
      message: `effected-cf apply ${key.app}/${key.stage}`
    })
    const after = yield* confirmDeployment(
      reader,
      worker,
      justBefore.exists ? justBefore.deployment : undefined,
      timeoutMillis
    )
    if (Option.isNone(after)) {
      yield* Effect.logWarning(
        `cf deploy finished, but no new deployment of ${worker.physicalName} was listed in time. It stays deploying, and the next apply deploys it again.`
      )
      return true
    }
    yield* recordWorker(worker, { ...workerEntry(config, after.value, "apply"), codeHash })
    yield* save
    yield* Effect.logInfo(
      `Deployed Worker ${worker.physicalName} as ${liveId(after.value) ?? "none"}`
    )
    return true
  })

  /** Builds every managed Worker, one at a time, before the first deploy, so a failed build ships nothing. */
  const deployAll = Effect.fnUntraced(function* (
    configs: ReadonlyArray<WorkerConfigFile>,
    builder: DeployerApi,
    reader: WorkerScriptsApi,
    live: ReadonlyMap<string, LiveWorker>
  ) {
    const order = deployOrder(configs)
    // One at a time: Worker directories can share caches that concurrent builds would race on.
    const codeHashes = yield* Effect.forEach(order, (config) =>
      builder.build(targetOf(config.worker))
    )
    let count = 0
    for (const [index, config] of order.entries()) {
      if (yield* deployWorker(config, codeHashes[index] ?? "", builder, reader, live)) {
        count += 1
      }
    }
    return count
  })

  /** `true` when a script was deleted. */
  const deleteWorker = Effect.fnUntraced(function* (
    entry: StateResource,
    reader: WorkerScriptsApi,
    classes: ReadonlyMap<string, ReadonlyArray<string>>
  ) {
    // Cloudflare refuses to delete a script that implements Durable Objects without force, and
    // the class guards already required deleteDurableObjects for it. Only the live listing
    // decides, since force also skips the refusal while other Workers reference the script.
    const exportsClasses = (classes.get(entry.physicalName) ?? []).length > 0
    const removed = yield* reader.remove(entry, { force: exportsClasses })
    yield* dropEntry(resourceKey(entry))
    yield* save
    return removed
  })

  const created = yield* Effect.forEach(diff.create, createOne).pipe(
    Effect.map((results) => results.filter(Boolean).length),
    Effect.onError(() => dropUnusedPending)
  )

  yield* Effect.forEach(diff.update, updateOne, { discard: true })

  const { all: configs, written: files } = yield* writeWorkerConfigs(
    options.cwd,
    declared,
    accountIds((yield* Ref.get(ledger)).entries.values()),
    layout
  )
  // Before any Worker entry changes, so a failure later cannot lose track of an old file.
  const removedFiles = yield* removeStaleConfigs(
    options.cwd,
    stale,
    configs.map((config) => config.file)
  )

  // A claimed Worker never started a deploy, so it is only dropped: its script may not be ours.
  for (const entry of workers.drop) {
    yield* Effect.logWarning(
      `Dropped Worker ${entry.physicalName} from state without deleting it. It was claimed, but its first deploy never started.`
    )
    yield* dropEntry(resourceKey(entry))
  }
  // Recorded Workers keep their new config path, so a later removal finds it, even unread.
  for (const config of configs) {
    const existing = existingOf(config.worker)
    if (
      existing !== undefined &&
      (existing.configFile !== config.file ||
        existing.configHash !== config.hash ||
        existing.logicalName !== config.worker.logicalName)
    ) {
      yield* recordWorker(config.worker, {
        ...existing,
        logicalName: config.worker.logicalName,
        configFile: config.file,
        configHash: config.hash
      })
    }
  }
  yield* saveIfChanged

  const managedConfigs = configs.filter((config) => isManaged(config.worker))
  let deployed = 0
  let workersDeleted = 0
  if (access.readable) {
    // Claims first, so a failed build still leaves every config in state.
    for (const config of managedConfigs.filter(({ worker }) => existingOf(worker) === undefined)) {
      yield* recordWorker(config.worker, claimEntry(config))
    }
    for (const config of configs.filter((item) => !isManaged(item.worker))) {
      const existing = existingOf(config.worker)
      const entry = workerEntry(
        config,
        access.live.get(resourceKey(config.worker)) ?? { exists: false },
        "external"
      )
      // A deploy apply left unfinished may have shipped more classes than this config names.
      yield* recordWorker(
        config.worker,
        existing !== undefined && statusOf(existing) === "deploying"
          ? withPrevious(entry, existing)
          : entry
      )
    }
    yield* saveIfChanged
    // Deploys go first, so new code stops using what is deleted after it.
    if (deployer !== undefined) {
      deployed = yield* deployAll(managedConfigs, deployer, access.reader, access.live)
      yield* saveIfChanged
    }
    // Workers go before account resources, which Cloudflare will not delete while a Worker uses them.
    workersDeleted = yield* Effect.forEach(workers.remove, (entry) =>
      deleteWorker(entry, access.reader, access.classes)
    ).pipe(Effect.map((results) => results.filter(Boolean).length))
  } else {
    // Inspect allows this only when no Worker has to be deployed or deleted.
    const untracked = configs.filter(({ worker }) => existingOf(worker) === undefined)
    if (untracked.length > 0) {
      yield* Effect.logWarning(
        `Wrote ${untracked.map((config) => config.file).join(", ")} for Workers apply could not record, so it will not remove them if those Workers go.`
      )
    }
  }

  const deleted = yield* Effect.forEach(diff.remove, deleteOne).pipe(
    Effect.map((results) => results.filter(Boolean).length)
  )

  for (const entry of diff.forget) {
    yield* Effect.logWarning(
      `Dropped ${entry.kind} ${entry.physicalName} from state without deleting it, because the state store uses it.`
    )
    yield* dropEntry(resourceKey(entry))
  }

  yield* saveIfChanged

  const report: ReconcileReport = {
    created,
    updated: diff.update.length,
    deleted: deleted + workersDeleted,
    drifted,
    deployed
  }
  return { report, files, removedFiles }
})

const plan = Effect.fnUntraced(function* (
  declared: ReadonlyArray<DeclaredResource>,
  declarations: ReadonlyArray<Resource>,
  layout: WorkerLayout,
  key: StageKey,
  store: StateStoreApi,
  options: ReconcileOptions
) {
  const scripts = yield* Effect.serviceOption(WorkerScripts)
  const { state, diff, workers, access, drifted } = yield* inspect(
    declared,
    declarations,
    layout,
    key,
    store,
    options,
    scripts
  )
  const live = access.readable ? access.live : undefined
  // Resources apply will create get a stand-in id, so their bindings count as a config change.
  const ids = new Map(accountIds(state.resources))
  for (const { resource } of diff.create) {
    ids.set(resourceKey(resource), "planned")
  }
  const configs = yield* renderWorkerConfigs(ids, layout)
  const existing = new Map(
    workers.declared.map((item) => [resourceKey(item.worker), item.existing])
  )
  const managed = configs.filter((config) => isManaged(config.worker))
  const deployed = managed.filter((config) => {
    const name = resourceKey(config.worker)
    return needsDeploy(existing.get(name), config.hash, live?.get(name))
  }).length
  if (managed.length > 0) {
    yield* Effect.logInfo(
      "Plan does not build Workers. Apply also deploys a Worker whose code changed."
    )
    if (Option.isNone(yield* Effect.serviceOption(Deployer))) {
      yield* Effect.logWarning(
        'Apply will fail with MissingDeployer: a Worker is declared with deploy: "apply", but no Deployer layer is provided.'
      )
    }
  }
  const report: ReconcileReport = {
    created: diff.create.length,
    updated: diff.update.length,
    deleted:
      diff.remove.filter((entry) => entry.pending !== true).length +
      workers.remove.filter((entry) => live?.get(resourceKey(entry))?.exists ?? true).length,
    drifted,
    deployed
  }
  return report
})

/** Plan writes nothing. Apply holds the lock, saves state after each call, and writes the configs. */
export const reconcile = Effect.fn("effected-cf/reconcile")(function* (
  resources: ReadonlyArray<Resource>,
  key: StageKey,
  options: ReconcileOptions
) {
  yield* checkKey(key)
  const { declared, layout } = yield* checkDeclarations(resources)
  const ttl = yield* lockTtlMillis(options.lockTtl ?? defaultLockTtl)
  const timeoutMillis = yield* deploymentTimeoutMillis(
    options.deploymentTimeout ?? defaultDeploymentTimeout
  )
  const store = yield* StateStore
  const label = `${key.app}/${key.stage}`

  if (options.mode === "plan") {
    const report = yield* plan(declared, resources, layout, key, store, options)
    yield* Effect.logInfo(
      `Plan for ${label}: create ${report.created}, update ${report.updated}, delete ${report.deleted}, deploy ${report.deployed}, drifted ${report.drifted.length}`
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
  const renewals = yield* Ref.make<Renewal>(Effect.void)
  const services: ApplyServices = {
    owner,
    lockTtl: ttl,
    renewals,
    store,
    client: account.value,
    scripts: yield* Effect.serviceOption(WorkerScripts),
    deployer: yield* Effect.serviceOption(Deployer)
  }

  const { report, files, removedFiles } = yield* Effect.acquireRelease(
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
        applyChanges(declared, resources, layout, key, services, options, timeoutMillis),
        renewLock(store, key, owner, ttl, renewals)
      )
    ),
    Effect.scoped
  )

  yield* Effect.logInfo(
    `Applied ${label}: created ${report.created}, updated ${report.updated}, deleted ${report.deleted}, deployed ${report.deployed}${
      files.length === 0 ? "" : `. Wrote ${files.join(", ")}`
    }${removedFiles.length === 0 ? "" : `. Removed ${removedFiles.join(", ")}`}`
  )
  return report
})
