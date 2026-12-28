import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { after, describe, it } from "node:test"
import { DatabaseSync } from "node:sqlite"
import type { SQLOutputValue } from "node:sqlite"
import {
  Cause,
  Config,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Option,
  Predicate,
  Schema,
  Stream
} from "effect"
import { SqliteClient } from "@effect/sql-sqlite-node"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as SqlClient from "effect/sql/SqlClient"
import type * as Connection from "effect/sql/SqlConnection"
import * as Statement from "effect/sql/Statement"
import { isSqlError } from "effect/sql/SqlError"
import { CardinalityError } from "../src/cardinality.ts"
import { makeQuery } from "../src/query.ts"
import type { QueryError } from "../src/query.ts"
import { INT64_MAX, INT64_MIN, Integer } from "../src/storage.ts"
import {
  emitModule,
  failure,
  loadModule,
  provideDb,
  releaseAnalysis,
  tempProject
} from "./helpers.ts"
import type { Project } from "./helpers.ts"

const schema = `
  create table accounts (
    id integer primary key,
    user_id integer not null,
    name text not null,
    bio text,
    score real,
    payload blob,
    qty numeric,
    flag boolean,
    anything,
    n integer
  );
  create table bounds (
    id integer primary key,
    v integer not null
  );
  create table people (
    id integer primary key,
    name text not null
  );
`

const projects: Array<Project> = []

function cell(row: Readonly<Record<string, SQLOutputValue>> | undefined, key: string) {
  assert.ok(row)

  return row[key]
}

after(async () => {
  await releaseAnalysis()

  for (const project of projects) {
    await project.cleanup()
  }
})

/** A value a generated SQLite query binds or decodes. */
type Cell = bigint | number | string | boolean | Uint8Array | null

type QueryInput = Readonly<Record<string, bigint | number | string>>

type QueryRow = Readonly<Record<string, Cell>>

type QueryResult = Option.Option<QueryRow> | ReadonlyArray<QueryRow> | QueryRow | void

type Query = (input: QueryInput) => Effect.Effect<QueryResult, QueryError, SqlClient.SqlClient>

async function loadQuery(dir: string, code: string, file: string) {
  const loaded = await loadModule(dir, code, file)

  // SAFETY: emitModule output default-exports makeQuery(...).
  return loaded.default as Query
}

async function queries(project: Project) {
  async function one(name: string, sql: string): Promise<Query> {
    const path = join(project.dir, `${name}.sql`)
    writeFileSync(path, sql)
    const emitted = await emitModule(path, sql)
    assert.equal(
      emitted.ok,
      true,
      emitted.diagnostics.map((diagnostic) => diagnostic.message).join("\n")
    )

    return loadQuery(project.dir, emitted.code, `${name}.js`)
  }

  return {
    find: await one(
      "find_user",
      "select id, user_id, name, bio, score, payload from accounts where id = :id\n"
    ),
    list: await one("list_accounts", "select name from accounts order by id\n"),
    count: await one("count_accounts", "select count(*) as n from accounts\n"),
    insert: await one(
      "insert_account",
      "insert into accounts (id, user_id, name) values (:id, :user_id, :name)\n"
    ),
    update: await one("update_name", "update accounts set name = :name where id = :id\n"),
    remove: await one("delete_account", "delete from accounts where id = :id\n"),
    qty: await one("read_qty", "select qty from accounts where id = :id\n"),
    flag: await one("read_flag", "select flag from accounts where id = :id\n"),
    anything: await one("read_anything", "select anything from accounts where id = :id\n"),
    bounds: await one("read_bounds", "select v from bounds where id = :id\n"),
    insertBounds: await one("insert_bounds", "insert into bounds (id, v) values (:id, :v)\n"),
    mixed: await one("mixed", "select id + score as mixed from accounts where id = :id\n"),
    loose: await one("read_loose", "select n from accounts where id = :id\n"),
    returning: await one(
      "insert_person",
      "insert into people (id, name) values (:id, :name) returning id, name\n"
    ),
    conflict: await one(
      "insert_person_soft",
      "insert into people (id, name) values (:id, :name) on conflict (id) do nothing returning id\n"
    ),
    code: async (name: string) => {
      const path = join(project.dir, `${name}.sql`)

      return (await emitModule(path, "")).code
    }
  }
}

describe("runtime", () => {
  it("runs file and memory databases, cardinalities, and the value contract", async () => {
    const project = tempProject({ schemaSql: schema })
    projects.push(project)
    const q = await queries(project)
    await releaseAnalysis()

    const database = new DatabaseSync(project.db)
    const blob = new Uint8Array([104, 105])
    database
      .prepare(
        "insert into accounts (id, user_id, name, bio, score, payload, qty, flag, anything, n) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(1n, 7n, "Ada", null, 1.5, blob, 7n, 1n, 3n, 4n)
    database
      .prepare("insert into accounts (id, user_id, name, qty, anything) values (?, ?, ?, ?, ?)")
      .run(2n, 8n, "Grace", 1.25, "dyn")
    database
      .prepare(
        "insert into accounts (id, user_id, name, qty, anything, n) values (?, ?, ?, ?, ?, ?)"
      )
      .run(3n, 9n, "Grace", "keep", blob, 1.5)
    database
      .prepare("insert into accounts (id, user_id, name, anything) values (?, ?, ?, null)")
      .run(4n, 1n, "Empty")
    database.close()

    const run = (query: Effect.Effect<QueryResult, QueryError, SqlClient.SqlClient>) =>
      Effect.runPromise(provideDb(project.db, query))

    assert.deepEqual(
      await run(q.find({ id: 1n })),
      Option.some({ id: 1n, user_id: 7n, name: "Ada", bio: null, score: 1.5, payload: blob })
    )

    assert.deepEqual(await run(q.find({ id: 99n })), Option.none())
    assert.deepEqual(await run(q.list({})), [
      { name: "Ada" },
      { name: "Grace" },
      { name: "Grace" },
      { name: "Empty" }
    ])

    assert.deepEqual(await run(q.count({})), { n: 4n })

    const inserted = await run(q.insert({ id: 5n, user_id: 5n, name: "Lin" }))
    assert.equal(inserted, undefined)
    const removedMissing = await run(q.remove({ id: 50n }))
    assert.equal(removedMissing, undefined)
    const removed = await run(q.remove({ id: 5n }))
    assert.equal(removed, undefined)
    assert.deepEqual(await run(q.find({ id: 5n })), Option.none())

    await run(q.update({ id: 1n, name: "Augusta" }))

    assert.deepEqual(
      await run(q.find({ id: 1n })),
      Option.some({ id: 1n, user_id: 7n, name: "Augusta", bio: null, score: 1.5, payload: blob })
    )

    assert.deepEqual(await run(q.qty({ id: 1n })), Option.some({ qty: 7n }))
    assert.deepEqual(await run(q.qty({ id: 2n })), Option.some({ qty: 1.25 }))
    assert.deepEqual(await run(q.qty({ id: 3n })), Option.some({ qty: "keep" }))
    assert.deepEqual(await run(q.flag({ id: 1n })), Option.some({ flag: true }))
    assert.deepEqual(await run(q.anything({ id: 1n })), Option.some({ anything: 3n }))
    assert.deepEqual(await run(q.anything({ id: 2n })), Option.some({ anything: "dyn" }))
    assert.deepEqual(await run(q.anything({ id: 3n })), Option.some({ anything: blob }))
    assert.deepEqual(await run(q.anything({ id: 4n })), Option.some({ anything: null }))

    // Strict deep equality also pins the JavaScript type: 2.5 is a number, not a bigint.
    assert.deepEqual(await run(q.mixed({ id: 1n })), Option.some({ mixed: 2.5 }))

    await run(q.insertBounds({ id: 1n, v: INT64_MIN }))
    await run(q.insertBounds({ id: 2n, v: INT64_MAX }))

    assert.deepEqual(await run(q.bounds({ id: 1n })), Option.some({ v: INT64_MIN }))
    assert.deepEqual(await run(q.bounds({ id: 2n })), Option.some({ v: INT64_MAX }))
    assert.deepEqual(await run(q.returning({ id: 1n, name: "Ada" })), { id: 1n, name: "Ada" })
    assert.deepEqual(await run(q.conflict({ id: 1n, name: "Other" })), Option.none())

    const memory = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqliteClient.SqliteClient
        yield* sql`create table accounts (id integer primary key, user_id integer not null, name text not null, bio text, score real, payload blob)`
        yield* sql`insert into accounts (id, user_id, name) values (1, 2, 'memory')`

        return yield* q.find({ id: 1n })
      }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })))
    )

    assert.deepEqual(
      memory,
      Option.some({ id: 1n, user_id: 2n, name: "memory", bio: null, score: null, payload: null })
    )
  })

  it("fails invalid input before SQL and checks every cardinality", async () => {
    const project = tempProject({ schemaSql: schema })
    projects.push(project)
    const q = await queries(project)
    await releaseAnalysis()

    const rejected = await failure(provideDb(project.db, q.insertBounds({ id: 1n, v: 1 })))
    assert.equal(Schema.isSchemaError(rejected), true)
    const wide = await failure(provideDb(project.db, q.insertBounds({ id: 2n, v: INT64_MAX + 1n })))
    assert.equal(Schema.isSchemaError(wide), true)
    const database = new DatabaseSync(project.db, { readOnly: true })
    assert.equal(cell(database.prepare("select count(*) as n from bounds").get(), "n"), 0)
    database.close()

    const zero = await failure(
      provideDb(
        project.db,
        makeQuery({
          name: "forced-one",
          identity: "forced-one",
          sql: "select id from people",
          sqlHash: "forced-one",
          contractHash: "forced-one",
          cardinality: "one",
          order: [],
          input: Schema.Struct({}),
          row: Schema.Struct({ id: Integer })
        })({})
      )
    )

    assert.ok(zero instanceof CardinalityError)
    assert.equal(zero.expected, "one")
    assert.equal(zero.received, 0)

    await Effect.runPromise(provideDb(project.db, q.returning({ id: 1n, name: "A" })))
    await Effect.runPromise(provideDb(project.db, q.returning({ id: 2n, name: "B" })))

    const two = await failure(
      provideDb(
        project.db,
        makeQuery({
          name: "forced-one-many",
          identity: "forced-one-many",
          sql: "select id from people",
          sqlHash: "forced-one-many",
          contractHash: "forced-one-many",
          cardinality: "one",
          order: [],
          input: Schema.Struct({}),
          row: Schema.Struct({ id: Integer })
        })({})
      )
    )

    assert.ok(two instanceof CardinalityError)
    assert.equal(two.received, 2)

    const drift = tempProject({
      schemaSql:
        "create table people (id integer, name text not null); insert into people (id, name) values (1, 'a'), (1, 'b');"
    })

    projects.push(drift)
    const lookupPath = join(project.dir, "lookup_person.sql")
    const lookupSql = "select id, name from people where id = :id\n"
    writeFileSync(lookupPath, lookupSql)
    const lookupEmitted = await emitModule(lookupPath, lookupSql)
    assert.match(lookupEmitted.code, /cardinality: "maybeOne"/)

    const lookup = await loadQuery(project.dir, lookupEmitted.code, "lookup_person.js")
    const many = await failure(provideDb(drift.db, lookup({ id: 1n })))
    assert.ok(Predicate.isTagged(many, "CardinalityError"), JSON.stringify(many))
    assert.equal(many.expected, "maybeOne")
    assert.equal(many.received, 2)

    const missingTable = await failure(
      provideDb(
        project.db,
        makeQuery({
          name: "missing",
          identity: "missing",
          sql: "select * from no_such_table",
          sqlHash: "missing",
          contractHash: "missing",
          cardinality: "many",
          order: [],
          input: Schema.Struct({}),
          row: Schema.Struct({})
        })({})
      )
    )

    assert.equal(isSqlError(missingTable), true)
  })

  it("joins the caller transaction and rolls back a decode failure only inside one", async () => {
    const project = tempProject({ schemaSql: schema })
    projects.push(project)
    const q = await queries(project)
    await releaseAnalysis()

    await Effect.runPromise(
      provideDb(
        project.db,
        Effect.gen(function* () {
          const sql = yield* SqliteClient.SqliteClient
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* q.insert({ id: 1n, user_id: 1n, name: "kept" })
              const row = yield* q.find({ id: 1n })

              assert.deepEqual(
                row,
                Option.some({
                  id: 1n,
                  user_id: 1n,
                  name: "kept",
                  bio: null,
                  score: null,
                  payload: null
                })
              )
            })
          )
        })
      )
    )
    const kept = new DatabaseSync(project.db, { readOnly: true })
    assert.equal(cell(kept.prepare("select name from accounts where id = 1").get(), "name"), "kept")
    kept.close()

    const rolled = await failure(
      provideDb(
        project.db,
        Effect.gen(function* () {
          const sql = yield* SqliteClient.SqliteClient
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`insert into accounts (id, user_id, name, n) values (2, 2, 'bad', 1.5)`
              yield* q.loose({ id: 2n })
            })
          )
        })
      )
    )

    assert.equal(Schema.isSchemaError(rolled), true)
    const afterRollback = new DatabaseSync(project.db, { readOnly: true })
    assert.equal(
      cell(afterRollback.prepare("select count(*) as n from accounts where id = 2").get(), "n"),
      0
    )
    afterRollback.close()

    await Effect.runPromise(
      provideDb(
        project.db,
        Effect.gen(function* () {
          const sql = yield* SqliteClient.SqliteClient
          yield* sql`insert into accounts (id, user_id, name, n) values (3, 3, 'stays', 1.5)`
          const failed = yield* Effect.exit(q.loose({ id: 3n }))
          assert.equal(Exit.isFailure(failed), true)
        })
      )
    )
    const stays = new DatabaseSync(project.db, { readOnly: true })
    assert.equal(
      cell(stays.prepare("select name from accounts where id = 3").get(), "name"),
      "stays"
    )
    stays.close()
  })

  it("overrides SafeIntegers locally and keeps native name transforms", async () => {
    const project = tempProject({ schemaSql: schema })
    projects.push(project)
    const q = await queries(project)
    await releaseAnalysis()
    const database = new DatabaseSync(project.db)
    database.prepare("insert into accounts (id, user_id, name) values (?, ?, ?)").run(1n, 7n, "Ada")
    database.close()

    const layer = SqliteClient.layer({
      filename: project.db,
      transformResultNames: (name) => (name === "user_id" ? "userId" : name)
    })

    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqliteClient.SqliteClient
        const before = yield* sql`select user_id as user_id from accounts where id = 1`

        const generated = yield* q.find({ id: 1n })

        const after = yield* sql`select user_id as user_id from accounts where id = 1`

        return { before, generated, after }
      }).pipe(Effect.provideService(SqlClient.SafeIntegers, false), Effect.provide(layer))
    )

    assert.deepEqual(seen.before, [{ userId: 7 }])
    assert.deepEqual(seen.after, [{ userId: 7 }])
    // Strict deep equality also proves the native `userId` transform did not leak in.
    assert.deepEqual(
      seen.generated,
      Option.some({ id: 1n, user_id: 7n, name: "Ada", bio: null, score: null, payload: null })
    )
  })

  it("agrees with the exported row schema and preserves defects", async () => {
    const project = tempProject({ schemaSql: schema })
    projects.push(project)
    const path = join(project.dir, "find_user.sql")
    const sqlText = "select id, name, bio from accounts where id = :id\n"
    writeFileSync(path, sqlText)
    const emitted = await emitModule(path, sqlText)
    const loaded = await loadModule(project.dir, emitted.code, "agree.js")
    await releaseAnalysis()
    const database = new DatabaseSync(project.db)
    database
      .prepare("insert into accounts (id, user_id, name, bio) values (1, 1, 'Ada', null)")
      .run()
    database.close()
    // SAFETY: emitModule output default-exports makeQuery(...).
    const find = loaded.default as Query
    // SAFETY: emitModule output exports `Row` as a context-free Schema.Struct.
    const rowSchema = loaded.Row as Schema.Decoder<QueryRow>

    const result = await Effect.runPromise(
      provideDb(
        project.db,
        Effect.gen(function* () {
          const sql = yield* SqliteClient.SqliteClient

          const raw = yield* sql
            .withoutTransforms()
            .unsafe("select id, name, bio from accounts where id = ?", [1n])
            .pipe(Effect.provideService(SqlClient.SafeIntegers, true))

          const fromQuery = yield* find({ id: 1n })

          return { raw: raw[0], fromQuery }
        })
      )
    )

    const decoded = Schema.decodeExit(rowSchema)(result.raw)
    assert.ok(Exit.isSuccess(decoded))
    assert.deepEqual(result.fromQuery, Option.some(decoded.value))

    const died = await Effect.runPromiseExit(
      Effect.gen(function* () {
        yield* find({ id: 1n })

        return yield* Effect.die("boom")
      }).pipe(Effect.provide(SqliteClient.layer({ filename: project.db })))
    )

    assert.ok(Exit.isFailure(died))
    assert.match(String(died.cause), /boom/)
  })

  it("preserves interruption while the query is executing", { timeout: 10_000 }, async () => {
    const project = tempProject({ schemaSql: schema })
    projects.push(project)
    const path = join(project.dir, "find_user.sql")
    const sqlText = "select id, name from accounts where id = :id\n"
    writeFileSync(path, sqlText)
    const emitted = await emitModule(path, sqlText)
    const find = await loadQuery(project.dir, emitted.code, "interrupt.js")
    await releaseAnalysis()

    const gate = Deferred.makeUnsafe<void>()
    let executing = false

    // Every statement the client runs signals the gate, then never completes.
    const hang = Effect.gen(function* () {
      executing = true
      yield* Deferred.succeed(gate, undefined)

      return yield* Effect.never
    })

    const connection: Connection.Connection = {
      execute: () => hang,
      executeRaw: () => hang,
      executeStream: () => Stream.fromEffect(hang),
      executeValues: () => hang,
      executeValuesUnprepared: () => hang,
      executeUnprepared: () => hang
    }

    const client = await Effect.runPromise(
      SqlClient.make({
        acquirer: Effect.succeed(connection),
        compiler: Statement.makeCompilerSqlite(),
        driver: "hanging",
        spanAttributes: []
      }).pipe(Effect.provide(Reactivity.layer))
    )

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(find({ id: 1n }))
        yield* Deferred.await(gate)
        yield* Fiber.interrupt(fiber)

        return yield* Effect.exit(Fiber.join(fiber))
      }).pipe(Effect.provideService(SqlClient.SqlClient, client))
    )

    assert.equal(executing, true)
    assert.ok(Exit.isFailure(exit))
    assert.equal(Exit.hasInterrupts(exit), true)
    assert.equal(Exit.hasFails(exit), false)
    assert.equal(Exit.hasDies(exit), false)
    assert.equal(Cause.hasInterruptsOnly(exit.cause), true)
  })

  it("fails an inferred one insert when a trigger removes the row", async () => {
    const project = tempProject({ schemaSql: schema })
    projects.push(project)
    const path = join(project.dir, "insert_person.sql")
    const sqlText = "insert into people (id, name) values (:id, :name) returning id, name\n"
    writeFileSync(path, sqlText)
    const emitted = await emitModule(path, sqlText)
    assert.match(emitted.code, /cardinality: "one"/)
    assert.match(
      emitted.code,
      /Row = \/\* @__PURE__ \*\/ Schema\.Struct\(\{ id: Integer, name: Text \}\)/
    )

    const insert = await loadQuery(project.dir, emitted.code, "insert_person.js")

    await releaseAnalysis()

    const runtime = tempProject({
      schemaSql: `
        create table people (id integer primary key, name text not null);
        create trigger ignore_all before insert on people begin select raise(ignore); end;
        create table notes (id integer primary key, note text not null);
      `
    })

    projects.push(runtime)

    const missing = await failure(
      provideDb(
        runtime.db,
        Effect.gen(function* () {
          const sql = yield* SqliteClient.SqliteClient
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`insert into notes (id, note) values (1, 'gone')`
              yield* insert({ id: 1n, name: "Ada" })
            })
          )
        })
      )
    )

    assert.ok(Predicate.isTagged(missing, "CardinalityError"), JSON.stringify(missing))
    assert.equal(missing.expected, "one")
    assert.equal(missing.received, 0)
    const rolled = new DatabaseSync(runtime.db, { readOnly: true })
    assert.equal(cell(rolled.prepare("select count(*) as n from notes").get(), "n"), 0)
    assert.equal(cell(rolled.prepare("select count(*) as n from people").get(), "n"), 0)
    rolled.close()
  })

  it("binds in analyzer order, discards every none result, and decodes every many row", async () => {
    const project = tempProject({ schemaSql: schema })
    projects.push(project)
    const renameSql = "update accounts set bio = :bio, name = :name where id = :id\n"
    const renamePath = join(project.dir, "rename.sql")
    writeFileSync(renamePath, renameSql)
    const renameEmitted = await emitModule(renamePath, renameSql)
    assert.match(renameEmitted.code, /cardinality: "none"/)
    assert.match(renameEmitted.code, /order: \["bio","name","id"\]/)
    const rename = await loadQuery(project.dir, renameEmitted.code, "rename.js")

    const sweepSql = "update accounts set name = :name\n"
    const sweepEmitted = await emitModule(join(project.dir, "sweep.sql"), sweepSql)
    assert.match(sweepEmitted.code, /cardinality: "none"/)
    const sweep = await loadQuery(project.dir, sweepEmitted.code, "sweep.js")

    const numbersSql = "select n from accounts order by id\n"
    const numbersEmitted = await emitModule(join(project.dir, "numbers.sql"), numbersSql)
    assert.match(numbersEmitted.code, /cardinality: "many"/)

    const numbers = await loadQuery(project.dir, numbersEmitted.code, "numbers.js")

    await releaseAnalysis()

    const database = new DatabaseSync(project.db)
    database
      .prepare("insert into accounts (id, user_id, name, n) values (?, ?, ?, ?)")
      .run(1n, 1n, "Ada", 4n)
    database
      .prepare("insert into accounts (id, user_id, name, n) values (?, ?, ?, ?)")
      .run(2n, 2n, "Grace", 1.5)
    database.close()

    const renamed = await Effect.runPromise(
      provideDb(project.db, rename({ bio: "note", name: "Augusta", id: 1n }))
    )

    assert.equal(renamed, undefined)
    const checked = new DatabaseSync(project.db, { readOnly: true })
    assert.equal(
      cell(checked.prepare("select name from accounts where id = 1").get(), "name"),
      "Augusta"
    )
    assert.equal(
      cell(checked.prepare("select bio from accounts where id = 1").get(), "bio"),
      "note"
    )
    checked.close()

    const swept = await Effect.runPromise(provideDb(project.db, sweep({ name: "Both" })))
    assert.equal(swept, undefined)
    const both = new DatabaseSync(project.db, { readOnly: true })
    assert.deepEqual(
      both
        .prepare("select name from accounts order by id")
        .all()
        .map((row) => cell(row, "name")),
      ["Both", "Both"]
    )
    both.close()

    const partial = await failure(provideDb(project.db, numbers({})))
    assert.equal(Schema.isSchemaError(partial), true)
  })

  it("runs the documented layerConfig program", async () => {
    const project = tempProject({ schemaSql: schema })
    projects.push(project)
    const q = await queries(project)
    await releaseAnalysis()
    const database = new DatabaseSync(project.db)
    database.prepare("insert into accounts (id, user_id, name) values (?, ?, ?)").run(1n, 1n, "Ada")
    database.close()
    const previous = process.env.DATABASE_PATH
    process.env.DATABASE_PATH = project.db

    try {
      const row = await Effect.runPromise(
        q.find({ id: 1n }).pipe(
          Effect.provide(
            SqliteClient.layerConfig({
              filename: Config.String("DATABASE_PATH")
            })
          )
        )
      )

      assert.deepEqual(
        row,
        Option.some({ id: 1n, user_id: 1n, name: "Ada", bio: null, score: null, payload: null })
      )
    } finally {
      if (previous === undefined) {
        delete process.env.DATABASE_PATH
      } else {
        process.env.DATABASE_PATH = previous
      }
    }
  })
})
