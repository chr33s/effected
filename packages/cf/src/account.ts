import { Config, Context, Effect, Layer, Redacted } from "effect"
import {
  isLocationHint,
  locationHintOf,
  locationHints,
  originOf,
  parseOrigin,
  retentionOf,
  retentionOutOfRange
} from "./canonical.ts"
import type { LocationHint } from "./canonical.ts"
import { AccountOperationFailed } from "./errors.ts"
import type { Resource } from "./resource.ts"

export type AccountKind = "d1" | "hyperdrive" | "kv" | "queue" | "r2"

/** `exists`: the name was taken and nothing was changed. */
export type CreateOutcome =
  | { readonly exists: false; readonly id: string }
  | { readonly exists: true }

export type Settled = PromiseLike<unknown>

export interface RequestOptions {
  readonly signal?: AbortSignal
}

interface Origin {
  readonly database: string
  readonly host: string
  readonly password: string
  readonly port: number
  readonly scheme: "postgres" | "postgresql" | "mysql"
  readonly user: string
}

interface AccountParams {
  readonly account_id: string
}

/** The subset of the `cloudflare` client this package calls. Pass `new Cloudflare({ apiToken })`. */
// oxlint-disable quality/no-unknown-returns -- the cloudflare client types these bodies as unknown
export interface CloudflareApi {
  readonly r2: {
    readonly buckets: {
      readonly create: (
        params: AccountParams & { readonly name: string; readonly locationHint?: LocationHint },
        options?: RequestOptions
      ) => Promise<{ readonly name?: string }>
      readonly list: (
        params: AccountParams & { readonly name_contains?: string },
        options?: RequestOptions
      ) => Promise<{ readonly buckets?: ReadonlyArray<{ readonly name?: string }> }>
      readonly delete: (
        bucketName: string,
        params: AccountParams,
        options?: RequestOptions
      ) => Settled
    }
  }
  readonly kv: {
    readonly namespaces: {
      readonly create: (
        params: AccountParams & { readonly title: string },
        options?: RequestOptions
      ) => Promise<{ readonly id: string; readonly title: string }>
      readonly list: (
        params: AccountParams,
        options?: RequestOptions
      ) => AsyncIterable<{ readonly id: string; readonly title: string }>
      readonly delete: (
        namespaceId: string,
        params: AccountParams,
        options?: RequestOptions
      ) => Settled
    }
  }
  readonly d1: {
    readonly database: {
      readonly create: (
        params: AccountParams & { readonly name: string },
        options?: RequestOptions
      ) => Promise<{ readonly uuid?: string; readonly name?: string }>
      readonly list: (
        params: AccountParams,
        options?: RequestOptions
      ) => AsyncIterable<{ readonly uuid?: string; readonly name?: string }>
      readonly delete: (
        databaseId: string,
        params: AccountParams,
        options?: RequestOptions
      ) => Settled
    }
  }
  readonly queues: {
    readonly create: (
      params: AccountParams & {
        readonly queue_name: string
        readonly settings?: { readonly message_retention_period?: number }
      },
      options?: RequestOptions
    ) => Promise<{ readonly queue_id?: string; readonly queue_name?: string }>
    readonly list: (
      params: AccountParams,
      options?: RequestOptions
    ) => AsyncIterable<{ readonly queue_id?: string; readonly queue_name?: string }>
    readonly delete: (queueId: string, params: AccountParams, options?: RequestOptions) => Settled
    readonly edit: (
      queueId: string,
      params: AccountParams & {
        readonly settings?: { readonly message_retention_period?: number }
      },
      options?: RequestOptions
    ) => Settled
  }
  readonly hyperdrive: {
    readonly configs: {
      readonly create: (
        params: AccountParams & { readonly name: string; readonly origin: Origin },
        options?: RequestOptions
      ) => Promise<{ readonly id?: string }>
      readonly list: (
        params: AccountParams,
        options?: RequestOptions
      ) => AsyncIterable<{ readonly id?: string; readonly name?: string }>
      readonly update: (
        configId: string,
        params: AccountParams & { readonly name: string; readonly origin: Origin },
        options?: RequestOptions
      ) => Settled
      readonly delete: (
        configId: string,
        params: AccountParams,
        options?: RequestOptions
      ) => Settled
    }
  }
}
// oxlint-enable quality/no-unknown-returns

export interface AccountApi {
  /** Never modifies an existing resource. */
  readonly create: (resource: Resource) => Effect.Effect<CreateOutcome, AccountOperationFailed>
  /** Finds an existing resource by name and applies the declared props. */
  readonly adopt: (resource: Resource) => Effect.Effect<string, AccountOperationFailed>
  readonly update: (id: string, resource: Resource) => Effect.Effect<void, AccountOperationFailed>
  readonly remove: (
    kind: AccountKind,
    id: string,
    logicalName?: string
  ) => Effect.Effect<void, AccountOperationFailed>
}

export interface AccountConfigOptions {
  /** Defaults to `CLOUDFLARE_API_TOKEN`. */
  readonly apiTokenKey?: string
  /** Defaults to `CLOUDFLARE_ACCOUNT_ID`. */
  readonly accountIdKey?: string
}

const failed = (
  resource: { readonly kind: string; readonly logicalName: string },
  operation: string,
  cause: unknown
) =>
  new AccountOperationFailed({
    kind: resource.kind,
    logicalName: resource.logicalName,
    operation,
    message: cause instanceof Error ? cause.message : String(cause),
    cause
  })

const statusOf = (error: unknown): number | undefined => {
  if (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    typeof error.status === "number"
  ) {
    return error.status
  }
  return undefined
}

const hasCloudflareErrorCode = (error: unknown, code: number): boolean | undefined => {
  if (typeof error !== "object" || error === null || !("errors" in error)) {
    return undefined
  }
  const errors = error.errors
  if (!Array.isArray(errors) || errors.length === 0) {
    return undefined
  }
  return errors.some(
    (entry: unknown) =>
      typeof entry === "object" && entry !== null && "code" in entry && entry.code === code
  )
}

/** 409 is the usual already-exists status. KV uses 400 (code 10014) when the title is taken. */
const isAdoptConflict = (kind: string, error: unknown): boolean => {
  const status = statusOf(error)
  if (status === 409) {
    return true
  }
  if (kind === "kv" && status === 400) {
    const matched = hasCloudflareErrorCode(error, 10_014)
    return matched ?? true
  }
  return false
}

const fulfilled = (call: Settled): Promise<void> => Promise.resolve(call).then(() => undefined)

const call = <A>(
  resource: { readonly kind: string; readonly logicalName: string },
  operation: string,
  run: (options: RequestOptions) => PromiseLike<A>
) =>
  Effect.tryPromise({
    try: (signal) => Promise.resolve(run({ signal })),
    catch: (error) => failed(resource, operation, error)
  })

/** Like {@link call}, but already-exists becomes `exists`. */
const attempt = <A>(
  resource: { readonly kind: string; readonly logicalName: string },
  operation: string,
  run: (options: RequestOptions) => Promise<A>
) =>
  Effect.tryPromise({
    try: async (signal) => {
      try {
        return { outcome: "created" as const, value: await run({ signal }) }
      } catch (error) {
        if (isAdoptConflict(resource.kind, error)) {
          return { outcome: "exists" as const }
        }
        throw error
      }
    },
    catch: (error) => failed(resource, operation, error)
  })

const validRetention = (resource: Resource) => {
  const retention = retentionOf(resource)
  if (retention !== undefined && retentionOutOfRange(retention)) {
    return Effect.fail(
      new AccountOperationFailed({
        kind: resource.kind,
        logicalName: resource.logicalName,
        operation: "update",
        message: "messageRetentionSeconds must be between 60 and 1209600"
      })
    )
  }
  return Effect.succeed(retention)
}

const exists: CreateOutcome = { exists: true }

const originError = (resource: Resource, operation: string) =>
  new AccountOperationFailed({
    kind: resource.kind,
    logicalName: resource.logicalName,
    operation,
    message:
      "origin must be a postgres or mysql connection string with a user, password, host, and database"
  })

const parsedOrigin = (resource: Resource) => {
  const origin = resource.kind === "hyperdrive" ? originOf(resource) : undefined
  return origin === undefined ? undefined : parseOrigin(origin)
}

const notListed = (resource: Resource) =>
  new AccountOperationFailed({
    kind: resource.kind,
    logicalName: resource.logicalName,
    operation: "adopt",
    message: `${resource.physicalName} already exists but was not listed`
  })

const findListed = <A>(
  resource: Resource,
  page: (options: RequestOptions) => AsyncIterable<A>,
  matches: (item: A) => boolean,
  idOf: (item: A) => string
) =>
  Effect.tryPromise({
    try: async (signal) => {
      for await (const item of page({ signal })) {
        if (matches(item)) {
          return idOf(item)
        }
      }
      return undefined
    },
    catch: (error) => failed(resource, "list", error)
  }).pipe(
    Effect.filterOrFail(
      (id): id is string => id !== undefined && id !== "",
      () => notListed(resource)
    )
  )

const createdWith = (id: string): CreateOutcome => ({ exists: false, id })

const missingId = (resource: Resource, field: string) =>
  new AccountOperationFailed({
    kind: resource.kind,
    logicalName: resource.logicalName,
    operation: "create",
    message: `${resource.kind} create did not return ${field}`
  })

const makeAccount = (client: CloudflareApi, accountId: string): AccountApi => {
  const account = { account_id: accountId }

  const createR2 = (resource: Resource) =>
    Effect.gen(function* () {
      const hint = locationHintOf(resource)
      let locationHint: LocationHint | undefined
      if (hint !== undefined) {
        if (!isLocationHint(hint)) {
          return yield* new AccountOperationFailed({
            kind: resource.kind,
            logicalName: resource.logicalName,
            operation: "create",
            message: `locationHint must be one of ${locationHints.join(", ")}`
          })
        }
        locationHint = hint
      }
      const created = yield* attempt(resource, "create", (options) =>
        locationHint === undefined
          ? client.r2.buckets.create({ ...account, name: resource.physicalName }, options)
          : client.r2.buckets.create(
              { ...account, name: resource.physicalName, locationHint },
              options
            )
      )
      return created.outcome === "exists"
        ? exists
        : createdWith(created.value.name ?? resource.physicalName)
    })

  const createD1 = (resource: Resource) =>
    Effect.gen(function* () {
      const created = yield* attempt(resource, "create", (options) =>
        client.d1.database.create({ ...account, name: resource.physicalName }, options)
      )
      if (created.outcome === "exists") {
        return exists
      }
      if (created.value.uuid === undefined) {
        return yield* missingId(resource, "a uuid")
      }
      return createdWith(created.value.uuid)
    })

  const createHyperdrive = (resource: Resource) =>
    Effect.gen(function* () {
      const origin = parsedOrigin(resource)
      if (origin === undefined) {
        return yield* originError(resource, "create")
      }
      const created = yield* attempt(resource, "create", (options) =>
        client.hyperdrive.configs.create(
          { ...account, name: resource.physicalName, origin },
          options
        )
      )
      if (created.outcome === "exists") {
        return exists
      }
      if (created.value.id === undefined) {
        return yield* missingId(resource, "an id")
      }
      return createdWith(created.value.id)
    })

  const createQueue = (resource: Resource) =>
    Effect.gen(function* () {
      const retention = yield* validRetention(resource)
      const created = yield* attempt(resource, "create", (options) =>
        client.queues.create(
          retention === undefined
            ? { ...account, queue_name: resource.physicalName }
            : {
                ...account,
                queue_name: resource.physicalName,
                settings: { message_retention_period: retention }
              },
          options
        )
      )
      if (created.outcome === "exists") {
        return exists
      }
      if (created.value.queue_id === undefined) {
        return yield* missingId(resource, "a queue_id")
      }
      return createdWith(created.value.queue_id)
    })

  const create: AccountApi["create"] = (resource) => {
    switch (resource.kind) {
      case "r2":
        return createR2(resource)
      case "kv":
        return attempt(resource, "create", (options) =>
          client.kv.namespaces.create({ ...account, title: resource.physicalName }, options)
        ).pipe(
          Effect.map((created) =>
            created.outcome === "exists" ? exists : createdWith(created.value.id)
          )
        )
      case "d1":
        return createD1(resource)
      case "queue":
        return createQueue(resource)
      case "hyperdrive":
        return createHyperdrive(resource)
      default:
        return Effect.fail(
          new AccountOperationFailed({
            kind: resource.kind,
            logicalName: resource.logicalName,
            operation: "create",
            message: `${resource.kind} is not an account resource`
          })
        )
    }
  }

  const adoptR2 = (resource: Resource) =>
    call(resource, "list", (options) =>
      client.r2.buckets.list({ ...account, name_contains: resource.physicalName }, options)
    ).pipe(
      Effect.map(
        (listed) => listed.buckets?.find((bucket) => bucket.name === resource.physicalName)?.name
      ),
      Effect.filterOrFail(
        (name): name is string => name !== undefined,
        () => notListed(resource)
      )
    )

  const adoptHyperdrive = (resource: Resource) =>
    Effect.gen(function* () {
      const origin = parsedOrigin(resource)
      if (origin === undefined) {
        return yield* originError(resource, "adopt")
      }
      const id = yield* findListed(
        resource,
        (options) => client.hyperdrive.configs.list(account, options),
        (config) => config.name === resource.physicalName && config.id !== undefined,
        (config) => config.id ?? ""
      )
      yield* call(resource, "update", (options) =>
        fulfilled(
          client.hyperdrive.configs.update(
            id,
            { ...account, name: resource.physicalName, origin },
            options
          )
        )
      )
      return id
    })

  const adoptQueue = (resource: Resource) =>
    Effect.gen(function* () {
      const retention = yield* validRetention(resource)
      const id = yield* findListed(
        resource,
        (options) => client.queues.list(account, options),
        (queue) => queue.queue_name === resource.physicalName && queue.queue_id !== undefined,
        (queue) => queue.queue_id ?? ""
      )
      if (retention !== undefined) {
        yield* call(resource, "update", (options) =>
          fulfilled(
            client.queues.edit(
              id,
              { ...account, settings: { message_retention_period: retention } },
              options
            )
          )
        )
      }
      return id
    })

  const adopt: AccountApi["adopt"] = (resource) => {
    switch (resource.kind) {
      case "r2":
        return adoptR2(resource)
      case "kv":
        return findListed(
          resource,
          (options) => client.kv.namespaces.list(account, options),
          (namespace) => namespace.title === resource.physicalName,
          (namespace) => namespace.id
        )
      case "d1":
        return findListed(
          resource,
          (options) => client.d1.database.list(account, options),
          (database) => database.name === resource.physicalName && database.uuid !== undefined,
          (database) => database.uuid ?? ""
        )
      case "queue":
        return adoptQueue(resource)
      case "hyperdrive":
        return adoptHyperdrive(resource)
      default:
        return Effect.fail(
          new AccountOperationFailed({
            kind: resource.kind,
            logicalName: resource.logicalName,
            operation: "adopt",
            message: `${resource.kind} is not an account resource`
          })
        )
    }
  }

  const update: AccountApi["update"] = (id, resource) =>
    Effect.gen(function* () {
      if (resource.kind === "queue") {
        const retention = yield* validRetention(resource)
        if (retention === undefined) {
          return
        }
        yield* call(resource, "update", (options) =>
          fulfilled(
            client.queues.edit(
              id,
              { ...account, settings: { message_retention_period: retention } },
              options
            )
          )
        )
        return
      }
      if (resource.kind === "hyperdrive") {
        const origin = parsedOrigin(resource)
        if (origin === undefined) {
          return yield* originError(resource, "update")
        }
        yield* call(resource, "update", (options) =>
          fulfilled(
            client.hyperdrive.configs.update(
              id,
              { ...account, name: resource.physicalName, origin },
              options
            )
          )
        )
      }
    })

  const deleteCall = (kind: AccountKind, id: string, options: RequestOptions): Promise<void> => {
    switch (kind) {
      case "r2":
        return fulfilled(client.r2.buckets.delete(id, account, options))
      case "kv":
        return fulfilled(client.kv.namespaces.delete(id, account, options))
      case "d1":
        return fulfilled(client.d1.database.delete(id, account, options))
      case "hyperdrive":
        return fulfilled(client.hyperdrive.configs.delete(id, account, options))
      case "queue":
        return fulfilled(client.queues.delete(id, account, options))
    }
  }

  /** A 404 means it is already gone. */
  const remove: AccountApi["remove"] = (kind, id, logicalName) =>
    Effect.tryPromise({
      try: async (signal) => {
        try {
          await deleteCall(kind, id, { signal })
        } catch (error) {
          if (statusOf(error) !== 404) {
            throw error
          }
        }
      },
      catch: (error) => failed({ kind, logicalName: logicalName ?? id }, "delete", error)
    })

  return { create, adopt, update, remove }
}

export class Account extends Context.Service<Account, AccountApi>()("@chr33s/effected-cf/Account") {
  static layer(client: CloudflareApi, accountId: string) {
    return Layer.succeed(Account, makeAccount(client, accountId))
  }

  /** Reads `CLOUDFLARE_API_TOKEN` (redacted) and `CLOUDFLARE_ACCOUNT_ID` from config. */
  static layerConfig(
    makeClient: (apiToken: string) => CloudflareApi,
    options?: AccountConfigOptions
  ) {
    return Layer.effect(
      Account,
      Effect.gen(function* () {
        const apiToken = yield* Config.Redacted(options?.apiTokenKey ?? "CLOUDFLARE_API_TOKEN")
        const accountId = yield* Config.NonEmptyString(
          options?.accountIdKey ?? "CLOUDFLARE_ACCOUNT_ID"
        )
        return makeAccount(makeClient(Redacted.value(apiToken)), accountId)
      })
    )
  }
}
