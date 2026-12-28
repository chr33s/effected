import assert from "node:assert/strict"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { after, describe, it } from "node:test"
import { Effect, Schema } from "effect"
import { contractOf, render } from "../src/emit-contract.ts"
import { unsupportedModule } from "../src/emit.ts"
import { emitContext, schemaOf } from "../src/map.ts"
import { makeQuery, QueryCache, QueryCacheStore } from "../src/query.ts"
import { anyEngine, readEnvFile, resolveNativeProject, sqlitePath } from "../src/reylo-engine.ts"
import { printSchema } from "../src/schema-ir.ts"
import { splitSql } from "../src/split-sql.ts"
import { redactSecrets } from "../src/sql-request.ts"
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
  it("does not treat SQLite $name$ as dollar-quoting", () => {
    assert.deepEqual(splitSql("SELECT $foo$ FROM t; SELECT 1;", "sqlite"), [
      "SELECT $foo$ FROM t",
      "SELECT 1"
    ])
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

  it("disables Vitest fsModuleCache for rewritten Vite query IDs", () => {
    const plugin = reyloVite()
    let generator: ((mod: { readonly id: string }) => false | undefined) | undefined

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
