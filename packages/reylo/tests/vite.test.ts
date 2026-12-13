import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { after, afterEach, describe, it } from "node:test"
import { DatabaseSync } from "node:sqlite"
import { Effect, Option, Predicate, Schema } from "effect"
import { SqliteClient } from "@effect/sql-sqlite-node"
import type { Plugin as EsbuildPlugin } from "esbuild"
import type { Plugin, ViteDevServer } from "vite"
import { resolveNodeModule } from "./helpers.ts"
import {
  createDev,
  fixture,
  linkSqlClients,
  loadPlugin,
  loadVite,
  rejection,
  seed,
  until,
  vitePackage,
  workspace
} from "./vite-helpers.ts"

type ClosedWatch = {
  close(): Promise<void>
}

const servers: Array<ViteDevServer> = []
const watchers: Array<ClosedWatch> = []

// Close each test's servers before the next test starts. A server left open keeps FSEvents
// watchers on a directory that no longer exists, and libuv restarts its one shared stream
// whenever a watcher comes or goes, which can drop the next test's events.
afterEach(async () => {
  for (const watcher of watchers.splice(0)) {
    await watcher.close()
  }

  for (const server of servers.splice(0)) {
    await server.close()
  }

  // Let the kernel finish tearing the watchers down before the next test installs its own.
  await new Promise((resolve) => setTimeout(resolve, 250))
})

after(async () => {
  for (const watcher of watchers) {
    await watcher.close()
  }

  for (const server of servers) {
    await server.close()
  }
})

type Counter = { __loads?: Map<string, number> }

function loads(dir: string, file = "app.ts"): number {
  // SAFETY: SSR fixtures increment __loads on globalThis when the module evaluates.
  return (
    (globalThis as Counter).__loads?.get(pathToFileURL(realpathSync(join(dir, file))).href) ?? 0
  )
}

function resetLoads(): void {
  // SAFETY: the counter is the same field the fixture module writes.
  const state = globalThis as Counter

  state.__loads = new Map()
}

const appSource = `import findUser from "./find_user.sql"
const state = globalThis
state.__loads ??= new Map()
state.__loads.set(import.meta.url, (state.__loads.get(import.meta.url) ?? 0) + 1)
export default findUser
`

function writeQuery(dir: string, sql: string): void {
  writeFileSync(join(dir, "find_user.sql"), sql)
  writeFileSync(join(dir, "app.ts"), appSource)
}

async function open(dir: string, plugin: Plugin, config?: Parameters<typeof createDev>[2]) {
  const server = await createDev(dir, plugin, config)

  servers.push(server)

  return server
}

async function queryRow(server: ViteDevServer, db: string) {
  const loaded = await server.ssrLoadModule("/app.ts")

  // SAFETY: the fixture default-exports the generated maybeOne query.
  const findUser = loaded.default as (input: {
    id: bigint
  }) => Effect.Effect<
    Option.Option<{ id?: bigint; name?: string }>,
    unknown,
    SqliteClient.SqliteClient
  >

  return Effect.runPromise(
    findUser({ id: 1n }).pipe(Effect.provide(SqliteClient.layer({ filename: db })))
  )
}

function outputText(dir: string, file = "app.js"): string {
  return readFileSync(join(dir, "out", file), "utf8")
}

async function watchBuild(dir: string, plugin: Plugin, entry = "app.ts") {
  const vite = await loadVite()
  const outputs: Array<string> = []
  const failures: Array<string> = []

  const built = await vite.build({
    configFile: false,
    root: dir,
    logLevel: "silent",
    plugins: [
      plugin,
      {
        name: "record-build",
        writeBundle() {
          const name = entry.replace(/\.ts$/, ".js")

          outputs.push(readFileSync(join(dir, "out", name), "utf8"))
        },
        buildEnd(error) {
          if (error) {
            failures.push(error.message)
          }
        }
      }
    ],
    build: {
      ssr: entry,
      outDir: "out",
      emptyOutDir: false,
      watch: {}
    }
  })

  if (Array.isArray(built) || !("close" in built)) {
    throw new Error("vite build watch did not return a watcher")
  }

  watchers.push(built)
  await until("watch build", () => outputs.length > 0 || failures.length > 0)

  return { outputs, failures, close: () => built.close() }
}

describe("vite integration", { concurrency: 1 }, () => {
  describe(`vite ${vitePackage()}`, () => {
    it("resolves the built subpath without loading Vite for the runtime", async () => {
      const plugin = await loadPlugin()
      const { dir } = fixture()

      const packed = await run(
        join(dirname(process.execPath), "npm"),
        ["pack", "--json", "--ignore-scripts", "--dry-run"],
        workspace
      )

      const toolingPacked = await run(
        join(dirname(process.execPath), "npm"),
        ["pack", "--json", "--ignore-scripts", "--dry-run"],
        join(workspace, "tooling")
      )

      const packedPaths = (stdout: string) => {
        // SAFETY: `npm pack --json` writes one array of pack manifests whose files are `{ path }`.
        const listing = JSON.parse(stdout) as Array<{ files: Array<{ path: string }> }>

        return new Set((listing[0]?.files ?? []).map((file) => file.path))
      }

      const paths = packedPaths(packed.stdout)
      const toolingPaths = packedPaths(toolingPacked.stdout)

      for (const path of ["dist/vite.js", "dist/vite.d.ts", "dist/runtime.js"]) {
        assert.equal(paths.has(path), true, `${path} missing from npm pack`)
      }

      // The compiler host ships in @chr33s/effected-reylo-tooling only.
      for (const path of ["dist/host.js", "dist/vite-owner.js", "dist/loader.js"]) {
        assert.equal(paths.has(path), false, `${path} packed with @chr33s/effected-reylo`)
      }

      for (const path of [
        "dist/vite.js",
        "dist/vite.d.ts",
        "dist/host.js",
        "dist/vite-owner.js",
        "dist/loader.js"
      ]) {
        assert.equal(toolingPaths.has(path), true, `${path} missing from the tooling pack`)
      }

      const isolated = await run(
        process.execPath,
        ["--input-type=module", "-e", isolatedImport],
        workspace
      )

      assert.equal(isolated.code, 0, isolated.output)
      const constructed = plugin()

      assert.equal(constructed.name, "@chr33s/effected-reylo")
      assert.equal(existsSync(join(dir, ".reylo")), false)
      assert.equal(readFileSync(join(workspace, "dist/index.js"), "utf8").includes("vite"), false)
      assert.match(
        readFileSync(join(workspace, "dist/vite.js"), "utf8"),
        /import\("@chr33s\/effected-reylo-tooling\/vite"\)/
      )
      assert.match(
        readFileSync(join(workspace, "tooling/dist/vite.js"), "utf8"),
        /from "\.\/vite-owner\.js"/
      )
      assert.match(
        readFileSync(join(workspace, "tooling/dist/esbuild.js"), "utf8"),
        /from "\.\/host\.js"/
      )
      rmSync(dir, { recursive: true, force: true })
    })

    it("executes a default SSR import with the caller's layer", async () => {
      const plugin = await loadPlugin()
      const { dir, db } = fixture()

      seed(
        db,
        "create table accounts (id integer primary key, name text not null);\ninsert into accounts values (1, 'Ada');\n"
      )
      writeQuery(dir, "select id, name from accounts where id = :id\n")
      resetLoads()
      const server = await open(dir, plugin(), { server: { middlewareMode: false, port: 0 } })

      assert.notEqual(server.httpServer, null)
      const row = await queryRow(server, db)

      assert.deepEqual(row, Option.some({ id: 1n, name: "Ada" }))
      const loaded = await server.ssrLoadModule("/find_user.sql")

      assert.equal("Input" in loaded, true)
      assert.equal("Row" in loaded, true)
      assert.equal(loaded.default instanceof Function, true)
      rmSync(dir, { recursive: true, force: true })
    })

    it("serves middleware mode and can restart", async () => {
      const plugin = await loadPlugin()
      const { dir, db } = fixture()

      seed(
        db,
        "create table accounts (id integer primary key, name text not null);\ninsert into accounts values (1, 'Ada');\n"
      )
      writeQuery(dir, "select id, name from accounts where id = :id\n")
      const server = await open(dir, plugin())

      assert.equal(server.httpServer, null)
      assert.deepEqual(await queryRow(server, db), Option.some({ id: 1n, name: "Ada" }))
      await server.close()
      const restarted = await open(dir, plugin())

      assert.deepEqual(await queryRow(restarted, db), Option.some({ id: 1n, name: "Ada" }))
      await restarted.close()
      rmSync(dir, { recursive: true, force: true })

      const child = await run(
        process.execPath,
        [join(workspace, "tests/vite-close-exit.ts")],
        workspace,
        20_000
      )

      assert.equal(child.code, 0, child.output)
    })

    it("compiles a named environment and rejects an unselected one", async () => {
      const plugin = await loadPlugin()
      const vite = await loadVite()
      const { dir, db } = fixture()

      seed(
        db,
        "create table accounts (id integer primary key, name text not null);\ninsert into accounts values (1, 'Ada');\n"
      )
      writeQuery(dir, "select id, name from accounts where id = :id\n")

      const server = await open(dir, plugin({ serverEnvironments: ["api"] }), {
        environments: { api: { consumer: "server" }, edge: { consumer: "server" } }
      })

      const api = server.environments.api
      const edge = server.environments.edge

      assert.equal(vite.isRunnableDevEnvironment(api), true)
      assert.equal(vite.isRunnableDevEnvironment(edge), true)

      if (!vite.isRunnableDevEnvironment(api) || !vite.isRunnableDevEnvironment(edge)) {
        throw new Error("expected runnable server environments")
      }

      const loaded = await api.runner.import("/app.ts")

      const row = await Effect.runPromise(
        // SAFETY: the named runner evaluates the same generated query module.
        (
          loaded.default as (input: {
            id: bigint
          }) => Effect.Effect<Option.Option<{ name: string }>, unknown, SqliteClient.SqliteClient>
        )({ id: 1n }).pipe(Effect.provide(SqliteClient.layer({ filename: db })))
      )

      assert.deepEqual(row, Option.some({ id: 1n, name: "Ada" }))
      const failed = await rejection(() => edge.runner.import("/app.ts"))

      assert.match(failed.message, /environment "edge"/)
      assert.match(failed.message, /serverEnvironments/)

      const legacy = await open(dir, plugin({ nodeEnvironments: ["api"] }), {
        environments: { api: { consumer: "server" } }
      })

      assert.equal(legacy.config.environments.api?.consumer, "server")

      const both = await rejection(() =>
        open(dir, plugin({ serverEnvironments: ["ssr"], nodeEnvironments: ["ssr"] }))
      )

      assert.match(both.message, /not both/)

      const repeated = await rejection(() =>
        open(dir, plugin({ nodeEnvironments: ["api", "api"] }), {
          environments: { api: { consumer: "server" } }
        })
      )

      assert.match(repeated.message, /^Invalid nodeEnvironments\. nodeEnvironments must/)
      rmSync(dir, { recursive: true, force: true })
    })

    it("rejects client imports before analysis, compiles for a webworker ssr target, and still builds a client without SQL", async () => {
      const plugin = await loadPlugin()
      const vite = await loadVite()
      const blocked = fixture()

      writeFileSync(join(blocked.dir, "find_user.sql"), "select 1 as id\n")
      writeFileSync(
        join(blocked.dir, "client.ts"),
        `import findUser from "./find_user.sql"\nexport default findUser\n`
      )
      const server = await open(blocked.dir, plugin())

      const failed = await rejection(() =>
        server.environments.client.transformRequest("/find_user.sql")
      )

      assert.match(failed.message, /client environment/)
      assert.match(failed.message, /server environments/)
      assert.equal(existsSync(join(blocked.dir, ".reylo")), false)
      await server.close()

      const worker = fixture()

      seed(worker.db, "create table accounts (id integer primary key);\n")
      writeFileSync(join(worker.dir, "find_user.sql"), "select 1 as id\n")
      writeFileSync(join(worker.dir, "app.ts"), appSource)
      const workerServer = await open(worker.dir, plugin(), { ssr: { target: "webworker" } })
      const workerCompiled = await workerServer.environments.ssr.transformRequest("/find_user.sql")

      assert.match(workerCompiled?.code ?? "", /dist\/runtime\.js/)
      await workerServer.close()

      const clientOnly = fixture("direct_url: file:./dev.db\n")

      writeFileSync(join(clientOnly.dir, "plain.ts"), "export const value = 1\n")
      await vite.build({
        configFile: false,
        root: clientOnly.dir,
        logLevel: "silent",
        plugins: [plugin()],
        ssr: { target: "webworker" },
        build: { rollupOptions: { input: "plain.ts" }, outDir: "client-out", emptyOutDir: true }
      })
      assert.equal(existsSync(join(clientOnly.dir, "client-out")), true)

      for (const path of [blocked.dir, worker.dir, clientOnly.dir]) {
        rmSync(path, { recursive: true, force: true })
      }
    })

    it("keeps raw and url imports and rejects an unknown mode", async () => {
      const plugin = await loadPlugin()
      const { dir, db } = fixture()

      seed(db, "create table accounts (id integer primary key, name text not null);\n")
      const sql = "select id, name from accounts where id = :id\n"

      writeFileSync(join(dir, "find_user.sql"), sql)
      writeFileSync(
        join(dir, "assets.ts"),
        `import raw from "./find_user.sql?raw"\nimport url from "./find_user.sql?url"\nexport { raw, url }\n`
      )
      writeFileSync(
        join(dir, "bad-mode.ts"),
        `import query from "./find_user.sql?foo"\nexport default query\n`
      )
      const server = await open(dir, plugin())
      const assets = await server.ssrLoadModule("/assets.ts")

      assert.equal(assets.raw, sql)
      assert.match(String(assets.url), /find_user\.sql/)
      writeFileSync(
        join(dir, "bust.ts"),
        `import findUser from "./find_user.sql?t=1&import"\nexport default findUser\n`
      )
      const busted = await server.ssrLoadModule("/bust.ts")

      assert.equal(busted.default instanceof Function, true)
      const failed = await rejection(() => server.ssrLoadModule("/bad-mode.ts"))

      assert.match(failed.message, /\?foo/)
      assert.match(failed.message, /\?raw/)
      rmSync(dir, { recursive: true, force: true })
    })

    it("resolves aliases and unusual paths, and leaves a hash to Vite", async () => {
      const plugin = await loadPlugin()
      const vite = await loadVite()
      const { dir, db } = fixture()

      seed(
        db,
        "create table accounts (id integer primary key, name text not null);\ninsert into accounts values (1, 'Ada');\n"
      )
      const nested = join(dir, "my files")

      mkdirSync(join(nested, "café"), { recursive: true })
      writeFileSync(join(nested, "café", "a%b.sql"), "select name from accounts where id = :id\n")
      writeFileSync(
        join(dir, "app.ts"),
        `import findUser from "@sql/café/a%b.sql"\nexport default findUser\n`
      )
      const server = await open(dir, plugin(), { resolve: { alias: { "@sql": nested } } })
      const row = await queryRow(server, db)

      assert.deepEqual(row, Option.some({ name: "Ada" }))
      await vite.build({
        configFile: false,
        root: dir,
        logLevel: "silent",
        plugins: [plugin()],
        resolve: { alias: { "@sql": nested } },
        build: { ssr: "app.ts", outDir: "out", emptyOutDir: true }
      })
      assert.match(outputText(dir), /name/)
      writeFileSync(join(dir, "hash.ts"), `import query from "./a#b.sql"\nexport default query\n`)
      writeFileSync(join(dir, "a#b.sql"), "select 1 as id\n")
      const failed = await rejection(() => server.ssrLoadModule("/hash.ts"))

      assert.match(failed.message, /#|resolve|Could not|ENOENT|failed/i)
      rmSync(dir, { recursive: true, force: true })
    })

    it("reports invalid SQL at the source location after a multibyte prefix", async () => {
      const plugin = await loadPlugin()
      const { dir, db } = fixture()
      const sql = "/*é*/ select :left as a, :right as b from accounts\n"

      seed(db, "create table accounts (id integer primary key);\n")
      writeFileSync(join(dir, "find_user.sql"), sql)
      writeFileSync(join(dir, "app.ts"), appSource)
      const server = await open(dir, plugin())
      const failed = await rejection(() => server.ssrLoadModule("/app.ts"))

      assert.match(failed.message, /find_user\.sql/)
      assert.match(failed.message, /:left/)
      assert.match(failed.message, /:right/)
      assert.ok(failed.message.indexOf(":left") < failed.message.indexOf(":right"))
      const loc = locationOf(failed)

      assert.equal(loc?.line, 1)
      assert.equal(loc?.column, sql.indexOf(":left"))
      assert.notEqual(loc?.column, Buffer.byteLength(sql.slice(0, sql.indexOf(":left"))))
      rmSync(dir, { recursive: true, force: true })
    })

    it("sees an edit, a deletion, and a restoration", async () => {
      const plugin = await loadPlugin()
      const { dir, db } = fixture()

      seed(
        db,
        "create table accounts (id integer primary key, name text not null);\ninsert into accounts values (1, 'Ada');\n"
      )
      writeQuery(dir, "select id, name from accounts where id = :id\n")
      resetLoads()
      const server = await open(dir, plugin())

      assert.deepEqual(await queryRow(server, db), Option.some({ id: 1n, name: "Ada" }))
      writeFileSync(join(dir, "find_user.sql"), "select name from accounts where id = :id\n")
      await until("edited query", async () => {
        const row = await queryRow(server, db)

        return Option.isSome(row) && row.value.name === "Ada" && !("id" in row.value)
      })
      rmSync(join(dir, "find_user.sql"))
      await until("deleted query", async () => {
        const failed = await rejection(() => server.ssrLoadModule("/app.ts"))

        return /read SQL file|ENOENT|no such file/i.test(failed.message)
      })
      writeQuery(dir, "select id, name from accounts where id = :id\n")
      await until("restored query", async () => {
        const row = await queryRow(server, db)

        return Option.isSome(row) && row.value.id === 1n
      })
      rmSync(dir, { recursive: true, force: true })
    })

    it("preserves raw and url asset HMR after compiling a query", async () => {
      const plugin = await loadPlugin()
      const vite = await loadVite()
      const { dir, db } = fixture()

      seed(db, "create table t (id integer primary key);")
      writeQuery(dir, "select id from t\n")
      writeFileSync(join(dir, "raw.sql"), "select 'before'\n")
      writeFileSync(
        join(dir, "assets.ts"),
        `import raw from "./raw.sql?raw"
import url from "./raw.sql?url"
export const updates = []
export { raw, url }
import.meta.hot.accept("./raw.sql?raw", (mod) => updates.push(mod.default))
import.meta.hot.accept("./raw.sql?url", (mod) => updates.push(mod.default))
`
      )

      const server = await open(dir, plugin({ nodeEnvironments: ["api"] }), {
        environments: { api: { consumer: "server" } }
      })

      const api = server.environments.api

      if (!vite.isRunnableDevEnvironment(api)) {
        throw new Error("api environment is not runnable")
      }

      await api.runner.import("/app.ts")
      const assets = await api.runner.import("/assets.ts")

      assert.equal(assets.raw, "select 'before'\n")
      writeFileSync(join(dir, "raw.sql"), "select 'after'\n")
      await until("raw and url HMR callbacks", () => assets.updates.length === 2)
      assert.deepEqual(new Set(assets.updates), new Set(["select 'after'\n", assets.url]))
      await server.close()
      rmSync(dir, { recursive: true, force: true })
    })

    it("reexecutes every affected runner entrypoint after a catalog change", async () => {
      const plugin = await loadPlugin()
      const vite = await loadVite()
      const { dir, db } = fixture()

      seed(db, "create table t (id integer primary key);")

      for (const name of ["a", "b"]) {
        writeFileSync(join(dir, `${name}.sql`), "select * from t\n")
        writeFileSync(join(dir, `${name}.ts`), appSource.replace("find_user.sql", `${name}.sql`))
      }

      resetLoads()

      const server = await open(dir, plugin({ nodeEnvironments: ["api"] }), {
        environments: { api: { consumer: "server" } }
      })

      const api = server.environments.api

      if (!vite.isRunnableDevEnvironment(api)) {
        throw new Error("api environment is not runnable")
      }

      await api.runner.import("/a.ts")
      await api.runner.import("/b.ts")
      assert.equal(loads(dir, "a.ts"), 1)
      assert.equal(loads(dir, "b.ts"), 1)
      seed(db, "alter table t add name text;")
      await until(
        "both entrypoints reexecuted",
        () => loads(dir, "a.ts") > 1 && loads(dir, "b.ts") > 1
      )
      await server.close()
      rmSync(dir, { recursive: true, force: true })
    })

    it("refreshes a cached standalone query when a new load observes DDL", async () => {
      const plugin = await loadPlugin()
      const { dir, db } = fixture()

      rmSync(join(dir, "package.json"))
      seed(
        db,
        "create table accounts (id integer primary key, name text not null); insert into accounts values (1, 'Ada');"
      )
      writeQuery(dir, "select * from accounts where id = :id\n")
      writeFileSync(join(dir, "next.sql"), "select * from accounts\n")
      const server = await open(dir, plugin())

      try {
        assert.deepEqual(await queryRow(server, db), Option.some({ id: 1n, name: "Ada" }))
        seed(db, "alter table accounts add added_column text not null default 'new';")
        await server.ssrLoadModule("/next.sql")
        await until("original query uses the new contract", async () => {
          const row = await queryRow(server, db)

          return (
            Option.isSome(row) && "added_column" in row.value && row.value.added_column === "new"
          )
        })
      } finally {
        await server.close()
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it("revalidates schema changes for both runners and leaves another project", async () => {
      const plugin = await loadPlugin()
      const vite = await loadVite()
      const { dir } = fixture("schema:\n  - schema.sql\ndirect_url: file:./unused.db\n")

      writeFileSync(
        join(dir, "schema.sql"),
        "create table accounts (id integer primary key, name text not null);\n"
      )
      writeQuery(dir, "select id, name from accounts where id = :id\n")
      mkdirSync(join(dir, "other"))
      writeFileSync(
        join(dir, "other/package.json"),
        JSON.stringify({ name: "other", type: "module" })
      )
      writeFileSync(
        join(dir, "other/.reylo.yaml"),
        "schema:\n  - schema.sql\ndirect_url: file:./unused.db\n"
      )
      writeFileSync(join(dir, "other/schema.sql"), "create table kept (id integer primary key);\n")
      writeFileSync(join(dir, "other/kept.sql"), "select id from kept\n")
      writeFileSync(
        join(dir, "other-app.ts"),
        `import kept from "./other/kept.sql"\nexport default kept\n`
      )

      const server = await open(dir, plugin({ serverEnvironments: ["ssr", "api"] }), {
        environments: { api: { consumer: "server" } }
      })

      await server.ssrLoadModule("/app.ts")
      const api = server.environments.api

      if (!vite.isRunnableDevEnvironment(api)) {
        throw new Error("api environment is not runnable")
      }

      await api.runner.import("/app.ts")
      await server.ssrLoadModule("/other-app.ts")
      writeFileSync(join(dir, "schema.sql"), "create table accounts (id integer primary key);\n")
      await until("schema reload", async () => {
        const failed = await rejection(() => server.ssrLoadModule("/app.ts"))
        const apiFailed = await rejection(() => api.runner.import("/app.ts"))

        return /name/i.test(failed.message) && /name/i.test(apiFailed.message)
      })
      const other = await server.ssrLoadModule("/other-app.ts")

      assert.equal(other.default instanceof Function, true)
      rmSync(dir, { recursive: true, force: true })
    })

    it("discovers a nested glob addition and a removal", async () => {
      const plugin = await loadPlugin()
      const { dir } = fixture("schema:\n  - migrations/**/*.sql\ndirect_url: file:./unused.db\n")

      mkdirSync(join(dir, "migrations"))
      writeFileSync(join(dir, "migrations/1_create.sql"), "create table t (id integer);\n")
      writeQuery(dir, "select id from t\n")
      const server = await open(dir, plugin())
      const first = await server.ssrLoadModule("/app.ts")

      assert.equal(first.default instanceof Function, true)
      mkdirSync(join(dir, "migrations/nested"), { recursive: true })
      writeFileSync(join(dir, "migrations/nested/2_add.sql"), "alter table t add extra text;\n")
      writeFileSync(join(dir, "find_user.sql"), "select id, extra from t\n")
      await until("nested migration", async () => {
        const transformed = await server.environments.ssr.transformRequest("/find_user.sql")

        return transformed?.code.includes("extra") === true
      })
      rmSync(join(dir, "migrations/nested/2_add.sql"))
      await until("removed migration", async () => {
        const failed = await rejection(() => server.ssrLoadModule("/app.ts"))

        return /extra/i.test(failed.message)
      })
      rmSync(dir, { recursive: true, force: true })
    })

    it("recovers when a missing schema file or glob match appears", async () => {
      const plugin = await loadPlugin()
      const missing = fixture("schema:\n  - schema.sql\ndirect_url: file:./unused.db\n")

      writeQuery(missing.dir, "select id from accounts\n")
      const server = await open(missing.dir, plugin())
      const failed = await rejection(() => server.ssrLoadModule("/app.ts"))

      assert.match(failed.message, /schema\.sql/)
      writeFileSync(
        join(missing.dir, "schema.sql"),
        "create table accounts (id integer primary key);\n"
      )
      await until(
        "created schema",
        async () => (await server.ssrLoadModule("/app.ts")).default instanceof Function
      )

      const glob = fixture("schema:\n  - migrations/**/*.sql\ndirect_url: file:./unused.db\n")

      mkdirSync(join(glob.dir, "migrations"))
      writeQuery(glob.dir, "select id from accounts\n")
      const globServer = await open(glob.dir, plugin())

      assert.match(
        (await rejection(() => globServer.ssrLoadModule("/app.ts"))).message,
        /matches no file/
      )
      writeFileSync(
        join(glob.dir, "migrations/1_create.sql"),
        "create table accounts (id integer primary key);\n"
      )
      await until(
        "glob file",
        async () => (await globServer.ssrLoadModule("/app.ts")).default instanceof Function
      )
      rmSync(missing.dir, { recursive: true, force: true })
      rmSync(glob.dir, { recursive: true, force: true })
    })

    it("rediscovers configuration and does not keep a stale contract", async () => {
      const plugin = await loadPlugin()
      const { dir, db } = fixture("direct_url: file:./missing.db\n")

      writeQuery(dir, "select id, name from accounts where id = :id\n")
      const server = await open(dir, plugin())
      const failed = await rejection(() => server.ssrLoadModule("/app.ts"))

      assert.match(failed.message, /missing\.db|Cannot open|database/i)
      seed(
        db,
        "create table accounts (id integer primary key, name text not null);\ninsert into accounts values (1, 'Ada');\n"
      )
      writeFileSync(join(dir, ".reylo.yaml"), "direct_url: file:./dev.db\n")
      await until("config points at the seeded database", async () => {
        const row = await queryRow(server, db)

        return Option.isSome(row) && row.value.name === "Ada"
      })
      writeFileSync(
        join(dir, ".reylo.yaml"),
        "schema:\n  - schema.sql\ndirect_url: file:./dev.db\n"
      )
      await until("schema config replaced the live database", async () => {
        const error = await rejection(() => server.ssrLoadModule("/app.ts"))

        return /schema\.sql/.test(error.message)
      })
      writeFileSync(
        join(dir, "schema.sql"),
        "create table accounts (id integer primary key, name text not null);\n"
      )
      await until(
        "corrected schema config",
        async () => (await server.ssrLoadModule("/app.ts")).default instanceof Function
      )
      rmSync(dir, { recursive: true, force: true })
    })

    it("reopens analysis when the SQLite database is atomically replaced", async () => {
      const plugin = await loadPlugin()
      const { dir, db } = fixture()
      const replacement = join(dir, "replacement.db")

      seed(db, "create table accounts (id integer primary key, name text not null);\n")
      writeQuery(dir, "select name from accounts where id = :id\n")
      const server = await open(dir, plugin())

      assert.equal((await server.ssrLoadModule("/app.ts")).default instanceof Function, true)
      seed(replacement, "create table accounts (id integer primary key, title text not null);\n")
      renameSync(replacement, db)
      await until("replaced database schema", async () => {
        const failed = await rejection(() => server.ssrLoadModule("/app.ts"))

        return /no such column: name/.test(failed.message)
      })
      seed(replacement, "create table accounts (id integer primary key, name text not null);\n")
      renameSync(replacement, db)
      await until(
        "replacement database recovery",
        async () => (await server.ssrLoadModule("/app.ts")).default instanceof Function
      )
      await server.close()
      rmSync(dir, { recursive: true, force: true })
    })

    it("invalidates a SQLite contract committed only to the WAL", async () => {
      const plugin = await loadPlugin()
      const { dir, db } = fixture()
      const database = new DatabaseSync(db)

      database.exec("pragma journal_mode=WAL")
      database.exec("pragma wal_autocheckpoint=0")
      database.exec("create table accounts (id integer primary key, name text not null)")
      database.exec("insert into accounts values (1, 'Ada')")
      database.exec("pragma wal_checkpoint(TRUNCATE)")
      writeQuery(dir, "select id, name from accounts where id = :id\n")
      const server = await open(dir, plugin())

      assert.deepEqual(await queryRow(server, db), Option.some({ id: 1n, name: "Ada" }))
      database.exec("alter table accounts rename column name to title")
      assert.equal(existsSync(`${db}-wal`), true)
      await until("wal schema change", async () => {
        const failed = await rejection(() => queryRow(server, db))

        return /name/i.test(failed.message)
      })
      database.close()
      rmSync(dir, { recursive: true, force: true })
    })

    it("does not reload for data writes or analysis cache writes", async () => {
      const plugin = await loadPlugin()
      const { dir, db } = fixture()

      seed(
        db,
        "create table accounts (id integer primary key, name text not null);\ninsert into accounts values (1, 'Ada');\n"
      )
      writeQuery(dir, "select id, name from accounts where id = :id\n")
      resetLoads()
      const server = await open(dir, plugin())

      await queryRow(server, db)
      // macOS can deliver fixture creation events after the first SSR load.
      await new Promise((resolve) => setTimeout(resolve, 400))
      await queryRow(server, db)
      const afterLoad = loads(dir)

      assert.ok(afterLoad >= 1)
      const database = new DatabaseSync(db)

      for (let index = 0; index < 20; index++) {
        database.exec(`insert into accounts values (${index + 2}, 'Row')`)
      }

      database.close()
      writeFileSync(join(dir, ".reylo/watch-noise.json"), "{}\n")
      await new Promise((resolve) => setTimeout(resolve, 400))
      await queryRow(server, db)
      assert.equal(loads(dir), afterLoad)
      await new Promise((resolve) => setTimeout(resolve, 400))
      assert.equal(loads(dir), afterLoad)
      rmSync(dir, { recursive: true, force: true })
    })

    it("converges concurrent loads on the newest SQL", async () => {
      const plugin = await loadPlugin()
      const { dir, db } = fixture()

      seed(
        db,
        "create table accounts (id integer primary key, name text not null);\ninsert into accounts values (1, 'Ada');\n"
      )
      writeQuery(dir, "select 'first' as name from accounts where id = :id\n")
      const server = await open(dir, plugin())

      await Promise.all(Array.from({ length: 8 }, () => server.ssrLoadModule("/app.ts")))
      writeFileSync(
        join(dir, "find_user.sql"),
        "select 'second' as name from accounts where id = :id\n"
      )
      await until("newest revision", async () => {
        const row = await queryRow(server, db)

        return Option.isSome(row) && row.value.name === "second"
      })
      const again = await Promise.all(Array.from({ length: 4 }, () => queryRow(server, db)))

      assert.deepEqual(
        again,
        Array.from({ length: 4 }, () => Option.some({ name: "second" }))
      )
      rmSync(dir, { recursive: true, force: true })
    })

    it("keeps a second server and esbuild working after one server closes", async () => {
      const plugin = await loadPlugin()
      const esbuild = await import("esbuild")
      const esbuildPlugin = await import(new URL("../dist/esbuild.js", import.meta.url).href)
      const left = fixture()
      const right = fixture()

      for (const project of [left, right]) {
        seed(
          project.db,
          "create table accounts (id integer primary key, name text not null);\ninsert into accounts values (1, 'Ada');\n"
        )
        writeQuery(project.dir, "select name from accounts where id = :id\n")
      }

      const first = await open(left.dir, plugin())
      const second = await open(right.dir, plugin())

      await queryRow(first, left.db)
      await first.close()
      assert.deepEqual(await queryRow(second, right.db), Option.some({ name: "Ada" }))
      const pending = []

      for (let index = 0; index < 10; index++) {
        pending.push(
          second.ssrLoadModule("/app.ts"),
          esbuild.build({
            absWorkingDir: right.dir,
            entryPoints: ["app.ts"],
            bundle: true,
            platform: "node",
            format: "esm",
            write: false,
            logLevel: "silent",
            external: ["effect", "@chr33s/effected-reylo", "@effect/sql-sqlite-node"],
            // SAFETY: dist/esbuild.js default-exports the esbuild plugin factory.
            plugins: [(esbuildPlugin as { default: () => EsbuildPlugin }).default()]
          })
        )
      }

      await Promise.all(pending)
      rmSync(left.dir, { recursive: true, force: true })
      rmSync(right.dir, { recursive: true, force: true })
    })

    it("builds a server that runs after analysis inputs are removed", async () => {
      const plugin = await loadPlugin()
      const vite = await loadVite()
      const { dir, db } = fixture()
      const runtime = join(dir, "runtime.db")

      seed(db, "create table accounts (id integer primary key, name text not null);\n")
      seed(
        runtime,
        "create table accounts (id integer primary key, name text not null);\ninsert into accounts values (1, 'Ada');\n"
      )
      writeFileSync(join(dir, "find_user.sql"), "select id, name from accounts where id = :id\n")
      writeFileSync(
        join(dir, "server.ts"),
        `import { Effect } from "effect"
import { SqliteClient } from "@effect/sql-sqlite-node"
import findUser from "./find_user.sql"
const row = await Effect.runPromise(findUser({ id: 1n }).pipe(Effect.provide(SqliteClient.layer({ filename: process.env.DATABASE_PATH }))))
console.log(JSON.stringify(row, (_key, value) => typeof value === "bigint" ? String(value) : value))
`
      )
      await vite.build({
        configFile: false,
        root: dir,
        logLevel: "silent",
        plugins: [plugin()],
        ssr: { external: ["@chr33s/effected-reylo", "effect", "@effect/sql-sqlite-node"] },
        build: { ssr: "server.ts", outDir: "out", emptyOutDir: true }
      })
      const built = outputText(dir, "server.js")

      assert.match(built, /from "@chr33s\/effected-reylo\/runtime"/)
      assert.doesNotMatch(built, /@reylosql|engine\.wasm|s3cret-password/)
      rmSync(join(dir, "find_user.sql"))
      rmSync(join(dir, ".reylo.yaml"))
      rmSync(join(dir, ".reylo"), { recursive: true, force: true })
      writeFileSync(
        join(dir, "trap.mjs"),
        `import { registerHooks } from "node:module"
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "reylo" || specifier.startsWith("reylo/") || specifier.includes("@reylosql") || specifier.includes("engine.wasm") || specifier.includes("/node_modules/reylo/")) {
      throw new Error("analysis import " + specifier)
    }
    return next(specifier, context)
  },
})
`
      )

      const ran = await run(
        process.execPath,
        ["--import", "./trap.mjs", "out/server.js"],
        dir,
        20_000,
        {
          ...process.env,
          DATABASE_PATH: runtime
        }
      )

      assert.equal(ran.code, 0, ran.output)
      assert.match(ran.output, /Ada/)
      rmSync(dir, { recursive: true, force: true })
    })

    it("recovers a production watch build and releases it", async () => {
      const plugin = await loadPlugin()
      const { dir } = fixture("schema:\n  - schema.sql\ndirect_url: file:./unused.db\n")

      writeFileSync(
        join(dir, "schema.sql"),
        "create table accounts (id integer primary key, name text not null);\n"
      )
      writeQuery(dir, "select name from accounts\n")
      const watch = await watchBuild(dir, plugin())

      assert.match(watch.outputs.at(-1) ?? "", /name/)
      writeFileSync(join(dir, "find_user.sql"), "select missing from accounts\n")
      await until(
        "watch error",
        () => watch.failures.length > 0 || (watch.outputs.at(-1) ?? "").includes("missing")
      )
      const before = watch.outputs.length

      writeFileSync(join(dir, "find_user.sql"), "select name from accounts\n")
      await until(
        "watch recovery",
        () => watch.outputs.length > before && (watch.outputs.at(-1) ?? "").includes("name")
      )
      await watch.close()
      rmSync(dir, { recursive: true, force: true })
    })

    it("transforms one SQL dependency when asked and does not force noExternal", async () => {
      const plugin = await loadPlugin()
      const vite = await loadVite()
      const { dir, db } = fixture()
      const pkg = join(dir, "pkg")

      seed(
        db,
        "create table accounts (id integer primary key, name text not null);\ninsert into accounts values (1, 'Ada');\n"
      )
      mkdirSync(pkg)
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "sql-pkg", type: "module" }))
      writeFileSync(join(pkg, ".reylo.yaml"), "direct_url: file:../dev.db\n")
      writeFileSync(join(pkg, "find_user.sql"), "select name from accounts where id = :id\n")
      writeFileSync(
        join(pkg, "index.ts"),
        `import findUser from "./find_user.sql"\nexport default findUser\n`
      )
      symlinkSync(pkg, join(dir, "node_modules/sql-pkg"), "dir")
      writeFileSync(
        join(dir, "app.ts"),
        `import findUser from "sql-pkg"\nexport default findUser\n`
      )
      let recorded = ""

      const probe: Plugin = {
        name: "probe-external",
        enforce: "post",
        configResolved(config) {
          recorded = JSON.stringify(config.ssr.noExternal)
        }
      }

      const server = await open(dir, plugin(), {
        plugins: [probe],
        ssr: { noExternal: ["sql-pkg"] }
      })

      assert.deepEqual(await queryRow(server, db), Option.some({ name: "Ada" }))
      assert.equal(recorded, JSON.stringify(["sql-pkg"]))
      await server.close()
      await vite.build({
        configFile: false,
        root: dir,
        logLevel: "silent",
        plugins: [plugin()],
        ssr: {
          external: ["@chr33s/effected-reylo", "effect", "@effect/sql-sqlite-node"],
          noExternal: ["sql-pkg"]
        },
        build: { ssr: "app.ts", outDir: "out", emptyOutDir: true }
      })
      const built = outputText(dir)

      assert.match(built, /name/)
      assert.match(built, /from "effect"|from "@chr33s\/effected-reylo\/runtime"/)
      assert.doesNotMatch(built, /from "sql-pkg"/)
      rmSync(dir, { recursive: true, force: true })
    })

    it("watches analysis inputs inside an opted-in node_modules package", async () => {
      const plugin = await loadPlugin()
      const { dir } = fixture()
      const pkg = join(dir, "node_modules/sql-pkg")
      const schema = join(pkg, "schema.sql")
      const config = join(pkg, ".reylo.yaml")
      const db = join(pkg, "dev.db")

      mkdirSync(pkg)
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "sql-pkg", type: "module" }))
      writeFileSync(config, "direct_url: file:./unused.db\nschema: [schema.sql]\n")
      writeFileSync(schema, "create table accounts (id integer primary key, name text not null);\n")
      writeFileSync(join(pkg, "find_user.sql"), "select name from accounts where id = :id\n")
      writeFileSync(
        join(pkg, "index.ts"),
        `import findUser from "./find_user.sql"\nexport default findUser\n`
      )
      writeFileSync(join(dir, "app.ts"), `export { default } from "sql-pkg"\n`)
      const server = await open(dir, plugin(), { ssr: { noExternal: ["sql-pkg"] } })
      const load = () => server.ssrLoadModule("/app.ts")

      assert.equal((await load()).default instanceof Function, true)
      writeFileSync(schema, "create table accounts (id integer primary key);\n")
      await until("dependency schema invalidation", async () =>
        /no such column: name/.test((await rejection(load)).message)
      )
      writeFileSync(schema, "create table accounts (id integer primary key, name text not null);\n")
      await until(
        "dependency schema recovery",
        async () => (await load()).default instanceof Function
      )
      seed(db, "create table accounts (id integer primary key);\n")
      writeFileSync(config, "direct_url: file:./dev.db\n")
      await until("dependency config invalidation", async () =>
        /no such column: name/.test((await rejection(load)).message)
      )
      seed(db, "alter table accounts add column name text not null default '';\n")
      await until(
        "dependency database recovery",
        async () => (await load()).default instanceof Function
      )
      await server.close()
      rmSync(dir, { recursive: true, force: true })
    })

    it("typechecks SQL with the content mapper and the published plugin types", async () => {
      const { dir, db } = fixture()

      seed(db, "create table accounts (id integer primary key, name text not null, bio text);\n")
      writeFileSync(
        join(dir, "find_user.sql"),
        "select id, name, bio from accounts where id = :id\n"
      )
      writeFileSync(
        join(dir, "tsconfig.json"),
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
        join(dir, "app.ts"),
        `import reyloEffect from "@chr33s/effected-reylo/vite"
import findUser, { Input, Row } from "./find_user.sql"
const plugin = reyloEffect({ serverEnvironments: ["ssr"] })
const input: (typeof Input)["Type"] = { id: 1n }
const row: (typeof Row)["Type"] = { id: 1n, name: "Ada", bio: null }
void plugin
void findUser(input)
void row
`
      )
      const tsc = resolveNodeModule("typescript/bin/tsc")
      const good = await run(process.execPath, [tsc, "--runExternalCode", "--pretty", "false"], dir)

      assert.equal(good.code, 0, good.output)
      writeFileSync(
        join(dir, "wrong.ts"),
        `import findUser from "./find_user.sql"\nfindUser({ id: "nope" })\n`
      )
      const bad = await run(process.execPath, [tsc, "--runExternalCode", "--pretty", "false"], dir)

      assert.notEqual(bad.code, 0)
      assert.match(bad.output, /nope|string|bigint/)
      rmSync(dir, { recursive: true, force: true })
    })

    it("compiles sqlite and postgres schema, and rejects mysql schema files", async () => {
      const plugin = await loadPlugin()
      const sqlite = fixture()

      seed(sqlite.db, "create table accounts (id integer primary key);\n")
      writeQuery(sqlite.dir, "select id from accounts\n")
      const sqliteServer = await open(sqlite.dir, plugin())

      assert.equal((await sqliteServer.ssrLoadModule("/app.ts")).default instanceof Function, true)

      const postgres = fixture(
        "schema:\n  - schema.sql\ndirect_url: postgres://app:s3cret-password@127.0.0.1:1/app\n"
      )

      linkSqlClients(postgres.dir)
      writeFileSync(
        join(postgres.dir, "schema.sql"),
        "create table accounts (id int primary key);\n"
      )
      writeQuery(postgres.dir, "select id from accounts where id = :id\n")
      const postgresServer = await open(postgres.dir, plugin())
      const compiled = await postgresServer.ssrLoadModule("/app.ts")

      assert.equal(compiled.default instanceof Function, true)
      assert.equal(existsSync(join(postgres.dir, ".reylo")), true)

      const mysqlSchema = fixture(
        "schema:\n  - schema.sql\ndirect_url: mysql://app:s3cret-password@127.0.0.1:1/app\n"
      )

      linkSqlClients(mysqlSchema.dir)
      writeFileSync(
        join(mysqlSchema.dir, "schema.sql"),
        "create table accounts (id int primary key);\n"
      )
      writeQuery(mysqlSchema.dir, "select id from accounts where id = :id\n")
      const mysqlServer = await open(mysqlSchema.dir, plugin())
      const mysqlFailed = await rejection(() => mysqlServer.ssrLoadModule("/app.ts"))

      assert.match(mysqlFailed.message, /MySQL 8\.4/)
      assert.doesNotMatch(mysqlFailed.message, /s3cret-password/)

      for (const path of [sqlite.dir, postgres.dir, mysqlSchema.dir]) {
        rmSync(path, { recursive: true, force: true })
      }
    })

    it(
      "compiles a live postgres server",
      {
        skip:
          process.env.REYLO_TEST_PG === undefined &&
          "set REYLO_TEST_PG to run live PostgreSQL integration"
      },
      async () => {
        const plugin = await loadPlugin()
        const { dir } = fixture(`direct_url: ${process.env.REYLO_TEST_PG}\n`)

        linkSqlClients(dir)
        writeQuery(dir, "select id from accounts where id = :id\n")
        const server = await open(dir, plugin())

        assert.equal((await server.ssrLoadModule("/app.ts")).default instanceof Function, true)
        await server.close()
        rmSync(dir, { recursive: true, force: true })
      }
    )

    it(
      "compiles a live mysql server",
      {
        skip:
          process.env.REYLO_TEST_MYSQL === undefined &&
          "set REYLO_TEST_MYSQL to run live MySQL integration"
      },
      async () => {
        const plugin = await loadPlugin()
        const { dir } = fixture(`direct_url: ${process.env.REYLO_TEST_MYSQL}\n`)

        linkSqlClients(dir)
        writeQuery(dir, "select id from accounts where id = ?\n")
        const server = await open(dir, plugin())

        assert.equal((await server.ssrLoadModule("/app.ts")).default instanceof Function, true)
        await server.close()
        rmSync(dir, { recursive: true, force: true })
      }
    )

    it("loads a query whose resolved id keeps a transport query from another plugin", async () => {
      const plugin = await loadPlugin()
      const { dir, db } = fixture()

      linkSqlClients(dir)
      seed(db, "create table accounts (id integer primary key, name text not null);")
      writeQuery(dir, "select id, name from accounts where id = :id\n")

      // Resolves `.sql` itself and leaves `?import` ahead of the plugin's own mark on the id.
      const marking: Plugin = {
        name: "test-transport-query",
        enforce: "pre",
        resolveId(source, importer) {
          const query = source.indexOf("?")
          const path = query < 0 ? source : source.slice(0, query)

          if (!path.endsWith(".sql") || importer === undefined) {
            return null
          }

          return `${join(dirname(importer), path)}?import${query < 0 ? "" : `&${source.slice(query + 1)}`}`
        }
      }

      const server = await open(dir, plugin(), { plugins: [marking] })
      const loaded = await server.ssrLoadModule("/app.ts")

      assert.ok(Predicate.isFunction(loaded.default))
      rmSync(dir, { recursive: true, force: true })
    })

    it("does not surface configured credentials", async () => {
      const plugin = await loadPlugin()
      const password = "s3cret-password"
      const { dir } = fixture(`direct_url: postgres://app:${password}@127.0.0.1:1/app\n`)

      linkSqlClients(dir)
      writeQuery(dir, "select 1 as id\n")
      const server = await open(dir, plugin())
      const failed = await rejection(() => server.ssrLoadModule("/app.ts"))
      const cache = existsSync(join(dir, ".reylo")) ? readTree(join(dir, ".reylo")) : ""

      assert.doesNotMatch(failed.message, /s3cret-password/)
      assert.doesNotMatch(cache, /s3cret-password/)
      rmSync(dir, { recursive: true, force: true })
    })
  })

  describe("watch mode", () => {
    it("follows schema, glob, config, WAL, and data events", async () => {
      const plugin = await loadPlugin()
      const schema = fixture("schema:\n  - schema.sql\ndirect_url: file:./unused.db\n")

      writeFileSync(
        join(schema.dir, "schema.sql"),
        "create table accounts (id integer primary key, name text not null);\n"
      )
      writeQuery(schema.dir, "select name from accounts\n")
      const schemaWatch = await watchBuild(schema.dir, plugin())

      assert.match(schemaWatch.outputs.at(-1) ?? "", /name/)
      const schemaCount = schemaWatch.outputs.length

      writeFileSync(
        join(schema.dir, "schema.sql"),
        "create table accounts (id integer primary key);\n"
      )
      await until(
        "watch schema",
        () => schemaWatch.failures.length > 0 || schemaWatch.outputs.length > schemaCount
      )

      const glob = fixture("schema:\n  - migrations/**/*.sql\ndirect_url: file:./unused.db\n")

      mkdirSync(join(glob.dir, "migrations"))
      writeFileSync(join(glob.dir, "migrations/1_create.sql"), "create table t (id integer);\n")
      writeQuery(glob.dir, "select id from t\n")
      const globWatch = await watchBuild(glob.dir, plugin())
      const globCount = globWatch.outputs.length

      mkdirSync(join(glob.dir, "migrations/nested"))
      writeFileSync(
        join(glob.dir, "migrations/nested/2_add.sql"),
        "alter table t add extra text;\n"
      )
      writeFileSync(join(glob.dir, "find_user.sql"), "select extra from t\n")
      await until(
        "watch glob",
        () =>
          globWatch.outputs.length > globCount && (globWatch.outputs.at(-1) ?? "").includes("extra")
      )

      const missing = fixture("schema:\n  - schema.sql\ndirect_url: file:./unused.db\n")

      writeQuery(missing.dir, "select id from accounts\n")
      const missingWatch = await watchBuild(missing.dir, plugin())

      assert.ok(
        missingWatch.failures.length > 0 ||
          (missingWatch.outputs.at(-1) ?? "").includes("schema.sql")
      )
      writeFileSync(
        join(missing.dir, "schema.sql"),
        "create table accounts (id integer primary key);\n"
      )
      const missingCount = missingWatch.outputs.length

      await until("watch missing schema", () => missingWatch.outputs.length > missingCount)

      const config = fixture("direct_url: file:./missing.db\n")

      writeQuery(config.dir, "select 1 as id\n")
      const configWatch = await watchBuild(config.dir, plugin())

      writeFileSync(
        join(config.dir, ".reylo.yaml"),
        "schema:\n  - schema.sql\ndirect_url: file:./missing.db\n"
      )
      writeFileSync(
        join(config.dir, "schema.sql"),
        "create table accounts (id integer primary key);\n"
      )
      writeFileSync(join(config.dir, "find_user.sql"), "select id from accounts\n")
      const configCount = configWatch.outputs.length

      await until(
        "watch config",
        () =>
          configWatch.outputs.length > configCount &&
          (configWatch.outputs.at(-1) ?? "").includes("id")
      )

      const wal = fixture()
      const database = new DatabaseSync(wal.db)

      database.exec("pragma journal_mode=WAL")
      database.exec("pragma wal_autocheckpoint=0")
      database.exec("create table accounts (id integer primary key, name text not null)")
      database.exec("pragma wal_checkpoint(TRUNCATE)")
      writeQuery(wal.dir, "select name from accounts\n")
      const walWatch = await watchBuild(wal.dir, plugin())
      const walCount = walWatch.outputs.length

      database.exec("alter table accounts rename column name to title")
      await until(
        "watch wal",
        () => walWatch.outputs.length > walCount || walWatch.failures.length > 0
      )
      database.exec("insert into accounts (id, title) values (1, 'Ada')")
      const noiseCount = walWatch.outputs.length
      const noiseFailures = walWatch.failures.length

      await new Promise((resolve) => setTimeout(resolve, 500))
      assert.equal(walWatch.outputs.length, noiseCount)
      assert.equal(walWatch.failures.length, noiseFailures)
      database.close()

      for (const path of [schema.dir, glob.dir, missing.dir, config.dir, wal.dir]) {
        rmSync(path, { recursive: true, force: true })
      }
    })
  })

  if (process.env.REYLO_VITE_CHILD !== "1") {
    it("repeats the integration suite on Vite 8.0.0", { timeout: 600_000 }, async () => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        REYLO_VITE_PACKAGE: "vite-8-0-0",
        REYLO_VITE_CHILD: "1"
      }

      delete env.NODE_TEST_CONTEXT
      delete env.NODE_TEST_WORKER_ID

      const child = await run(
        process.execPath,
        ["--test", "--test-concurrency=1", join(workspace, "tests/vite.test.ts")],
        workspace,
        600_000,
        env
      )

      assert.equal(child.code, 0, child.output)
      assert.match(child.output, /vite vite-8-0-0/)
      assert.match(child.output, /fail 0/)
    })
  }
})

const isolatedImport = `
import { registerHooks } from "node:module"
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "vite" || specifier.startsWith("vite/")) throw new Error("vite loaded from runtime: " + specifier)
    return next(specifier, context)
  },
})
await import("./dist/index.js")
const plugin = await import("./dist/vite.js")
plugin.default()
`

function locationOf(error: Error): { line: number; column: number } | undefined {
  const parsed = Schema.decodeUnknownOption(
    Schema.Struct({
      loc: Schema.Struct({ line: Schema.Number, column: Schema.Number })
    })
  )(error)

  if (Option.isNone(parsed)) {
    return undefined
  }

  return parsed.value.loc
}

function readTree(dir: string): string {
  let text = ""

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)

    text += entry.isDirectory() ? readTree(path) : readFileSync(path, "utf8")
  }

  return text
}

function run(
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  timeoutMs = 60_000,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ code: number; output: string; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env })
    let stdout = ""
    let output = ""

    const timer = setTimeout(() => {
      child.kill("SIGKILL")
    }, timeoutMs)

    child.stdout.on("data", (chunk) => {
      stdout += chunk
      output += chunk
    })
    child.stderr.on("data", (chunk) => {
      output += chunk
    })
    child.on("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? 1, output, stdout })
    })
  })
}
