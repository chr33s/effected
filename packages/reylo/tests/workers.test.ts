import assert from "node:assert/strict"
import { readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { join, relative, resolve } from "node:path"
import { describe, it } from "node:test"
import * as esbuild from "esbuild"
import { PgClient } from "@effect/sql-pg"
import { Effect, Redacted } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { Miniflare } from "miniflare"
import { resolveNodeModule, tempProject } from "./helpers.ts"
import type { Project } from "./helpers.ts"
import { rejection } from "./vite-helpers.ts"

const SCHEMA =
  "create table if not exists accounts (id integer primary key, name text not null, avatar blob);\n"

const WORKER = `import { D1Client } from "@effect/sql-d1"
import { Effect, Option } from "effect"
import { batch } from "@chr33s/effected-reylo/d1"
import insertAccount from "./insert_account.sql"
import findAccount from "./find_account.sql"
import wide from "./wide.sql"

export default {
  async fetch(_request, env) {
    await env.DB.exec("${SCHEMA.trim()}")

    const program = Effect.gen(function* () {
      const [, account] = yield* batch([
        insertAccount.batch({ id: 1, name: "Ada", avatar: new Uint8Array([1, 2, 255]) }),
        findAccount.batch({ id: 1 }),
      ])
      const found = Option.getOrNull(account)
      const rounded = yield* Effect.flip(wide({}))
      const avatar = found?.avatar instanceof Uint8Array ? Array.from(found.avatar) : found?.avatar

      return { found: found && { ...found, avatar }, rounded: rounded._tag }
    })

    return Response.json(
      await Effect.runPromise(program.pipe(Effect.provide(D1Client.layer({ db: env.DB })))),
    )
  },
}
`

function writeWrangler(dir: string): void {
  writeFileSync(
    join(dir, "cloudflare.config.ts"),
    `export default {
  worker: {
    name: "worker",
    entrypoint: "./worker.js",
    compatibilityDate: "2026-01-01",
    env: {
      DB: { type: "d1", name: "db", id: "local" }
    }
  }
}
`
  )
}

function workerProject(): Project {
  const project = tempProject({
    reylo: "schema:\n  - schema.sql\nintegers: number\ndirect_url: file:./dev.db\n"
  })

  symlinkSync(resolveNodeModule("@effect/sql-d1"), join(project.dir, "node_modules/@effect/sql-d1"))
  writeFileSync(join(project.dir, "schema.sql"), SCHEMA)
  writeFileSync(
    join(project.dir, "insert_account.sql"),
    "insert or replace into accounts (id, name, avatar) values (:id, :name, :avatar)\n"
  )
  writeFileSync(
    join(project.dir, "find_account.sql"),
    "select id, name, avatar from accounts where id = :id\n"
  )
  // D1 returns 2^53 + 1 as the rounded 2^53, which a SafeInteger refuses.
  writeFileSync(join(project.dir, "wide.sql"), "select 9007199254740993 as value\n")
  writeFileSync(join(project.dir, "worker.js"), WORKER)

  return project
}

type EsmModule = { readonly type: "esm"; readonly contents: string }

function collectModules(root: string, dir = root) {
  const modules: Record<string, EsmModule> = {}

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)

    if (entry.isDirectory()) {
      Object.assign(modules, collectModules(root, path))
    } else if (entry.name.endsWith(".js") || entry.name.endsWith(".mjs")) {
      modules[relative(root, path).replaceAll("\\", "/")] = {
        type: "esm",
        contents: readFileSync(path, "utf8")
      }
    }
  }

  return modules
}

/** No `nodejs_compat`: the bundle must load on plain workerd. */
async function serve(options: { scriptPath: string; modulesRoot: string }) {
  const mainModule = relative(options.modulesRoot, options.scriptPath).replaceAll("\\", "/")
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: "worker",
          compatibilityDate: "2026-01-01",
          env: { DB: { type: "d1", id: "DB" } },
          manifest: {
            mainModule,
            modules: collectModules(options.modulesRoot)
          }
        }
      }
    ]
  })

  try {
    return await (await mf.dispatchFetch("http://localhost/")).json()
  } finally {
    await mf.dispose()
  }
}

const expected = { found: { id: 1, name: "Ada", avatar: [1, 2, 255] }, rounded: "SchemaError" }

describe("cloudflare workers", () => {
  it("runs an esbuild bundle against D1 with integers: number", async () => {
    const { default: reyloEffect } = await import("@chr33s/effected-reylo/esbuild")
    const project = workerProject()

    try {
      await esbuild.build({
        absWorkingDir: project.dir,
        entryPoints: ["worker.js"],
        bundle: true,
        format: "esm",
        platform: "neutral",
        conditions: ["workerd", "worker", "browser"],
        mainFields: ["module", "main"],
        outfile: "out/worker.js",
        logLevel: "silent",
        plugins: [reyloEffect()]
      })

      const bundled = readFileSync(join(project.dir, "out/worker.js"), "utf8")

      assert.doesNotMatch(bundled, /from "node:/)
      assert.match(bundled, /SafeInteger/)
      assert.deepEqual(
        await serve({ scriptPath: join(project.dir, "out/worker.js"), modulesRoot: project.dir }),
        expected
      )
    } finally {
      await project.cleanup()
    }
  })

  it("builds with @cloudflare/vite-plugin and runs against D1", async () => {
    const vite = await import("vite")
    const { cloudflare } = await import("@cloudflare/vite-plugin")
    const { default: reyloEffect } = await import("@chr33s/effected-reylo/vite")
    const project = workerProject()

    writeWrangler(project.dir)

    try {
      const builder = await vite.createBuilder({
        configFile: false,
        root: project.dir,
        logLevel: "silent",
        plugins: [
          cloudflare({ viteEnvironment: { name: "worker" }, inspectorPort: false }),
          reyloEffect({ serverEnvironments: ["worker"] })
        ]
      })

      await builder.buildApp()

      const workerEnv = builder.environments.worker
      assert.ok(workerEnv)
      const out = resolve(project.dir, workerEnv.config.build.outDir)

      assert.deepEqual(
        await serve({ scriptPath: join(out, "index.js"), modulesRoot: out }),
        expected
      )
    } finally {
      await project.cleanup()
    }
  })

  it("rejects a .sql import in a Worker environment that is not selected", async () => {
    const vite = await import("vite")
    const { cloudflare } = await import("@cloudflare/vite-plugin")
    const { default: reyloEffect } = await import("@chr33s/effected-reylo/vite")
    const project = workerProject()
    writeWrangler(project.dir)

    try {
      const builder = await vite.createBuilder({
        configFile: false,
        root: project.dir,
        logLevel: "silent",
        environments: { api: { consumer: "server" } },
        plugins: [
          cloudflare({ viteEnvironment: { name: "worker" }, inspectorPort: false }),
          reyloEffect({ serverEnvironments: ["api"] })
        ]
      })

      const failed = await rejection(() => builder.buildApp())

      assert.match(failed.message, /environment "worker"/)
      assert.match(failed.message, /serverEnvironments/)
    } finally {
      await project.cleanup()
    }
  })

  it("serves through the Cloudflare dev runner and recompiles an edited query", async () => {
    const vite = await import("vite")
    const { cloudflare } = await import("@cloudflare/vite-plugin")
    const { default: reyloEffect } = await import("@chr33s/effected-reylo/vite")
    const project = workerProject()
    writeWrangler(project.dir)

    const server = await vite.createServer({
      configFile: false,
      root: project.dir,
      logLevel: "silent",
      server: { port: 0, host: "127.0.0.1" },
      plugins: [
        cloudflare({ viteEnvironment: { name: "worker" }, inspectorPort: false }),
        reyloEffect({ serverEnvironments: ["worker"] })
      ]
    })

    try {
      await server.listen()
      // SAFETY: a listening Vite server on a TCP port reports an AddressInfo.
      const { port } = server.httpServer!.address() as AddressInfo
      const url = `http://127.0.0.1:${port}/`

      assert.deepEqual(await (await fetch(url)).json(), expected)

      writeFileSync(
        join(project.dir, "find_account.sql"),
        "select id, name, avatar, 'edited' as tag from accounts where id = :id\n"
      )

      const edited = await poll(url, (body) => body.found?.tag === "edited")

      assert.deepEqual(edited.found, { id: 1, name: "Ada", avatar: [1, 2, 255], tag: "edited" })
    } finally {
      await server.close()
      await project.cleanup()
    }
  })

  const pg = process.env.REYLO_TEST_PG

  it(
    "runs a Postgres query through Hyperdrive with nodejs_compat",
    { skip: pg === undefined ? "set REYLO_TEST_PG to run Postgres on Workers" : false },
    async () => {
      const url = pg ?? ""
      const vite = await import("vite")
      const { cloudflare } = await import("@cloudflare/vite-plugin")
      const { default: reyloEffect } = await import("@chr33s/effected-reylo/vite")
      const project = tempProject({ reylo: `direct_url: ${url}\n` })

      await postgres(
        url,
        "create table if not exists reylo_workers_accounts (id int4 primary key, name text not null)",
        "insert into reylo_workers_accounts values (1, 'Ada') on conflict (id) do nothing"
      )

      for (const name of ["@effect/sql-pg", "pg"]) {
        symlinkSync(resolveNodeModule(name), join(project.dir, "node_modules", name))
      }
      writeFileSync(
        join(project.dir, "find_account.sql"),
        "select id, name from reylo_workers_accounts where id = :id\n"
      )
      writeFileSync(
        join(project.dir, "worker.js"),
        `import { PgClient } from "@effect/sql-pg"
import { Effect, Option, Redacted } from "effect"
import findAccount from "./find_account.sql"

export default {
  async fetch(_request, env) {
    const layer = PgClient.layer({ url: Redacted.make(env.HYPERDRIVE.connectionString) })
    const found = await Effect.runPromise(findAccount({ id: 1 }).pipe(Effect.provide(layer)))

    return Response.json({ found: Option.getOrNull(found) })
  },
}
`
      )
      writeFileSync(
        join(project.dir, "cloudflare.config.ts"),
        `export default {
  worker: {
    name: "worker",
    entrypoint: "./worker.js",
    compatibilityDate: "2026-01-01",
    compatibilityFlags: ["nodejs_compat"],
    env: {
      HYPERDRIVE: { type: "hyperdrive", id: "local", dev: { connectionString: ${JSON.stringify(url)} } }
    }
  }
}
`
      )

      try {
        const builder = await vite.createBuilder({
          configFile: false,
          root: project.dir,
          logLevel: "silent",
          plugins: [
            cloudflare({ viteEnvironment: { name: "worker" }, inspectorPort: false }),
            reyloEffect({ serverEnvironments: ["worker"] })
          ]
        })

        await builder.buildApp()

        const workerEnv = builder.environments.worker
        assert.ok(workerEnv)
        const out = resolve(project.dir, workerEnv.config.build.outDir)

        const mf = new Miniflare({
          workers: [
            {
              config: {
                name: "worker",
                compatibilityDate: "2026-01-01",
                compatibilityFlags: ["nodejs_compat"],
                env: {
                  HYPERDRIVE: { type: "hyperdrive", id: "local", dev: { connectionString: url } }
                },
                manifest: {
                  mainModule: "index.js",
                  modules: collectModules(out)
                }
              }
            }
          ]
        })

        try {
          const body = await (await mf.dispatchFetch("http://localhost/")).json()

          assert.deepEqual(body, { found: { id: 1, name: "Ada" } })
        } finally {
          await mf.dispose()
        }
      } finally {
        await postgres(url, "drop table if exists reylo_workers_accounts")
        await project.cleanup()
      }
    }
  )
})

function postgres(url: string, ...statements: ReadonlyArray<string>): Promise<void> {
  const run = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    for (const statement of statements) {
      yield* sql.unsafe(statement)
    }
  })

  return Effect.runPromise(
    run.pipe(Effect.provide(PgClient.layer({ url: Redacted.make(url) })), Effect.scoped)
  )
}

type Body = { readonly found?: { readonly tag?: string } }

async function poll(url: string, done: (body: Body) => boolean): Promise<Body> {
  const deadline = Date.now() + 10_000

  for (;;) {
    const text = await (await fetch(url)).text()
    let body: Body | undefined

    try {
      // SAFETY: the test Worker answers with this JSON shape.
      body = JSON.parse(text) as Body
    } catch {
      // A reload can answer with an HTML error page; ask again.
    }

    if (body !== undefined && done(body)) {
      return body
    }

    if (Date.now() > deadline) {
      throw new Error(`no matching response before the deadline: ${text}`)
    }

    await new Promise((resolve) => {
      setTimeout(resolve, 100)
    })
  }
}
