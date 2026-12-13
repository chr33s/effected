import assert from "node:assert/strict"
import { it } from "node:test"
import { Effect, Schema } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import { makeQuery, QueryCache, QueryCacheLayer, QueryCacheStore } from "../src/query.ts"
import { Integer } from "../src/storage.ts"
import { provideDb } from "./helpers.ts"

const read = makeQuery({
  name: "read",
  identity: "read",
  sql: "select n from numbers",
  sqlHash: "read",
  contractHash: "read",
  cardinality: "many",
  order: [],
  input: Schema.Struct({}),
  row: Schema.Struct({ n: Integer })
})

it("executes repeated writes while a query cache is provided", async () => {
  const insert = makeQuery({
    name: "insert",
    identity: "insert",
    sql: "insert into numbers values (1)",
    sqlHash: "insert",
    contractHash: "insert",
    cardinality: "none",
    order: [],
    input: Schema.Struct({}),
    row: Schema.Struct({})
  })

  const cache = Effect.runSync(QueryCacheStore.make())
  await Effect.runPromise(
    provideDb(
      ":memory:",
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe("create table numbers(n integer)")
        yield* insert({})
        yield* insert({})
        assert.deepEqual(yield* read({}), [{ n: 1n }, { n: 1n }])
      }).pipe(Effect.provideService(QueryCache, cache))
    )
  )
})

it("provides one memoizing store through QueryCacheLayer", async () => {
  await Effect.runPromise(
    provideDb(
      ":memory:",
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe("create table numbers(n integer)")
        yield* sql.unsafe("insert into numbers values (1)")
        assert.deepEqual(yield* read({}), [{ n: 1n }])
        yield* sql.unsafe("insert into numbers values (2)")
        // Served from the store the layer built.
        assert.deepEqual(yield* read({}), [{ n: 1n }])
        const store = yield* QueryCache
        assert.ok(store instanceof QueryCacheStore)
        yield* store.invalidateAll
        assert.deepEqual(yield* read({}), [{ n: 1n }, { n: 2n }])
      }).pipe(Effect.provide(QueryCacheLayer()))
    )
  )
})

it("bypasses cached reads inside transactions and never caches rolled-back rows", async () => {
  const cache = Effect.runSync(QueryCacheStore.make())
  await Effect.runPromise(
    provideDb(
      ":memory:",
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe("create table numbers(n integer)")
        assert.deepEqual(yield* read({}), [])
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql.unsafe("insert into numbers values (1)")
              assert.deepEqual(yield* read({}), [{ n: 1n }])
              yield* cache.invalidateAll
              assert.deepEqual(yield* read({}), [{ n: 1n }])

              return yield* Effect.fail("rollback")
            })
          )
          .pipe(Effect.flip)
        assert.deepEqual(yield* read({}), [])
      }).pipe(Effect.provideService(QueryCache, cache))
    )
  )
})

it("isolates a shared cache by the executing SQL client", async () => {
  const cache = Effect.runSync(QueryCacheStore.make())

  for (const n of [1, 2]) {
    await Effect.runPromise(
      provideDb(
        ":memory:",
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          yield* sql.unsafe("create table numbers(n integer)")
          yield* sql.unsafe("insert into numbers values (?)", [n])
          assert.deepEqual(yield* read({}), [{ n: BigInt(n) }])
        }).pipe(Effect.provideService(QueryCache, cache))
      )
    )
  }
})

it("keeps typed cache parameters distinct from records that resemble internal tags", async () => {
  let executions = 0

  const client = {
    transactionService: SqlClient.TransactionConnection(-3),
    withoutTransforms() {
      return client
    },
    unsafe(_statement: string): Effect.Effect<ReadonlyArray<object>, SqlError> {
      return Effect.sync(() => [{ n: ++executions }])
    }
  }

  const query = makeQuery({
    name: "tagged",
    identity: "tagged",
    sql: "select ? as n",
    sqlHash: "tagged",
    contractHash: "tagged",
    cardinality: "one",
    order: ["value"],
    input: Schema.Struct({ value: Schema.Unknown }),
    row: Schema.Struct({ n: Schema.Int })
  })

  const cache = Effect.runSync(QueryCacheStore.make())
  // SAFETY: this query only uses withoutTransforms().unsafe and the optional transaction service.
  const sql = client as SqlClient.SqlClient

  const values = [
    1n,
    { tag: "bigint", value: "1" },
    undefined,
    { tag: "undefined" },
    Infinity,
    { tag: "number", value: "Infinity" },
    new Uint8Array([1]),
    { tag: "bytes", value: "AQ==" },
    new Date("2026-01-01T00:00:00Z"),
    { tag: "date", value: "2026-01-01T00:00:00.000Z" },
    0,
    -0
  ]

  for (let pass = 0; pass < 2; pass++) {
    for (const [index, value] of values.entries()) {
      const result = await Effect.runPromise(
        query({ value }).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.provideService(QueryCache, cache)
        )
      )

      assert.equal(result.n, index + 1)
    }
  }

  assert.equal(executions, values.length)
})
