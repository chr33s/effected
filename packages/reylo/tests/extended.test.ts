import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { after, describe, it } from "node:test"
import { DatabaseSync } from "node:sqlite"
import { Effect, Exit, Option, Schema, Stream } from "effect"
import * as Migrator from "effect/sql/Migrator"
import type * as Connection from "effect/sql/SqlConnection"
import * as SqlClient from "effect/sql/SqlClient"
import { isSqlError, LockTimeoutError, SqlError, UnknownError } from "effect/sql/SqlError"
import { migrate } from "../src/migrate.ts"
import { splitSql } from "../src/split-sql.ts"
import { CheckSchemaDrift, QueryCache, QueryCacheStore, makeQuery } from "../src/query.ts"
import type { SqlQuery } from "../src/query.ts"
import { Integer, Text } from "../src/storage.ts"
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

after(async () => {
  await releaseAnalysis()

  for (const project of projects) {
    await project.cleanup()
  }
})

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

type FakeRow = { readonly [key: string]: SqlValue }

type LoadedQuery = SqlQuery<QueryInput, unknown, unknown>

async function importQuery(dir: string, code: string, file: string): Promise<LoadedQuery> {
  const loaded = await loadModule(dir, code, file)

  // SAFETY: emitModule output default-exports makeQuery(...).
  return loaded.default as LoadedQuery
}

async function loadQuery(project: Project, name: string, sql: string) {
  const path = join(project.dir, `${name}.sql`)
  writeFileSync(path, sql)
  const emitted = await emitModule(path, sql)
  assert.equal(
    emitted.ok,
    true,
    emitted.diagnostics.map((diagnostic) => diagnostic.message).join("\n")
  )
  const loaded = await importQuery(project.dir, emitted.code, `${name}.js`)
  await releaseAnalysis()

  return loaded
}

type FakeUnsafe = (
  sql: string,
  parameters: ReadonlyArray<SqlValue>
) => Effect.Effect<ReadonlyArray<FakeRow>, SqlError>

function fakeClient(
  unsafe: FakeUnsafe,
  transactionService?: SqlClient.SqlClient["transactionService"]
): SqlClient.SqlClient {
  const client = {
    transactionService,
    withoutTransforms() {
      return this
    },
    unsafe
  }

  // SAFETY: makeQuery only uses `transactionService` and `withoutTransforms().unsafe`.
  return client as SqlClient.SqlClient
}

const busyError = () =>
  Effect.fail(new SqlError({ reason: new LockTimeoutError({ cause: new Error("busy") }) }))

describe("extended contract", () => {
  it("decodes JSON values and encodes structured parameters", async () => {
    const project = tempProject({
      schemaSql: "create table accounts (id integer primary key, name text not null);\n"
    })

    projects.push(project)
    const database = new DatabaseSync(project.db)
    database.prepare("insert into accounts (id, name) values (?, ?)").run(1n, "Ada")
    database.close()

    const listed = await loadQuery(project, "json_array", "select json_array(1, 2) as xs\n")

    const array = await Effect.runPromise(provideDb(project.db, listed({})))
    assert.deepEqual(array, { xs: [1n, 2n] })

    const objectQuery = await loadQuery(
      project,
      "json_object",
      "select json_object('a', id) as j from accounts where id = :id\n"
    )

    const object = await Effect.runPromise(provideDb(project.db, objectQuery({ id: 1n })))
    assert.deepEqual(object, Option.some({ j: { a: 1n } }))

    const payload = await loadQuery(project, "payload", "select :payload::json as payload\n")

    const encoded = Schema.decodeUnknownSync(Schema.Struct({ payload: Schema.String }))(
      await Effect.runPromise(provideDb(project.db, payload({ payload: { hello: "world" } })))
    )

    assert.deepEqual(JSON.parse(encoded.payload), { hello: "world" })

    const rows = await loadQuery(
      project,
      "events",
      "select id, name from :events::rows(id integer, name text) order by id\n"
    )

    const people = await Effect.runPromise(
      provideDb(
        project.db,
        rows({
          events: [
            { id: 1n, name: "Ada" },
            { id: 2n, name: "Grace" }
          ]
        })
      )
    )

    assert.deepEqual(people, [
      { id: 1n, name: "Ada" },
      { id: 2n, name: "Grace" }
    ])

    const dated = await loadQuery(project, "dated", "select :d::date as d\n")

    const when = Schema.decodeUnknownSync(Schema.Struct({ d: Schema.String }))(
      await Effect.runPromise(
        provideDb(project.db, dated({ d: new Date("2020-01-02T00:00:00.000Z") }))
      )
    )

    assert.match(when.d, /^2020-01-02/)
  })

  it("streams a many query in pages", async () => {
    const project = tempProject({
      schemaSql: "create table accounts (id integer primary key, name text not null);\n"
    })

    projects.push(project)
    const database = new DatabaseSync(project.db)

    for (const [id, name] of [
      [1, "a"],
      [2, "b"],
      [3, "c"],
      [4, "d"],
      [5, "e"]
    ] as const) {
      database.prepare("insert into accounts (id, name) values (?, ?)").run(BigInt(id), name)
    }

    database.close()
    const list = await loadQuery(project, "list_names", "select name from accounts order by id\n")

    const names = await Effect.runPromise(
      provideDb(project.db, Stream.runCollect(list.stream({}, { chunkSize: 2 })))
    )

    assert.deepEqual(names, [
      { name: "a" },
      { name: "b" },
      { name: "c" },
      { name: "d" },
      { name: "e" }
    ])

    const died = await Effect.runPromiseExit(
      provideDb(project.db, Stream.runCollect(list.stream({}, { chunkSize: Number.NaN })))
    )

    assert.equal(Exit.isFailure(died), true)

    if (Exit.isFailure(died)) {
      assert.match(String(died.cause), /chunkSize/)
    }
  })

  it("replaces codecs without changing the statement", async () => {
    const query = makeQuery({
      name: "one",
      identity: "one",
      sql: "select 1 as n",
      sqlHash: "one",
      contractHash: "one",
      cardinality: "one",
      order: [],
      input: Schema.Struct({}),
      row: Schema.Struct({ n: Integer })
    })

    const value = await Effect.runPromise(provideDb(":memory:", query({})))
    assert.deepEqual(value, { n: 1n })
    const text = query.withCodecs({ row: Schema.Struct({ n: Text }) })
    const rejected = await failure(provideDb(":memory:", text({})))
    assert.equal(Schema.isSchemaError(rejected), true)
    const same = query.withCodecs({ row: Schema.Struct({ n: Integer }) })
    assert.deepEqual(await Effect.runPromise(provideDb(":memory:", same({}))), { n: 1n })

    // A replacement input codec must still encode to an object of driver values; anything
    // else is a programming error and dies before the statement runs.
    const scalar = query.withCodecs({ input: Schema.String })
    const notObject = await Effect.runPromiseExit(provideDb(":memory:", scalar("x")))
    assert.match(
      Exit.isFailure(notObject) ? String(notObject.cause) : "",
      /object of bound parameters/u
    )

    const unbindable = makeQuery({
      ...query,
      name: "unbindable",
      identity: "unbindable",
      sql: "select ? as n",
      sqlHash: "unbindable",
      contractHash: "unbindable",
      cardinality: "one",
      order: ["f"],
      input: Schema.Struct({ f: Schema.Any }),
      row: Schema.Struct({ n: Integer })
    })

    const symbolic = await Effect.runPromiseExit(
      provideDb(":memory:", unbindable({ f: Symbol("nope") }))
    )

    assert.match(Exit.isFailure(symbolic) ? String(symbolic.cause) : "", /only driver values/u)
  })

  it("checks catalog drift only when the caller asks", async () => {
    const analyzed = tempProject({
      schemaSql: "create table people (id integer primary key, name text not null);\n"
    })

    projects.push(analyzed)
    const path = join(analyzed.dir, "lookup.sql")
    const sql = "select id, name from people where id = :id\n"
    writeFileSync(path, sql)
    const emitted = await emitModule(path, sql)
    assert.equal(emitted.ok, true)
    assert.match(emitted.code, /fresh:/)

    const lookup = await importQuery(analyzed.dir, emitted.code, "lookup.js")

    await releaseAnalysis()

    const drifted = tempProject({
      schemaSql:
        "create table people (id integer, name text not null); insert into people (id, name) values (1, 'a'), (1, 'b');"
    })

    projects.push(drifted)

    const cardinality = await failure(provideDb(drifted.db, lookup({ id: 1n })))

    assert.equal(cardinality._tag, "CardinalityError")

    const drift = await failure(
      provideDb(drifted.db, lookup({ id: 1n }).pipe(Effect.provideService(CheckSchemaDrift, true)))
    )

    assert.equal(drift._tag, "SchemaDriftError")
  })

  it("retries a retryable SqlError and leaves other failures alone", async () => {
    const query = makeQuery({
      name: "retry",
      identity: "retry",
      sql: "select 1 as n",
      sqlHash: "retry",
      contractHash: "retry",
      cardinality: "one",
      order: [],
      input: Schema.Struct({}),
      row: Schema.Struct({ n: Integer })
    })

    let busy = 0

    const recovering = fakeClient(() => {
      busy++

      if (busy === 1) {
        return Effect.fail(
          new SqlError({ reason: new LockTimeoutError({ cause: new Error("busy") }) })
        )
      }

      return Effect.succeed([{ n: 1n }])
    })

    const recovered = await Effect.runPromise(
      query({}).pipe(Effect.provideService(SqlClient.SqlClient, recovering))
    )

    assert.deepEqual(recovered, { n: 1n })
    assert.equal(busy, 2)

    let permanent = 0

    const failing = fakeClient(() => {
      permanent++

      return Effect.fail(new SqlError({ reason: new UnknownError({ cause: new Error("nope") }) }))
    })

    const rejected = await failure(
      query({}).pipe(Effect.provideService(SqlClient.SqlClient, failing))
    )

    assert.equal(isSqlError(rejected), true)
    assert.equal(permanent, 1)
  })

  it("does not retry a write or a read inside a transaction", async () => {
    const busy = busyError

    const write = makeQuery({
      name: "write",
      identity: "write",
      sql: "insert into t (n) values (1)",
      sqlHash: "write",
      contractHash: "write",
      cardinality: "none",
      order: [],
      input: Schema.Struct({}),
      row: Schema.Struct({})
    })

    let writes = 0

    const writing = fakeClient(() => {
      writes++

      return busy()
    })

    await failure(write({}).pipe(Effect.provideService(SqlClient.SqlClient, writing)))
    assert.equal(writes, 1)

    const read = makeQuery({
      name: "read",
      identity: "read",
      sql: "select 1 as n",
      sqlHash: "read",
      contractHash: "read",
      cardinality: "one",
      order: [],
      input: Schema.Struct({}),
      row: Schema.Struct({ n: Integer })
    })

    const transactionService = SqlClient.TransactionConnection(-1)
    let reads = 0

    const client = fakeClient(() => {
      reads++

      return busy()
    }, transactionService)

    // SAFETY: the query only checks the connection exists; it never calls it.
    const connection = {} as Connection.Connection
    await failure(
      read({}).pipe(
        Effect.provideService(transactionService, [connection, 0]),
        Effect.provideService(SqlClient.SqlClient, client)
      )
    )
    assert.equal(reads, 1)
    await failure(read({}).pipe(Effect.provideService(SqlClient.SqlClient, client)))
    assert.equal(reads, 5)
  })

  it("bounds the cache, shares concurrent lookups, and skips failures", async () => {
    const query = makeQuery({
      name: "bounded",
      identity: "bounded",
      sql: "select ? as n",
      sqlHash: "bounded",
      contractHash: "bounded",
      cardinality: "one",
      order: ["n"],
      input: Schema.Struct({ n: Integer }),
      row: Schema.Struct({ n: Integer })
    })

    let calls = 0
    let fail = false

    const client = fakeClient((_sql, parameters) => {
      calls++

      if (fail) {
        return Effect.fail(new SqlError({ reason: new UnknownError({ cause: new Error("no") }) }))
      }

      return Effect.succeed([{ n: parameters[0] ?? null }])
    })

    const store = Effect.runSync(QueryCacheStore.make({ capacity: 1 }))

    const run = (n: bigint) =>
      query({ n }).pipe(
        Effect.provideService(SqlClient.SqlClient, client),
        Effect.provideService(QueryCache, store)
      )

    const both = await Effect.runPromise(Effect.all([run(1n), run(1n)], { concurrency: 2 }))
    assert.deepEqual(both, [{ n: 1n }, { n: 1n }])
    assert.equal(calls, 1)

    await Effect.runPromise(run(2n))
    await Effect.runPromise(run(1n))
    assert.equal(calls, 3, "capacity 1 evicts the older entry")

    await Effect.runPromise(store.invalidateAll)
    await Effect.runPromise(run(1n))
    assert.equal(calls, 4)

    fail = true
    await failure(run(3n))
    fail = false
    await Effect.runPromise(run(3n))
    assert.equal(calls, 6, "a failed lookup is not cached")
  })

  it("memoizes a successful result only when a cache is provided", async () => {
    const query = makeQuery({
      name: "cached",
      identity: "cached",
      sql: "select 1 as n",
      sqlHash: "cached",
      contractHash: "cached",
      cardinality: "one",
      order: [],
      input: Schema.Struct({}),
      row: Schema.Struct({ n: Integer })
    })

    const calls = { n: 0 }

    const client = fakeClient(() => {
      calls.n++

      return Effect.succeed([{ n: 1n }])
    })

    const run = query({}).pipe(Effect.provideService(SqlClient.SqlClient, client))

    await Effect.runPromise(run)
    await Effect.runPromise(run)
    assert.equal(calls.n, 2)
    const store = Effect.runSync(QueryCacheStore.make())

    const cached = query({}).pipe(
      Effect.provideService(SqlClient.SqlClient, client),
      Effect.provideService(QueryCache, store)
    )

    await Effect.runPromise(cached)
    await Effect.runPromise(cached)
    assert.equal(calls.n, 3)

    const many = makeQuery({
      name: "cached-rows",
      identity: "cached-rows",
      sql: "select name from accounts",
      sqlHash: "cached-rows",
      contractHash: "cached-rows",
      cardinality: "many",
      order: [],
      input: Schema.Struct({}),
      row: Schema.Struct({ name: Text })
    })

    const rows = fakeClient(() => Effect.succeed([{ name: "Ada" }]))

    const read = many({}).pipe(
      Effect.provideService(SqlClient.SqlClient, rows),
      Effect.provideService(QueryCache, store)
    )

    // SAFETY: rows are fresh per read; mutated to prove the cache does not share them.
    const first = (await Effect.runPromise(read)) as Array<{ name: string }>
    const row = first[0]
    assert.ok(row !== undefined)
    row.name = "changed"
    first.push({ name: "extra" })
    const second = await Effect.runPromise(read)
    assert.deepEqual(second, [{ name: "Ada" }])
    assert.notEqual(first, second)

    const maybe = makeQuery({
      name: "cached-one",
      identity: "cached-one",
      sql: "select name from accounts",
      sqlHash: "cached-one",
      contractHash: "cached-one",
      cardinality: "maybeOne",
      order: [],
      input: Schema.Struct({}),
      row: Schema.Struct({ name: Text })
    })

    const readOne = maybe({}).pipe(
      Effect.provideService(SqlClient.SqlClient, rows),
      Effect.provideService(QueryCache, store)
    )

    const some = await Effect.runPromise(readOne)

    if (Option.isSome(some)) {
      Object.assign(some.value, { name: "changed" })
    }
    const again = await Effect.runPromise(readOne)
    assert.equal(Option.isSome(again) && again.value.name, "Ada")
  })

  it("runs on a SqlClient that is not the SqliteClient tag", async () => {
    const query = makeQuery({
      name: "driver",
      identity: "driver",
      sql: "select 1 as n",
      sqlHash: "driver",
      contractHash: "driver",
      cardinality: "one",
      order: [],
      input: Schema.Struct({}),
      row: Schema.Struct({ n: Integer })
    })

    const client = fakeClient(() => Effect.succeed([{ n: 7n }]))

    const value = await Effect.runPromise(
      query({}).pipe(Effect.provideService(SqlClient.SqlClient, client))
    )

    assert.deepEqual(value, { n: 7n })
  })

  it("applies numbered SQL migrations on the caller client", async () => {
    const project = tempProject()
    projects.push(project)
    const directory = join(project.dir, "migrations")
    mkdirSync(directory)
    writeFileSync(
      join(directory, "001_accounts.sql"),
      `
      create table accounts (id integer primary key, name text not null);
      create table notes (id integer primary key, note text not null);
    `
    )
    writeFileSync(
      join(directory, "002_seed.sql"),
      "insert into accounts (id, name) values (1, 'Ada');\n"
    )
    const first = await Effect.runPromise(provideDb(project.db, migrate(directory)))
    assert.deepEqual(first, [
      [1, "accounts"],
      [2, "seed"]
    ])
    const second = await Effect.runPromise(provideDb(project.db, migrate(directory)))
    assert.deepEqual(second, [])
    const database = new DatabaseSync(project.db, { readOnly: true })
    assert.equal(database.prepare("select name from accounts where id = 1").get()?.name, "Ada")
    assert.equal(database.prepare("select count(*) as n from notes").get()?.n, 0)
    database.close()

    const parts = splitSql(
      "create trigger t before insert on accounts begin\n  select raise(ignore);\nend;\ninsert into accounts (id, name) values (2, 'Grace');"
    )

    assert.equal(parts.length, 2)
    assert.match(parts[0] ?? "", /begin/i)
    assert.match(parts[1] ?? "", /^insert/i)
    assert.deepEqual(
      splitSql("begin;\ninsert into accounts (id, name) values (1, 'Ada');\ncommit;"),
      ["begin", "insert into accounts (id, name) values (1, 'Ada')", "commit"]
    )
    assert.equal(
      splitSql("begin transaction;\ninsert into accounts (id, name) values (1, 'Ada');\ncommit;")
        .length,
      3
    )
    assert.equal(splitSql("begin deferred transaction;\nselect 1;\ncommit;").length, 3)
    assert.deepEqual(splitSql("select 1 /* ; */ as n; select 2;"), [
      "select 1 /* ; */ as n",
      "select 2"
    ])
    assert.equal(
      splitSql("begin -- tx\n;\ninsert into accounts (id, name) values (1, 'Ada');\ncommit;")
        .length,
      3
    )
    assert.equal(splitSql("begin /* tx */;\nselect 1;\ncommit;").length, 3)
    assert.deepEqual(
      splitSql("select begin from t;\ninsert into t (begin, id) values (1, 1);").map((part) =>
        part.replaceAll(/\s+/gu, " ")
      ),
      ["select begin from t", "insert into t (begin, id) values (1, 1)"]
    )

    const trigger = splitSql(
      "create trigger tr before insert on accounts begin\n  select end from log;\nend;\ninsert into accounts (id, name) values (1, 'Ada');"
    )

    assert.equal(trigger.length, 2)
    assert.match(trigger[0] ?? "", /select end from log/i)
    assert.match(trigger[1] ?? "", /^insert/i)
    assert.equal(
      splitSql(
        "create temp trigger tr before insert on accounts begin\n  select 1;\nend;\ninsert into accounts (id, name) values (1, 'A');"
      ).length,
      2
    )
    assert.equal(
      splitSql(
        "create /* c */ trigger tr before insert on accounts begin\n  select 1;\nend;\nselect 2;"
      ).length,
      2
    )
    assert.equal(
      splitSql(
        "create temporary trigger tr before insert on accounts when begin = 1 begin\n  select 1;\nend;\nselect 2;"
      ).length,
      2
    )
    assert.equal(splitSql("select end2 from t; select 2;").length, 2)
    assert.equal(splitSql("select case x when 1 then 2 end from t; select 2;").length, 2)
    assert.equal(
      splitSql(
        "create function f() returns int language plpgsql as $$\nbegin\n  select 1;\nend;\n$$;\ninsert into accounts (id, name) values (1, 'Ada');"
      ).length,
      2
    )
    assert.equal(splitSql("select $tag$ a; b $tag$ as v; select 2;").length, 2)
    assert.equal(
      splitSql(
        "create procedure p() begin\n  insert into accounts (id, name) values (1, 'Ada');\nend;\nselect 1;"
      ).length,
      2
    )

    const routine = `
      create procedure p()
      begin
        declare x int;
        if x = 1 then
          set x = 2;
        end if;
        begin
          insert into accounts (id, name) values (1, 'Ada');
        end;
      end;
      select 1;
    `

    const routineParts = splitSql(routine)
    assert.equal(routineParts.length, 2)
    assert.match(routineParts[0] ?? "", /declare x int/i)
    assert.match(routineParts[0] ?? "", /end if/i)
    assert.match(routineParts[0] ?? "", /insert into accounts/i)
    assert.match(routineParts[1] ?? "", /^select 1/i)

    const replaced = splitSql(
      "create or replace function f() returns int\nbegin\n  declare x int;\n  return 1;\nend;\nselect 2;"
    )

    assert.equal(replaced.length, 2)
    assert.match(replaced[0] ?? "", /declare x int/i)
    assert.match(replaced[1] ?? "", /^select 2/i)
  })

  it("applies statements that use begin and end as column names", async () => {
    const project = tempProject()
    projects.push(project)
    const directory = join(project.dir, "migrations")
    mkdirSync(directory)
    writeFileSync(
      join(directory, "001_names.sql"),
      `
      create table accounts (id integer primary key, name text not null);
      create table log (end integer);
      create table ranges (begin integer, id integer primary key);
      insert into ranges (begin, id) values (1, 1);
      create trigger tr before insert on accounts begin
        select end from log;
      end;
      insert into accounts (id, name) values (1, 'Ada');
    `
    )
    const applied = await Effect.runPromise(provideDb(project.db, migrate(directory)))
    assert.deepEqual(applied, [[1, "names"]])
    const database = new DatabaseSync(project.db, { readOnly: true })
    assert.equal(database.prepare("select id from ranges").get()?.id, 1)
    assert.equal(database.prepare("select name from accounts").get()?.name, "Ada")
    database.close()
  })

  it("reports a missing directory and an unreadable migration as MigrationError", async () => {
    const missing = await failure(
      provideDb(":memory:", migrate(join("/tmp", `reylo-missing-${Date.now()}`)))
    )

    assert.ok(missing instanceof Migrator.MigrationError)
    assert.equal(missing.kind, "Failed")
    assert.match(missing.message, /migrations directory/u)

    const project = tempProject()
    projects.push(project)
    const directory = join(project.dir, "migrations")
    // A directory entry that matches the naming rule but cannot be read as a file.
    mkdirSync(join(directory, "1_folder.sql"), { recursive: true })
    const unreadable = await failure(provideDb(project.db, migrate(directory)))

    assert.ok(unreadable instanceof Migrator.MigrationError)
    assert.equal(unreadable.kind, "Failed")
    assert.match(unreadable.message, /Failed to read migration "1_folder"/u)
  })

  it("loads a .sql import without a bundler", async () => {
    const project = tempProject({
      schemaSql: "create table people (id integer primary key, name text not null);\n"
    })

    projects.push(project)
    const database = new DatabaseSync(project.db)
    database.prepare("insert into people (id, name) values (?, ?)").run(1n, "Ada")
    database.close()
    writeFileSync(join(project.dir, "find.sql"), "select id, name from people where id = :id\n")
    writeFileSync(
      join(project.dir, "run.mjs"),
      `
import find from "./find.sql"
import { Effect } from "effect"
import { SqliteClient } from "@effect/sql-sqlite-node"
const row = await Effect.runPromise(find({ id: 1n }).pipe(Effect.provide(SqliteClient.layer({ filename: process.env.APP_DB, disableWAL: true }))))
console.log(JSON.stringify(row, (_, value) => typeof value === "bigint" ? String(value) : value))
`
    )

    const child = await new Promise<{ code: number; output: string }>((resolve, reject) => {
      const subprocess = spawn(
        process.execPath,
        ["--import", "@chr33s/effected-reylo/register", "run.mjs"],
        {
          cwd: project.dir,
          env: { ...process.env, APP_DB: project.db }
        }
      )

      let output = ""
      subprocess.stdout.on("data", (chunk) => {
        output += chunk
      })
      subprocess.stderr.on("data", (chunk) => {
        output += chunk
      })
      subprocess.on("error", reject)
      subprocess.on("close", (code) => resolve({ code: code ?? 1, output }))
    })

    assert.equal(child.code, 0, child.output)
    assert.match(child.output, /"name":"Ada"/)
    assert.match(child.output, /"id":"1"/)
  })
})
