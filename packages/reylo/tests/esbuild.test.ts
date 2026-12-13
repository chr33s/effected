import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { cpSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { after, describe, it } from "node:test"
import { DatabaseSync } from "node:sqlite"
import { pathToFileURL } from "node:url"
import esbuild from "esbuild"
import { Effect, Exit, Option, Predicate, Schema } from "effect"
import { SqliteClient } from "@effect/sql-sqlite-node"
import * as SqlClient from "effect/sql/SqlClient"
import type * as EsbuildPluginModule from "../src/esbuild.ts"
import type { QueryError } from "../src/query.ts"
import {
  failure,
  provideDb,
  releaseAnalysis,
  resolveNodeModule,
  tempProject,
  workspace
} from "./helpers.ts"
import type { Project } from "./helpers.ts"

const projects: Array<Project> = []

after(async () => {
  await releaseAnalysis()

  for (const project of projects) {
    await project.cleanup()
  }
})

async function loadPlugin() {
  const loaded = await import(pathToFileURL(join(workspace, "dist/esbuild.js")).href)

  // SAFETY: dist/esbuild.js is built from src/esbuild.ts before the tests run.
  return loaded as typeof EsbuildPluginModule
}

// A bundle exporting one `maybeOne` query and its `Row` schema.
type Bundle<Input, Row> = {
  readonly default: (
    input: Input
  ) => Effect.Effect<Option.Option<Row>, QueryError, SqliteClient.SqliteClient>
  readonly Row: Schema.Decoder<Row>
}

async function loadBundle<Input, Row>(outfile: string) {
  const loaded = await import(`${pathToFileURL(outfile).href}?t=${Date.now()}`)

  // SAFETY: callers assert the bundled `maybeOne` query; Input may be wider to test SchemaError.
  return loaded as Bundle<Input, Row>
}

function run(command: string, args: ReadonlyArray<string>, cwd: string, env: NodeJS.ProcessEnv) {
  return new Promise<{ code: number; output: string }>((resolve, reject) => {
    const child = spawn(command, args, { cwd, env })
    let output = ""
    child.stdout.on("data", (chunk) => {
      output += chunk
    })
    child.stderr.on("data", (chunk) => {
      output += chunk
    })
    child.on("error", reject)
    child.on("close", (code) => resolve({ code: code ?? 1, output }))
  })
}

describe("esbuild", () => {
  it("bundles a .sql import into JavaScript that runs without the analyzer or the analysis database", async () => {
    const project = tempProject({
      schemaSql: "create table accounts (id integer primary key, name text not null);\n"
    })

    projects.push(project)
    const sql = "select id, name from accounts where id = :id\n"
    writeFileSync(join(project.dir, "find_user.sql"), sql)
    writeFileSync(
      join(project.dir, "app.ts"),
      `import findUser from "./find_user.sql"\nexport default findUser\n`
    )

    const packageDir = join(project.dir, "node_modules/@chr33s/effected-reylo")
    unlinkSync(packageDir)
    mkdirSync(packageDir, { recursive: true })
    cpSync(join(workspace, "dist"), join(packageDir, "dist"), { recursive: true })
    cpSync(join(workspace, "package.json"), join(packageDir, "package.json"))

    const pluginModule = await loadPlugin()

    const outfile = join(project.dir, "app.js")
    await esbuild.build({
      absWorkingDir: project.dir,
      entryPoints: ["app.ts"],
      bundle: true,
      platform: "node",
      format: "esm",
      outfile,
      plugins: [pluginModule.default()],
      external: ["effect", "@effect/sql-sqlite-node", "@chr33s/effected-reylo"],
      logLevel: "silent"
    })
    await releaseAnalysis()
    const bundled = readFileSync(outfile, "utf8")
    assert.match(bundled, /from "@chr33s\/effected-reylo\/runtime"/)
    assert.doesNotMatch(bundled, /@reylosql|engine\.wasm|vendor\/reylo/)
    assert.doesNotMatch(
      readFileSync(join(packageDir, "dist/runtime.js"), "utf8"),
      /@reylosql|engine\.wasm|vendor\/reylo|from "node:|\bBuffer\b/
    )

    const runtime = join(project.dir, "run.db")
    const database = new DatabaseSync(runtime)
    database.exec(
      "create table accounts (id integer primary key, name text not null); insert into accounts (id, name) values (1, 'Ada');"
    )
    database.close()
    unlinkSync(project.db)

    writeFileSync(
      join(project.dir, "preload.mjs"),
      `
import fs from "node:fs"
const log = process.env.TRACE_FILE
let noting = false
const note = (path) => {
  if (noting) return
  noting = true
  try { fs.appendFileSync(log, String(path) + "\\n") } finally { noting = false }
}
for (const name of ["openSync", "readFileSync", "existsSync", "statSync"]) {
  const original = fs[name]
  fs[name] = function (path, ...args) {
    if (typeof path === "string" || path instanceof URL) note(path)
    return original.call(this, path, ...args)
  }
}
`
    )
    writeFileSync(
      join(project.dir, "run.mjs"),
      `
import findUser from "./app.js"
import { Effect } from "effect"
import { SqliteClient } from "@effect/sql-sqlite-node"
const row = await Effect.runPromise(findUser({ id: 1n }).pipe(Effect.provide(SqliteClient.layer({ filename: process.env.APP_DB, disableWAL: true }))))
console.log(JSON.stringify(row, (_, value) => typeof value === "bigint" ? String(value) : value))
`
    )
    const trace = join(project.dir, "trace.txt")
    writeFileSync(trace, "")

    const child = await run(
      process.execPath,
      [
        "--import",
        pathToFileURL(join(project.dir, "preload.mjs")).href,
        join(project.dir, "run.mjs")
      ],
      project.dir,
      {
        ...process.env,
        TRACE_FILE: trace,
        APP_DB: runtime
      }
    )

    assert.equal(child.code, 0, child.output)
    assert.match(child.output, /Ada/)
    assert.match(child.output, /"id":"1"/)
    const traced = readFileSync(trace, "utf8")
    assert.doesNotMatch(traced, /engine\.wasm/)
    assert.equal(traced.includes(project.db), false)
  })

  it("fails the build when a statement cannot be analyzed", async () => {
    const project = tempProject({
      schemaSql: "create table accounts (id integer primary key);\n"
    })

    projects.push(project)
    writeFileSync(join(project.dir, "bad.sql"), "select missing from accounts\n")
    writeFileSync(join(project.dir, "bad.ts"), `import bad from "./bad.sql"\nexport default bad\n`)

    const pluginModule = await loadPlugin()

    await assert.rejects(
      () =>
        esbuild.build({
          absWorkingDir: project.dir,
          entryPoints: ["bad.ts"],
          bundle: true,
          platform: "node",
          format: "esm",
          outfile: join(project.dir, "bad.js"),
          plugins: [pluginModule.default()],
          external: ["effect", "@effect/sql-sqlite-node", "@chr33s/effected-reylo"],
          logLevel: "silent"
        }),
      /missing/
    )
  })

  it("imports one query whose inferred types, excess-row check, and validation join the caller transaction", async () => {
    const project = tempProject({
      schemaSql: `
        create table people (
          id integer primary key,
          name text not null,
          bio text
        );
        create table notes (
          id integer primary key,
          note text not null
        );
      `
    })

    projects.push(project)
    const sql = "select id, name, bio from people where id = :id\n"
    writeFileSync(join(project.dir, "find_person.sql"), sql)
    writeFileSync(
      join(project.dir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            strict: true,
            noEmit: true,
            module: "nodenext",
            moduleResolution: "nodenext",
            target: "es2023",
            skipLibCheck: true
          },
          contentMappers: [{ package: "@chr33s/effected-reylo", extensions: [".sql"] }],
          include: ["*.ts", "*.sql"]
        },
        null,
        2
      )
    )
    writeFileSync(
      join(project.dir, "app.ts"),
      `
import findPerson, { Input, Row } from "./find_person.sql"
export { Input, Row }
export default findPerson
`
    )
    writeFileSync(
      join(project.dir, "types.ts"),
      `
import { Effect, Option } from "effect"
import findPerson, { Input, Row } from "./find_person.sql"

const input: (typeof Input)["Type"] = { id: 1n }
const row: (typeof Row)["Type"] = { id: 1n, name: "Ada", bio: null }
type Found = Effect.Success<ReturnType<typeof findPerson>>
const found: Option.Option<(typeof Row)["Type"]> = null as unknown as Found
void input
void row
void found
`
    )
    const tsc = resolveNodeModule("typescript/bin/tsc")

    const good = await run(
      process.execPath,
      [tsc, "--runExternalCode", "--pretty", "false"],
      project.dir,
      process.env
    )

    assert.equal(good.code, 0, good.output)

    writeFileSync(
      join(project.dir, "bad.ts"),
      `
import { Row } from "./find_person.sql"
const wrongId: (typeof Row)["Type"] = { id: 1, name: "Ada", bio: null }
const wrongName: (typeof Row)["Type"] = { id: 1n, name: null, bio: null }
void wrongId
void wrongName
`
    )

    const bad = await run(
      process.execPath,
      [tsc, "--runExternalCode", "--pretty", "false"],
      project.dir,
      process.env
    )

    assert.notEqual(bad.code, 0, bad.output)
    assert.match(bad.output, /bad\.ts/)
    assert.match(bad.output, /bigint/)
    assert.match(bad.output, /null/)
    unlinkSync(join(project.dir, "bad.ts"))

    const packageDir = join(project.dir, "node_modules/@chr33s/effected-reylo")
    unlinkSync(packageDir)
    mkdirSync(packageDir, { recursive: true })
    cpSync(join(workspace, "dist"), join(packageDir, "dist"), { recursive: true })
    cpSync(join(workspace, "package.json"), join(packageDir, "package.json"))

    const pluginModule = await loadPlugin()

    const outfile = join(project.dir, "app.js")
    await esbuild.build({
      absWorkingDir: project.dir,
      entryPoints: ["app.ts"],
      bundle: true,
      platform: "node",
      format: "esm",
      outfile,
      plugins: [pluginModule.default()],
      external: ["effect", "@effect/sql-sqlite-node", "@chr33s/effected-reylo"],
      logLevel: "silent"
    })
    await releaseAnalysis()
    const bundled = readFileSync(outfile, "utf8")
    assert.match(bundled, /cardinality: "maybeOne"/)
    assert.match(bundled, /id: Integer, name: Text, bio: Schema\.NullOr\(Text\)/)
    assert.doesNotMatch(bundled, /@reylosql|engine\.wasm|vendor\/reylo/)

    const loaded = await loadBundle<
      { readonly id: bigint | number },
      { readonly id: bigint; readonly name: string; readonly bio: string | null }
    >(outfile)

    const findPerson = loaded.default

    const agreed = await Effect.runPromise(
      provideDb(
        project.db,
        Effect.gen(function* () {
          const sql = yield* SqliteClient.SqliteClient

          return yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`insert into people (id, name, bio) values (1, 'Ada', null)`
              const outsider = new DatabaseSync(project.db, { readOnly: true, timeout: 5000 })

              const hidden = outsider.prepare("select count(*) as n from people").get()

              outsider.close()
              const found = yield* findPerson({ id: 1n })

              const raw = yield* sql
                .withoutTransforms()
                .unsafe("select id, name, bio from people where id = ?", [1n])
                .pipe(Effect.provideService(SqlClient.SafeIntegers, true))

              return { hidden: hidden?.n, found, raw: raw[0] }
            })
          )
        })
      )
    )

    assert.equal(agreed.hidden, 0)
    assert.equal(Option.isSome(agreed.found), true)

    if (Option.isSome(agreed.found)) {
      assert.equal(agreed.found.value.id, 1n)
      assert.equal(Predicate.isBigInt(agreed.found.value.id), true)
      assert.equal(agreed.found.value.name, "Ada")
      assert.equal(agreed.found.value.bio, null)

      const decoded = Schema.decodeExit(loaded.Row)(agreed.raw)

      assert.equal(Exit.isSuccess(decoded), true)

      if (Exit.isSuccess(decoded)) {
        assert.deepEqual(decoded.value, agreed.found.value)
      }
    }

    const committed = new DatabaseSync(project.db, { readOnly: true })
    assert.equal(committed.prepare("select name from people where id = 1").get()?.name, "Ada")
    committed.close()

    const drift = tempProject({
      schemaSql: "create table people (id integer, name text, bio text);"
    })

    projects.push(drift)

    const excess = await failure(
      provideDb(
        drift.db,
        Effect.gen(function* () {
          const sql = yield* SqliteClient.SqliteClient
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`insert into people (id, name, bio) values (1, 'Ada', null)`
              yield* sql`insert into people (id, name, bio) values (1, 'Grace', 'x')`
              const outsider = new DatabaseSync(drift.db, { readOnly: true, timeout: 5000 })

              const hidden = outsider.prepare("select count(*) as n from people").get()

              outsider.close()
              assert.equal(hidden?.n, 0)
              yield* findPerson({ id: 1n })
            })
          )
        })
      )
    )

    assert.ok(Predicate.isTagged(excess, "CardinalityError"), JSON.stringify(excess))
    assert.equal(excess.expected, "maybeOne")
    assert.equal(excess.received, 2)
    const rolled = new DatabaseSync(drift.db, { readOnly: true })
    assert.equal(rolled.prepare("select count(*) as n from people").get()?.n, 0)
    rolled.close()

    const invalid = await failure(
      provideDb(
        project.db,
        Effect.gen(function* () {
          const sql = yield* SqliteClient.SqliteClient
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`insert into notes (id, note) values (1, 'gone')`
              yield* findPerson({ id: 1 })
            })
          )
        })
      )
    )

    assert.equal(Schema.isSchemaError(invalid), true)
    const kept = new DatabaseSync(project.db, { readOnly: true })
    assert.equal(kept.prepare("select count(*) as n from notes").get()?.n, 0)
    assert.equal(kept.prepare("select name from people where id = 1").get()?.name, "Ada")
    kept.close()
  })

  it("typechecks and bundles against a database a migration just created", async () => {
    const project = tempProject()
    projects.push(project)
    const migration = "create table accounts (id integer primary key, name text not null);\n"
    mkdirSync(join(project.dir, "migrations"))
    writeFileSync(join(project.dir, "migrations/001_accounts.sql"), migration)
    const database = new DatabaseSync(project.db)
    database.exec(readFileSync(join(project.dir, "migrations/001_accounts.sql"), "utf8"))
    database.close()
    assert.equal(readFileSync(join(project.dir, ".reylo.yaml"), "utf8").includes("schema:"), false)

    writeFileSync(
      join(project.dir, "find_account.sql"),
      "select id, name from accounts where id = :id\n"
    )
    writeFileSync(
      join(project.dir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            strict: true,
            noEmit: true,
            module: "nodenext",
            moduleResolution: "nodenext",
            target: "es2023",
            skipLibCheck: true
          },
          contentMappers: [{ package: "@chr33s/effected-reylo", extensions: [".sql"] }],
          include: ["app.ts", "find_account.sql"]
        },
        null,
        2
      )
    )
    writeFileSync(
      join(project.dir, "app.ts"),
      `
import findAccount, { Row } from "./find_account.sql"
const row: (typeof Row)["Type"] = { id: 1n, name: "Ada" }
void row
export default findAccount
`
    )
    const tsc = resolveNodeModule("typescript/bin/tsc")

    const checked = await run(
      process.execPath,
      [tsc, "--runExternalCode", "--pretty", "false"],
      project.dir,
      process.env
    )

    assert.equal(checked.code, 0, checked.output)

    const packageDir = join(project.dir, "node_modules/@chr33s/effected-reylo")
    unlinkSync(packageDir)
    mkdirSync(packageDir, { recursive: true })
    cpSync(join(workspace, "dist"), join(packageDir, "dist"), { recursive: true })
    cpSync(join(workspace, "package.json"), join(packageDir, "package.json"))

    const pluginModule = await loadPlugin()

    const outfile = join(project.dir, "app.js")
    await esbuild.build({
      absWorkingDir: project.dir,
      entryPoints: ["app.ts"],
      bundle: true,
      platform: "node",
      format: "esm",
      outfile,
      plugins: [pluginModule.default()],
      external: ["effect", "@effect/sql-sqlite-node", "@chr33s/effected-reylo"],
      logLevel: "silent"
    })
    await releaseAnalysis()
    const bundled = readFileSync(outfile, "utf8")
    assert.match(bundled, /cardinality: "maybeOne"/)
    assert.match(bundled, /id: Integer, name: Text\b/)
    assert.doesNotMatch(bundled, /@reylosql|engine\.wasm|vendor\/reylo/)
    assert.equal(bundled.includes(project.db), false)

    const seeded = new DatabaseSync(project.db)
    seeded.prepare("insert into accounts (id, name) values (?, ?)").run(1n, "Ada")
    seeded.close()

    const loaded = await loadBundle<
      { readonly id: bigint },
      { readonly id: bigint; readonly name: string }
    >(outfile)

    const found = await Effect.runPromise(provideDb(project.db, loaded.default({ id: 1n })))
    assert.equal(Option.isSome(found), true)

    if (Option.isSome(found)) {
      assert.equal(found.value.id, 1n)
      assert.equal(found.value.name, "Ada")
    }
  })
})
