import assert from "node:assert/strict"
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { after, describe, it } from "node:test"
import { Deferred, Effect, Fiber, Schema } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { resolveProject } from "../src/analysis.ts"
import { contractOf, render } from "../src/emit-contract.ts"
import { unsupportedModule, watchDirectories } from "../src/emit.ts"
import { host } from "../src/host.ts"
import { emitContext, schemaOf } from "../src/map.ts"
import { migrateFiles } from "../src/migrate.ts"
import { makeQuery, QueryCache, QueryCacheStore } from "../src/query.ts"
import { anyEngine, readEnvFile, resolveNativeProject, sqlitePath } from "../src/reylo-engine.ts"
import { printSchema } from "../src/schema-ir.ts"
import { isSingleRead, splitSql } from "../src/split-sql.ts"
import { redactSecrets } from "../src/sql-request.ts"
import { sqlTokens } from "../src/sql-tokens.ts"
import { statementCompiler } from "../src/statement-program.ts"
import { MysqlUnsignedBigInt, Text } from "../src/storage.ts"
import reyloVite from "../src/vite.ts"
import { emitModule, provideDb, releaseAnalysis, tempProject } from "./helpers.ts"
import type { Project } from "./helpers.ts"

const projects: Array<Project> = []

after(async () => {
  await releaseAnalysis()

  for (const project of projects) {
    await project.cleanup()
  }
})

describe("security and config expansion", () => {
  it("does not execute $(...) injected via ${VAR} in direct_url", async () => {
    const project = tempProject({
      reylo: 'direct_url: "file:${DB_PATH}"\n'
    })
    projects.push(project)

    const marker = join(project.dir, "pwned.txt")
    const host = await anyEngine(project.dir)
    const resolved = resolveNativeProject(host, project.dir, {
      ...process.env,
      DB_PATH: `$(node -e "require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1')")`
    })

    assert.equal(existsSync(marker), false)
    assert.equal(resolved.error, undefined)
    assert.equal(resolved.dialect, "sqlite")
  })

  it("handles quoted parentheses in $(...) and avoids leaking ${VAR} values on command failure", async () => {
    const project = tempProject({
      reylo: 'direct_url: "file:$(node -e \'process.stdout.write(\\"a)b.db\\")\')"\n'
    })
    projects.push(project)

    const host = await anyEngine(project.dir)
    const ok = resolveNativeProject(host, project.dir, {
      ...process.env,
      REYLO_ALLOW_COMMANDS: "1"
    })

    assert.equal(ok.error, undefined)
    assert.equal(ok.url, "file:a)b.db")

    const secretProject = tempProject({
      reylo: "direct_url: \"postgres://user:$(node -e 'process.exit(1)' ${API_SECRET})@host/db\"\n"
    })
    projects.push(secretProject)

    const failed = resolveNativeProject(host, secretProject.dir, {
      ...process.env,
      REYLO_ALLOW_COMMANDS: "1",
      API_SECRET: "super-secret-token-value"
    })

    assert.ok(failed.error !== undefined)
    assert.equal(failed.error.includes("super-secret-token-value"), false)
    assert.equal(failed.error.includes("${API_SECRET}"), true)
  })

  it("parses escaped backslashes and single quotes in readEnvFile", () => {
    const project = tempProject({})
    projects.push(project)

    const envFile = join(project.dir, ".env")
    writeFileSync(envFile, "A=\"bar\\\\\"\nB='foo\\' # kept\n")

    const parsed = readEnvFile(envFile)
    assert.equal(parsed.get("A"), String.raw`bar\\`)
    assert.equal(parsed.get("B"), "foo\\")
  })

  it("normalizes sqlitePath variants and redacts passwords containing @", () => {
    assert.equal(sqlitePath("sqlite::memory:", "/proj"), ":memory:")
    assert.equal(sqlitePath("sqlite://:memory:", "/proj"), ":memory:")
    assert.equal(sqlitePath("file:./dev.db?mode=ro", "/proj"), "/proj/dev.db")
    assert.equal(sqlitePath("FILE:./dev.db", "/proj"), "/proj/dev.db")
    assert.equal(sqlitePath("file://./dev.db", "/proj"), "/proj/dev.db")

    assert.equal(
      redactSecrets("postgres://user:p@ss@word@db.example.com:5432/app"),
      "postgres://redacted@db.example.com:5432/app"
    )
  })
})

describe("SQL tokenizer and splitter", () => {
  it("does not treat SQLite $name$ as dollar-quoting, even when repeated", () => {
    assert.deepEqual(splitSql("SELECT $foo$ FROM t; SELECT 1;", "sqlite"), [
      "SELECT $foo$ FROM t",
      "SELECT 1"
    ])
    assert.deepEqual(splitSql("SELECT $x$ FROM a; SELECT $x$ FROM b;", "sqlite"), [
      "SELECT $x$ FROM a",
      "SELECT $x$ FROM b"
    ])
    assert.equal(isSingleRead("SELECT $x$ FROM a; DELETE FROM a WHERE id = $x$", "sqlite"), false)
  })

  it("clamps unterminated backslash escapes, preserves non-ASCII identifiers, and ignores prefixed keywords", () => {
    const pgEsc = [...sqlTokens("E'\\", "postgres")]
    assert.equal(pgEsc[0]?.end, 3)

    const mysqlEsc = [...sqlTokens("'\\", "mysql")]
    assert.equal(mysqlEsc[0]?.end, 2)

    assert.equal(splitSql("SELECT cafécase FROM t; SELECT 2;", "postgres").length, 2)
    assert.equal(isSingleRead("SELECT cafécase FROM t; DROP TABLE users;", "postgres"), false)

    assert.equal(splitSql("SELECT :case FROM t; SELECT 2;", "postgres").length, 2)
    assert.equal(splitSql("SET @case = 1; SELECT 2;", "mysql").length, 2)
    assert.equal(splitSql("SELECT $case FROM t; SELECT 2;", "sqlite").length, 2)
    assert.equal(splitSql("SELECT t.case FROM t; SELECT 2;", "mysql").length, 2)

    assert.equal(
      splitSql(
        "CREATE FUNCTION overlaps(begin timestamptz, finish timestamptz) RETURNS boolean LANGUAGE sql AS $$ SELECT begin < finish $$; SELECT 1;",
        "postgres"
      ).length,
      2
    )
    assert.equal(
      splitSql(
        "CREATE TRIGGER tr BEFORE INSERT ON ranges FOR EACH ROW SET NEW.begin = 1; SELECT 2;",
        "mysql"
      ).length,
      2
    )
    assert.equal(
      splitSql("CREATE PROCEDURE p() SELECT begin FROM ranges; SELECT 2;", "mysql").length,
      2
    )
    assert.equal(
      splitSql("CREATE TRIGGER tr AFTER INSERT ON t BEGIN VALUES (1); END; SELECT 2;", "sqlite")
        .length,
      2
    )
  })

  it("splits MySQL DEFINER triggers, nested labeled BEGIN blocks, and quoted executable comments", () => {
    const definer =
      "CREATE DEFINER = 'root'@'localhost' TRIGGER tr BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.a = 1; SET NEW.b = 2; END; SELECT 1;"

    assert.equal(splitSql(definer, "mysql").length, 2)

    const labeled =
      "CREATE PROCEDURE p() BEGIN inner_blk: BEGIN SELECT 1; END inner_blk; SELECT 2; END; SELECT 3;"

    assert.equal(splitSql(labeled, "mysql").length, 2)

    const executable = "/*!50000 SELECT '*/' ; */ SELECT 2;"

    assert.equal(splitSql(executable, "mysql").length, 2)
  })

  it("does not treat backticks as quotes in Postgres", () => {
    assert.equal(splitSql("SELECT a ` b FROM t; SELECT 2;", "postgres").length, 2)
  })
})

describe("codegen and schema mapping", () => {
  it("deduplicates repeated parameter names in Input and tracks optionality in contractHash", () => {
    const base = {
      cardinality: "many" as const,
      style: "named" as const,
      rewritten: {
        sql: "select id from items where id = ? or parent_id = ?",
        order: ["id", "id"],
        spans: []
      },
      params: [{ name: "id", type: { kind: "integer" as const, bits: 64 } }],
      columns: [{ name: "id", type: { kind: "integer" as const, bits: 64 } }],
      unresolved: [],
      diagnostics: []
    }

    const contract = contractOf("select", base, undefined, "sqlite", {})
    assert.equal(contract.ok, true)
    assert.equal(contract.value.input.length, 1)
    assert.deepEqual(contract.value.order, ["id", "id"])

    const rendered = render("test.sql", contract.value)
    assert.match(
      rendered,
      /export const Input = \/\* @__PURE__ \*\/ Schema\.Struct\(\{ id: Integer \}\);/u
    )

    const optionalContract = contractOf(
      "select",
      {
        ...base,
        params: [{ name: "id", type: { kind: "integer" as const, bits: 64 }, optional: true }]
      },
      undefined,
      "sqlite",
      {}
    )
    assert.equal(optionalContract.ok, true)
    assert.notEqual(contract.value.contractHash, optionalContract.value.contractHash)
  })

  it("maps nullable JSON enums, type arrays with properties, items: true, and unsigned MySQL bigint", () => {
    const emit = emitContext({ dialect: "postgres", role: "column" })

    const enumMapped = schemaOf(
      {
        kind: "json",
        schema: {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          enum: ["open", "closed", null]
        }
      },
      false,
      emit
    )
    assert.equal(enumMapped.ok, true)
    assert.equal(
      printSchema(enumMapped.schema),
      'Schema.NullOr(Schema.Literals(["open", "closed"]))'
    )

    const objMapped = schemaOf(
      {
        kind: "json",
        schema: {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: ["object", "null"],
          properties: { id: { type: "integer" } },
          required: ["id"],
          additionalProperties: false
        }
      },
      false,
      emit
    )
    assert.equal(objMapped.ok, true)
    assert.equal(
      printSchema(objMapped.schema),
      "Schema.Union([Schema.Struct({ id: Schema.Int }), Schema.Null])"
    )

    const arrayMapped = schemaOf(
      {
        kind: "json",
        schema: {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "array",
          items: true
        }
      },
      false,
      emit
    )
    assert.equal(arrayMapped.ok, true)
    assert.equal(printSchema(arrayMapped.schema), "Schema.Array(Schema.Unknown)")

    const sqliteNested = schemaOf(
      {
        kind: "json",
        content: {
          type: {
            kind: "array",
            element: {
              type: {
                kind: "struct",
                fields: [{ name: "id", type: { kind: "integer", bits: 64 } }]
              }
            }
          }
        }
      },
      false,
      emitContext({ dialect: "sqlite", role: "parameter" })
    )
    assert.equal(sqliteNested.ok, true)
    assert.equal(
      printSchema(sqliteNested.schema),
      "Json(Schema.Array(Schema.Struct({ id: JsonInteger })))"
    )

    const mysqlUnsigned = schemaOf(
      { kind: "integer", bits: 64, unsigned: true },
      false,
      emitContext({ dialect: "mysql", role: "column" })
    )
    assert.equal(mysqlUnsigned.ok, true)
    assert.equal(printSchema(mysqlUnsigned.schema), "MysqlUnsignedBigInt")

    const decoded = Schema.decodeSync(MysqlUnsignedBigInt)("10000000000000000000")
    assert.equal(decoded, 10_000_000_000_000_000_000n)
  })

  it("exports DeclaredRow from unsupportedModule", () => {
    assert.match(unsupportedModule("boom"), /export const DeclaredRow = Schema\.Never;/u)
  })

  it("rejects named composite params, MySQL SET, nested bottom JSON schemas, and handles SQLite JSON blobs and empty JSON arrays", () => {
    const namedComposite = {
      kind: "struct" as const,
      label: "public.addr",
      fields: [{ name: "city", type: { kind: "string" as const } }]
    }
    assert.equal(
      schemaOf(namedComposite, false, emitContext({ dialect: "postgres", role: "parameter" })).ok,
      false
    )
    assert.equal(
      schemaOf(
        { kind: "array", element: { type: namedComposite } },
        false,
        emitContext({ dialect: "postgres", role: "parameter" })
      ).ok,
      false
    )

    const mysqlSet = {
      kind: "array" as const,
      distinct: true as const,
      label: "set",
      element: {
        type: {
          kind: "enum" as const,
          type: { kind: "string" as const },
          values: [{ value: "a" }, { value: "b" }]
        }
      }
    }
    assert.equal(
      schemaOf(mysqlSet, false, emitContext({ dialect: "mysql", role: "column" })).ok,
      false
    )

    const sqliteJsonBlob = schemaOf(
      {
        kind: "json",
        content: {
          type: {
            kind: "struct",
            fields: [{ name: "b", type: { kind: "bytes" } }]
          }
        }
      },
      false,
      emitContext({ dialect: "sqlite", role: "parameter", integers: "number" })
    )
    assert.equal(sqliteJsonBlob.ok, true)
    assert.equal(printSchema(sqliteJsonBlob.schema), "Json(Schema.Struct({ b: Text }))")

    const nestedBottom = schemaOf(
      {
        kind: "json",
        schema: {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          properties: { bad: { not: {} } },
          required: ["bad"],
          additionalProperties: false
        }
      },
      false,
      emitContext({ dialect: "postgres", role: "column" })
    )
    assert.equal(nestedBottom.ok, false)

    const emptyArray = schemaOf(
      {
        kind: "json",
        schema: {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "array",
          items: false,
          minItems: 0,
          maxItems: 0
        }
      },
      false,
      emitContext({ dialect: "sqlite", role: "column" })
    )
    assert.equal(emptyArray.ok, true)
    assert.equal(printSchema(emptyArray.schema), "Json(Schema.Tuple([]))")

    const emptyCol = contractOf(
      'select 1 as ""',
      {
        cardinality: "one",
        style: "named",
        rewritten: { sql: 'select 1 as ""', order: [], spans: [] },
        params: [],
        columns: [{ name: "", type: { kind: "integer", bits: 64 } }],
        unresolved: [],
        diagnostics: []
      },
      undefined,
      "sqlite",
      {}
    )
    assert.equal(emptyCol.ok, true)
  })

  it("validates StatementProgram joins and requires own properties on repeated scopes", () => {
    assert.throws(
      () =>
        statementCompiler({
          root: [
            {
              repeat: "xs",
              group: "g",
              join: "OR 1=1; DROP TABLE t; --" as "AND"
            }
          ],
          groups: [{ name: "g", cases: [{ tag: "a", parts: ["TRUE"] }] }]
        }),
      /Invalid checked expression join/u
    )

    const compile = statementCompiler({
      root: [{ repeat: "xs", group: "g", join: "AND" }],
      groups: [{ name: "g", cases: [{ tag: "a", parts: ["TRUE"] }] }]
    })
    const tagged = Object.fromEntries([["_tag", "a"]])
    const inheritedScope = Object.create({ xs: [tagged] })
    assert.throws(() => compile(inheritedScope), /Missing encoded expression list/u)
    const inheritedTag = Object.create(tagged)
    assert.throws(() => compile({ xs: [inheritedTag] }), /Unknown checked expression case/u)
  })

  it("uses narrower (non-null) parameter type when a repeated query reuses a param in NOT NULL and nullable contexts", async () => {
    const project = tempProject({
      reylo: "schema:\n  - schema.sql\ndirect_url: file:./dev.db\n"
    })
    projects.push(project)
    writeFileSync(
      join(project.dir, "schema.sql"),
      "create table items (id integer primary key, label text not null, note text);\n"
    )

    const emitted = await emitModule(
      join(project.dir, "q.sql"),
      [
        "update items set label = :v, note = :v where /* @repeat filters:p AND */",
        "/* @case p.by_id */ id = :id /* @endcase */"
      ].join("\n")
    )
    assert.equal(emitted.ok, true)
    assert.match(emitted.code, /v: Text\b/u)
    assert.doesNotMatch(emitted.code, /v:.*NullOr\(Text\)/u)
  })

  it("handles symlink cycles in watchDirectories without failing", async () => {
    const project = tempProject({
      reylo: 'schema:\n  - "migrations/**/*.sql"\ndirect_url: file:./dev.db\n'
    })
    projects.push(project)
    const migrations = join(project.dir, "migrations")
    mkdirSync(migrations, { recursive: true })
    writeFileSync(join(migrations, "1_init.sql"), "create table t (id integer);\n")
    symlinkSync(project.dir, join(migrations, "loop"))

    const hostEngine = await anyEngine(project.dir)
    const resolved = resolveProject(hostEngine, project.dir)
    const dirs = await host.runPromise(watchDirectories(resolved))
    assert.ok(dirs.includes(join(resolved.root, "migrations")))
  })
})

describe("runtime and origins", () => {
  it("treats SELECT replace(...) as a cacheable single read", async () => {
    let runs = 0

    const read = makeQuery({
      name: "replaceRead",
      identity: "replaceRead",
      sql: "select replace(?, 'a', 'b') as v",
      sqlHash: "replaceRead",
      contractHash: "replaceRead",
      cardinality: "one",
      order: ["s"],
      input: Schema.Struct({ s: Text }),
      row: Schema.Struct({ v: Text })
    })

    const cache = Effect.runSync(QueryCacheStore.make())

    await Effect.runPromise(
      provideDb(
        ":memory:",
        Effect.gen(function* () {
          const a = yield* read({ s: "cat" })
          const b = yield* read({ s: "cat" })
          runs = 2
          assert.deepEqual(a, { v: "cbt" })
          assert.deepEqual(b, { v: "cbt" })
        }).pipe(Effect.provideService(QueryCache, cache))
      )
    )
    assert.equal(runs, 2)
  })

  it("keeps SQLite composite PRIMARY KEY columns nullable in DeclaredRow", async () => {
    const project = tempProject({
      reylo: "schema:\n  - schema.sql\ndirect_url: file:./dev.db\n"
    })
    projects.push(project)
    writeFileSync(
      join(project.dir, "schema.sql"),
      "create table edges (src integer, dst integer, primary key (src, dst));\n"
    )

    const emitted = await emitModule(
      join(project.dir, "q.sql"),
      "select src, dst from edges where src is not null"
    )
    assert.equal(emitted.ok, true)
    assert.match(
      emitted.code,
      /export const DeclaredRow = \/\* @__PURE__ \*\/ Schema\.Struct\(\{ src: \/\* @__PURE__ \*\/ Schema\.NullOr\(Integer\), dst: \/\* @__PURE__ \*\/ Schema\.NullOr\(Integer\) \}\);/u
    )
  })

  it("keeps SQLite generated columns and INTEGER PRIMARY KEY DESC nullable in DeclaredRow", async () => {
    const project = tempProject({
      reylo: "schema:\n  - schema.sql\ndirect_url: file:./dev.db\n"
    })
    projects.push(project)
    writeFileSync(
      join(project.dir, "schema.sql"),
      [
        "create table gen (a integer, b integer generated always as (a * 2) stored);",
        "create table desc_pk (id integer primary key desc);"
      ].join("\n")
    )

    const genEmitted = await emitModule(
      join(project.dir, "gen.sql"),
      "select b from gen where b is not null"
    )
    assert.equal(genEmitted.ok, true)
    assert.match(
      genEmitted.code,
      /export const DeclaredRow = \/\* @__PURE__ \*\/ Schema\.Struct\(\{ b: \/\* @__PURE__ \*\/ Schema\.NullOr\(Integer\) \}\);/u
    )

    const pkEmitted = await emitModule(
      join(project.dir, "pk.sql"),
      "select id from desc_pk where id is not null"
    )
    assert.equal(pkEmitted.ok, true)
    assert.match(
      pkEmitted.code,
      /export const DeclaredRow = \/\* @__PURE__ \*\/ Schema\.Struct\(\{ id: \/\* @__PURE__ \*\/ Schema\.NullOr\(Integer\) \}\);/u
    )
  })

  it("skips .down.sql files in migrateFiles", async () => {
    await Effect.runPromise(
      provideDb(
        ":memory:",
        Effect.gen(function* () {
          const applied = yield* migrateFiles([
            { name: "1_init.up.sql", sql: "create table kept (id integer primary key);" },
            { name: "1_init.down.sql", sql: "drop table kept;" },
            { name: "2_extra.down.sql", sql: "drop table kept;" }
          ])
          assert.equal(applied.length, 1)
          const sql = yield* SqlClient.SqlClient
          const rows =
            yield* sql`select name from sqlite_master where type = 'table' and name = 'kept'`
          assert.equal(rows.length, 1)
        })
      )
    )
  })

  it("ignores prototype properties on omitted optional query inputs", async () => {
    const inputSchema = Schema.Struct({
      toString: Schema.optionalKey(Text),
      ["__proto__"]: Schema.optionalKey(Text)
    })
    const query = makeQuery({
      name: "protoParam",
      identity: "protoParam",
      sql: "select ? as a, ? as b",
      sqlHash: "protoParam",
      contractHash: "protoParam",
      cardinality: "one",
      order: ["toString", "__proto__"],
      input: inputSchema,
      row: Schema.Struct({
        a: Schema.NullOr(Text),
        b: Schema.NullOr(Text)
      })
    })

    const input = Schema.decodeUnknownSync(inputSchema)({})
    const row = await Effect.runPromise(provideDb(":memory:", query(input)))
    assert.deepEqual(row, { a: null, b: null })
  })

  it("does not evict fresh QueryCacheStore entries when a pre-invalidation lookup finishes late", async () => {
    const gate = Deferred.makeUnsafe<void>()
    let freshRuns = 0

    await Effect.runPromise(
      provideDb(
        ":memory:",
        Effect.gen(function* () {
          const store = yield* QueryCacheStore.make({ maxBytes: 1200 })
          const slowRow = [{ v: "s".repeat(350) }]
          const freshRow = [{ v: "f".repeat(220) }]

          const staleFiber = yield* Effect.forkChild(
            store.get("stale", Effect.andThen(Deferred.await(gate), Effect.succeed(slowRow)))
          )
          yield* Effect.yieldNow

          yield* store.invalidateAll

          const runFresh = () =>
            store.get(
              "fresh",
              Effect.sync(() => {
                freshRuns += 1
                return freshRow
              })
            )

          yield* runFresh()
          yield* Deferred.succeed(gate, undefined)
          yield* Fiber.join(staleFiber)

          // Fresh entry must still be cached and not evicted by the stale pre-invalidation lookup.
          yield* runFresh()
          assert.equal(freshRuns, 1)
        })
      )
    )
  })

  it("disables Vitest fsModuleCache for rewritten Vite query IDs", () => {
    const plugin = reyloVite()
    let generator: ((mod: { readonly id: string }) => string | false | undefined) | undefined

    plugin.configureVitest?.({
      defineCacheKeyGenerator(fn) {
        generator = fn
      }
    })

    assert.ok(generator !== undefined)
    assert.equal(generator({ id: "\0effected-reylo-query:/project/find.sql.js" }), false)
    assert.equal(generator({ id: "/project/find.sql" }), false)
    assert.equal(generator({ id: "/project/app.ts" }), undefined)
  })
})
