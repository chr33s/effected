import assert from "node:assert/strict"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { after, describe, it } from "node:test"
import { PGlite } from "@electric-sql/pglite"
import { Effect, Exit, Option, Predicate, Schema, Stream } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import { makeQuery, QueryCache, QueryCacheStore } from "../src/query.ts"
import type { SqlQuery } from "../src/query.ts"
import { engine } from "../src/reylo.ts"
import {
  emitModule,
  loadModule,
  releaseAnalysis,
  resolveNodeModule,
  tempProject,
  workspace
} from "./helpers.ts"
import type { Project } from "./helpers.ts"

const projects: Array<Project> = []

it("executes SELECT INTO as a mutation even with a query cache", async () => {
  const database = await PGlite.create()
  const cache = Effect.runSync(QueryCacheStore.make())
  const sql = client(database)

  const create = makeQuery({
    name: "select_into",
    identity: "select_into",
    sql: "select 1 as n into created",
    sqlHash: "select_into",
    contractHash: "select_into",
    cardinality: "none",
    order: [],
    dialect: "postgres",
    input: Schema.Struct({}),
    row: Schema.Struct({})
  })

  const run = create({}).pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.provideService(QueryCache, cache)
  )

  try {
    await Effect.runPromise(run)
    assert.deepEqual((await database.query("select n from created")).rows, [{ n: 1 }])
    const error = await Effect.runPromise(Effect.flip(run))
    assert.ok(Predicate.isTagged(error, "SqlError"))
  } finally {
    await database.close()
  }
})

after(async () => {
  await releaseAnalysis()

  for (const project of projects) {
    await project.cleanup()
  }
})

const schema = `
  create table accounts (
    id int primary key,
    big bigint not null,
    name text not null,
    flag boolean not null,
    qty numeric not null,
    at timestamptz not null,
    day date not null,
    payload jsonb not null,
    blob bytea,
    score float8,
    small int2
  );
  create table notes (id int primary key, body text not null);
`

type SqlValue =
  | bigint
  | number
  | string
  | boolean
  | null
  | Date
  | Uint8Array
  | ReadonlyArray<SqlValue>
  | { readonly [key: string]: SqlValue }

type QueryInput = { readonly [key: string]: SqlValue }

type LoadedQuery = SqlQuery<QueryInput, unknown, unknown>

async function importQuery(dir: string, code: string, file: string): Promise<LoadedQuery> {
  const loaded = await loadModule(dir, code, file)

  // SAFETY: emitModule output default-exports makeQuery(...).
  return loaded.default as LoadedQuery
}

describe("postgres and mysql", () => {
  it("types a postgres schema and decodes the row the pg client would return", async () => {
    const project = tempProject({
      reylo: "schema:\n  - schema.sql\ndirect_url: postgres://localhost/app\n"
    })

    projects.push(project)
    mkdirSync(join(project.dir, "node_modules/@electric-sql"), { recursive: true })
    symlinkSync(
      resolveNodeModule("@electric-sql/pglite"),
      join(project.dir, "node_modules/@electric-sql/pglite")
    )
    writeFileSync(join(project.dir, "schema.sql"), schema)

    const sql =
      "select id, big, name, flag, qty, at, day, payload, blob, score, small from accounts where id = :id\n"

    const emitted = await emitModule(join(project.dir, "find.sql"), sql)
    assert.equal(
      emitted.ok,
      true,
      emitted.diagnostics.map((diagnostic) => diagnostic.message).join("\n")
    )
    assert.match(emitted.code, /\$1/)
    assert.match(emitted.code, /dialect: "postgres"/)
    assert.match(emitted.code, /cardinality: "maybeOne"/)
    assert.match(emitted.code, /id: Schema\.Int/)
    assert.match(emitted.code, /big: Integer/)
    assert.match(emitted.code, /flag: Schema\.Boolean/)
    assert.match(emitted.code, /qty: Text/)
    assert.match(emitted.code, /at: Schema\.Date/)
    assert.match(emitted.code, /day: Text/)
    assert.match(emitted.code, /payload: Schema\.Unknown/)
    assert.match(emitted.code, /blob: Schema\.NullOr\(Blob\)/)
    const find = await importQuery(project.dir, emitted.code, "find.js")

    const database = await PGlite.create({
      parsers: {
        16: (value) => value === "t",
        20: BigInt,
        21: Number,
        23: Number,
        17: (value) => bytea(value),
        700: Number,
        701: Number,
        1114: (value) => new Date(value),
        1184: (value) => new Date(value),
        114: (value) => JSON.parse(value),
        3802: (value) => JSON.parse(value),
        1082: (value) => value,
        1700: (value) => value
      }
    })

    await database.exec(schema)
    await database.exec(`
      insert into accounts (id, big, name, flag, qty, at, day, payload, blob, score, small)
      values (1, 9223372036854775807, 'Ada', true, 1.50, '2020-01-02T03:04:05Z', '2020-01-02', '{"a":1}', '\\x616263', 1.5, 2)
    `)

    const found = await Effect.runPromise(
      find({ id: 1 }).pipe(Effect.provideService(SqlClient.SqlClient, client(database)))
    )

    assert.equal(Option.isOption(found), true)

    if (!Option.isOption(found) || Option.isNone(found)) {
      assert.fail("expected one account")
    }

    assert.deepEqual(found.value, {
      id: 1,
      big: 9_223_372_036_854_775_807n,
      name: "Ada",
      flag: true,
      qty: "1.50",
      at: new Date("2020-01-02T03:04:05.000Z"),
      day: "2020-01-02",
      payload: { a: 1 },
      blob: new Uint8Array([97, 98, 99]),
      score: 1.5,
      small: 2
    })

    await database.exec("alter table accounts drop constraint accounts_pkey")
    await database.exec(
      "insert into accounts (id, big, name, flag, qty, at, day, payload, score, small) values (1, 2, 'Ada', false, 2, '2020-01-02T03:04:05Z', '2020-01-02', '{}', 2, 2)"
    )

    const rejected = await Effect.runPromise(
      Effect.flip(
        find({ id: 1 }).pipe(Effect.provideService(SqlClient.SqlClient, client(database)))
      )
    )

    assert.ok(Predicate.isTagged(rejected, "CardinalityError"))
    assert.equal(rejected.expected, "maybeOne")
    assert.equal(rejected.received, 2)

    const insertCode = await emitModule(
      join(project.dir, "add_note.sql"),
      "insert into notes (id, body) values (:id, :body)\n"
    )

    assert.equal(
      insertCode.ok,
      true,
      insertCode.diagnostics.map((diagnostic) => diagnostic.message).join("\n")
    )

    const insert = await importQuery(project.dir, insertCode.code, "add_note.js")

    const databaseClient = client(database)

    const rolled = await Effect.runPromiseExit(
      databaseClient
        .withTransaction(
          Effect.gen(function* () {
            yield* insert({ id: 1, body: "kept" })

            return yield* new SqlError({ reason: new UnknownError({ cause: new Error("stop") }) })
          })
        )
        .pipe(Effect.provideService(SqlClient.SqlClient, databaseClient))
    )

    assert.equal(rolled._tag, "Failure")
    const notes = await database.query<{ n: number }>("select count(*)::int as n from notes")
    assert.equal(notes.rows[0]?.n, 0)

    const eventsSql = "select id, body from :events::rows(id int, body text)\n"
    const eventsCode = await emitModule(join(project.dir, "events.sql"), eventsSql)
    assert.equal(
      eventsCode.ok,
      true,
      eventsCode.diagnostics.map((diagnostic) => diagnostic.message).join("\n")
    )
    assert.match(eventsCode.code, /json_to_recordset\(\$1::json\)/)
    assert.match(eventsCode.code, /events: Json\(Schema\.Array\(Schema\.Struct/)

    const events = await importQuery(project.dir, eventsCode.code, "events.js")

    const expanded = await Effect.runPromise(
      events({ events: [{ id: 7, body: "Ada" }] }).pipe(
        Effect.provideService(SqlClient.SqlClient, client(database))
      )
    )

    assert.deepEqual(expanded, [{ id: 7, body: "Ada" }])
    await database.close()
  })

  it("pages a postgres query in order by name", async () => {
    const project = tempProject({
      reylo: "schema:\n  - schema.sql\ndirect_url: postgres://localhost/app\n"
    })

    projects.push(project)
    mkdirSync(join(project.dir, "node_modules/@electric-sql"), { recursive: true })
    symlinkSync(
      resolveNodeModule("@electric-sql/pglite"),
      join(project.dir, "node_modules/@electric-sql/pglite")
    )
    writeFileSync(
      join(project.dir, "schema.sql"),
      "create table accounts (id int primary key, name text not null);\n"
    )

    const emitted = await emitModule(
      join(project.dir, "ordered.sql"),
      "select id from accounts order by name\n"
    )

    assert.equal(
      emitted.ok,
      true,
      emitted.diagnostics.map((diagnostic) => diagnostic.message).join("\n")
    )

    const list = await importQuery(project.dir, emitted.code, "ordered.js")

    const database = await PGlite.create({ parsers: { 23: Number } })
    await database.exec("create table accounts (id int primary key, name text not null)")
    await database.exec("insert into accounts (id, name) values (1, 'c'), (2, 'a'), (3, 'b')")
    const statements: Array<string> = []

    const rows = await Effect.runPromise(
      Stream.runCollect(list.stream({}, { chunkSize: 1 })).pipe(
        Effect.provideService(SqlClient.SqlClient, client(database, statements))
      )
    )

    assert.deepEqual(rows, [{ id: 2 }, { id: 3 }, { id: 1 }])
    assert.match(statements.join("\n"), /offset 0/i)
    await database.close()
  })

  it("binds a postgres time as text and decodes timetz as text", async () => {
    const project = tempProject({
      reylo: "schema:\n  - schema.sql\ndirect_url: postgres://localhost/app\n"
    })

    projects.push(project)
    mkdirSync(join(project.dir, "node_modules/@electric-sql"), { recursive: true })
    symlinkSync(
      resolveNodeModule("@electric-sql/pglite"),
      join(project.dir, "node_modules/@electric-sql/pglite")
    )
    writeFileSync(
      join(project.dir, "schema.sql"),
      "create table shifts (id int primary key, at time not null, zone timetz not null);\n"
    )

    const insertCode = await emitModule(
      join(project.dir, "add_shift.sql"),
      "insert into shifts (id, at, zone) values (:id, :at, :zone)\n"
    )

    assert.equal(
      insertCode.ok,
      true,
      insertCode.diagnostics.map((diagnostic) => diagnostic.message).join("\n")
    )
    assert.match(insertCode.code, /at: PostgresTime/)
    assert.match(insertCode.code, /zone: Text/)

    const selectCode = await emitModule(
      join(project.dir, "find_shift.sql"),
      "select at, zone from shifts where id = :id\n"
    )

    assert.equal(
      selectCode.ok,
      true,
      selectCode.diagnostics.map((diagnostic) => diagnostic.message).join("\n")
    )
    assert.match(selectCode.code, /at: Integer/)
    assert.match(selectCode.code, /zone: Text/)

    const insert = await importQuery(project.dir, insertCode.code, "add_shift.js")
    const find = await importQuery(project.dir, selectCode.code, "find_shift.js")

    const database = await PGlite.create({
      parsers: {
        23: Number,
        1083: (value) => timeMicros(value),
        1266: (value) => value
      }
    })

    await database.exec(
      "create table shifts (id int primary key, at time not null, zone timetz not null)"
    )
    const sql = client(database)
    await Effect.runPromise(
      insert({ id: 1, at: 3_661_000_001n, zone: "03:04:05+00" }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql)
      )
    )

    const found = await Effect.runPromise(
      find({ id: 1 }).pipe(Effect.provideService(SqlClient.SqlClient, sql))
    )

    assert.equal(Option.isOption(found) && Option.isSome(found), true)

    if (Option.isOption(found) && Option.isSome(found)) {
      assert.deepEqual(found.value, { at: 3_661_000_001n, zone: "03:04:05+00" })
    }

    await database.close()
  })

  it("loads the mysql engine and refuses a schema file in place of a server", async () => {
    const loaded = await engine("mysql", workspace)

    const ping = Schema.decodeSync(
      Schema.Struct({ status: Schema.String, database: Schema.optionalKey(Schema.String) })
    )(loaded.call({ op: "ping" }))

    assert.equal(ping.status, "ok")
    assert.equal(ping.database, "mysql")

    const project = tempProject({
      reylo: "schema:\n  - schema.sql\ndirect_url: mysql://localhost/app\n"
    })

    projects.push(project)
    writeFileSync(join(project.dir, "schema.sql"), "create table accounts (id int primary key);\n")
    const emitted = await emitModule(join(project.dir, "find.sql"), "select id from accounts\n")
    assert.equal(emitted.ok, false)
    assert.match(
      emitted.diagnostics.map((diagnostic) => diagnostic.message).join("\n"),
      /MySQL needs its server/
    )
  })
})

function timeMicros(value: string): bigint {
  const match = /^(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/u.exec(value)

  if (match === null) {
    return 0n
  }
  const hours = BigInt(match[1] ?? "0")
  const minutes = BigInt(match[2] ?? "0")
  const seconds = BigInt(match[3] ?? "0")
  const fraction = BigInt((match[4] ?? "").padEnd(6, "0") || "0")

  return (hours * 3600n + minutes * 60n + seconds) * 1_000_000n + fraction
}

function bytea(value: string): Uint8Array {
  const hex = value.replace(/^\\x/u, "")
  const bytes = new Uint8Array(hex.length / 2)

  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16)
  }

  return bytes
}

function failQuery(cause: unknown, statement: string) {
  return new SqlError({
    reason: new UnknownError({
      cause: cause instanceof Error ? cause : new Error(statement)
    })
  })
}

function client(database: PGlite, statements?: Array<string>): SqlClient.SqlClient {
  const run = (
    statement: string,
    parameters: ReadonlyArray<unknown> = []
  ): Effect.Effect<ReadonlyArray<object>, SqlError> =>
    Effect.tryPromise({
      try: async () => (await database.query<object>(statement, [...parameters])).rows,
      catch: (cause) => failQuery(cause, statement)
    })

  const exec = (statement: "begin" | "commit" | "rollback") =>
    Effect.tryPromise({
      try: () => database.exec(statement),
      catch: (cause) => failQuery(cause, statement)
    })

  const sql = {
    withoutTransforms() {
      return sql
    },
    unsafe(statement: string, parameters?: ReadonlyArray<unknown>) {
      statements?.push(statement)

      return run(statement, parameters ?? [])
    },
    withTransaction<A, E, R>(effect: Effect.Effect<A, E, R>) {
      return Effect.gen(function* () {
        yield* exec("begin")
        const exit = yield* Effect.exit(effect)

        if (Exit.isSuccess(exit)) {
          yield* exec("commit")

          return exit.value
        }

        yield* exec("rollback")

        return yield* Effect.failCause(exit.cause)
      })
    }
  }

  // SAFETY: only `withoutTransforms().unsafe` and `withTransaction` are used.
  return sql as SqlClient.SqlClient
}

it("decodes PostgreSQL object fields using their parsed JSON representation", async () => {
  const project = tempProject({
    reylo: "schema: [schema.sql]\ndirect_url: postgres://localhost/app\n"
  })

  projects.push(project)

  const ddl =
    "create table json_values (id bigint not null, qty numeric not null, at timestamptz not null, duration time not null);"

  writeFileSync(join(project.dir, "schema.sql"), ddl)

  const sql =
    "select jsonb_build_object('id', id, 'qty', qty, 'at', at, 'duration', duration, 'nested', jsonb_build_object('ids', array[id])) as v from json_values"

  const emitted = await emitModule(join(project.dir, "json.sql"), sql)
  assert.equal(emitted.ok, true, JSON.stringify(emitted.diagnostics))
  const loaded = await loadModule(project.dir, emitted.code)
  const database = await PGlite.create({ parsers: { 20: BigInt } })

  try {
    await database.exec(ddl)
    await database.exec(
      "insert into json_values values (1, 1.25, '2020-01-01T00:00:00Z', '12:30:00')"
    )
    const rows = await database.query(sql)
    const decoded = Schema.decodeUnknownSync(loaded.Row)(rows.rows[0])
    assert.deepEqual(decoded, rows.rows[0])

    const mutation = await emitModule(
      join(project.dir, "update.sql"),
      "update json_values set id = id + 10 returning id"
    )

    assert.equal(mutation.ok, true, JSON.stringify(mutation.diagnostics))

    const update = await importQuery(project.dir, mutation.code, "update.js")

    const changed = await Effect.runPromise(
      Stream.runCollect(update.stream({}, { chunkSize: 1 })).pipe(
        Effect.provideService(SqlClient.SqlClient, client(database))
      )
    )

    assert.deepEqual(changed, [{ id: 11n }])
  } finally {
    await database.close()
  }
})

it("preserves binary values when row and rows parameters insert through JSON", async () => {
  const project = tempProject({
    reylo: "schema: [schema.sql]\ndirect_url: postgres://localhost/app\n"
  })

  projects.push(project)
  const ddl = "create table binary_values (id int primary key, b bytea not null);"
  writeFileSync(join(project.dir, "schema.sql"), ddl)
  const database = await PGlite.create()

  const records = [
    { id: 1, b: new Uint8Array([65, 66]) },
    { id: 2, b: new Uint8Array() },
    { id: 3, b: new Uint8Array([0, 92, 128, 255]) },
    { id: 4, b: Buffer.from([10, 13, 34]) }
  ]

  try {
    await database.exec(ddl)

    for (const kind of ["row", "rows"]) {
      const sql = `insert into binary_values (id, b) select id, b from :items::${kind}(id int, b bytea)`
      const emitted = await emitModule(join(project.dir, `${kind}.sql`), sql)
      assert.equal(emitted.ok, true, JSON.stringify(emitted.diagnostics))
      const insert = await importQuery(project.dir, emitted.code, `${kind}.js`)

      for (const items of kind === "row" ? records : [records]) {
        await Effect.runPromise(
          insert({ items }).pipe(Effect.provideService(SqlClient.SqlClient, client(database)))
        )
      }

      const stored = await database.query<{ id: number; hex: string }>(
        "select id, encode(b, 'hex') as hex from binary_values order by id"
      )

      assert.deepEqual(
        stored.rows,
        records.map(({ id, b }) => ({ id, hex: Buffer.from(b).toString("hex") }))
      )
      await database.exec("truncate binary_values")
    }
  } finally {
    await database.close()
  }
})

it("decodes null elements in both nullable and NOT NULL PostgreSQL array columns", async () => {
  const project = tempProject({
    reylo: "schema: [schema.sql]\ndirect_url: postgres://localhost/app\n"
  })

  projects.push(project)
  const ddl = "create table arrays (required integer[] not null, optional integer[]);"
  writeFileSync(join(project.dir, "schema.sql"), ddl)
  const sql = "select required, optional from arrays"
  const emitted = await emitModule(join(project.dir, "arrays.sql"), sql)
  assert.equal(emitted.ok, true, JSON.stringify(emitted.diagnostics))
  const loaded = await loadModule(project.dir, emitted.code)
  const database = await PGlite.create()

  try {
    await database.exec(ddl)
    await database.exec(
      "insert into arrays values (array[1, null], array[null, 2]), (array[null]::integer[], null)"
    )
    const result = await database.query(sql)
    assert.deepEqual(result.rows, [
      { required: [1, null], optional: [null, 2] },
      { required: [null], optional: null }
    ])

    for (const row of result.rows) {
      assert.deepEqual(Schema.decodeUnknownSync(loaded.Row)(row), row)
    }
  } finally {
    await database.close()
  }
})

it("retains schema dump extensions and ownership after unvendoring", async () => {
  const project = tempProject({
    reylo: "schema: [schema.sql]\ndirect_url: postgres://localhost/app\n"
  })

  projects.push(project)
  writeFileSync(
    join(project.dir, "schema.sql"),
    `
    create extension if not exists citext;
    create table dump_table (id integer primary key, name citext);
    alter table dump_table owner to app;
    grant select on dump_table to reader;
  `
  )

  const emitted = await emitModule(
    join(project.dir, "dump.sql"),
    "select id, name::text as name from dump_table"
  )

  assert.equal(emitted.ok, true, JSON.stringify(emitted.diagnostics))
  assert.match(emitted.code, /name: Schema.NullOr\(Text\)/u)
})

it("pages tuple cursors through checked text parameters without accepting raw tid columns", async () => {
  const project = tempProject({
    reylo: "schema: [schema.sql]\ndirect_url: postgres://localhost/app\n"
  })

  projects.push(project)
  writeFileSync(join(project.dir, "schema.sql"), "create table items (id integer primary key);")

  const emitted = await emitModule(
    join(project.dir, "page.sql"),
    "select ctid::text as cursor, id from items where ctid > :cursor::tid order by ctid limit 1"
  )

  assert.equal(emitted.ok, true, JSON.stringify(emitted.diagnostics))
  const loaded = await loadModule(project.dir, emitted.code)
  assert.deepEqual(Schema.encodeSync(loaded.Input)({ cursor: "(0,0)" }), { cursor: "(0,0)" })
  assert.throws(() => Schema.encodeUnknownSync(loaded.Input)({ cursor: 1 }))
  const raw = await emitModule(join(project.dir, "raw.sql"), "select ctid from items")
  assert.equal(raw.ok, false)
  assert.match(JSON.stringify(raw.diagnostics), /tid.*no established storage/u)
  const database = await PGlite.create()

  try {
    await database.exec(
      "create table items (id integer primary key); insert into items values (1), (2)"
    )
    const Page = Schema.Struct({ cursor: Schema.String, id: Schema.Number })

    const run = async (cursor: string) => {
      const output = await Effect.runPromise(
        loaded
          .default({ cursor })
          .pipe(Effect.provideService(SqlClient.SqlClient, client(database)))
      )

      if (!Option.isOption(output)) {
        throw new Error("Expected an optional cursor page")
      }

      return output
    }

    const first = Schema.decodeUnknownSync(Page)(Option.getOrThrow(await run("(0,0)")))
    const second = Schema.decodeUnknownSync(Page)(Option.getOrThrow(await run(first.cursor)))
    assert.equal(first.id, 1)
    assert.equal(second.id, 2)
    assert.equal(Option.isNone(await run(second.cursor)), true)
  } finally {
    await database.close()
  }
})
