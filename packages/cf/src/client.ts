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
        params: AccountParams & { readonly name: string; readonly origin: DatabaseOrigin },
        options?: RequestOptions
      ) => Promise<{ readonly id?: string }>
      readonly list: (
        params: AccountParams,
        options?: RequestOptions
      ) => AsyncIterable<{ readonly id?: string; readonly name?: string }>
      readonly update: (
        configId: string,
        params: AccountParams & { readonly name: string; readonly origin: DatabaseOrigin },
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

export interface CloudflareClientConfigOptions {
  /** Defaults to `CLOUDFLARE_API_TOKEN`. */
  readonly apiTokenKey?: string
  /** Defaults to `CLOUDFLARE_ACCOUNT_ID`. */
  readonly accountIdKey?: string
}

/** The API client and account that `Account` and `D1StateStore` call. */
export class CloudflareClient extends Context.Service<
  CloudflareClient,
  { readonly api: CloudflareApi; readonly accountId: string }
>()("@chr33s/effected-cf/CloudflareClient") {
  /** Uses `api` as given, such as `new Cloudflare({ apiToken })` or a fake in tests. */
  static layer(api: CloudflareApi, accountId: string) {
    return Layer.succeed(CloudflareClient, CloudflareClient.of({ api, accountId }))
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
        return CloudflareClient.of({ api: makeClient(Redacted.value(apiToken)), accountId })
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
