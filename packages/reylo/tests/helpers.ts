import { spawnSync } from "node:child_process"
import { DatabaseSync } from "node:sqlite"
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect, Layer } from "effect"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Session } from "../src/analysis.ts"
import type { Session as AnalysisSession } from "../src/analysis.ts"
import * as emit from "../src/emit.ts"
import { host } from "../src/host.ts"
import type { HostServices } from "../src/host.ts"

export const workspace = fileURLToPath(new URL("..", import.meta.url))
export const rootNodeModules = join(workspace, "../../node_modules")

export function resolveNodeModule(name: string): string {
  const local = join(workspace, "node_modules", name)

  return existsSync(local) ? local : join(rootNodeModules, name)
}

export type Project = {
  readonly dir: string
  readonly db: string
  cleanup(): Promise<void>
}

export function tempProject(
  options: { readonly schemaSql?: string; readonly reylo?: string } = {}
): Project {
  const dir = mkdtempSync(join(tmpdir(), "effected-reylo-"))
  const db = join(dir, "dev.db")
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", type: "module" }))
  writeFileSync(join(dir, ".reylo.yaml"), options.reylo ?? "direct_url: file:./dev.db\n")
  const modules = join(dir, "node_modules")
  mkdirSync(join(modules, "@chr33s"), { recursive: true })
  mkdirSync(join(modules, "@effect"), { recursive: true })
  symlinkSync(workspace, join(modules, "@chr33s/effected-reylo"))
  symlinkSync(resolveNodeModule("effect"), join(modules, "effect"))
  symlinkSync(
    resolveNodeModule("@effect/sql-sqlite-node"),
    join(modules, "@effect/sql-sqlite-node")
  )

  if (options.schemaSql !== undefined) {
    const database = new DatabaseSync(db)
    database.exec(options.schemaSql)
    database.close()
  }

  return {
    dir,
    db,
    async cleanup() {
      await host.runPromise(emit.releaseAnalysis)
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

/** Runs `tsc --runExternalCode` over every query and module of `dir`, with `env` added. */
export function compileProject(dir: string, env: Readonly<Record<string, string>>) {
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        module: "nodenext",
        moduleResolution: "nodenext",
        target: "es2023",
        skipLibCheck: true
      },
      contentMappers: [{ package: "@chr33s/effected-reylo", extensions: [".sql"] }],
      include: ["**/*.ts", "**/*.sql"]
    })
  )

  const result = spawnSync(
    process.execPath,
    [resolveNodeModule("typescript/bin/tsc"), "--runExternalCode", "--pretty", "false"],
    { cwd: dir, encoding: "utf8", timeout: 60_000, env: { ...process.env, ...env } }
  )

  return { code: result.status, output: result.stdout + result.stderr }
}

export async function loadModule(dir: string, code: string, file = "query.js") {
  const path = join(dir, file)
  writeFileSync(path, code)

  return import(`${pathToFileURL(path).href}?t=${Date.now()}-${Math.random()}`)
}

/** A SQLite client beside the Node platform services `migrate` reads files through. */
export function provideDb<A, E, R>(filename: string, effect: Effect.Effect<A, E, R>) {
  return effect.pipe(
    Effect.provide(Layer.mergeAll(SqliteClient.layer({ filename }), NodeServices.layer))
  )
}

/** The analysis effects run on the process host, as the bundler hooks run them. */
export const emitModule = (path: string, sql: string, session?: AnalysisSession) =>
  host.runPromise(emit.emitModule(path, sql, session))

export const releaseAnalysis = () => host.runPromise(emit.releaseAnalysis)

export const sessionFor = (dir: string) => host.runPromise(Session.for(dir))

export const run = <A, E>(effect: Effect.Effect<A, E, HostServices>) => host.runPromise(effect)

/** The typed failure. A success becomes a defect, so the test fails with its value. */
export function failure<A, E>(effect: Effect.Effect<A, E, never>): Promise<E> {
  return Effect.runPromise(Effect.flip(effect))
}
