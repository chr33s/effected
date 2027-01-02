import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, it } from "node:test"
import { fileURLToPath } from "node:url"
import reyloVite from "../src/vite.ts"
import { AnalysisOwner } from "../src/vite-owner.ts"
import { emitModule, releaseAnalysis } from "./helpers.ts"

const dirs: Array<string> = []

function makeDir(prefix = "reylo-cache-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "cache-app", type: "module" }))
  return dir
}

function cacheKeyGenerator() {
  const plugin = reyloVite()
  let generator: ((mod: { readonly id: string }) => string | false | undefined) | undefined

  plugin.configureVitest?.({
    defineCacheKeyGenerator(fn) {
      generator = fn
    }
  })

  assert.ok(generator !== undefined)
  return generator
}

after(async () => {
  await releaseAnalysis()

  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("Vitest fsModuleCache key generator", () => {
  it("returns a stable composite key for schema projects and invalidates on every input change", () => {
    const dir = makeDir("reylo-vitest-key-")
    const migrations = join(dir, "migrations")
    mkdirSync(migrations, { recursive: true })
    const initialMigration = join(migrations, "001_init.sql")
    const configPath = join(dir, ".reylo.yaml")
    const envPath = join(dir, ".env")
    const queryPath = join(dir, "find.sql")

    writeFileSync(configPath, "schema:\n  - migrations/*.sql\ndirect_url: file:./unused.db\n")
    writeFileSync(initialMigration, "create table items (id integer primary key, a text);\n")
    writeFileSync(queryPath, "select id, a from items\n")

    const keyFor = cacheKeyGenerator()
    const virtualId = `\0effected-reylo-query:${queryPath}.js`

    const first = keyFor({ id: queryPath })
    assert.equal(typeof first, "string")
    assert.match(String(first), /^reylo:[0-9a-f]{64}$/u)
    assert.equal(keyFor({ id: virtualId }), first)
    assert.equal(keyFor({ id: queryPath }), first)

    // Non-SQL and asset imports stay unhandled.
    assert.equal(keyFor({ id: join(dir, "app.ts") }), undefined)
    assert.equal(keyFor({ id: `${queryPath}?raw` }), undefined)

    // Same-length overwrite inside the same tick must invalidate (racy-clean check).
    writeFileSync(initialMigration, "create table items (id integer primary key, b text);\n")
    const afterSameLengthEdit = keyFor({ id: queryPath })
    assert.equal(typeof afterSameLengthEdit, "string")
    assert.notEqual(afterSameLengthEdit, first)

    // Adding a migration to a globbed directory must invalidate.
    const secondMigration = join(migrations, "002_extra.sql")
    writeFileSync(secondMigration, "alter table items add column extra text;\n")
    const afterAdd = keyFor({ id: queryPath })
    assert.equal(typeof afterAdd, "string")
    assert.notEqual(afterAdd, afterSameLengthEdit)

    // Deleting a migration must invalidate.
    rmSync(secondMigration)
    const afterDelete = keyFor({ id: queryPath })
    assert.equal(typeof afterDelete, "string")
    assert.notEqual(afterDelete, afterAdd)
    assert.equal(afterDelete, afterSameLengthEdit)

    // Changing .reylo.yaml settings must invalidate.
    writeFileSync(
      configPath,
      "schema:\n  - migrations/*.sql\ndirect_url: file:./unused.db\nintegers: number\n"
    )
    const afterConfig = keyFor({ id: queryPath })
    assert.equal(typeof afterConfig, "string")
    assert.notEqual(afterConfig, afterDelete)

    // Creating or changing .env must invalidate.
    writeFileSync(envPath, "FOO=bar\n")
    const afterEnv = keyFor({ id: queryPath })
    assert.equal(typeof afterEnv, "string")
    assert.notEqual(afterEnv, afterConfig)

    // Changing REYLO_DIRECT_URL must invalidate.
    const prevUrl = process.env.REYLO_DIRECT_URL
    process.env.REYLO_DIRECT_URL = "file:./other.db"
    try {
      const afterEnvVar = keyFor({ id: queryPath })
      assert.equal(typeof afterEnvVar, "string")
      assert.notEqual(afterEnvVar, afterEnv)
    } finally {
      if (prevUrl === undefined) {
        delete process.env.REYLO_DIRECT_URL
      } else {
        process.env.REYLO_DIRECT_URL = prevUrl
      }
    }
  })

  it("returns false for live-DB, offline, invalid, duplicate, and mysql configs", () => {
    const keyFor = cacheKeyGenerator()

    // Non-existent path.
    assert.equal(keyFor({ id: "/project/query.sql" }), false)

    // Live-DB without schema:.
    const live = makeDir("reylo-vitest-live-")
    writeFileSync(join(live, ".reylo.yaml"), "direct_url: file:./dev.db\n")
    assert.equal(keyFor({ id: join(live, "q.sql") }), false)

    // Offline in .reylo.yaml.
    const offline = makeDir("reylo-vitest-offline-")
    writeFileSync(
      join(offline, ".reylo.yaml"),
      "schema:\n  - schema.sql\ndirect_url: file:./unused.db\noffline: true\n"
    )
    writeFileSync(join(offline, "schema.sql"), "create table t (id integer);\n")
    assert.equal(keyFor({ id: join(offline, "q.sql") }), false)

    // Offline via REYLO_OFFLINE.
    const schemaDir = makeDir("reylo-vitest-env-offline-")
    writeFileSync(
      join(schemaDir, ".reylo.yaml"),
      "schema:\n  - schema.sql\ndirect_url: file:./unused.db\n"
    )
    writeFileSync(join(schemaDir, "schema.sql"), "create table t (id integer);\n")
    assert.match(String(keyFor({ id: join(schemaDir, "q.sql") })), /^reylo:/u)
    const prevOffline = process.env.REYLO_OFFLINE
    process.env.REYLO_OFFLINE = "1"
    try {
      assert.equal(keyFor({ id: join(schemaDir, "q.sql") }), false)
    } finally {
      if (prevOffline === undefined) {
        delete process.env.REYLO_OFFLINE
      } else {
        process.env.REYLO_OFFLINE = prevOffline
      }
    }

    // Missing schema file.
    const missing = makeDir("reylo-vitest-missing-")
    writeFileSync(
      join(missing, ".reylo.yaml"),
      "schema:\n  - missing.sql\ndirect_url: file:./unused.db\n"
    )
    assert.equal(keyFor({ id: join(missing, "q.sql") }), false)

    // Duplicate .reylo.yaml and .reylo.yml.
    const duplicate = makeDir("reylo-vitest-dup-")
    writeFileSync(
      join(duplicate, ".reylo.yaml"),
      "schema:\n  - schema.sql\ndirect_url: file:./unused.db\n"
    )
    writeFileSync(
      join(duplicate, ".reylo.yml"),
      "schema:\n  - schema.sql\ndirect_url: file:./unused.db\n"
    )
    writeFileSync(join(duplicate, "schema.sql"), "create table t (id integer);\n")
    assert.equal(keyFor({ id: join(duplicate, "q.sql") }), false)

    // MySQL with schema:.
    const mysql = makeDir("reylo-vitest-mysql-")
    writeFileSync(
      join(mysql, ".reylo.yaml"),
      "schema:\n  - schema.sql\ndirect_url: mysql://user:pass@localhost/db\n"
    )
    writeFileSync(join(mysql, "schema.sql"), "create table t (id int);\n")
    assert.equal(keyFor({ id: join(mysql, "q.sql") }), false)
  })
})

describe("schema snapshot and emitted-module cache", () => {
  it("reuses emitted modules across owners and invalidates on schema and SQL changes", async () => {
    const dir = makeDir("reylo-emit-cache-")
    const migrations = join(dir, "migrations")
    mkdirSync(migrations, { recursive: true })
    const migration = join(migrations, "001_init.sql")
    const query = join(dir, "items.sql")

    writeFileSync(
      join(dir, ".reylo.yaml"),
      "schema:\n  - migrations/*.sql\ndirect_url: file:./unused.db\n"
    )
    writeFileSync(migration, "create table items (id integer primary key, name text not null);\n")
    writeFileSync(query, "select * from items where id = :id\n")

    const firstOwner = new AnalysisOwner(false)
    const secondOwner = new AnalysisOwner(false)

    try {
      const first = await firstOwner.compile(query)
      assert.equal(first.emitted.ok, true)
      assert.match(first.emitted.code, /name: Text/)
      assert.ok(first.emitted.watch.includes(migration))
      assert.ok(first.emitted.watchDirs?.includes(migrations))

      // Second owner simulates another Vitest environment hitting the process-wide emitted cache.
      const second = await secondOwner.compile(query)
      assert.equal(second.emitted.ok, true)
      assert.equal(second.emitted.code, first.emitted.code)
      assert.deepEqual(second.emitted.watch, first.emitted.watch)
      assert.deepEqual(second.emitted.watchDirs, first.emitted.watchDirs)

      // Add a new migration; next compile must invalidate and reflect the new column.
      const secondMigration = join(migrations, "002_bio.sql")
      writeFileSync(secondMigration, "alter table items add column bio text;\n")
      const widened = await secondOwner.compile(query)
      assert.equal(widened.emitted.ok, true)
      assert.match(widened.emitted.code, /bio: Schema\.NullOr\(Text\)/)
      assert.ok(widened.emitted.watch.includes(secondMigration))

      // Delete the migration; next compile must reflect the narrowed schema again.
      rmSync(secondMigration)
      const narrowed = await firstOwner.compile(query)
      assert.equal(narrowed.emitted.ok, true)
      assert.doesNotMatch(narrowed.emitted.code, /bio:/)

      // Edit the migration with the exact same byte length; racy-clean check must catch it.
      writeFileSync(migration, "create table items (id integer primary key, kind text not null);\n")
      const renamed = await secondOwner.compile(query)
      assert.equal(renamed.emitted.ok, true)
      assert.match(renamed.emitted.code, /kind: Text/)
      assert.doesNotMatch(renamed.emitted.code, /name: Text/)

      // Errors are never cached: break the query, then fix it.
      writeFileSync(query, "select missing_col from items\n")
      const broken = await firstOwner.compile(query)
      assert.equal(broken.emitted.ok, false)

      writeFileSync(query, "select id from items\n")
      const repaired = await secondOwner.compile(query)
      assert.equal(repaired.emitted.ok, true)
      assert.match(repaired.emitted.code, /id: Integer/)
    } finally {
      await firstOwner.close()
      await secondOwner.close()
    }
  })

  it("does not serve a stale in-memory cache hit in offline mode after .reylo/ is removed", async () => {
    const dir = makeDir("reylo-offline-cache-")
    const configPath = join(dir, ".reylo.yaml")
    const schemaPath = join(dir, "schema.sql")
    const queryPath = join(dir, "find.sql")
    const sql = "select id from items\n"

    writeFileSync(configPath, "schema:\n  - schema.sql\ndirect_url: file:./unused.db\n")
    writeFileSync(schemaPath, "create table items (id integer primary key);\n")
    writeFileSync(queryPath, sql)

    // Populate .reylo/ and the in-memory emitted cache.
    const online = await emitModule(queryPath, sql)
    assert.equal(online.ok, true)
    assert.ok(online.entry !== undefined)

    // Switch to offline mode and remove .reylo/; cache lookup must miss cleanly.
    writeFileSync(
      configPath,
      "schema:\n  - schema.sql\ndirect_url: file:./unused.db\noffline: true\n"
    )
    rmSync(join(dir, ".reylo"), { recursive: true, force: true })
    await releaseAnalysis()

    const offline = await emitModule(queryPath, sql)
    assert.equal(offline.ok, false)
    assert.match(offline.diagnostics.map((d) => d.message).join("\n"), /\.reylo has no analysis/)
  })

  it("persists emitted modules in .reylo/emitted/ across processes and validates offline queries", async () => {
    const dir = makeDir("reylo-disk-cache-")
    const migrations = join(dir, "migrations")
    mkdirSync(migrations, { recursive: true })
    const configPath = join(dir, ".reylo.yaml")
    const migration = join(migrations, "001_init.sql")
    const queryPath = join(dir, "find.sql")
    const sql = "select id, name from items\n"

    writeFileSync(configPath, "schema:\n  - migrations/*.sql\ndirect_url: file:./unused.db\n")
    writeFileSync(migration, "create table items (id integer primary key, name text not null);\n")
    writeFileSync(queryPath, sql)

    const emittedDir = join(dir, ".reylo", "emitted")
    const first = await emitModule(queryPath, sql)
    assert.equal(first.ok, true)
    assert.ok(first.entry !== undefined)
    assert.equal(existsSync(join(dir, ".reylo", ".gitignore")), true)
    assert.equal(readdirSync(emittedDir).length, 1)

    // Errors are never written to .reylo/emitted/.
    const broken = await emitModule(join(dir, "broken.sql"), "select missing_col from items\n")
    assert.equal(broken.ok, false)
    assert.equal(readdirSync(emittedDir).length, 1)

    // Fresh process serves the emitted module directly from .reylo/emitted/ with matching output.
    const emitCacheUrl = new URL("../src/emit-cache.ts", import.meta.url).href
    const script = [
      `import assert from "node:assert/strict";`,
      `import { readEmittedDiskCacheFromFile } from ${JSON.stringify(emitCacheUrl)};`,
      `const hit = readEmittedDiskCacheFromFile(${JSON.stringify(queryPath)});`,
      `assert.ok(hit !== undefined);`,
      `process.stdout.write(JSON.stringify(hit));`
    ].join("\n")

    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      encoding: "utf8"
    })
    assert.equal(child.status, 0, child.stderr)
    const parsed = JSON.parse(child.stdout) as {
      readonly code: string
      readonly entry: string | undefined
      readonly watch: ReadonlyArray<string>
      readonly watchDirs: ReadonlyArray<string>
    }
    assert.equal(parsed.code, first.code)
    assert.equal(parsed.entry, first.entry)
    assert.ok(parsed.watch.includes(migration))
    assert.ok(parsed.watchDirs.includes(migrations))

    // Vite plugin in non-watch Vitest mode serves warm hits directly and registers watch files/dirs.
    const plugin = reyloVite({ serverEnvironments: ["ssr"] })
    plugin.configureVitest?.({
      vitest: { config: { watch: false } },
      defineCacheKeyGenerator: () => {}
    })
    const watched: Array<string> = []
    const loaded = await (
      plugin.load as {
        (
          this: {
            environment: { name: string; mode: string; config: { consumer: string } }
            meta: { watchMode: boolean }
            addWatchFile(id: string): void
            error(err: unknown): never
          },
          id: string
        ): Promise<{ readonly code: string } | null>
      }
    ).call(
      {
        environment: { name: "ssr", mode: "build", config: { consumer: "server" } },
        meta: { watchMode: false },
        addWatchFile: (file) => watched.push(file),
        error: (err) => {
          throw new Error(String(err))
        }
      },
      `\0effected-reylo-query:${queryPath}.js`
    )
    assert.ok(loaded !== null)
    assert.equal(loaded.code, first.code)
    assert.ok(watched.includes(queryPath))
    assert.ok(watched.includes(migration))
    assert.ok(watched.includes(migrations))
    assert.equal(
      watched.some((file) => file.includes("/.reylo/")),
      false
    )

    // In REYLO_OFFLINE=1 mode, hits succeed while .reylo/queries/ exists, and miss when removed.
    const prevOffline = process.env.REYLO_OFFLINE
    process.env.REYLO_OFFLINE = "1"
    try {
      const offlineHit = await emitModule(queryPath, sql)
      assert.equal(offlineHit.ok, true)
      assert.equal(offlineHit.code, first.code)

      rmSync(join(dir, ".reylo", "queries"), { recursive: true, force: true })
      const offlineMiss = await emitModule(queryPath, sql)
      assert.equal(offlineMiss.ok, false)
      assert.match(
        offlineMiss.diagnostics.map((d) => d.message).join("\n"),
        /\.reylo has no analysis/
      )
    } finally {
      if (prevOffline === undefined) {
        delete process.env.REYLO_OFFLINE
      } else {
        process.env.REYLO_OFFLINE = prevOffline
      }
    }

    // Same-length migration overwrite invalidates the disk cache immediately.
    writeFileSync(migration, "create table items (id integer primary key, kind text not null);\n")
    const renamed = await emitModule(queryPath, "select id, kind from items\n")
    assert.equal(renamed.ok, true)
    assert.match(renamed.code, /kind: Text/)
    assert.doesNotMatch(renamed.code, /name: Text/)
  })
})
