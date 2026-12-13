import assert from "node:assert/strict"
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import type { FSWatcher } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, describe, it } from "node:test"
import { DatabaseSync } from "node:sqlite"
import { Effect, Latch } from "effect"
import { exclusive, host } from "../tooling/dist/host.js"
import { AnalysisOwner } from "../tooling/dist/vite-owner.js"
import { until } from "./vite-helpers.ts"

const dirs: Array<string> = []

const countWatchers = () =>
  process.getActiveResourcesInfo().filter((name) => name === "FSEventWrap").length

after(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true })
  }
})

type OwnerProject = {
  readonly dir: string
  readonly query: string
}

function project(): OwnerProject {
  // Canonical paths: macOS's tmpdir is a symlink, which watch events would report the other way.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "reylo-owner-")))

  dirs.push(dir)
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", type: "module" }))
  writeFileSync(join(dir, ".reylo.yaml"), "direct_url: file:./dev.db\n")
  const database = new DatabaseSync(join(dir, "dev.db"))

  database.exec("create table t (id integer primary key);")
  database.close()
  const query = join(dir, "query.sql")

  writeFileSync(query, "select 'token_v1_alpha' as token from t\n")

  return { dir, query }
}

/** Hold the engine lock until the returned function is called. */
async function holdGate(): Promise<() => Promise<void>> {
  const acquired = host.runSync(Latch.make(false))
  const released = host.runSync(Latch.make(false))

  const blocking = host.runPromise(exclusive(Effect.andThen(acquired.open, released.await)))

  await host.runPromise(acquired.await)

  return () => {
    host.runSync(released.open)

    return blocking
  }
}

describe("analysis owner", () => {
  it("flushes query changes while unrelated filesystem events continue", async () => {
    const { dir, query } = project()
    const owner = new AnalysisOwner(true)
    const invalidated: Array<string> = []

    owner.invalidate = (paths) => invalidated.push(...paths)
    let noise: ReturnType<typeof setInterval> | undefined

    try {
      await owner.compile(query)
      writeFileSync(query, "select 'token_v2_beta' as token from t\n")
      owner.note(query)
      noise = setInterval(() => owner.note(join(dir, "server.log")), 5)
      await until("query invalidation during continuous writes", () => invalidated.includes(query))
      assert.match((await owner.compile(query)).emitted.code, /token_v2_beta/)
    } finally {
      clearInterval(noise)
      await owner.close()
    }
  })

  it("rechecks DDL and republishes SQL that changed between emission and its catalog read", async (t) => {
    const { dir, query } = project()
    const database = new DatabaseSync(join(dir, "dev.db"))
    const owner = new AnalysisOwner(false)
    const original = fs.readFile
    let reads = 0
    // Set once the first compile settles, so the edit lands on the second compile's third read.
    let editAt = Number.POSITIVE_INFINITY

    writeFileSync(query, "select * from t\n")

    // The owner reads SQL initially, before emission, and immediately after it. The third read
    // is the one after emission: land DDL there in the first compile, and an edit in the second.
    // SAFETY: the mock forwards every call to the original `readFile`, so it has that signature.
    const read = t.mock.method(fs, "readFile", ((...args: Parameters<typeof original>) => {
      if (args[0] === query) {
        reads++

        if (reads === 3) {
          database.exec("alter table t add added_column text;")
        }

        if (reads === editAt) {
          writeFileSync(query, "select id from t\n")
        }
      }

      return original(...args)
    }) as typeof original)

    syncBuiltinESMExports()

    try {
      const compiled = await owner.compile(query)

      assert.ok(reads >= 3, "DDL must run at the emission boundary")
      assert.equal(compiled.emitted.ok, true)
      assert.match(compiled.emitted.code, /added_column/)

      editAt = reads + 3
      const republished = await owner.compile(query)

      assert.ok(reads > editAt, "the edit must land after emission and be read again")
      assert.equal(republished.emitted.ok, true)
      assert.doesNotMatch(republished.emitted.code, /export const Row = .*added_column/)
      assert.match(republished.emitted.code, /select id from t/)
    } finally {
      read.mock.restore()
      syncBuiltinESMExports()
      await owner.close()
      database.close()
    }
  })

  it("closes and reports failed watchers and can recreate them", async (t) => {
    const { query } = project()
    const owner = new AnalysisOwner(true)
    const watchers: Array<FSWatcher> = []
    const original = fs.watch

    const watch = t.mock.method(fs, "watch", (...args: Parameters<typeof original>) => {
      const watcher = original(...args)

      watchers.push(watcher)

      return watcher
    })

    const warning = t.mock.method(process, "emitWarning", () => undefined)

    syncBuiltinESMExports()

    try {
      await owner.compile(query)
      const failed = watchers[0]

      assert.ok(failed)
      const close = t.mock.method(failed, "close")

      failed.emit("error", new Error("EMFILE: too many open files"))
      // The watch stream fails on the next tick; its finalizer closes the watcher and it warns once.
      await until("failed watcher closed", () => close.mock.callCount() === 1)
      await until("watch failure reported", () => warning.mock.callCount() === 1)
      assert.equal(close.mock.callCount(), 1)
      assert.equal(warning.mock.callCount(), 1)
      assert.match(String(warning.mock.calls[0]?.arguments[0]), /EMFILE/)
      const count = watchers.length

      assert.equal((await owner.compile(query)).emitted.ok, true)
      assert.ok(watchers.length > count, "the failed watcher must be replaced")
    } finally {
      watch.mock.restore()
      syncBuiltinESMExports()
      await owner.close()
    }
  })

  it("invalidates loaded queries when another compile observes SQLite DDL", async () => {
    const { dir, query } = project()
    const nextQuery = join(dir, "next.sql")
    const database = new DatabaseSync(join(dir, "dev.db"))
    const owner = new AnalysisOwner(true)
    const invalidated: Array<string> = []

    owner.invalidate = (paths) => invalidated.push(...paths)
    writeFileSync(query, "select * from t\n")
    writeFileSync(nextQuery, "select * from t where id = :id\n")

    try {
      const first = await owner.compile(query)

      assert.equal(first.emitted.ok, true)
      assert.doesNotMatch(first.emitted.code, /added_column/)
      database.exec("alter table t add added_column text;")
      const second = await owner.compile(nextQuery)

      assert.equal(second.emitted.ok, true)
      assert.match(second.emitted.code, /added_column/)
      await until("previous query invalidation", () => invalidated.includes(query))
      const refreshed = await owner.compile(query)

      assert.match(refreshed.emitted.code, /added_column/)
    } finally {
      await owner.close()
      database.close()
    }
  })

  it("discovers adjacent configuration and shares ownership without a package.json", async () => {
    const { dir, query } = project()
    const nextQuery = join(dir, "next.sql")
    const owner = new AnalysisOwner(true)
    const invalidated: Array<string> = []

    rmSync(join(dir, "package.json"))
    writeFileSync(nextQuery, "select id from t\n")
    owner.invalidate = (paths) => invalidated.push(...paths)

    try {
      assert.equal((await owner.compile(query)).emitted.ok, true)
      assert.equal((await owner.compile(nextQuery)).emitted.ok, true)
      // Reopen through the catalog watcher as well as through compile().
      await owner.releaseIteration()
      const database = new DatabaseSync(join(dir, "dev.db"))

      database.exec("alter table t add added_column text;")
      database.close()
      await until(
        "both standalone queries invalidated",
        () => invalidated.includes(query) && invalidated.includes(nextQuery)
      )
      assert.equal((await owner.compile(nextQuery)).emitted.ok, true)
    } finally {
      await owner.close()
    }
  })

  it("recovers when a missing explicit schema outside the package appears", async () => {
    const { dir, query } = project()
    const external = realpathSync(mkdtempSync(join(tmpdir(), "reylo-schema-")))

    dirs.push(external)
    const schema = join(external, "nested/schema.sql")
    const owner = new AnalysisOwner(true)
    const invalidated: Array<string> = []

    owner.invalidate = (paths) => invalidated.push(...paths)
    writeFileSync(
      join(dir, ".reylo.yaml"),
      `schema: ${JSON.stringify(schema)}\ndirect_url: file:./unused.db\n`
    )

    try {
      const first = await owner.compile(query)

      assert.equal(first.emitted.ok, false)
      assert.match(first.emitted.diagnostics[0]?.message ?? "", /does not exist/)
      mkdirSync(dirname(schema))
      writeFileSync(schema, "create table t (id integer primary key);\n")
      await until("external schema creation invalidates query", () => invalidated.includes(query))
      assert.equal((await owner.compile(query)).emitted.ok, true)
    } finally {
      await owner.close()
    }
  })

  it("retries failed session initialization after an environment file is repaired", async () => {
    const { dir, query } = project()
    const owner = new AnalysisOwner(false)
    const env = join(dir, ".env")

    writeFileSync(join(dir, ".reylo.yaml"), 'direct_url: "${REYLO_OWNER_FIXTURE_URL}"\n')
    mkdirSync(env)

    try {
      await assert.rejects(() => owner.compile(query), /EISDIR/)
      rmSync(env, { recursive: true })
      writeFileSync(env, "REYLO_OWNER_FIXTURE_URL=file:./dev.db\n")
      const compiled = await owner.compile(query)

      assert.equal(compiled.emitted.ok, true)
    } finally {
      await owner.close()
    }
  })

  it("does not publish SQL that changed while analysis was queued", async () => {
    const { dir, query } = project()
    const owner = new AnalysisOwner(false)

    try {
      const first = await owner.compile(query)

      assert.match(first.emitted.code, /token_v1_alpha/)
      const unlock = await holdGate()
      const pending = owner.compile(query)

      writeFileSync(query, "select 'token_v2_beta' as token from t\n")
      const finished = unlock()
      const second = await pending

      assert.match(second.emitted.code, /token_v2_beta/)
      assert.doesNotMatch(second.emitted.code, /token_v1_alpha/)
      await finished
    } finally {
      await owner.close()
      await owner.close()
    }

    assert.equal(dir.length > 0, true)
  })

  it("waits for accepted analysis before close and keeps another owner usable", async () => {
    const firstProject = project()
    const secondProject = project()
    const first = new AnalysisOwner(true)
    const second = new AnalysisOwner(false)

    const before = countWatchers()

    await first.compile(firstProject.query)
    await second.compile(secondProject.query)
    const unlock = await holdGate()
    const pending = first.compile(firstProject.query)
    let closed = false

    const closing = first.close().then(() => {
      closed = true
    })

    await new Promise((resolve) => {
      setTimeout(resolve, 50)
    })
    assert.equal(closed, false)
    const finished = unlock()

    await pending
    await closing
    await finished
    await new Promise((resolve) => {
      setImmediate(resolve)
    })
    assert.equal(
      countWatchers(),
      before,
      "close must release watchers after pending analysis settles"
    )
    await first.close()
    const still = await second.compile(secondProject.query)

    assert.equal(still.emitted.ok, true)
    await second.close()
    await assert.rejects(() => first.compile(firstProject.query), /closed/)
  })

  it("moves queries to a nested project file written after they compiled", async () => {
    const root = project()
    const nested = join(root.dir, "nested")
    const owner = new AnalysisOwner(true)
    const invalidated: Array<string> = []

    owner.invalidate = (paths) => invalidated.push(...paths)
    mkdirSync(nested)
    const query = join(nested, "query.sql")

    writeFileSync(query, "select id from t\n")
    const database = new DatabaseSync(join(nested, "nested.db"))

    database.exec("create table t (id text not null);")
    database.close()

    try {
      const first = await owner.compile(query)

      assert.equal(first.sqlite, join(root.dir, "dev.db"))
      writeFileSync(join(nested, ".reylo.yaml"), "direct_url: file:./nested.db\n")
      await until("a nested project file must invalidate", () => invalidated.includes(query))
      const second = await owner.compile(query)

      assert.equal(second.sqlite, join(nested, "nested.db"))
      assert.equal(second.emitted.ok, true)
      assert.notEqual(second.emitted.code, first.emitted.code)
    } finally {
      await owner.close()
    }
  })

  it("rediscovers external configuration when its database changes", async () => {
    const queries = project()
    const config = project()
    const configPath = join(config.dir, ".reylo.yaml")
    const previousConfig = process.env.REYLO_CONFIG
    const owner = new AnalysisOwner(true)
    const invalidated: Array<string> = []

    process.env.REYLO_CONFIG = configPath
    owner.invalidate = (paths) => invalidated.push(...paths)
    writeFileSync(queries.query, "select id from t\n")
    const database = new DatabaseSync(join(config.dir, "next.db"))

    database.exec("create table t (id text not null);")
    database.close()

    try {
      const first = await owner.compile(queries.query)

      assert.equal(first.sqlite, join(config.dir, "dev.db"))
      writeFileSync(configPath, "direct_url: file:./next.db\n")
      owner.note(configPath)
      const deadline = Date.now() + 8000

      while (!invalidated.includes(queries.query) && Date.now() < deadline) {
        await new Promise((resolve) => {
          setTimeout(resolve, 20)
        })
      }

      assert.ok(invalidated.includes(queries.query), "external config must invalidate the query")
      const second = await owner.compile(queries.query)

      assert.equal(second.sqlite, join(config.dir, "next.db"))
      assert.equal(second.emitted.ok, true)
      assert.notEqual(second.emitted.code, first.emitted.code)
    } finally {
      await owner.close()

      if (previousConfig === undefined) {
        delete process.env.REYLO_CONFIG
      } else {
        process.env.REYLO_CONFIG = previousConfig
      }
    }
  })
})
