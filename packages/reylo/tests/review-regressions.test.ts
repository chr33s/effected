// `Real` deliberately admits infinities and NaN.
// @effect-diagnostics schemaNumber:off
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { after, it } from "node:test"
import { Context, Effect, Exit, Schema, SchemaGetter, Stream } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import { makeQuery, QueryCache, QueryCacheStore } from "../src/query.ts"
import { Integer, Real, SafeBlob } from "../src/storage.ts"
import { migrate } from "../src/migrate.ts"
import { splitSql } from "../src/split-sql.ts"
import {
  emitModule,
  failure,
  loadModule,
  provideDb,
  releaseAnalysis,
  tempProject
} from "./helpers.ts"
import type { Project } from "./helpers.ts"

const projects: Array<Project> = []

it("clones cached ArrayBuffer blobs before decoding, including nested values", async () => {
  const bytes = new Uint8Array([1, 2, 3]).buffer
  let executions = 0

  const client = {
    transactionService: SqlClient.TransactionConnection(-2),
    withoutTransforms() {
      return client
    },
    unsafe(_statement: string): Effect.Effect<ReadonlyArray<object>, SqlError> {
      return Effect.sync(() => {
        executions++

        return [{ blob: bytes, nested: { blobs: [bytes] } }]
      })
    }
  }

  const read = makeQuery({
    name: "blob",
    identity: "blob",
    sql: "select blob, nested from blobs",
    sqlHash: "blob",
    contractHash: "blob",
    cardinality: "one",
    order: [],
    integers: "number",
    input: Schema.Struct({}),
    row: Schema.Struct({
      blob: SafeBlob,
      nested: Schema.Struct({ blobs: Schema.Array(SafeBlob) })
    })
  })

  const cache = Effect.runSync(QueryCacheStore.make())
  // SAFETY: makeQuery only uses transactionService and withoutTransforms().unsafe.
  const sql = client as SqlClient.SqlClient

  const run = (cached: boolean) =>
    Effect.runPromise(
      read({}).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.provideService(QueryCache, cached ? cache : undefined)
      )
    )

  const uncached = await run(false)
  const first = await run(true)
  assert.deepEqual(first, uncached)
  first.blob[0] = 99
  assert.ok(first.nested.blobs[0])
  first.nested.blobs[0][1] = 99
  const second = await run(true)
  assert.deepEqual(second, uncached)
  assert.deepEqual(new Uint8Array(bytes), new Uint8Array([1, 2, 3]))
  assert.equal(executions, 2)
})

it("keeps null, infinities, and NaN in distinct query cache entries", async () => {
  const read = makeQuery({
    name: "nonfinite",
    identity: "nonfinite",
    sql: "select ? as n",
    sqlHash: "nonfinite",
    contractHash: "nonfinite",
    cardinality: "one",
    order: ["n"],
    input: Schema.Struct({ n: Schema.NullOr(Real) }),
    row: Schema.Struct({ n: Schema.NullOr(Real) })
  })

  const cache = Effect.runSync(QueryCacheStore.make())
  await Effect.runPromise(
    provideDb(
      ":memory:",
      Effect.gen(function* () {
        for (const n of [null, Infinity, -Infinity, Number.NaN, Infinity, null, -Infinity]) {
          const result = yield* read({ n })
          // SQLite stores NaN as NULL, but keeps both infinities.
          assert.deepEqual(result, { n: n !== null && Number.isNaN(n) ? null : n })
        }
      }).pipe(Effect.provideService(QueryCache, cache))
    )
  )
})

after(async () => {
  await releaseAnalysis()

  for (const project of projects) {
    await project.cleanup()
  }
})

function query(sql: string) {
  return makeQuery({
    name: "regression",
    identity: sql,
    sql,
    sqlHash: sql,
    contractHash: sql,
    cardinality: "many",
    order: [],
    input: Schema.Struct({}),
    row: Schema.Struct({ n: Integer })
  })
}

it("keeps MySQL SET and DECLARE trigger bodies intact, including nested blocks", () => {
  for (const body of [
    "BEGIN SET NEW.a = 1; SET NEW.b = 2; END",
    "BEGIN DECLARE x INT DEFAULT 1; SET NEW.a = x; END",
    "BEGIN DECLARE x INT; SET x = 1; IF x = 1 THEN SET NEW.a = 2; END IF; SET NEW.b = 3; END",
    "BEGIN SET NEW.a = CASE WHEN NEW.b = 1 THEN 2 ELSE 3 END; BEGIN SET NEW.b = 4; END; SET NEW.a = 5; END",
    "BEGIN /* first statement */ SET NEW.a = 1; SET NEW.b = 2; END",
    "SET NEW.a = 1"
  ]) {
    const trigger = `CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW ${body}`
    assert.deepEqual(splitSql(`${trigger}; INSERT INTO t VALUES (0, 0);`, "mysql"), [
      trigger,
      "INSERT INTO t VALUES (0, 0)"
    ])
    assert.deepEqual(splitSql(`${trigger}; COMMIT;`, "mysql"), [trigger, "COMMIT"])
  }
})

it("keeps routine blocks nested directly inside branches and loops intact", () => {
  for (const control of [
    "IF 1 THEN BEGIN SELECT 1; END; ELSE BEGIN SELECT 2; END; END IF",
    "WHILE 0 DO BEGIN SELECT 1; END; END WHILE",
    "LOOP BEGIN SELECT 1; END; END LOOP",
    "REPEAT BEGIN SELECT 1; END; UNTIL 1 END REPEAT",
    "CASE 1 WHEN 1 THEN BEGIN SELECT 1; END; END CASE",
    "SELECT CASE WHEN 1 THEN begin ELSE end END FROM t"
  ]) {
    const routine = `CREATE PROCEDURE p() BEGIN ${control}; SELECT 3; END`
    assert.deepEqual(splitSql(`${routine}; COMMIT;`, "mysql"), [routine, "COMMIT"])
  }
})

it("splits comments and dialect escape strings without changing literal boundaries", () => {
  assert.deepEqual(splitSql("-- only\n/* comment */; -- end"), [])
  assert.deepEqual(splitSql("select 1; -- end"), ["select 1"])
  const pg = String.raw`select E'it\'s; SQL'; select 'ordinary\'; select 3; -- end`
  assert.deepEqual(splitSql(pg, "postgres"), [
    String.raw`select E'it\'s; SQL'`,
    String.raw`select 'ordinary\'`,
    "select 3"
  ])
  const mysql = String.raw`select 'it\'s; SQL'; select "a\";b"; # end`
  assert.deepEqual(splitSql(mysql, "mysql"), [
    String.raw`select 'it\'s; SQL'`,
    String.raw`select "a\";b"`
  ])
  assert.equal(splitSql("/* outer /* inner */ ; */ select 1; select 2", "postgres").length, 2)
  assert.equal(splitSql("select [semi;colon] from t; select 2", "sqlite").length, 2)
})

it("rejects transaction-ending aliases before any migration writes", async () => {
  const project = tempProject()
  projects.push(project)
  const directory = join(project.dir, "migrations")
  mkdirSync(directory)

  for (const control of [
    "COMMIT",
    "END",
    "END TRANSACTION",
    "COMMIT WORK",
    "COMMIT AND CHAIN",
    "ROLLBACK WORK",
    "ABORT",
    "START TRANSACTION",
    "PREPARE TRANSACTION 'tx'",
    "SET autocommit = 1",
    "ROLLBACK /* x */ AND NO CHAIN"
  ]) {
    writeFileSync(
      join(directory, "1_bad.sql"),
      `create table t (n integer); insert into t values (1); ${control}; select missing from t;`
    )
    const error = await failure(provideDb(project.db, migrate(directory)))
    assert.equal(error._tag, "MigrationError", control)
    assert.equal(error.kind, "Failed", control)
    assert.match(error.message, /transaction statement/iu, control)
    assert.ok(error.message.includes(control), control)
    const database = new DatabaseSync(project.db)

    try {
      assert.equal(
        database.prepare("select name from sqlite_master where name = 't'").get(),
        undefined,
        control
      )
    } finally {
      database.close()
    }
  }
})

it("executes comment-only migrations and preserves savepoint rollback", async () => {
  const project = tempProject()
  projects.push(project)
  const directory = join(project.dir, "migrations")
  mkdirSync(directory)
  writeFileSync(join(directory, "1_empty.sql"), "-- only a comment\n/* and another */")
  writeFileSync(
    join(directory, "2_savepoint.sql"),
    "create table t (n integer); savepoint s; insert into t values (1); rollback transaction to savepoint s; release s; insert into t values (2); -- trailing comment"
  )
  await Effect.runPromise(provideDb(project.db, migrate(directory)))
  const database = new DatabaseSync(project.db)

  try {
    assert.deepEqual(
      database
        .prepare("select n from t")
        .all()
        .map((row) => row.n),
      [2]
    )
  } finally {
    database.close()
  }
})

it("streams returning mutations once, including a WITH prefix", async () => {
  const project = tempProject({
    schemaSql: "create table t (n integer); insert into t values (1), (2), (3);"
  })

  projects.push(project)

  for (const prefix of ["", "with c as (select 1) "]) {
    const sql = `${prefix}update t set n = n + 10 returning n`
    const emitted = await emitModule(join(project.dir, "mutation.sql"), sql)
    assert.equal(emitted.ok, true, JSON.stringify(emitted.diagnostics))
    assert.match(emitted.code, /cardinality: "many"/u)

    // SAFETY: default export is a "many" makeQuery(...) with an Integer `n` row.
    const mutation = (await loadModule(project.dir, emitted.code)).default as ReturnType<
      typeof query
    >

    const rows = await Effect.runPromise(
      provideDb(project.db, Stream.runCollect(mutation.stream({}, { chunkSize: 1 })))
    )

    assert.deepEqual(
      rows.map((row) => row.n),
      prefix === "" ? [11n, 12n, 13n] : [21n, 22n, 23n]
    )
  }
})

const singleQuery = (cardinality: "one" | "maybeOne" | "none", sql: string) =>
  makeQuery({
    name: cardinality,
    identity: `${cardinality}:${sql}`,
    sql,
    sqlHash: sql,
    contractHash: sql,
    cardinality,
    order: [],
    input: Schema.Struct({}),
    row: Schema.Struct({ n: Integer })
  })

const collectStream = <A, E, R>(stream: Stream.Stream<A, E, R>) =>
  Effect.map(Stream.runCollect(stream), (chunk) => [...chunk])

it("streams one, maybeOne, and none queries as at most one row without paging", async () => {
  await Effect.runPromise(
    provideDb(
      ":memory:",
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql.unsafe("create table t (n integer)")
        yield* sql.unsafe("insert into t values (1), (2)")

        assert.deepEqual(yield* collectStream(singleQuery("one", "select 1 as n").stream({})), [
          { n: 1n }
        ])
        assert.deepEqual(
          yield* collectStream(singleQuery("maybeOne", "select 1 as n where 0").stream({})),
          []
        )
        assert.deepEqual(
          yield* collectStream(singleQuery("maybeOne", "select 2 as n").stream({})),
          [{ n: 2n }]
        )
        assert.deepEqual(
          yield* collectStream(singleQuery("none", "update t set n = n + 1").stream({})),
          []
        )

        // Cardinality is still enforced on the streamed statement.
        const excess = yield* Effect.flip(
          collectStream(singleQuery("one", "select n from t").stream({}))
        )
        assert.equal(excess._tag, "CardinalityError")

        // A paged read validates its page size before any SQL runs.
        const bad = yield* Effect.exit(
          collectStream(query("select n from t").stream({}, { chunkSize: 0 }))
        )

        assert.match(
          Exit.isFailure(bad) ? String(bad.cause) : "",
          /chunkSize must be a positive integer/u
        )
      })
    )
  )
})

it("pages SQL with trailing line comments, block comments, and delimiters", async () => {
  for (const suffix of [
    " -- comment\n",
    "; -- comment",
    " /* block */; -- comment\n",
    "; /* ; block */",
    " -- semi;colon\n;"
  ]) {
    const rows = await Effect.runPromise(
      provideDb(
        ":memory:",
        Stream.runCollect(
          query(`select 1 as n union all select 2${suffix}`).stream({}, { chunkSize: 1 })
        )
      )
    )

    assert.deepEqual(rows, [{ n: 1n }, { n: 2n }], suffix)
  }
})

it("keeps replacement class instances and isolates cached values before decoding", async () => {
  class Row extends Schema.Class<Row, { readonly brand: unique symbol }>("RegressionRow")({
    n: Integer
  }) {
    #factor = 2n
    doubled() {
      return this.n * this.#factor
    }
  }

  const replacement = query("select 1 as n").withCodecs({ row: Row })
  const cache = Effect.runSync(QueryCacheStore.make())

  for (const enabled of [false, true]) {
    const read = provideDb(":memory:", replacement({})).pipe(
      Effect.provideService(QueryCache, enabled ? cache : undefined)
    )

    const first = await Effect.runPromise(read)
    assert.ok(first[0] instanceof Row)
    assert.equal(first[0].doubled(), 2n)
    Object.assign(first[0], { n: 9n })
    const second = await Effect.runPromise(read)
    assert.ok(second[0] instanceof Row)
    assert.equal(second[0].doubled(), 2n)
    assert.notEqual(first[0], second[0])
  }
})

class CodecService extends Context.Service<CodecService, { readonly increment: bigint }>()(
  "CodecService"
) {}

const serviceInteger = Integer.pipe(
  Schema.decodeTo(Integer, {
    decode: SchemaGetter.transformEffect((n) =>
      Effect.map(CodecService, (service) => n + service.increment)
    ),
    encode: SchemaGetter.transformEffect((n) =>
      Effect.map(CodecService, (service) => n - service.increment)
    )
  })
)

it("retains codec services through calls, streams, replacement, and cache hits", async () => {
  const base = query("select 1 as n")

  const replaced = base
    .withCodecs({ row: Schema.Struct({ n: serviceInteger }) })
    .withCodecs({ input: Schema.Struct({}) })

  const cache = Effect.runSync(QueryCacheStore.make())
  const run = provideDb(":memory:", replaced({})).pipe(Effect.provideService(QueryCache, cache))

  const input = base
    .withCodecs({ input: Schema.Struct({ n: serviceInteger }) })
    .withCodecs({ row: Schema.Struct({ n: Integer }) })

  type RequiresCodec<R> = [CodecService] extends [R] ? true : false

  const callRequiresCodec: RequiresCodec<Effect.Services<typeof run>> = true

  const streamRequiresCodec: RequiresCodec<Stream.Services<ReturnType<typeof replaced.stream>>> =
    true

  const inputRequiresCodec: RequiresCodec<Effect.Services<ReturnType<typeof input>>> = true
  assert.ok(callRequiresCodec && streamRequiresCodec && inputRequiresCodec)

  for (const increment of [2n, 4n]) {
    assert.deepEqual(
      await Effect.runPromise(run.pipe(Effect.provideService(CodecService, { increment }))),
      [{ n: 1n + increment }]
    )
  }

  const rows = await Effect.runPromise(
    provideDb(":memory:", Stream.runCollect(replaced.stream({}))).pipe(
      Effect.provideService(CodecService, { increment: 5n })
    )
  )

  assert.deepEqual(rows, [{ n: 6n }])
})

it("emits __proto__ as an own, validated input and row field", async () => {
  const project = tempProject({ schemaSql: "create table t (n integer);" })
  projects.push(project)

  const emitted = await emitModule(
    join(project.dir, "proto.sql"),
    "select :__proto__::integer as __proto__"
  )

  assert.equal(emitted.ok, true, JSON.stringify(emitted.diagnostics))
  const module = await loadModule(project.dir, emitted.code)
  assert.deepEqual(Object.keys(module.Input.fields), ["__proto__"])
  assert.deepEqual(Object.keys(module.Row.fields), ["__proto__"])
  assert.equal(Schema.is(module.Input)({ ["__proto__"]: 1n }), true)
  assert.equal(Schema.is(module.Input)({}), false)
})

it("refreshes successful cached analyses immediately after schema changes", async () => {
  const project = tempProject({ reylo: "schema: [schema.sql]\ndirect_url: file:./unused.db\n" })
  projects.push(project)
  const schema = join(project.dir, "schema.sql")
  const path = join(project.dir, "query.sql")
  writeFileSync(schema, "create table t (id integer);")
  const before = await emitModule(path, "select * from t")
  assert.equal(before.ok, true, JSON.stringify(before.diagnostics))
  writeFileSync(schema, "create table t (id integer, added text);")
  const after = await emitModule(path, "select * from t")
  assert.equal(after.ok, true, JSON.stringify(after.diagnostics))
  assert.match(after.code, /added: Schema.NullOr\(Text\)/u)
})
