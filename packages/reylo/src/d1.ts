import { D1Client } from "@effect/sql-d1"
import { Effect, Schema } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import type { BatchQuery, QueryError } from "./query.ts"

/** A query contract cannot run on D1, or D1 returned an unexpected batch result count. */
export class D1BatchError extends Schema.TaggedError<
  D1BatchError,
  { readonly brand: unique symbol }
>("@chr33s/effected-reylo/D1BatchError")("D1BatchError", {
  message: Schema.String
}) {}

export type BatchResults<Queries extends ReadonlyArray<BatchQuery<unknown, unknown>>> = {
  readonly [K in keyof Queries]: Queries[K] extends BatchQuery<infer A, infer _R> ? A : never
}

type QueryServices<Query> = Query extends BatchQuery<infer _A, infer R> ? R : never

type BatchServices<Queries extends ReadonlyArray<BatchQuery<unknown, unknown>>> = QueryServices<
  Queries[number]
>

/**
 * Encode all inputs, execute one atomic D1 batch, and decode results in input order.
 * Requires SQLite queries generated with `integers: number`. Does not use QueryCache or retry.
 * SQL failures roll back the batch. Decode/cardinality failures happen after D1 has committed.
 * Enabled schema-drift checks run before submission, outside the batch transaction.
 */
export function batch<const Queries extends ReadonlyArray<BatchQuery<unknown, unknown>>>(
  queries: Queries
): Effect.Effect<
  BatchResults<Queries>,
  QueryError | D1BatchError,
  D1Client.D1Client | BatchServices<Queries>
> {
  const unsupported = queries.findIndex((query) => {
    const contract = query["~@chr33s/effected-reylo/BatchQuery"]

    return (contract.dialect ?? "sqlite") !== "sqlite" || contract.integers !== "number"
  })

  const run = Effect.gen(function* () {
    if (unsupported >= 0) {
      return yield* new D1BatchError({
        message: `Batch query ${unsupported} must use SQLite with integers: number.`
      })
    }

    if (queries.length === 0) {
      return []
    }
    const client = yield* D1Client.D1Client

    const prepared = yield* Effect.forEach(queries, (query) =>
      query["~@chr33s/effected-reylo/BatchQuery"].prepare.pipe(
        Effect.provideService(SqlClient.SqlClient, client)
      )
    )

    const results = yield* client.batch(prepared.map((query) => query.statement))

    if (results.length !== prepared.length) {
      return yield* new D1BatchError({ message: "D1 returned an unexpected batch result count." })
    }

    return yield* Effect.forEach(prepared, (query, index) => query.decode(results[index] ?? []))
  }).pipe(Effect.withSpan("@chr33s/effected-reylo.d1.batch"))

  // SAFETY: preparation and decoding preserve each query's position, output, and codec services.
  return run as Effect.Effect<
    BatchResults<Queries>,
    QueryError | D1BatchError,
    D1Client.D1Client | BatchServices<Queries>
  >
}
