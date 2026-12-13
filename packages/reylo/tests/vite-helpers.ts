import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { DatabaseSync } from "node:sqlite"
import type * as Vite from "vite"
import type { InlineConfig, Plugin, ViteDevServer } from "vite"
import { resolveNodeModule } from "./helpers.ts"

export const workspace = fileURLToPath(new URL("..", import.meta.url))

export type ViteModule = typeof Vite

const specifier = process.env.REYLO_VITE_PACKAGE ?? "vite"

export function vitePackage(): string {
  return specifier
}

export async function loadVite(): Promise<ViteModule> {
  // SAFETY: REYLO_VITE_PACKAGE selects another Vite 8 build with the same public entry.
  return (await import(specifier)) as ViteModule
}

export async function loadPlugin(): Promise<
  (options?: {
    serverEnvironments?: ReadonlyArray<string>
    nodeEnvironments?: ReadonlyArray<string>
  }) => Plugin
> {
  const loaded = await import(pathToFileURL(join(workspace, "dist/vite.js")).href)

  // SAFETY: dist/vite.js is the built default export of src/vite.ts.
  return (
    loaded as {
      default: (options?: {
        serverEnvironments?: ReadonlyArray<string>
        nodeEnvironments?: ReadonlyArray<string>
      }) => Plugin
    }
  ).default
}

export type ViteFixture = {
  readonly dir: string
  readonly db: string
}

export function fixture(reylo = "direct_url: file:./dev.db\n"): ViteFixture {
  // The canonical path: macOS's tmpdir is a symlink, and Vite would watch the project under both
  // names, replaying the fixture's own writes as late changes to modules a test already loaded.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "reylo-vite-")))
  const db = join(dir, "dev.db")

  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", type: "module" }))
  writeFileSync(join(dir, ".reylo.yaml"), reylo)
  const modules = join(dir, "node_modules")

  mkdirSync(join(modules, "@chr33s"), { recursive: true })
  mkdirSync(join(modules, "@effect"), { recursive: true })
  symlinkSync(workspace, join(modules, "@chr33s/effected-reylo"), "dir")
  symlinkSync(resolveNodeModule("effect"), join(modules, "effect"), "dir")
  symlinkSync(
    resolveNodeModule("@effect/sql-sqlite-node"),
    join(modules, "@effect/sql-sqlite-node"),
    "dir"
  )
  symlinkSync(resolveNodeModule("vite"), join(modules, "vite"), "dir")

  return { dir, db }
}

export function seed(db: string, sql: string): void {
  const database = new DatabaseSync(db)

  database.exec(sql)
  database.close()
}

export async function createDev(
  dir: string,
  plugin: Plugin,
  config: InlineConfig = {}
): Promise<ViteDevServer> {
  const vite = await loadVite()
  const { plugins: extra = [], server, ...rest } = config

  const created = await vite.createServer({
    configFile: false,
    root: dir,
    logLevel: "silent",
    appType: "custom",
    ...rest,
    plugins: [plugin, ...extra],
    server: { middlewareMode: true, ...server }
  })

  await settled(created.watcher)

  return created
}

/**
 * macOS can report a write made just before the server started as a later change, reloading
 * modules the test holds. Wait (bounded) until the watcher is quiet.
 */
async function settled(watcher: ViteDevServer["watcher"], quiet = 300, limit = 3000) {
  const deadline = Date.now() + limit
  let last = Date.now()

  const seen = () => {
    last = Date.now()
  }

  watcher.on("all", seen)

  try {
    while (Date.now() - last < quiet && Date.now() < deadline) {
      await new Promise((resolve) => {
        setTimeout(resolve, 25)
      })
    }
  } finally {
    watcher.off("all", seen)
  }
}

export async function until(label: string, ready: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + 8000
  let detail = "not ready"

  while (Date.now() < deadline) {
    try {
      if (await ready()) {
        return
      }
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error)
    }

    await new Promise((resolve) => {
      setTimeout(resolve, 40)
    })
  }

  throw new Error(`timed out waiting for ${label}: ${detail}`)
}

export async function rejection<A>(run: () => Promise<A>): Promise<Error> {
  try {
    await run()
  } catch (error) {
    if (error instanceof Error) {
      return error
    }

    return new Error(String(error))
  }

  throw new Error("expected the call to fail")
}

export function linkSqlClients(dir: string): void {
  const modules = join(dir, "node_modules")

  mkdirSync(join(modules, "@effect"), { recursive: true })
  mkdirSync(join(modules, "@electric-sql"), { recursive: true })
  symlinkSync(resolveNodeModule("@effect/sql-pg"), join(modules, "@effect/sql-pg"), "dir")
  symlinkSync(resolveNodeModule("@effect/sql-mysql2"), join(modules, "@effect/sql-mysql2"), "dir")
  symlinkSync(
    resolveNodeModule("@electric-sql/pglite"),
    join(modules, "@electric-sql/pglite"),
    "dir"
  )
  symlinkSync(resolveNodeModule("pg"), join(modules, "pg"), "dir")
  symlinkSync(resolveNodeModule("mysql2"), join(modules, "mysql2"), "dir")
}
