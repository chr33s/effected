import { Config, Context, Effect, Layer, Option, Redacted, Schema } from "effect"
import { ApiError } from "./errors.ts"
import type { DatabaseOrigin, LocationHint } from "./props.ts"

export interface RequestOptions {
  readonly signal?: AbortSignal
}

export type Settled = PromiseLike<unknown>

interface AccountParams {
  readonly account_id: string
}

/** One R2 CORS rule as the API takes it. Mutable, as the `cloudflare` client types it. */
export interface CorsRuleParam {
  allowed: {
    methods: Array<"GET" | "PUT" | "POST" | "DELETE" | "HEAD">
    origins: Array<string>
    headers?: Array<string>
  }
  id?: string
  exposeHeaders?: Array<string>
  maxAgeSeconds?: number
}

export type LifecycleConditionParam =
  | { type: "Age"; maxAge: number }
  | { type: "Date"; date: string }

/** One R2 lifecycle rule as the API takes it. Mutable, as the `cloudflare` client types it. */
export interface LifecycleRuleParam {
  id: string
  enabled: boolean
  conditions: { prefix: string }
  abortMultipartUploadsTransition?: { condition?: { type: "Age"; maxAge: number } }
  deleteObjectsTransition?: { condition?: LifecycleConditionParam }
  storageClassTransitions?: Array<{
    condition: LifecycleConditionParam
    storageClass: "InfrequentAccess"
  }>
}

export interface HyperdriveCachingParam {
  readonly disabled?: boolean
  readonly max_age?: number
  readonly stale_while_revalidate?: number
}

export type VectorizeMetric = "cosine" | "euclidean" | "dot-product"

interface VectorizeIndex {
  readonly name?: string
  readonly config?: { readonly dimensions: number; readonly metric: VectorizeMetric }
}

/** The subset of the `cloudflare` client this package calls. `new Cloudflare({ apiToken })` satisfies it. */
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
      readonly cors: {
        readonly update: (
          bucketName: string,
          params: AccountParams & { rules?: Array<CorsRuleParam> },
          options?: RequestOptions
        ) => Settled
        readonly delete: (
          bucketName: string,
          params: AccountParams,
          options?: RequestOptions
        ) => Settled
      }
      readonly lifecycle: {
        readonly update: (
          bucketName: string,
          params: AccountParams & { rules?: Array<LifecycleRuleParam> },
          options?: RequestOptions
        ) => Settled
      }
    }
  }
  readonly vectorize: {
    readonly indexes: {
      readonly create: (
        params: AccountParams & {
          readonly name: string
          readonly config: { readonly dimensions: number; readonly metric: VectorizeMetric }
        },
        options?: RequestOptions
      ) => Promise<VectorizeIndex | null>
      readonly list: (
        params: AccountParams,
        options?: RequestOptions
      ) => AsyncIterable<VectorizeIndex>
      readonly delete: (
        indexName: string,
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
        params: AccountParams & { readonly name?: string },
        options?: RequestOptions
      ) => AsyncIterable<{ readonly uuid?: string; readonly name?: string }>
      readonly delete: (
        databaseId: string,
        params: AccountParams,
        options?: RequestOptions
      ) => Settled
      readonly query: (
        databaseId: string,
        params: AccountParams & { readonly sql: string; params?: Array<string> },
        options?: RequestOptions
      ) => AsyncIterable<{ readonly results?: Array<unknown>; readonly success?: boolean }>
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
        params: AccountParams & {
          readonly name: string
          readonly origin: DatabaseOrigin
          readonly caching?: HyperdriveCachingParam
        },
        options?: RequestOptions
      ) => Promise<{ readonly id?: string }>
      readonly list: (
        params: AccountParams,
        options?: RequestOptions
      ) => AsyncIterable<{ readonly id?: string; readonly name?: string }>
      readonly update: (
        configId: string,
        params: AccountParams & {
          readonly name: string
          readonly origin: DatabaseOrigin
          readonly caching?: HyperdriveCachingParam
        },
        options?: RequestOptions
      ) => Settled
      readonly delete: (
        configId: string,
        params: AccountParams,
        options?: RequestOptions
      ) => Settled
    }
  }
  readonly durableObjects: {
    readonly namespaces: {
      readonly list: (
        params: AccountParams,
        options?: RequestOptions
      ) => AsyncIterable<{ readonly class?: string; readonly script?: string }>
    }
  }
  readonly workers: {
    readonly scripts: {
      /**
       * Without `force`, Cloudflare refuses while other Workers reference the script, or while
       * it implements Durable Objects. With it, those namespaces are deleted too.
       */
      readonly delete: (
        scriptName: string,
        params: AccountParams & { readonly force?: boolean },
        options?: RequestOptions
      ) => Settled
      readonly deployments: {
        /** Awaited, this is the first page. Its `result` holds `deployments`, newest first. */
        readonly list: (
          scriptName: string,
          params: AccountParams,
          options?: RequestOptions
        ) => PromiseLike<{ readonly result?: unknown }>
      }
    }
  }
}
// oxlint-enable quality/no-unknown-returns

export interface CloudflareClientConfigOptions {
  /** Defaults to `CLOUDFLARE_API_TOKEN`. */
  readonly apiTokenKey?: string
  /** Defaults to `CLOUDFLARE_ACCOUNT_ID`. */
  readonly accountIdKey?: string
}

/** The API client and account that `Account`, `WorkerScripts`, `D1StateStore`, and `Deployer` use. */
export class CloudflareClient extends Context.Service<
  CloudflareClient,
  {
    readonly api: CloudflareApi
    readonly accountId: string
    /**
     * Passed to `cf` by `Deployer.layerCli`. Without it, `cf` uses `CLOUDFLARE_API_TOKEN` from
     * the environment if set, or else its own login.
     */
    readonly apiToken?: Redacted.Redacted<string>
  }
>()("@chr33s/effected-cf/CloudflareClient") {
  /** Uses `api` as given, such as `new Cloudflare({ apiToken })` or a fake in tests. */
  static layer(api: CloudflareApi, accountId: string, apiToken?: Redacted.Redacted<string>) {
    return Layer.succeed(
      CloudflareClient,
      CloudflareClient.of(
        apiToken === undefined ? { api, accountId } : { api, accountId, apiToken }
      )
    )
  }

  /** Reads `CLOUDFLARE_API_TOKEN` (redacted) and `CLOUDFLARE_ACCOUNT_ID` from config. */
  static layerConfig(
    makeClient: (apiToken: string) => CloudflareApi,
    options?: CloudflareClientConfigOptions
  ) {
    return Layer.effect(
      CloudflareClient,
      Effect.gen(function* () {
        const apiToken = yield* Config.Redacted(options?.apiTokenKey ?? "CLOUDFLARE_API_TOKEN")
        const accountId = yield* Config.NonEmptyString(
          options?.accountIdKey ?? "CLOUDFLARE_ACCOUNT_ID"
        )
        return CloudflareClient.of({
          api: makeClient(Redacted.value(apiToken)),
          accountId,
          apiToken
        })
      })
    )
  }
}

/** The parts of a `cloudflare` client error this package reads. Decoded separately so one bad field keeps the other. */
const decodeStatus = Schema.decodeUnknownOption(Schema.Struct({ status: Schema.Finite }))
const decodeErrors = Schema.decodeUnknownOption(
  Schema.Struct({ errors: Schema.Array(Schema.Unknown) })
)
const decodeCode = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.Finite }))

/** Entries without a numeric code are skipped, so one bad entry keeps the others. */
const decodeCodes = (cause: unknown): ReadonlyArray<number> =>
  Option.match(decodeErrors(cause), {
    onNone: () => [],
    onSome: (failure) =>
      failure.errors.flatMap((entry) =>
        Option.match(decodeCode(entry), { onNone: () => [], onSome: (error) => [error.code] })
      )
  })

export const apiError = (cause: unknown): ApiError =>
  new ApiError({
    status: Option.getOrUndefined(Option.map(decodeStatus(cause), (failure) => failure.status)),
    codes: decodeCodes(cause),
    cause
  })

/** Codes for a request Cloudflare could not route, such as one with a wrong account id. */
const unroutable = new Set([7000, 7003])

/** A 404 means the resource is missing, unless Cloudflare could not route the request at all. */
export const notFound = (reason: ApiError) =>
  reason.status === 404 && !reason.codes.some((code) => unroutable.has(code))

/** Runs one API call with an abort signal. A rejection becomes `ApiError`, then `onError`'s error. */
export const request = <A, E>(
  run: (options: RequestOptions) => PromiseLike<A>,
  onError: (reason: ApiError) => E
) =>
  Effect.tryPromise({
    try: (signal) => Promise.resolve(run({ signal })),
    catch: (cause) => onError(apiError(cause))
  })
