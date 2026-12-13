/**
 * The SQLite drivers a project lists, each asked to prepare an analyzed statement: a driver may
 * bundle an older SQLite than the engine's and refuse what the engine accepts.
 */
import { fork } from "node:child_process"
import { existsSync, readFileSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Option, Predicate, Schema } from "effect"
import { packageDir } from "./reylo-engine.ts"

export type SqliteDriver = {
  readonly name: string
  says(refusal: string): string
  refuses(sql: string, params: number): Promise<string | undefined>
  close(): Promise<void>
}

/** What better-sqlite3, libsql and Turso's compatibility layer share. */
type SyncDatabase = {
  prepare(sql: string): { get(): { readonly v: string } }
  close(): void
}

type SyncDatabaseClass = new (
  path: string,
  options: { readonly readonly: boolean; readonly fileMustExist?: boolean }
) => SyncDatabase

type Sqlite3Statement = { finalize(): void }

type Sqlite3Database = {
  get(sql: string, done: (error: Error | null, row: { readonly v: string }) => void): void
  prepare(sql: string, done: (error: Error | null) => void): Sqlite3Statement
  close(done: () => void): void
}

type Sqlite3Module = {
  readonly OPEN_READONLY: number
  readonly Database: new (
    path: string,
    mode: number,
    done: (error: Error | null) => void
  ) => Sqlite3Database
}

type Opener = (require: NodeJS.Require, path: string) => Promise<SqliteDriver>

function sync(name: string, database: SyncDatabase): SqliteDriver {
  let version: string

  try {
    version = database.prepare("select sqlite_version() as v").get().v
  } catch (error) {
    try {
      database.close()
    } catch {
      // Ignore close error on failed init.
    }
    throw error
  }

  return {
    name,
    says: (refusal) => `${name} runs SQLite ${version}, which refuses this statement: ${refusal}`,
    async refuses(sql) {
      try {
        database.prepare(sql)

        return undefined
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    },
    async close() {
      database.close()
    }
  }
}

const DRIVERS: ReadonlyArray<readonly [string, Opener]> = [
  [
    "better-sqlite3",
    async (require, path) => {
      // SAFETY: better-sqlite3 exports its Database class.
      const Database = require("better-sqlite3") as SyncDatabaseClass

      return sync("better-sqlite3", new Database(path, { readonly: true, fileMustExist: true }))
    }
  ],
  [
    // `@libsql/client` opens a file through the `libsql` package, its own dependency.
    "@libsql/client",
    async (require, path) => {
      // SAFETY: libsql exports a better-sqlite3 compatible Database class.
      const Database = createRequire(require.resolve("@libsql/client"))(
        "libsql"
      ) as SyncDatabaseClass

      return sync("@libsql/client", new Database(path, { readonly: true }))
    }
  ],
  [
    "libsql",
    async (require, path) => {
      // SAFETY: libsql exports a better-sqlite3 compatible Database class.
      const Database = require("libsql") as SyncDatabaseClass

      return sync("libsql", new Database(path, { readonly: true }))
    }
  ],
  ["sqlite3", openSqlite3],
  [
    "@tursodatabase/database",
    async (require, path) => {
      const url = pathToFileURL(require.resolve("@tursodatabase/database/compat")).href

      // SAFETY: Turso's compat entry exports a better-sqlite3 compatible Database class.
      const { Database } = (await import(url)) as { readonly Database: SyncDatabaseClass }

      return sync("@tursodatabase/database", new Database(path, { readonly: true }))
    }
  ],
  ["wrangler", openD1]
]

async function openSqlite3(require: NodeJS.Require, path: string): Promise<SqliteDriver> {
  // SAFETY: sqlite3 exports its Database class and open flags.
  const sqlite3 = require("sqlite3") as Sqlite3Module

  const database = await new Promise<Sqlite3Database>((done, fail) => {
    const opened = new sqlite3.Database(path, sqlite3.OPEN_READONLY, (error) =>
      error ? fail(error) : done(opened)
    )
  })

  let version: string

  try {
    version = await new Promise<string>((done, fail) => {
      database.get("select sqlite_version() as v", (error, row) =>
        error ? fail(error) : done(row.v)
      )
    })
  } catch (error) {
    await new Promise<void>((done) => {
      database.close(() => done())
    })
    throw error
  }

  return {
    name: "sqlite3",
    says: (refusal) => `sqlite3 runs SQLite ${version}, which refuses this statement: ${refusal}`,
    refuses: (sql) =>
      new Promise((done) => {
        const statement = database.prepare(sql, (error) => {
          if (!error) {
            statement.finalize()
          }

          done(error ? error.message.replace(/^SQLITE_\w+: /u, "") : undefined)
        })
      }),
    close: () =>
      new Promise((done) => {
        database.close(() => done())
      })
  }
}

type D1 = {
  readonly version: string
  close(): void
  explain(sql: string, params: number, ddl: ReadonlyArray<string>): Promise<string | undefined>
}

/** How long workerd may take to start. */
const D1_START = 30_000

const d1s = new Map<string, { readonly config: string; readonly started: Promise<D1> }>()

function wranglerConfig(dir: string): string {
  return ["wrangler.json", "wrangler.jsonc", "wrangler.toml"]
    .map((name) => {
      try {
        const { size, mtimeMs } = statSync(join(dir, name))

        return `${name} ${size} ${mtimeMs}`
      } catch {
        return ""
      }
    })
    .join("\0")
}

/** The project's D1, as wrangler runs it locally, replaying the analysis database's schema. */
async function openD1(require: NodeJS.Require, path: string): Promise<SqliteDriver> {
  const entry = require.resolve("wrangler")
  const dir = dirname(require.resolve("./package.json"))
  const key = `${entry}\0${dir}\0${path}`
  const config = wranglerConfig(dir)
  let held = d1s.get(key)

  if (held?.config !== config) {
    held?.started.then(
      (d1) => d1.close(),
      () => undefined
    )

    const started = startD1(entry, dir, () => {
      if (d1s.get(key)?.started === started) {
        d1s.delete(key)
      }
    })

    // A start that failed is forgotten, so the next statement tries workerd again.
    started.catch(() => {
      if (d1s.get(key)?.started === started) {
        d1s.delete(key)
      }
    })
    held = { config, started }
    d1s.set(key, held)
  }

  const d1 = await held.started
  const schema = new DatabaseSync(path, { readOnly: true })

  return {
    name: "wrangler",
    says: (refusal) =>
      `Cloudflare D1, as wrangler ${d1.version} runs it locally, refuses this statement: ${refusal}`,
    async refuses(sql, params) {
      let ddl: Array<string>

      try {
        ddl = schemaDdl(schema)
      } catch {
        return undefined
      }

      return d1.explain(sql, params, ddl)
    },
    async close() {
      schema.close()
    }
  }
}

function schemaDdl(database: DatabaseSync): Array<string> {
  return database
    .prepare(
      `select s.sql from sqlite_schema s where s.sql is not null and substr(s.name, 1, 7) <> 'sqlite_' and substr(s.name, 1, 4) <> '_cf_'
         and not exists (select 1 from pragma_table_list p where p.name = s.name and p.type = 'shadow') order by s.rowid`
    )
    .all()
    .flatMap((row) => (Predicate.isString(row.sql) ? [row.sql] : []))
}

/** What the D1 proxy child process sends: `ready`, then one `explain` answer per request. */
const ProxyMessage = Schema.Struct({
  kind: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.Number),
  d1: Schema.optionalKey(Schema.Boolean),
  error: Schema.optionalKey(Schema.String)
})

type ProxyMessage = Schema.Schema.Type<typeof ProxyMessage>

/** Anything else on the channel reads as an empty message, which no waiter matches. */
const decodeProxyMessage = Schema.decodeUnknownOption(ProxyMessage)

const NO_MESSAGE: ProxyMessage = {}

/** D1 proxy in a child process: workerd, started once per project. */
async function startD1(entry: string, dir: string, ended: () => void): Promise<D1> {
  const version = wranglerVersion(entry)
  const extension = import.meta.url.slice(import.meta.url.lastIndexOf("."))
  const proxyPath = fileURLToPath(new URL(`./d1-proxy${extension}`, import.meta.url))

  const child = fork(proxyPath, [entry, dir], {
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" }
  })

  child.unref()

  const pending = new Map<number, (error: string | undefined) => void>()
  let next = 0
  let sent: string | undefined

  const gone = new Promise<never>((_, fail) => {
    child.once("exit", () => fail(new Error("D1's process ended")))
  })

  gone.catch(() => undefined)

  child.on("message", (raw) => {
    const message = Option.getOrElse(decodeProxyMessage(raw), () => NO_MESSAGE)

    if (message.kind !== "explain" || message.id === undefined) {
      return
    }

    pending.get(message.id)?.(message.error)
    pending.delete(message.id)

    if (pending.size === 0) {
      child.channel?.unref()
    }
  })

  let running = false

  child.once("exit", () => {
    if (running) {
      ended()
    }

    for (const settle of pending.values()) {
      settle(undefined)
    }

    pending.clear()
  })

  const stop = () => {
    if (child.connected) {
      child.send({ kind: "close" })
    }

    setTimeout(() => child.kill(), 2000).unref()
  }

  try {
    const timeout = new Promise<never>((_, fail) => {
      setTimeout(() => fail(new Error("workerd did not start")), D1_START).unref()
    })

    const ready = await Promise.race([
      gone,
      timeout,
      // SAFETY: the D1 proxy's first message is `ready`.
      new Promise<ProxyMessage>((done) => {
        child.once("message", (raw) =>
          done(Option.getOrElse(decodeProxyMessage(raw), () => NO_MESSAGE))
        )
      })
    ])

    if (!ready.d1) {
      throw new Error("the wrangler config binds no D1 database")
    }
  } catch (error) {
    stop()
    throw error
  }

  running = true
  child.channel?.unref()

  return {
    version,
    close: stop,
    explain: (sql, params, ddl) =>
      new Promise((done) => {
        if (!child.connected) {
          done(undefined)

          return
        }

        const id = next++

        pending.set(id, (error) => {
          const message = error
            ?.replace(/^D1_ERROR: /u, "")
            .replace(/ at offset \d+/u, "")
            .replace(/: SQLITE_\w+$/u, "")

          done(
            message && !message.startsWith("Wrong number of parameter bindings")
              ? message
              : undefined
          )
        })

        child.channel?.ref()

        const text = JSON.stringify(ddl)

        if (text !== sent) {
          child.send({ kind: "schema", ddl })
          sent = text
        }

        child.send({ kind: "explain", id, sql, params })
      })
  }
}

function wranglerVersion(entry: string): string {
  for (let dir = dirname(entry); dirname(dir) !== dir; dir = dirname(dir)) {
    const file = join(dir, "package.json")

    if (!existsSync(file)) {
      continue
    }

    let parsed: unknown

    try {
      parsed = JSON.parse(readFileSync(file, "utf8"))
    } catch {
      continue
    }

    if (Predicate.hasProperty(parsed, "name") && parsed.name === "wrangler") {
      return Predicate.hasProperty(parsed, "version") && Predicate.isString(parsed.version)
        ? parsed.version
        : ""
    }
  }

  return ""
}

/** The drivers the project's package.json lists. */
function projectDrivers(root: string): Array<string> {
  const file = join(packageDir(root), "package.json")

  if (!existsSync(file)) {
    return []
  }

  const listed = new Set<string>()

  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"))

    for (const key of ["dependencies", "devDependencies", "optionalDependencies"]) {
      const group = Predicate.hasProperty(parsed, key) ? parsed[key] : undefined

      if (Predicate.isObject(group)) {
        for (const name of Object.keys(group)) {
          listed.add(name)
        }
      }
    }
  } catch {
    return []
  }

  return DRIVERS.flatMap(([name]) => (listed.has(name) ? [name] : []))
}

export async function openProjectDrivers(root: string, path: string): Promise<Array<SqliteDriver>> {
  if (path === ":memory:") {
    return []
  }

  const names = projectDrivers(root)

  if (names.length === 0) {
    return []
  }

  const require = createRequire(join(packageDir(root), "package.json"))

  const opened = await Promise.all(
    DRIVERS.flatMap(([name, open]) =>
      names.includes(name) ? [open(require, path).catch(() => undefined)] : []
    )
  )

  return opened.filter((driver) => driver !== undefined)
}

const utf8 = new TextEncoder()

const escapeRegex = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`)

/** Where in the statement a driver's refusal points: the function or token SQLite names. */
export function placeRefusal(sql: string, message: string) {
  const fn =
    /(?:no such function|not authorized to use function): ([\w$]+)/iu.exec(message)?.[1] ??
    /arguments to function ([\w$]+)\(\)/iu.exec(message)?.[1]

  const near = /near "([^"]+)"/u.exec(message)?.[1]

  const found = fn
    ? new RegExp(`\\b${escapeRegex(fn)}\\s*\\(`, "iu").exec(sql)
    : near
      ? new RegExp(escapeRegex(near), "iu").exec(sql)
      : null

  const at = found
    ? { index: found.index, text: fn ?? near ?? "" }
    : { index: sql.search(/\S/u), text: /\S+/u.exec(sql)?.[0] ?? "" }

  return {
    start: utf8.encode(sql.slice(0, Math.max(at.index, 0))).length,
    length: Math.max(utf8.encode(at.text).length, 1)
  }
}
