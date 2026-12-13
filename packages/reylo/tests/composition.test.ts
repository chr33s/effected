import assert from "node:assert/strict"
import { it } from "node:test"
import { Effect, Option, Schedule, Schema, Stream } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { LockTimeoutError, SqlError } from "effect/sql/SqlError"
import { makeQuery, QueryCache, QueryCacheStore, ReadRetry } from "../src/query.ts"
import type { Cardinality } from "../src/query.ts"
import { Integer } from "../src/storage.ts"
import { failure, provideDb } from "./helpers.ts"

type Row = { readonly n: bigint }

function fakeClient(
  unsafe: (
    sql: string,
    parameters?: ReadonlyArray<unknown>
  ) => Effect.Effect<ReadonlyArray<Row>, SqlError>,
  transactionService?: SqlClient.SqlClient["transactionService"]
): SqlClient.SqlClient {
  const client = {
    transactionService,
    withoutTransforms() {
      return this
    },
    unsafe
  }

  // SAFETY: makeQuery only uses `transactionService` and `withoutTransforms().unsafe` (and a statement's `stream`).
  return client as SqlClient.SqlClient
}

/** Counts executions; each statement's `stream` yields rows natively, like a cursor driver. */
function countingClient(
  rows: (sql: string, parameters: ReadonlyArray<unknown>) => ReadonlyArray<Row>
) {
  const statements: Array<string> = []
  const counts = { executed: 0, streamed: 0, statements }

  const unsafe = (sql: string, parameters: ReadonlyArray<unknown> = []) => {
    counts.statements.push(sql)

    const run = Effect.sync(() => {
      counts.executed++

      return rows(sql, parameters)
    })

    return Object.assign(run, {
      stream: Stream.suspend(() => {
        counts.streamed++

        return Stream.fromIterable(rows(sql, parameters))
      })
    })
  }

  return { client: fakeClient(unsafe), counts }
}

const numbers = <C extends Cardinality>(cardinality: C, sql = "select n from t") =>
  makeQuery({
    name: "numbers",
    identity: "numbers",
    sql,
    sqlHash: "numbers",
    contractHash: "numbers",
    cardinality,
    order: [],
    input: Schema.Struct({}),
    row: Schema.Struct({ n: Integer })
  })

it("pages a many read with an explicit page size", async () => {
  const rows = await Effect.runPromise(
    provideDb(
      ":memory:",
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe("create table t(n integer)")
        yield* sql.unsafe("insert into t values (1), (2), (3), (4), (5)")

        return yield* Stream.runCollect(
          numbers("many", "select n from t order by n").pages({}, { pageSize: 2 })
        )
      })
    )
  )

  assert.deepEqual(rows, [{ n: 1n }, { n: 2n }, { n: 3n }, { n: 4n }, { n: 5n }])

  const invalid = await Effect.runPromiseExit(
    provideDb(":memory:", Stream.runCollect(numbers("many").pages({}, { pageSize: 0 })))
  )

  assert.equal(invalid._tag, "Failure")
  assert.match(String(invalid.cause), /pageSize must be a positive integer/)
})

it("streams a many read through the driver's native statement stream", async () => {
  const { client, counts } = countingClient(() => [{ n: 1n }, { n: 2n }, { n: 3n }])

  const rows = await Effect.runPromise(
    Stream.runCollect(numbers("many").cursor({})).pipe(
      Effect.provideService(SqlClient.SqlClient, client)
    )
  )

  assert.deepEqual(rows, [{ n: 1n }, { n: 2n }, { n: 3n }])
  assert.equal(counts.streamed, 1)
  assert.equal(counts.executed, 0)
  // One statement, as written: no generated LIMIT/OFFSET.
  assert.deepEqual(counts.statements, ["select n from t"])

  const bad = countingClient(() => [{ n: 1n }, { n: 2n }]).client

  const excess = await failure(
    Stream.runCollect(numbers("one").cursor({})).pipe(
      Effect.provideService(SqlClient.SqlClient, bad)
    )
  )

  assert.equal(excess._tag, "CardinalityError")
})

it("keeps the deprecated stream as paging", async () => {
  const { client, counts } = countingClient(() => [])

  await Effect.runPromise(
    Stream.runCollect(numbers("many").stream({}, { chunkSize: 2 })).pipe(
      Effect.provideService(SqlClient.SqlClient, client)
    )
  )

  assert.equal(counts.streamed, 0)
  assert.match(counts.statements[0] ?? "", /limit \? offset \?/)
})

const flaky = (failures: number) => {
  let calls = 0

  const unsafe = () => {
    calls++

    return calls <= failures
      ? Effect.fail(new SqlError({ reason: new LockTimeoutError({ cause: new Error("busy") }) }))
      : Effect.succeed([{ n: 1n }])
  }

  return { client: fakeClient(unsafe), calls: () => calls }
}

it("reads its retry policy from ReadRetry", async () => {
  const query = numbers("one", "select 1 as n")

  const defaults = flaky(3)
  await Effect.runPromise(
    query({}).pipe(Effect.provideService(SqlClient.SqlClient, defaults.client))
  )
  assert.equal(defaults.calls(), 4)

  const disabled = flaky(1)

  const error = await failure(
    query({}).pipe(
      Effect.provideService(SqlClient.SqlClient, disabled.client),
      Effect.provideService(ReadRetry, false)
    )
  )

  assert.equal(error._tag, "SqlError")
  assert.equal(disabled.calls(), 1)

  // With the built-in retry off, the caller composes its own.
  const composed = flaky(5)

  const value = await Effect.runPromise(
    query({}).pipe(
      Effect.retry({ times: 5 }),
      Effect.provideService(SqlClient.SqlClient, composed.client),
      Effect.provideService(ReadRetry, false)
    )
  )

  assert.deepEqual(value, { n: 1n })
  assert.equal(composed.calls(), 6)

  const custom = flaky(6)
  await Effect.runPromise(
    query({}).pipe(
      Effect.provideService(SqlClient.SqlClient, custom.client),
      Effect.provideService(ReadRetry, { times: 6, schedule: Schedule.spaced("1 millis") })
    )
  )
  assert.equal(custom.calls(), 7)
})

it("composes a result cache explicitly with withCache", async () => {
  const { client, counts } = countingClient(() => [{ n: 1n }])
  const query = numbers("maybeOne", "select 1 as n")
  const store = Effect.runSync(QueryCacheStore.make())
  const cached = query.withCache(store)

  const twice = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    Effect.runPromise(
      Effect.zip(effect, effect).pipe(Effect.provideService(SqlClient.SqlClient, client))
    )

  assert.deepEqual(await twice(cached({})), [Option.some({ n: 1n }), Option.some({ n: 1n })])
  assert.equal(counts.executed, 1)

  // No ambient store is needed, and an ambient one does not replace the explicit store.
  const ambient = Effect.runSync(QueryCacheStore.make())
  await twice(cached({}).pipe(Effect.provideService(QueryCache, ambient)))
  assert.equal(counts.executed, 1)

  // `false` opts out even when the context provides a cache.
  const uncached = query.withCache(false)
  await twice(uncached({}).pipe(Effect.provideService(QueryCache, ambient)))
  assert.equal(counts.executed, 3)

  // The store survives a codec replacement.
  await twice(cached.withCodecs({ row: Schema.Struct({ n: Integer }) })({}))
  assert.equal(counts.executed, 4)
})
