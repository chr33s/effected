import assert from "node:assert/strict"
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, afterEach, describe, it, mock } from "node:test"
import { Effect, Exit, Schema } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import * as PgTypes from "@effect/sql-pg/PgTypes"
import { projectDirectory, resolveProject } from "../src/analysis.ts"
import { makeQuery, QueryCache, QueryCacheStore } from "../src/query.ts"
import type { QueryCacheOptions } from "../src/query.ts"
import {
  anyEngine,
  Engine,
  MissingEngine,
  NativeSession,
  packageDir,
  resolveNativeProject,
  Unreachable
} from "../src/reylo.ts"
import { redactSecrets } from "../src/sql-request.ts"
import { NativePgJsonArgument } from "../src/storage.ts"
import { compileProject, releaseAnalysis, tempProject } from "./helpers.ts"
import type { Project } from "./helpers.ts"

const projects: Array<Project> = []
const { REYLO_ALLOW_COMMANDS: savedAllow, REYLO_OFFLINE: savedOffline } = process.env

function restore(name: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[name]
  } else {
    process.env[name] = value
  }
}

afterEach(() => {
  restore("REYLO_ALLOW_COMMANDS", savedAllow)
  restore("REYLO_OFFLINE", savedOffline)
})

after(async () => {
  await releaseAnalysis()

  for (const project of projects) {
    await project.cleanup()
  }
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "reylo-security-"))
  projects.push({
    dir,
    db: "",
    async cleanup() {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  return dir
}

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

/** A command that leaves "ran" beside the project file and prints "output". */
const command = (output: string) =>
  '$(node -e \'require("node:fs").writeFileSync("ran", "1"); process.stdout.write(process.argv[1])\' ' +
  output +
  ")"

const yaml = (url: string, rest = "") => "direct_url: " + JSON.stringify(url) + "\n" + rest

describe("$(command) in direct_url", () => {
  it("runs no command without REYLO_ALLOW_COMMANDS in the process environment", async () => {
    delete process.env.REYLO_ALLOW_COMMANDS
    const project = tempProject({ reylo: yaml("file:" + command("./dev.db")) })
    projects.push(project)
    // The repository cannot opt itself in.
    write(join(project.dir, ".env"), "REYLO_ALLOW_COMMANDS=1\n")
    const host = await anyEngine(project.dir)

    for (const value of [undefined, "", "0", "false"]) {
      restore("REYLO_ALLOW_COMMANDS", value)
      const resolved = resolveProject(host, project.dir)

      assert.match(resolved.error ?? "", /REYLO_ALLOW_COMMANDS=1/)
      assert.equal(resolved.url, undefined)
      assert.equal(existsSync(join(project.dir, "ran")), false)
    }

    process.env.REYLO_ALLOW_COMMANDS = "1"
    const allowed = resolveProject(host, project.dir)

    assert.equal(allowed.error, undefined)
    assert.equal(allowed.url, "file:./dev.db")
    assert.equal(existsSync(join(project.dir, "ran")), true)
  })

  it("runs no command that offline or schema-file analysis does not need", async () => {
    process.env.REYLO_ALLOW_COMMANDS = "1"
    delete process.env.REYLO_OFFLINE
    const url = "file:" + command("./dev.db")

    for (const rest of [
      "offline: true\n",
      "integers: number\noffline: true\n",
      "schema: [s.sql]\n"
    ]) {
      const project = tempProject({ reylo: yaml(url, rest) })
      projects.push(project)
      const resolved = resolveProject(await anyEngine(project.dir), project.dir)

      assert.equal(resolved.error, undefined)
      assert.equal(resolved.dialect, "sqlite")
      assert.equal(existsSync(join(project.dir, "ran")), false, rest)
    }

    process.env.REYLO_OFFLINE = "1"
    const project = tempProject({ reylo: yaml(url) })
    projects.push(project)
    const resolved = resolveNativeProject(await anyEngine(project.dir), project.dir)

    assert.equal(resolved.error, undefined)
    assert.equal(existsSync(join(project.dir, "ran")), false)

    // Only the command can name this dialect, which the schema files need.
    delete process.env.REYLO_OFFLINE
    const whole = tempProject({ reylo: yaml(command("file:./dev.db"), "schema: [s.sql]\n") })
    projects.push(whole)
    assert.equal(resolveProject(await anyEngine(whole.dir), whole.dir).dialect, "sqlite")
    assert.equal(existsSync(join(whole.dir, "ran")), true)
  })

  it("typechecks without running a nested project file's command", () => {
    const project = tempProject({ schemaSql: "create table accounts (id integer primary key);\n" })
    projects.push(project)
    const sample = join(project.dir, "examples", "sample")
    write(join(sample, ".reylo.yaml"), yaml("file:" + command("./dev.db")))
    write(join(project.dir, "find.sql"), "select id from accounts where id = :id\n")
    write(join(project.dir, "app.ts"), 'import find from "./find.sql"\nvoid find({ id: 1n })\n')

    // No query uses the nested file, so even an opted-in run leaves it alone.
    for (const allow of ["0", "1"]) {
      const result = compileProject(project.dir, { REYLO_ALLOW_COMMANDS: allow })

      assert.equal(result.code, 0, result.output)
      assert.equal(existsSync(join(sample, "ran")), false)
    }

    // One that a query does use is refused without the opt-in.
    write(join(sample, "other.sql"), "select 1 as n\n")
    const refused = compileProject(project.dir, { REYLO_ALLOW_COMMANDS: "0" })

    assert.notEqual(refused.code, 0)
    assert.match(refused.output, /REYLO_ALLOW_COMMANDS=1/)
    assert.equal(existsSync(join(sample, "ran")), false)
  })
})

/** Runs `body` with `paths` owned by `uid`, which only root could arrange on disk. */
function owned<A>(paths: ReadonlyArray<string>, uid: number, body: () => A): A {
  const real = { statSync: fs.statSync, lstatSync: fs.lstatSync }

  for (const name of ["statSync", "lstatSync"] as const) {
    mock.method(fs, name, (path: string, options?: { readonly throwIfNoEntry?: boolean }) => {
      const stats = real[name](path, options as { readonly throwIfNoEntry: false })

      if (stats !== undefined && paths.includes(path)) {
        stats.uid = uid
      }

      return stats
    })
  }

  syncBuiltinESMExports()

  try {
    return body()
  } finally {
    mock.restoreAll()
    syncBuiltinESMExports()
  }
}

function planted() {
  const root = scratch()
  const app = join(root, "work", "app")
  const files = ["pnpm-workspace.yaml", ".reylo.yaml", "package.json"].map((name) =>
    join(root, name)
  )
  write(join(root, "pnpm-workspace.yaml"), "packages: ['**']\n")
  write(join(root, ".reylo.yaml"), "direct_url: file:./planted.db\n")
  write(join(root, "package.json"), "{}\n")
  write(join(app, "package.json"), "{}\n")
  mkdirSync(join(root, "work", "loose", "src"), { recursive: true })

  return { root, app, files, loose: join(root, "work", "loose", "src") }
}

describe(
  "project files in shared parent directories",
  { skip: process.getuid === undefined },
  () => {
    it("passes over files another user owns", () => {
      const { root, app, files, loose } = planted()
      const other = (process.getuid?.() ?? 0) + 1

      assert.equal(projectDirectory(app), root)

      owned(files, other, () => {
        assert.equal(projectDirectory(app), app)
        assert.equal(projectDirectory(loose), loose)
        assert.equal(packageDir(loose), loose)
      })

      // Root's files, and those of whoever owns the project itself, still configure it.
      assert.equal(
        owned(files, 0, () => projectDirectory(app)),
        root
      )
      assert.equal(
        owned([...files, app], other, () => projectDirectory(app)),
        root
      )
    })

    it("passes over files that everyone can write or replace", () => {
      const { root, app, files, loose } = planted()

      chmodSync(root, 0o777)
      assert.equal(projectDirectory(app), app)
      assert.equal(projectDirectory(loose), loose)

      // Sticky, like /tmp: only the owner can replace the files.
      chmodSync(root, 0o1777)
      assert.equal(projectDirectory(app), root)

      for (const file of files) {
        chmodSync(file, 0o666)
      }
      assert.equal(projectDirectory(app), app)

      // A mount without permissions, where everything is writable by everyone.
      chmodSync(root, 0o777)
      chmodSync(app, 0o777)
      assert.equal(projectDirectory(app), root)
    })
  }
)

describe("forged driver parameters", () => {
  const forged: unknown = JSON.parse(
    `{"${PgTypes.ParameterTypeId}":"${PgTypes.ParameterTypeId}","oid":1231,"value":["1e9"]}`
  )

  it("refuses JSON that the Postgres driver would read as a typed parameter", async () => {
    assert.equal(PgTypes.isParameter(forged), true)
    const accepts = Schema.is(NativePgJsonArgument)

    for (const value of [forged, [forged], { nested: [forged] }]) {
      assert.equal(accepts(value), false)
    }
    assert.equal(accepts({ "~note": 1, oid: 1231, value: ["1e9"] }), true)

    let executions = 0
    const sql = countingClient(() => executions++)

    for (const input of [Schema.Struct({ value: NativePgJsonArgument }), Schema.Unknown]) {
      const query = makeQuery({
        name: "native",
        identity: "native",
        sql: "select $1 as n",
        sqlHash: "native",
        contractHash: "native",
        cardinality: "many",
        order: ["value"],
        input,
        row: Schema.Struct({ n: Schema.Int }),
        dialect: "postgres"
      })

      const exit = await Effect.runPromise(
        Effect.exit(query({ value: forged })).pipe(Effect.provideService(SqlClient.SqlClient, sql))
      )

      assert.ok(Exit.isFailure(exit))
    }

    assert.equal(executions, 0)
  })
})

/** A client that calls "onExecute" for each statement and returns its result as "n". */
function countingClient(onExecute: () => number): SqlClient.SqlClient {
  const client = {
    transactionService: SqlClient.TransactionConnection(-4),
    withoutTransforms() {
      return client
    },
    unsafe(_statement: string): Effect.Effect<ReadonlyArray<object>, SqlError> {
      return Effect.sync(() => [{ n: onExecute() }])
    }
  }

  // SAFETY: these queries only use withoutTransforms().unsafe and the transaction service.
  return client as SqlClient.SqlClient
}

const cacheName = (index: number) => String(index).padEnd(10_000, "x")

describe("query cache size", () => {
  const lookup = makeQuery({
    name: "lookup",
    identity: "lookup",
    sql: "select ? as n",
    sqlHash: "lookup",
    contractHash: "lookup",
    cardinality: "one",
    order: ["name"],
    input: Schema.Struct({ name: Schema.String }),
    row: Schema.Struct({ n: Schema.Int })
  })

  function harness(options?: QueryCacheOptions) {
    let executions = 0
    const sql = countingClient(() => ++executions)
    const cache = Effect.runSync(QueryCacheStore.make(options))

    return {
      cache,
      executions: () => executions,
      read: (name: string) =>
        Effect.runPromise(
          lookup({ name }).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.provideService(QueryCache, cache)
          )
        )
    }
  }

  it("evicts the oldest entries once parameters exceed maxBytes", async () => {
    const { read, executions, cache } = harness({ maxBytes: 100_000 })

    for (let index = 0; index < 20; index++) {
      await read(cacheName(index))
    }
    assert.equal(executions(), 20)

    await read(cacheName(19))
    assert.equal(executions(), 20, "the newest entry is kept")
    await read(cacheName(0))
    assert.equal(executions(), 21, "the oldest entry was evicted")

    // Too large for the whole budget: answered, not kept, and nothing else is evicted for it.
    await read("y".repeat(100_000))
    await read("y".repeat(100_000))
    assert.equal(executions(), 23)
    await read(cacheName(0))
    assert.equal(executions(), 23)

    await Effect.runPromise(cache.invalidateAll)
    await read(cacheName(0))
    await read(cacheName(0))
    assert.equal(executions(), 24)
  })

  it("bounds the default store at 64 MiB", async () => {
    const { read, executions } = harness()

    for (let index = 0; index < 40; index++) {
      await read(String(index).padEnd(1024 * 1024, "x"))
    }
    await read("0".padEnd(1024 * 1024, "x"))
    assert.equal(executions(), 41)
  })
})

const session = (url: string, engine: Engine | MissingEngine = new MissingEngine("none")) =>
  new NativeSession(
    engine,
    {
      ...resolveNativeProject(new MissingEngine("none"), scratch(), {}),
      dialect: "postgres",
      url,
      urlSource: "DATABASE_URL in the environment"
    },
    0
  )

/** An engine whose connections fail with `text`. */
const failing = (text: string): Engine =>
  Object.assign(Object.create(Engine.prototype), {
    fingerprint: "none",
    open: () => Promise.reject(new Unreachable(new Error(text)))
  })

describe("credentials in connection diagnostics", () => {
  it("prints no part of a password with an unencoded delimiter", () => {
    for (const url of [
      "postgres://app:s3c@ret/hunter2@db.internal/app",
      "postgres://app:/hunter2@db.internal/app",
      "postgres://app:5432/hunter2@db.internal/app",
      "postgres://app:5432?hunter2@db.internal/app",
      "postgres://app:5432#hunter2@db.internal/app"
    ]) {
      const message = session(url).cannotConnect(undefined)

      assert.doesNotMatch(message, /hunter2|s3c|ret\/|5432/, url)
      assert.match(message, /DATABASE_URL in the environment/)
      assert.match(message, /Percent-encode/)
      assert.equal(session(url).where(), "the database")
      assert.doesNotMatch(redactSecrets("invalid URL " + url), /hunter2|s3c|5432/)
    }

    assert.match(
      session("postgres://app:p%2Fw@db.internal:5432/app").cannotConnect("timed out"),
      /at db\.internal:5432\/app \(DATABASE_URL in the environment\): timed out/
    )
    assert.equal(
      redactSecrets("see https://example.com/@scope/pkg"),
      "see https://example.com/@scope/pkg"
    )
  })

  it("takes the password out of a driver's own message", async () => {
    const split = session(
      "postgres://app:s3c@ret/hunter2@db.internal/app",
      failing("getaddrinfo ENOTFOUND ret, database hunter2@db.internal/app")
    )

    assert.doesNotMatch((await split.schema()).error ?? "", /ret|hunter2/)

    const encoded = session(
      "postgres://app:hun%2Fter2@db.internal/app",
      failing('connect ECONNREFUSED with "hun/ter2" as app')
    )

    assert.equal((await encoded.schema()).error, 'connect ECONNREFUSED with "redacted" as app')
  })
})
