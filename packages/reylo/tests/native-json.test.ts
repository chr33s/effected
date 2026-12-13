import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { after, before, it } from "node:test"
import { Cause, Effect, Exit, Predicate, Stream } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as SqlClient from "effect/sql/SqlClient"
import type * as Connection from "effect/sql/SqlConnection"
import * as Statement from "effect/sql/Statement"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import { emitModule, releaseAnalysis } from "../src/emit.ts"
import { host } from "../src/host.ts"
import { hasNativeJson } from "../src/emit-native-json.ts"
import { statementCompiler } from "../src/statement-program.ts"
import { resolveNodeModule, rootNodeModules } from "./helpers.ts"

const project = mkdtempSync(join(tmpdir(), "reylo-native-json-regression-"))
const previous = process.env.REYLO_CONFIG
const captured: Array<{ sql: string; parameters: ReadonlyArray<unknown> }> = []

const nativeFailure = new SqlError({
  reason: new UnknownError({ cause: new Error("native driver encoding failure") })
})

let rejectObject = false
let sequence = 0
const generatedFiles: Array<string> = []

before(() => {
  writeFileSync(join(project, "package.json"), '{"type":"module"}')
  symlinkSync(rootNodeModules, join(project, "node_modules"), "dir")
  writeFileSync(
    join(project, "schema.sql"),
    "CREATE TABLE native_rows(id text PRIMARY KEY,handle text,title text,description text,n bigint,deleted_at bigint);"
  )
  process.env.REYLO_CONFIG = join(project, ".reylo.yaml")
  writeFileSync(
    process.env.REYLO_CONFIG,
    "schema: [schema.sql]\ndirect_url: postgres://analysis/native\npostgres_numbers: number\nretry_reads: false\n"
  )
})

after(async () => {
  await host.runPromise(releaseAnalysis)
  await host.dispose()

  if (previous === undefined) {
    delete process.env.REYLO_CONFIG
  } else {
    process.env.REYLO_CONFIG = previous
  }
  rmSync(project, { recursive: true, force: true })
})

const emit = (source: string) =>
  host.runPromise(emitModule(join(project, `query-${sequence++}.sql`), source))

const load = async (source: string) => {
  const emitted = await emit(source)
  assert.equal(emitted.ok, true, JSON.stringify(emitted.diagnostics))
  assert.equal(emitted.code.includes("Schema.Unknown"), false)
  const path = join(project, `query-${sequence++}.ts`)
  writeFileSync(
    path,
    emitted.code.replaceAll(
      '"@chr33s/effected-reylo/runtime"',
      JSON.stringify(fileURLToPath(new URL("../src/runtime.ts", import.meta.url)))
    )
  )
  generatedFiles.push(path)

  return { emitted, module: await import(pathToFileURL(path).href) }
}

const execute = (sql: string, parameters: ReadonlyArray<unknown>) =>
  Effect.suspend(() => {
    captured.push({ sql, parameters })

    if (
      rejectObject &&
      parameters.some((value) => Predicate.isReadonlyObject(value) && !Array.isArray(value))
    ) {
      return Effect.fail(nativeFailure)
    }

    return Effect.succeed([])
  })

const connection: Connection.Connection = {
  execute,
  executeRaw: execute,
  executeUnprepared: execute,
  executeValues: execute,
  executeValuesUnprepared: execute,
  executeStream: (sql, parameters) => Stream.fromEffect(execute(sql, parameters))
}

const client = () =>
  Effect.runPromise(
    SqlClient.make({
      acquirer: Effect.succeed(connection),
      compiler: Statement.makeCompilerSqlite(),
      driver: "capture-native-bindings",
      spanAttributes: []
    }).pipe(Effect.provide(Reactivity.layer))
  )

const exit = (
  effect: Effect.Effect<unknown, unknown, SqlClient.SqlClient>,
  sql: SqlClient.SqlClient
) => Effect.runPromise(Effect.exit(effect).pipe(Effect.provideService(SqlClient.SqlClient, sql)))

it("keeps ordinary TEXT admission unchanged", async () => {
  const { emitted, module } = await load("INSERT INTO native_rows(id,title) VALUES(:id,:title)")
  assert.equal(emitted.code.includes("NativePgJsonArgument"), false)
  const before = captured.length
  const result = await exit(module.default({ id: "normal", title: 123 }), await client())
  assert.ok(Exit.isFailure(result))
  assert.equal(captured.length, before)
})

it("discovers directives only outside dialect-specific quoted SQL", () => {
  assert.equal(hasNativeJson("SELECT '/* @pg-native-json title */'", "postgres"), false)
  assert.equal(hasNativeJson("SELECT [/* @pg-native-json title */]", "sqlite"), false)
  assert.equal(hasNativeJson("SELECT `/* @pg-native-json title */`", "mysql"), false)
  assert.equal(hasNativeJson("/* @pg-native-invalid title */ SELECT 1", "postgres"), true)
})

it("preserves native scalar, undefined, overflow, array and object values without JSON transport", async () => {
  const { module } = await load(
    "/* @pg-native-json title */ INSERT INTO native_rows(id,title) VALUES(:id,:title)"
  )

  const sql = await client()

  const values = [
    undefined,
    null,
    false,
    123,
    1.25,
    Infinity,
    JSON.parse("1e400"),
    [],
    [null],
    [1, 2_147_483_648],
    [[1]],
    { x: 1 },
    JSON.parse('{"toString":"own-value"}'),
    JSON.parse('{"__proto__":{"x":1}}')
  ]

  for (const title of values) {
    await Effect.runPromise(
      module.default({ id: "native", title }).pipe(Effect.provideService(SqlClient.SqlClient, sql))
    )
    assert.deepEqual(captured.at(-1)!.parameters, ["native", title])
  }

  await Effect.runPromise(
    module.default({ id: "missing" }).pipe(Effect.provideService(SqlClient.SqlClient, sql))
  )
  assert.deepEqual(captured.at(-1)!.parameters, ["missing", undefined])
})

it("retains driver errors in the transaction error channel and rolls back", async () => {
  const { module } = await load(
    "/* @pg-native-json title */ INSERT INTO native_rows(id,title) VALUES(:id,:title)"
  )

  const sql = await client()
  const before = captured.length
  rejectObject = true

  try {
    const result = await exit(
      sql.withTransaction(module.default({ id: "failure", title: { x: 1 } })),
      sql
    )

    assert.ok(Exit.isFailure(result))
    assert.equal(Exit.hasDies(result), false)
    assert.equal(Cause.hasFails(result.cause), true)
    assert.deepEqual(
      captured.slice(before).map((entry) => entry.sql.trim().split(/\s/u)[0]),
      ["BEGIN", "/*", "ROLLBACK"]
    )
    assert.deepEqual(captured[before + 1]?.parameters, ["failure", { x: 1 }])
    const errors = result.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error)
    assert.deepEqual(errors, [nativeFailure])
  } finally {
    rejectObject = false
  }
})

it("binds IN members as independent native slots and preserves the empty predicate", async () => {
  const { emitted, module } = await load(
    "/* @pg-native-json handles[] */ SELECT id,handle FROM native_rows WHERE /* @pg-in handle :handles */ AND deleted_at IS NULL"
  )

  const sql = await client()

  for (const handles of [[], ["a"], ["a", 123, [1, 2], { x: 1 }, undefined, "b"]]) {
    await Effect.runPromise(
      module.default({ handles }).pipe(Effect.provideService(SqlClient.SqlClient, sql))
    )
    assert.deepEqual(captured.at(-1)!.parameters, handles)

    if (!handles.length) {
      assert.match(captured.at(-1)!.sql, /WHERE\s+1=0\s+AND/u)
    } else {
      assert.match(captured.at(-1)!.sql, /handle IN \(\$1(?:,\$2)?/u)
    }
  }

  // OID checks happen at build time; nothing about them ships in the module.
  assert.equal(emitted.code.includes("ParameterAdmissions"), false)
})

it("rejects unsupported contexts, storage types, declarations and interactions", async () => {
  const invalid = [
    "/* @pg-native-invalid title */ INSERT INTO native_rows(id,title) VALUES(:id,:title)",
    "/* @pg-native-json title title */ INSERT INTO native_rows(id,title) VALUES(:id,:title)",
    "/* @pg-native-json missing */ INSERT INTO native_rows(id,title) VALUES(:id,:title)",
    "/* @pg-native-json title */ INSERT INTO native_rows(id,title) VALUES(:id,upper(:title))",
    "/* @pg-native-json title */ INSERT INTO native_rows(id,title) VALUES(:id,:title),(:other,'second')",
    "/* @pg-native-json title */ INSERT INTO native_rows(id,title) VALUES(:id,:title) RETURNING id",
    "/* @pg-native-json title */ INSERT INTO native_rows(id,title) VALUES(:id,:title) ON CONFLICT(id) DO UPDATE SET title=upper(EXCLUDED.title)",
    "/* @pg-native-json title */ UPDATE native_rows SET title=COALESCE(:title,'x') WHERE id=:id",
    "/* @pg-native-json title */ UPDATE native_rows SET title=:title WHERE title=:title",
    "/* @pg-native-json n */ INSERT INTO native_rows(id,n) VALUES(:id,:n)",
    "/* @pg-native-json handles[] */ SELECT id,handle FROM native_rows WHERE /* @pg-in handle :other */ AND deleted_at IS NULL",
    "/* @pg-native-json handles[] */ SELECT id FROM native_rows WHERE NOT /* @pg-in handle :handles */ AND deleted_at IS NULL",
    "/* @pg-native-json handles[] title */ SELECT id,handle FROM native_rows WHERE /* @pg-in handle :handles */ AND deleted_at IS NULL",
    "/* @pg-native-json handles[] */ SELECT id FROM native_rows WHERE /* @pg-in handle :handles */ OR title=:title",
    "/* @pg-native-json handles[] */ SELECT SUM(n) FROM native_rows WHERE /* @pg-in handle :handles */ AND deleted_at IS NULL",
    "/* @pg-native-json handles[] */ SELECT count(*) FROM native_rows WHERE /* @pg-in handle :handles */ AND deleted_at IS NULL",
    "/* @pg-native-json handles[] */ SELECT row_number() OVER() FROM native_rows WHERE /* @pg-in handle :handles */ AND deleted_at IS NULL",
    "/* @pg-native-json handles[] */ SELECT DISTINCT handle FROM native_rows WHERE /* @pg-in handle :handles */ AND deleted_at IS NULL"
  ]

  for (const source of invalid) {
    const emitted = await emit(source)
    assert.equal(emitted.ok, false, source)
    assert.ok(emitted.diagnostics.length > 0)
  }
})

it("records independently checked native OID alternatives for direct setters", async () => {
  const { module } = await load(
    "/* @pg-native-json description */ UPDATE native_rows SET description=:description WHERE id=:id"
  )

  const sql = await client()
  await Effect.runPromise(
    module
      .default({ id: "id", description: true })
      .pipe(Effect.provideService(SqlClient.SqlClient, sql))
  )
  assert.deepEqual(captured.at(-1)!.parameters, [true, "id"])
  assert.equal("ParameterAdmissions" in module, false)
})

it("keeps comments that only share the directive prefix ordinary", async () => {
  for (const comment of ["/* @pg-index x */", "/* @pg-inline-hint */", "/* @pg-internal */"]) {
    assert.equal(hasNativeJson(`SELECT 1 ${comment}`, "postgres"), false, comment)
  }

  const { emitted } = await load("SELECT id FROM native_rows WHERE id = :id /* @pg-inline-hint */")
  assert.equal(emitted.code.includes("NativePgJsonArgument"), false)
})

it("rejects a line-comment directive instead of compiling it as TEXT", async () => {
  const source = "-- @pg-native-json title\nINSERT INTO native_rows(id,title) VALUES(:id,:title)"
  assert.equal(hasNativeJson(source, "postgres"), true)
  const emitted = await emit(source)
  assert.equal(emitted.ok, false)
  assert.match(emitted.diagnostics[0]?.message ?? "", /block comments/u)
  assert.equal(emitted.diagnostics[0]?.start, 0)
})

it("locates IN-list diagnostics in the authored source", async () => {
  const source =
    "/* @pg-native-json handles[] */ SELECT id FROM native_rows WHERE /* @pg-in handle :handles */ AND nosuch IS NULL"

  const emitted = await emit(source)
  assert.equal(emitted.ok, false)
  const diagnostic = emitted.diagnostics[0]
  assert.ok(diagnostic)
  assert.equal(source.slice(diagnostic.start, diagnostic.start + diagnostic.length), "nosuch")
  assert.equal(diagnostic.message.includes("__pg_native"), false)
  assert.ok(emitted.entry, "a failed native emission keeps its analysis entry")
})

it("splices IN predicates with whitespace around them", async () => {
  const { module } = await load(
    "/* @pg-native-json handles[] */ SELECT id FROM native_rows WHERE/* @pg-in handle :handles */AND deleted_at IS NULL;"
  )

  const sql = await client()

  for (const handles of [[], ["a"]]) {
    await Effect.runPromise(
      module.default({ handles }).pipe(Effect.provideService(SqlClient.SqlClient, sql))
    )
    assert.match(captured.at(-1)!.sql, /WHERE (?:1=0|handle IN \(\$1\)) AND/u)
  }
})

it("accepts statement terminators, numeric literals and DEFAULT beside native arguments", async () => {
  for (const source of [
    "/* @pg-native-json title */ INSERT INTO native_rows(id,title) VALUES(:id,:title);",
    "/* @pg-native-json title */ UPDATE native_rows SET title=:title WHERE id=:id;",
    "/* @pg-native-json title */ INSERT INTO native_rows(id,title,n) VALUES(:id,:title,1)",
    "/* @pg-native-json title */ INSERT INTO native_rows(id,title,n) VALUES(:id,:title,-2.5)",
    "/* @pg-native-json title */ INSERT INTO native_rows(id,title,n) VALUES(:id,:title,DEFAULT)"
  ]) {
    const emitted = await emit(source)
    assert.equal(emitted.ok, true, `${source}: ${JSON.stringify(emitted.diagnostics)}`)
  }
})

it("rejects non-JSON objects instead of reshaping them", async () => {
  const { module } = await load(
    "/* @pg-native-json title */ INSERT INTO native_rows(id,title) VALUES(:id,:title)"
  )

  type Cyclic = { self?: Cyclic }

  const sql = await client()

  const cyclic: Cyclic = {}

  cyclic.self = cyclic

  for (const title of [new Date(0), new Uint8Array([1, 2]), new Map(), [new Date(0)], cyclic]) {
    const before = captured.length
    const result = await exit(module.default({ id: "x", title }), sql)
    assert.ok(Exit.isFailure(result))
    assert.equal(captured.length, before)
  }
})

it("requires an own IN argument list", () => {
  const compile = statementCompiler({
    root: ["SELECT 1 WHERE", { in: { column: "id", parameter: "valueOf" } }],
    groups: []
  })

  assert.throws(() => compile({}), /Missing encoded SQL parameter: valueOf/u)
})

it("typechecks actual emitted modules with their exact native admission schemas", () => {
  const config = join(project, "generated-tsconfig.json")
  writeFileSync(
    config,
    JSON.stringify({
      compilerOptions: {
        target: "ES2024",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        noUnusedLocals: true,
        noUnusedParameters: true,
        noEmit: true,
        allowImportingTsExtensions: true,
        skipLibCheck: true,
        types: ["node"]
      },
      files: generatedFiles
    })
  )
  execFileSync(resolveNodeModule(".bin/tsc"), ["--project", config], { encoding: "utf8" })
})
