import assert from "node:assert/strict"
import { join } from "node:path"
import { after, it } from "node:test"
import { D1Client } from "@effect/sql-d1"
import { Context, Data, Effect, Option, Result, Schema, SchemaGetter } from "effect"
import type * as SqlClient from "effect/sql/SqlClient"
import { isSqlError } from "effect/sql/SqlError"
import { Miniflare } from "miniflare"
import { batch, D1BatchError } from "@chr33s/effected-reylo/d1"
import {
  CardinalityError,
  SchemaDriftError,
  CheckSchemaDrift,
  makeQuery,
  QueryCache,
  QueryCacheStore,
  SafeBlob,
  SafeInteger
} from "@chr33s/effected-reylo/runtime"
import { failure, emitModule, loadModule, tempProject } from "./helpers.ts"
import type { SqlQuery } from "@chr33s/effected-reylo/runtime"

const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "worker",
        compatibilityDate: "2026-01-01",
        env: { DB: { type: "d1", id: "DB" } },
        manifest: {
          mainModule: "index.js",
          modules: {
            "index.js": {
              type: "esm",
              contents: "export default { fetch() { return new Response('ok') } }"
            }
          }
        }
      }
    }
  ]
})

after(() => mf.dispose())

const db = await mf.getD1Database("DB")

await db.exec("create table items (id integer primary key, name text not null, blob blob)")

const layer = D1Client.layer({ db, transformResultNames: (name) => name.toUpperCase() })

const descriptor = {
  name: "batch-test",
  identity: "batch-test",
  sqlHash: "batch-test",
  contractHash: "batch-test",
  dialect: "sqlite" as const,
  integers: "number" as const
}

const row = Schema.Struct({ id: SafeInteger, name: Schema.String, blob: Schema.NullOr(SafeBlob) })

const insert = makeQuery({
  ...descriptor,
  sql: "insert into items (id, name, blob) values (?, ?, ?)",
  order: ["id", "name", "blob"],
  cardinality: "none",
  input: row,
  row: Schema.Struct({})
})

const find = makeQuery({
  ...descriptor,
  sql: "select id, name, blob from items where id = ?",
  order: ["id"],
  cardinality: "maybeOne",
  input: Schema.Struct({ id: SafeInteger }),
  row
})

const one = makeQuery({
  ...descriptor,
  sql: "select ? as id",
  order: ["id"],
  cardinality: "one",
  input: Schema.Struct({ id: SafeInteger }),
  row: Schema.Struct({ id: SafeInteger })
})

const many = makeQuery({
  ...descriptor,
  sql: "select id, name, blob from items where id = ?",
  order: ["id"],
  cardinality: "many",
  input: Schema.Struct({ id: SafeInteger }),
  row
})

function countBatches(client: D1Client.D1Client) {
  const native = client.batch
  let count = 0

  const counted: D1Client.D1Client["batch"] = (statements) =>
    Effect.suspend(() => {
      count++

      return native(statements)
    })

  Object.assign(client, { batch: counted })

  return () => count
}

it("runs one native batch and decodes heterogeneous results without name transforms", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* D1Client.D1Client
      const submissions = countBatches(client)
      const blob = new Uint8Array([0, 1, 255])

      const queued = [
        insert.batch({ id: 1, name: "Ada", blob }),
        find.batch({ id: 1 }),
        one.batch({ id: 42 }),
        many.batch({ id: 1 }),
        find.batch({ id: 999 })
      ] as const

      assert.equal(submissions(), 0)
      const result = yield* batch(queued)
      assert.equal(submissions(), 1)
      // These assignments also check heterogeneous tuple inference.
      const written: void = result[0]
      const found: Option.Option<typeof row.Type> = result[1]
      const single: { readonly id: number } = result[2]
      const rows: ReadonlyArray<typeof row.Type> = result[3]
      assert.equal(written, undefined)
      assert.deepEqual(found, Option.some({ id: 1, name: "Ada", blob }))
      assert.deepEqual(single, { id: 42 })
      assert.deepEqual(rows, [{ id: 1, name: "Ada", blob }])
      assert.deepEqual(result[4], Option.none())

      return result
    }).pipe(Effect.provide(layer))
  )

  assert.equal(result.length, 5)
})

it("validates every input and contract before submitting any writes", async () => {
  const bad = await failure(
    batch([insert.batch({ id: 2, name: "not written", blob: null }), one.batch({ id: 1.5 })]).pipe(
      Effect.provide(layer)
    )
  )

  assert.ok(Schema.isSchemaError(bad))
  assert.equal(await db.prepare("select id from items where id = 2").first(), null)

  for (const dialect of ["postgres", "mysql"] as const) {
    const foreign = makeQuery({
      ...descriptor,
      dialect,
      sql: "select 1 as id",
      order: [],
      cardinality: "one",
      input: Schema.Struct({}),
      row: Schema.Struct({ id: SafeInteger })
    })

    assert.ok(
      (await failure(batch([foreign.batch({})]).pipe(Effect.provide(layer)))) instanceof
        D1BatchError
    )
  }

  const { integers: _integers, ...bigintDescriptor } = descriptor

  const bigint = makeQuery({
    ...bigintDescriptor,
    sql: "select 1 as id",
    order: [],
    cardinality: "one",
    input: Schema.Struct({}),
    row: Schema.Struct({ id: SafeInteger })
  })

  assert.ok(
    (await failure(batch([bigint.batch({})]).pipe(Effect.provide(layer)))) instanceof D1BatchError
  )

  // A driver that answers with the wrong number of results cannot be decoded positionally.
  const short = await failure(
    Effect.gen(function* () {
      const client = yield* D1Client.D1Client

      // SAFETY: the test deliberately returns fewer results than statements; the shape is the point.
      const truncated = ((statements) =>
        Effect.map(client.batch(statements), (results) =>
          results.slice(1)
        )) as D1Client.D1Client["batch"]

      return yield* batch([one.batch({ id: 1 })]).pipe(
        Effect.provideService(
          D1Client.D1Client,
          Object.assign(Object.create(client), { batch: truncated })
        )
      )
    }).pipe(Effect.provide(layer))
  )

  assert.ok(short instanceof D1BatchError)
  assert.match(short.message, /unexpected batch result count/u)
})

it("rolls back a SQL failure and does not retry the native batch", async () => {
  const failed = await Effect.runPromise(
    Effect.gen(function* () {
      const submissions = countBatches(yield* D1Client.D1Client)

      const error = yield* Effect.flip(
        batch([
          insert.batch({ id: 3, name: "first", blob: null }),
          insert.batch({ id: 3, name: "duplicate", blob: null })
        ])
      )

      assert.equal(submissions(), 1)

      return error
    }).pipe(Effect.provide(layer))
  )

  assert.ok(isSqlError(failed))
  assert.equal(await db.prepare("select id from items where id = 3").first(), null)
})

it("reports post-commit decoding and cardinality errors", async () => {
  const invalid = one.withCodecs({ row: Schema.Struct({ id: Schema.String }) })

  const failed = await failure(
    batch([insert.batch({ id: 4, name: "committed", blob: null }), invalid.batch({ id: 4 })]).pipe(
      Effect.provide(layer)
    )
  )

  assert.ok(Schema.isSchemaError(failed))
  assert.equal(await db.prepare("select name from items where id = 4").first("name"), "committed")

  const missing = makeQuery({
    ...descriptor,
    sql: "select 1 as id where 0",
    order: [],
    cardinality: "one",
    input: Schema.Struct({}),
    row: Schema.Struct({ id: SafeInteger })
  })

  assert.ok(
    (await failure(batch([missing.batch({})]).pipe(Effect.provide(layer)))) instanceof
      CardinalityError
  )
})

class Offset extends Context.Service<Offset, { readonly value: number }>()("BatchOffset") {}

const offsetInteger = SafeInteger.pipe(
  Schema.decodeTo(SafeInteger, {
    decode: SchemaGetter.transformEffect((value) =>
      Effect.map(Offset, (offset) => value + offset.value)
    ),
    encode: SchemaGetter.transformEffect((value) =>
      Effect.map(Offset, (offset) => value - offset.value)
    )
  })
)

it("preserves replacement codec services and array result types", async () => {
  const input = one.withCodecs({ input: Schema.Struct({ id: offsetInteger }) })
  const output = one.withCodecs({ row: Schema.Struct({ id: offsetInteger }) })
  const program = batch([input.batch({ id: 10 }), output.batch({ id: 10 })])
  const needsOffset: Offset extends Effect.Services<typeof program> ? true : false = true
  const needsD1: D1Client.D1Client extends Effect.Services<typeof program> ? true : false = true

  const noSqlClient: SqlClient.SqlClient extends Effect.Services<typeof program> ? false : true =
    true

  assert.ok(needsOffset && needsD1 && noSqlClient)

  const result = await Effect.runPromise(
    program.pipe(Effect.provideService(Offset, { value: 2 }), Effect.provide(layer))
  )

  assert.deepEqual(result, [{ id: 8 }, { id: 12 }])
  const array = [1, 2].map((id) => one.batch({ id }))

  const values: ReadonlyArray<{ readonly id: number }> = await Effect.runPromise(
    batch(array).pipe(Effect.provide(layer))
  )

  assert.deepEqual(values, [{ id: 1 }, { id: 2 }])
})

it("bypasses the query cache and accepts an empty batch", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const cache = yield* QueryCacheStore.make()
      const read = batch([find.batch({ id: 5 })]).pipe(Effect.provideService(QueryCache, cache))
      assert.deepEqual(yield* read, [Option.none()])
      yield* batch([insert.batch({ id: 5, name: "fresh", blob: null })])
      assert.deepEqual(yield* read, [Option.some({ id: 5, name: "fresh", blob: null })])
      const empty: readonly [] = yield* batch([])
      assert.deepEqual(empty, [])
    }).pipe(Effect.provide(layer))
  )
})

it("checks enabled catalog drift before batch writes", async () => {
  const checked = makeQuery({
    ...descriptor,
    sql: "select 1 as id",
    order: [],
    cardinality: "one",
    input: Schema.Struct({}),
    row: Schema.Struct({ id: SafeInteger }),
    fresh: { query: "select 'actual'", rows: [["expected"]] }
  })

  const failed = await failure(
    batch([insert.batch({ id: 6, name: "not written", blob: null }), checked.batch({})]).pipe(
      Effect.provideService(CheckSchemaDrift, true),
      Effect.provide(layer)
    )
  )

  assert.ok(failed instanceof SchemaDriftError)
  assert.equal(await db.prepare("select id from items where id = 6").first(), null)
})

it("runs generated repeated SQLite predicates in native D1 batches and retains atomic rollback", async () => {
  const fixture = tempProject({
    schemaSql: "create table items(id integer primary key,name text not null,blob blob)",
    reylo: "direct_url: file:./dev.db\nintegers: number\nretry_reads: false\n"
  })

  type Filter =
    | { readonly _tag: "name"; readonly value: string }
    | { readonly _tag: "id"; readonly value: number }

  const filters = Data.taggedEnum<Filter>()

  const expressions =
    "\n/* @case predicates.name */ name = :value /* @endcase */\n/* @case predicates.id */ id = :value /* @endcase */"

  const readSql =
    "select id,name from items where /* @repeat filters:predicates AND */ order by id;" +
    expressions

  const writeSql =
    "update items set name = :name where /* @repeat filters:predicates AND */;" + expressions

  try {
    const read = await emitModule(join(fixture.dir, "read.sql"), readSql)
    const write = await emitModule(join(fixture.dir, "write.sql"), writeSql)
    assert.ok(read.ok, JSON.stringify(read.diagnostics))
    assert.ok(write.ok, JSON.stringify(write.diagnostics))

    // SAFETY: both generated contracts were analyzed against this fixture's SQLite schema.
    const query = (await loadModule(fixture.dir, read.code, "read.js")).default as SqlQuery<
      { readonly filters: ReadonlyArray<Filter> },
      ReadonlyArray<{ readonly id: number; readonly name: string }>,
      { readonly id: number; readonly name: string },
      "many"
    >

    // SAFETY: the emitted write contract was analyzed against this fixture's SQLite schema.
    const update = (await loadModule(fixture.dir, write.code, "write.js")).default as SqlQuery<
      { readonly filters: ReadonlyArray<Filter>; readonly name: string },
      void,
      Record<string, never>,
      "none"
    >

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* batch([
          insert.batch({ id: 9101, name: "Repeated original", blob: null }),
          insert.batch({ id: 9102, name: "Repeated other", blob: null })
        ])

        const results = yield* batch([
          query.batch({ filters: [filters.id({ value: 9101 })] }),
          query.batch({
            filters: [filters.name({ value: "Repeated other" }), filters.id({ value: 9102 })]
          })
        ])

        assert.deepEqual(results, [
          [{ id: 9101, name: "Repeated original" }],
          [{ id: 9102, name: "Repeated other" }]
        ])

        const result = yield* Effect.result(
          batch([
            update.batch({ name: "Repeated changed", filters: [filters.id({ value: 9101 })] }),
            insert.batch({ id: 9101, name: "duplicate", blob: null })
          ])
        )

        assert.ok(Result.isFailure(result))
        assert.ok(isSqlError(result.failure))
        assert.deepEqual(yield* query({ filters: [filters.id({ value: 9101 })] }), [
          { id: 9101, name: "Repeated original" }
        ])
        assert.deepEqual(
          yield* query({ filters: [filters.name({ value: "x'); drop table items; --" })] }),
          []
        )
      }).pipe(Effect.provide(layer))
    )
  } finally {
    await fixture.cleanup()
  }
})
