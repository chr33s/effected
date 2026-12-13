/**
 * Child process that compiles statements on Cloudflare D1 (or Durable Objects SQLite) via the
 * project's wrangler, answering over IPC so workerd stdout never touches the content mapper.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { Option, Predicate, Schema } from "effect"

type D1Statement = {
  bind(...values: ReadonlyArray<string | number | null>): D1Statement
  all(): Promise<{
    readonly results: ReadonlyArray<{ readonly type?: string; readonly name?: string }>
  }>
  run(): Promise<void>
}

type D1 = {
  prepare(sql: string): D1Statement
  batch(statements: ReadonlyArray<D1Statement>): Promise<void>
}

type Message =
  | { readonly kind: "schema"; readonly ddl: ReadonlyArray<string> }
  | { readonly kind: "explain"; readonly id: number; readonly sql: string; readonly params: number }
  | { readonly kind: "close" }

type Outgoing =
  | { readonly kind: "ready"; readonly d1: boolean; readonly storage: "durable-object" | "d1" }
  | { readonly kind: "explain"; readonly id: number; readonly error?: string }

type WranglerModule = {
  readonly getPlatformProxy: (options: {
    readonly configPath?: string
    readonly persist: boolean
    readonly remoteBindings: boolean
  }) => Promise<{
    readonly env: Readonly<Record<string, D1 | undefined>>
    dispose(): Promise<void>
  }>
}

type D1Config = {
  name: string
  compatibility_date?: string
  d1_databases: ReadonlyArray<{
    readonly binding: string
    readonly database_name: string
    readonly database_id: string
  }>
}

const send = (message: Outgoing) => process.send?.(message)
const [wrangler, dir] = process.argv.slice(2)

if (wrangler === undefined || dir === undefined) {
  throw new Error("d1-proxy requires wrangler path and working directory arguments")
}

process.chdir(dir)

// SAFETY: wrangler's main entry exports `getPlatformProxy`.
const wranglerModule = (await import(pathToFileURL(wrangler).href)) as WranglerModule

const isD1 = (value: unknown): value is D1 =>
  Predicate.isObject(value) &&
  Predicate.hasProperty(value, "prepare") &&
  Predicate.isFunction(value.prepare) &&
  Predicate.hasProperty(value, "batch") &&
  Predicate.isFunction(value.batch)

let proxy = await wranglerModule.getPlatformProxy({ persist: false, remoteBindings: false })
let db = Object.values(proxy.env).find(isD1)
let scratch: string | undefined

const config = ["wrangler.json", "wrangler.jsonc", "wrangler.toml"]
  .flatMap((name) => (existsSync(name) ? [readFileSync(name, "utf8")] : []))
  .join("\n")

if (!db && /\bnew_sqlite_classes\b|\bstorage"?\s*[:=]\s*"sqlite"/u.test(config)) {
  await proxy.dispose().catch(() => undefined)
  scratch = mkdtempSync(join(tmpdir(), "reylo-d1-"))
  const date = /compatibility_date"?\s*[:=]\s*"(\d{4}-\d{2}-\d{2})"/u.exec(config)?.[1]

  const own: D1Config = {
    name: "reylo-sqlite-check",
    d1_databases: [
      {
        binding: "DB",
        database_name: "reylo-sqlite-check",
        database_id: "00000000-0000-0000-0000-000000000000"
      }
    ]
  }

  if (date !== undefined) {
    own.compatibility_date = date
  }

  writeFileSync(join(scratch, "wrangler.json"), JSON.stringify(own))

  try {
    proxy = await wranglerModule.getPlatformProxy({
      configPath: join(scratch, "wrangler.json"),
      persist: false,
      remoteBindings: false
    })
  } catch (error) {
    rmSync(scratch, { recursive: true, force: true })
    throw error
  }
  db = Object.values(proxy.env).find(isD1)
}

send({ kind: "ready", d1: db !== undefined, storage: scratch ? "durable-object" : "d1" })

async function end() {
  await proxy.dispose().catch(() => undefined)

  if (scratch) {
    rmSync(scratch, { recursive: true, force: true })
  }
}

const SchemaObject = Schema.Struct({ type: Schema.String, name: Schema.String })
const decodeSchemaObject = Schema.decodeUnknownOption(SchemaObject)

async function replay(d1: D1, ddl: ReadonlyArray<string>) {
  const { results } = await d1
    .prepare(
      "select type, name from sqlite_schema where type in ('view', 'table') and substr(name, 1, 7) <> 'sqlite_' and substr(name, 1, 4) <> '_cf_' order by type = 'table', rowid desc"
    )
    .all()

  let remaining: Array<{ readonly type: string; readonly name: string }> = []

  for (const row of results) {
    const decoded = decodeSchemaObject(row)

    if (Option.isSome(decoded)) {
      remaining.push(decoded.value)
    }
  }

  // Retry drops across passes so child tables are removed before FK-referenced parents.
  while (remaining.length > 0) {
    const next: Array<{ readonly type: string; readonly name: string }> = []

    for (const { type, name } of remaining) {
      const dropped = await d1
        .prepare(`drop ${type} if exists "${name.replaceAll('"', '""')}"`)
        .run()
        .then(
          () => true,
          () => false
        )

      if (!dropped) {
        next.push({ type, name })
      }
    }

    if (next.length === remaining.length) {
      break
    }

    remaining = next
  }

  for (const statement of ddl) {
    await d1
      .prepare(statement)
      .run()
      .catch(() => undefined)
  }
}

async function handle(message: Message) {
  if (message.kind === "close" || !db) {
    await end()
    process.exit(0)
  }

  if (message.kind === "schema") {
    await replay(db, message.ddl).catch(() => undefined)
  } else if (message.kind === "explain") {
    try {
      await db
        .prepare(`explain ${message.sql}`)
        .bind(...Array.from({ length: message.params }, () => null))
        .all()
      send({ kind: "explain", id: message.id })
    } catch (error) {
      send({
        kind: "explain",
        id: message.id,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }
}

let queue = Promise.resolve()

process.on("message", (message: Message) => {
  queue = queue.then(() => handle(message)).catch(() => undefined)
})

const shutdown = () => {
  void end().finally(() => process.exit(0))
}

process.on("disconnect", shutdown)
process.on("SIGTERM", shutdown)
process.on("SIGINT", shutdown)
