import { Context, Data, Schema } from "effect"
import type { Effect, Stream } from "effect"
import type { GraphQLFormattedError, GraphQLSchema } from "graphql"
import type { Request } from "../GraphQLServerRequest.ts"

/** A GraphQL response body, or one payload of an incremental response. */
export interface ExecutionResult {
  readonly data?: Schema.JsonObject | null | undefined
  readonly errors?: ReadonlyArray<GraphQLFormattedError> | undefined
  readonly extensions?: Schema.JsonObject | undefined
  /** Incremental delivery (`@defer`, `@stream`): whether more payloads follow. */
  readonly hasNext?: boolean | undefined
  readonly pending?: ReadonlyArray<Schema.Json> | undefined
  readonly incremental?: ReadonlyArray<Schema.Json> | undefined
  readonly completed?: ReadonlyArray<Schema.Json> | undefined
}

export type Response = Data.TaggedEnum<{
  Result: {
    readonly result: ExecutionResult
    /** The HTTP status to use with `application/graphql-response+json`. */
    readonly status: number
    /** False when the request itself was malformed: `400` for every media type. */
    readonly wellFormed: boolean
    /** False when the operation did not run: request, validation and middleware errors. */
    readonly executed: boolean
  }
  Stream: {
    readonly results: Stream.Stream<ExecutionResult>
    /** True for `@defer`/`@stream` payloads, false for subscription events. */
    readonly incremental: boolean
  }
}>

export const Response = Data.taggedEnum<Response>()

export interface RunOptions {
  /** Whether mutations may run, false for `GET` requests. Defaults to `true`. */
  readonly allowMutations?: boolean | undefined
  /** Whether subscriptions may run. Defaults to `true`. */
  readonly allowSubscriptions?: boolean | undefined
  /** Whether `@defer` and `@stream` may answer with several payloads. Defaults to `true`. */
  readonly allowIncremental?: boolean | undefined
}

export class GraphQLServer extends Context.Service<
  GraphQLServer,
  {
    /** The graphql-js schema, for printing or tooling. */
    readonly schema: GraphQLSchema
    /** Parses, validates and runs a request. Never fails: errors are in the result. */
    readonly run: (request: Request, options?: RunOptions) => Effect.Effect<Response>
    /** Runs a query or mutation as one result. */
    readonly execute: (request: Request) => Effect.Effect<ExecutionResult>
    /** Runs any operation as a stream of results. */
    readonly subscribe: (request: Request) => Stream.Stream<ExecutionResult>
  }
>()("@chr33s/effected-graphql/GraphQLServer") {}

/** The operation fields of a request body or graphql-ws `subscribe` payload. */
export const RequestPayload = Schema.Struct({
  query: Schema.optional(Schema.String),
  documentId: Schema.optional(Schema.String),
  operationName: Schema.optional(Schema.NullOr(Schema.String)),
  variables: Schema.optional(Schema.Unknown),
  extensions: Schema.optional(Schema.Unknown)
})
export type RequestPayload = typeof RequestPayload.Type
