import { Context, Effect, Layer } from "effect"
import { CloudflareClient, apiError, notFound, request } from "./client.ts"
import type { RequestOptions, Settled } from "./client.ts"
import { AccountOperationFailed, MissingId, NotListed } from "./errors.ts"
import type { AccountOperation, ApiError } from "./errors.ts"
import type {
  AccountResource,
  D1Resource,
  HyperdriveResource,
  KVResource,
  QueueResource,
  R2Resource
} from "./props.ts"
import type { AccountKind } from "./resource.ts"
import { WorkerScripts } from "./workers.ts"

/** `exists`: the name was taken and nothing was changed. */
export type CreateOutcome =
  | { readonly exists: false; readonly id: string }
  | { readonly exists: true }

export interface AccountApi {
  /** Never modifies an existing resource. */
  readonly create: (
    resource: AccountResource
  ) => Effect.Effect<CreateOutcome, AccountOperationFailed>
  /** Finds an existing resource by name and applies the declared props. */
  readonly adopt: (resource: AccountResource) => Effect.Effect<string, AccountOperationFailed>
  readonly update: (
    id: string,
    resource: AccountResource
  ) => Effect.Effect<void, AccountOperationFailed>
  readonly remove: (
    kind: AccountKind,
    id: string,
    logicalName?: string
  ) => Effect.Effect<void, AccountOperationFailed>
}

interface Target {
  readonly kind: AccountKind
  readonly logicalName: string
}

const failed = (
  target: Target,
  operation: AccountOperation,
  reason: AccountOperationFailed["reason"]
) =>
  new AccountOperationFailed({
    kind: target.kind,
    logicalName: target.logicalName,
    operation,
    reason
  })

const call = <A>(
  target: Target,
  operation: AccountOperation,
  run: (options: RequestOptions) => PromiseLike<A>
) => request(run, (reason) => failed(target, operation, reason))

/** 409 is the usual already-exists status. KV uses 400 (code 10014) when the title is taken. */
const isConflict = (kind: AccountKind, reason: ApiError): boolean =>
  reason.status === 409 || (kind === "kv" && reason.status === 400 && reason.codes.includes(10_014))

type Attempt<A> = { readonly exists: false; readonly value: A } | { readonly exists: true }

/** Like {@link call}, but already-exists becomes `exists`. */
const attempt = <A>(resource: AccountResource, run: (options: RequestOptions) => Promise<A>) =>
  call(resource, "create", run).pipe(
    Effect.map((value): Attempt<A> => ({ exists: false, value })),
    Effect.catchReason("@chr33s/effected-cf/AccountOperationFailed", "ApiError", (reason, error) =>
      isConflict(resource.kind, reason)
        ? Effect.succeed<Attempt<A>>({ exists: true })
        : Effect.fail(error)
    )
  )

const fulfilled = (settled: Settled): Promise<void> =>
  Promise.resolve(settled).then(() => undefined)

const exists: CreateOutcome = { exists: true }

const createdWith = (id: string): CreateOutcome => ({ exists: false, id })

/** Fails unless an item gives a non-empty id. */
const findListed = <A>(
  resource: AccountResource,
  page: (options: RequestOptions) => AsyncIterable<A>,
  idOf: (item: A) => string | undefined
) =>
  Effect.tryPromise({
    try: async (signal) => {
      for await (const item of page({ signal })) {
        const id = idOf(item)
        if (id !== undefined && id !== "") {
          return id
        }
      }
      return undefined
    },
    catch: (cause) => failed(resource, "list", apiError(cause))
  }).pipe(
    Effect.filterOrFail(
      (id): id is string => id !== undefined,
      () => failed(resource, "adopt", new NotListed({ physicalName: resource.physicalName }))
    )
  )

const missingId = (resource: AccountResource, field: string) =>
  failed(resource, "create", new MissingId({ field }))

const makeAccount = Effect.gen(function* () {
  const { api, accountId } = yield* CloudflareClient
  const account = { account_id: accountId }

  const createR2 = Effect.fnUntraced(function* (resource: R2Resource) {
    const name = resource.physicalName
    const { locationHint } = resource.props
    const created = yield* attempt(resource, (options) =>
      api.r2.buckets.create(
        locationHint === undefined ? { ...account, name } : { ...account, name, locationHint },
        options
      )
    )
    return created.exists ? exists : createdWith(created.value.name ?? name)
  })

  const createKv = Effect.fnUntraced(function* (resource: KVResource) {
    const created = yield* attempt(resource, (options) =>
      api.kv.namespaces.create({ ...account, title: resource.physicalName }, options)
    )
    return created.exists ? exists : createdWith(created.value.id)
  })

  const createD1 = Effect.fnUntraced(function* (resource: D1Resource) {
    const created = yield* attempt(resource, (options) =>
      api.d1.database.create({ ...account, name: resource.physicalName }, options)
    )
    if (created.exists) {
      return exists
    }
    if (created.value.uuid === undefined) {
      return yield* missingId(resource, "a uuid")
    }
    return createdWith(created.value.uuid)
  })

  const createQueue = Effect.fnUntraced(function* (resource: QueueResource) {
    const queueName = resource.physicalName
    const retention = resource.props.messageRetentionSeconds
    const created = yield* attempt(resource, (options) =>
      api.queues.create(
        retention === undefined
          ? { ...account, queue_name: queueName }
          : {
              ...account,
              queue_name: queueName,
              settings: { message_retention_period: retention }
            },
        options
      )
    )
    if (created.exists) {
      return exists
    }
    if (created.value.queue_id === undefined) {
      return yield* missingId(resource, "a queue_id")
    }
    return createdWith(created.value.queue_id)
  })

  const createHyperdrive = Effect.fnUntraced(function* (resource: HyperdriveResource) {
    const created = yield* attempt(resource, (options) =>
      api.hyperdrive.configs.create(
        { ...account, name: resource.physicalName, origin: resource.props.origin },
        options
      )
    )
    if (created.exists) {
      return exists
    }
    if (created.value.id === undefined) {
      return yield* missingId(resource, "an id")
    }
    return createdWith(created.value.id)
  })

  const create = Effect.fn("Account.create")(function* (resource: AccountResource) {
    switch (resource.kind) {
      case "r2":
        return yield* createR2(resource)
      case "kv":
        return yield* createKv(resource)
      case "d1":
        return yield* createD1(resource)
      case "queue":
        return yield* createQueue(resource)
      case "hyperdrive":
        return yield* createHyperdrive(resource)
    }
  })

  const editQueue = (id: string, resource: QueueResource, retention: number) =>
    call(resource, "update", (options) =>
      fulfilled(
        api.queues.edit(
          id,
          { ...account, settings: { message_retention_period: retention } },
          options
        )
      )
    )

  const updateHyperdrive = (id: string, resource: HyperdriveResource) =>
    call(resource, "update", (options) =>
      fulfilled(
        api.hyperdrive.configs.update(
          id,
          { ...account, name: resource.physicalName, origin: resource.props.origin },
          options
        )
      )
    )

  const adoptR2 = (resource: R2Resource) =>
    call(resource, "list", (options) =>
      api.r2.buckets.list({ ...account, name_contains: resource.physicalName }, options)
    ).pipe(
      Effect.map(
        (listed) => listed.buckets?.find((bucket) => bucket.name === resource.physicalName)?.name
      ),
      Effect.filterOrFail(
        (name): name is string => name !== undefined,
        () => failed(resource, "adopt", new NotListed({ physicalName: resource.physicalName }))
      )
    )

  const adoptQueue = Effect.fnUntraced(function* (resource: QueueResource) {
    const id = yield* findListed(
      resource,
      (options) => api.queues.list(account, options),
      (queue) => (queue.queue_name === resource.physicalName ? queue.queue_id : undefined)
    )
    const retention = resource.props.messageRetentionSeconds
    if (retention !== undefined) {
      yield* editQueue(id, resource, retention)
    }
    return id
  })

  const adoptHyperdrive = Effect.fnUntraced(function* (resource: HyperdriveResource) {
    const id = yield* findListed(
      resource,
      (options) => api.hyperdrive.configs.list(account, options),
      (config) => (config.name === resource.physicalName ? config.id : undefined)
    )
    yield* updateHyperdrive(id, resource)
    return id
  })

  const adopt = Effect.fn("Account.adopt")(function* (resource: AccountResource) {
    switch (resource.kind) {
      case "r2":
        return yield* adoptR2(resource)
      case "kv":
        return yield* findListed(
          resource,
          (options) => api.kv.namespaces.list(account, options),
          (namespace) => (namespace.title === resource.physicalName ? namespace.id : undefined)
        )
      case "d1":
        return yield* findListed(
          resource,
          (options) => api.d1.database.list(account, options),
          (database) => (database.name === resource.physicalName ? database.uuid : undefined)
        )
      case "queue":
        return yield* adoptQueue(resource)
      case "hyperdrive":
        return yield* adoptHyperdrive(resource)
    }
  })

  const update = Effect.fn("Account.update")(function* (id: string, resource: AccountResource) {
    switch (resource.kind) {
      case "queue": {
        const retention = resource.props.messageRetentionSeconds
        if (retention !== undefined) {
          yield* editQueue(id, resource, retention)
        }
        return
      }
      case "hyperdrive":
        return yield* updateHyperdrive(id, resource)
      case "r2":
      case "kv":
      case "d1":
        return
    }
  })

  const deleteCall = (kind: AccountKind, id: string, options: RequestOptions): Promise<void> => {
    switch (kind) {
      case "r2":
        return fulfilled(api.r2.buckets.delete(id, account, options))
      case "kv":
        return fulfilled(api.kv.namespaces.delete(id, account, options))
      case "d1":
        return fulfilled(api.d1.database.delete(id, account, options))
      case "hyperdrive":
        return fulfilled(api.hyperdrive.configs.delete(id, account, options))
      case "queue":
        return fulfilled(api.queues.delete(id, account, options))
    }
  }

  /** A 404 Cloudflare could route means it is already gone. */
  const remove = Effect.fn("Account.remove")(function* (
    kind: AccountKind,
    id: string,
    logicalName?: string
  ) {
    yield* call({ kind, logicalName: logicalName ?? id }, "delete", (options) =>
      deleteCall(kind, id, options)
    ).pipe(
      Effect.catchReason(
        "@chr33s/effected-cf/AccountOperationFailed",
        "ApiError",
        (reason, error) => (notFound(reason) ? Effect.void : Effect.fail(error))
      )
    )
  })

  const service: AccountApi = { create, adopt, update, remove }
  return service
})

/** Creates, adopts, updates, and deletes account resources. Needs `CloudflareClient`. */
export class Account extends Context.Service<Account, AccountApi>()("@chr33s/effected-cf/Account") {
  /** Also provides `WorkerScripts`, so apply can read and delete Workers. */
  static readonly layer: Layer.Layer<Account | WorkerScripts, never, CloudflareClient> =
    Layer.merge(Layer.effect(Account, makeAccount), WorkerScripts.layer)
}
