/**
 * Analysis against the project's database: the statement's `.reylo/` entry while it matches the
 * schema, else the native engine over a live connection; unreachable, `.reylo/` as it is.
 */
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs"
import { join } from "node:path"
import { Option, Predicate, Schema } from "effect"
import { MissingEngine, isNotMysql, isUnreachable, reason, sqlitePath } from "./reylo-engine.ts"
import type {
  Analysis,
  Dialect,
  Engine,
  EngineIo,
  Lexed,
  NativeConnection,
  NotMysql,
  NativeProject
} from "./reylo-engine.ts"
import { openProjectDrivers, placeRefusal } from "./sqlite-drivers.ts"
import type { SqliteDriver } from "./sqlite-drivers.ts"
import { originsOf } from "./origins.ts"

export type Outcome =
  | {
      readonly ok: true
      readonly analysis: Analysis
      readonly source: "cache" | "database"
      readonly entry: string
    }
  | { readonly ok: false; readonly message: string; readonly code: number }

/** The schema's fingerprint; null when the database cannot be reached, `fatal` when it never can. */
export type SchemaStatus = {
  readonly value: string | null
  readonly error?: string
  readonly fatal?: boolean
}

type Entry = {
  readonly version: 1
  readonly dialect: Dialect
  readonly schema: string
  readonly analysis: Analysis
  readonly at?: number
}

type Connection = EngineIo & {
  analyze(sql: string): Promise<Analysis>
  forget(): Promise<void>
  close(): Promise<void>
  /** The project's SQLite drivers, opened on first use: D1 starts workerd, which takes seconds. */
  readonly drivers?: () => Promise<ReadonlyArray<SqliteDriver>>
}

const ENTRY_VERSION = 1

const OFFLINE =
  "Cache-only analysis (REYLO_OFFLINE or offline in .reylo.yaml) opens no database connection"

/** Why a cache-only session cannot answer a statement. */
export const OFFLINE_MISS = `${OFFLINE}, and .reylo has no analysis of this statement: analyze it where the analysis database can be reached (a build or a test run in CI) and deploy .reylo with the application.`

/** How long a fingerprint is trusted; an unreachable database stays offline for a minute. */
const SCHEMA_TTL = 5000

const OFFLINE_TTL = 60_000

export class NativeSession {
  readonly project: NativeProject
  readonly #engine: Engine | MissingEngine
  readonly #engineFingerprint: string
  readonly #idle: number
  #url: string | undefined
  #io: Promise<Connection> | undefined
  #busy = 0
  #timer: ReturnType<typeof setTimeout> | undefined
  #schema: (SchemaStatus & { readonly at: number }) | undefined
  #schemaInFlight: Promise<SchemaStatus> | undefined
  #schemaGeneration = 0

  constructor(engine: Engine | MissingEngine, project: NativeProject, idle: number) {
    this.#engine = engine
    this.project = project
    this.#url = project.url
    this.#idle = idle
    this.#engineFingerprint = engine instanceof MissingEngine ? "unknown" : engine.fingerprint
  }

  lex(sql: string): Lexed {
    if (this.#engine instanceof MissingEngine) {
      throw this.#engine
    }

    return this.#engine.lex(sql, this.project.dialect)
  }

  /** Named by the statement, then by the server, so a dev and a test database keep one each. */
  entryFile(sql: string): string {
    return join(
      this.project.root,
      ".reylo",
      "queries",
      `${this.#statementKey(sql)}-${sha256(this.#server()).slice(0, 16)}.json`
    )
  }

  #statementKey(sql: string): string {
    return sha256(
      JSON.stringify([ENTRY_VERSION, this.#engineFingerprint, this.project.dialect, sql])
    ).slice(0, 32)
  }

  /** This server's entry for the statement, else the newest any other server wrote. */
  #offlineEntry(sql: string): { readonly file: string; readonly entry: Entry } | undefined {
    const own = this.entryFile(sql)
    const entry = readEntry(own)

    if (entry) {
      return { file: own, entry }
    }

    const dir = join(this.project.root, ".reylo", "queries")
    const prefix = `${this.#statementKey(sql)}-`
    let names: Array<string>

    try {
      names = readdirSync(dir).filter((name) => name.startsWith(prefix) && name.endsWith(".json"))
    } catch {
      return undefined
    }

    let newest: { readonly file: string; readonly entry: Entry } | undefined

    for (const file of names.map((name) => join(dir, name))) {
      const other = readEntry(file)

      if (other && (!newest || (other.at ?? -Infinity) > (newest.entry.at ?? -Infinity))) {
        newest = { file, entry: other }
      }
    }

    return newest
  }

  async analyze(sql: string): Promise<Outcome> {
    clearTimeout(this.#timer)
    this.#busy++

    try {
      const outcome = await this.#analyze(sql)

      if (outcome.ok && this.project.dialect === "sqlite") {
        const checked = await this.#onDrivers(sql, outcome)

        if (
          checked.ok &&
          checked.analysis !== outcome.analysis &&
          this.#schema?.value !== undefined &&
          this.#schema.value !== null
        ) {
          writeEntry(this.project.root, outcome.entry, {
            version: ENTRY_VERSION,
            dialect: this.project.dialect,
            schema: this.#schema.value,
            analysis: checked.analysis,
            at: Date.now()
          })
        }

        return checked
      }

      return outcome
    } finally {
      if (--this.#busy === 0 && this.#io && Number.isFinite(this.#idle)) {
        this.#timer = setTimeout(() => void this.#release(), this.#idle).unref()
      }
    }
  }

  /** A SQLite statement prepared on the app's own drivers too, whose SQLite may be older. */
  async #onDrivers(sql: string, outcome: Extract<Outcome, { ok: true }>): Promise<Outcome> {
    const { analysis } = outcome

    if (
      analysis.diagnostics.length > 0 ||
      this.#schema?.value === undefined ||
      this.#schema.value === null
    ) {
      return outcome
    }

    const io = await this.#connection().catch(() => undefined)
    const drivers = (await io?.drivers?.()) ?? []

    for (const driver of drivers) {
      const refusal = await driver.refuses(analysis.rewritten.sql, analysis.rewritten.order.length)

      if (refusal === undefined) {
        continue
      }

      const { start, length } = placeRefusal(sql, refusal)

      return {
        ...outcome,
        analysis: {
          ...analysis,
          diagnostics: [{ message: driver.says(refusal), start, length, code: 6 }]
        }
      }
    }

    return outcome
  }

  async #analyze(sql: string): Promise<Outcome> {
    if (this.project.error) {
      return { ok: false, message: this.project.error, code: 11 }
    }

    if (this.project.offline) {
      const engine = this.#engine

      if (engine instanceof MissingEngine) {
        return { ok: false, message: engine.message, code: 11 }
      }

      const hit = this.#offlineEntry(sql)

      return hit
        ? { ok: true, analysis: hit.entry.analysis, source: "cache", entry: hit.file }
        : { ok: false, message: OFFLINE_MISS, code: 4 }
    }

    if (!this.#url) {
      const hit = this.#engine instanceof MissingEngine ? undefined : this.#offlineEntry(sql)

      return hit
        ? { ok: true, analysis: hit.entry.analysis, source: "cache", entry: hit.file }
        : { ok: false, message: this.project.missingUrl, code: 4 }
    }

    const engine = this.#engine

    if (engine instanceof MissingEngine) {
      return { ok: false, message: engine.message, code: 11 }
    }

    const file = this.entryFile(sql)
    const schema = await this.schema()

    if (schema.fatal) {
      return { ok: false, message: schema.error ?? "Cannot load schema", code: 5 }
    }

    if (schema.value === null) {
      const hit = this.#offlineEntry(sql)

      if (hit) {
        return { ok: true, analysis: hit.entry.analysis, source: "cache", entry: hit.file }
      }

      return {
        ok: false,
        message: `${this.cannotConnect(schema.error)}; .reylo has no analysis of this statement.`,
        code: 5
      }
    }

    const entry = readEntry(file)

    // An entry from before column origins were traced is analyzed again while connected.
    if (entry && entry.schema === schema.value && entry.analysis.origins !== undefined) {
      return { ok: true, analysis: entry.analysis, source: "cache", entry: file }
    }

    let analysis: Analysis

    try {
      const io = await this.#connection()
      const analyzed = await io.analyze(sql)
      const origins = await originsOf(io, this.project.dialect, analyzed)
      const fresh = analyzed.fresh ?? (await freshnessOf(io, this.project.dialect, analyzed))

      analysis = fresh === undefined ? { ...analyzed, origins } : { ...analyzed, origins, fresh }
    } catch (error_) {
      if (error_ instanceof Error && isUnreachable(error_)) {
        await this.#release()
        this.#schema = { value: null, at: Date.now(), error: this.#reason(error_) }

        const hit = this.#offlineEntry(sql)

        if (hit) {
          return { ok: true, analysis: hit.entry.analysis, source: "cache", entry: hit.file }
        }

        return { ok: false, message: this.cannotConnect(this.#reason(error_)), code: 5 }
      }

      if (error_ instanceof Error && isNotMysql(error_)) {
        const error = this.notMysql(error_)

        await this.#release()
        this.#schema = { value: null, at: Date.now(), error, fatal: true }

        return { ok: false, message: error, code: 5 }
      }

      return { ok: false, message: this.#reason(error_), code: 5 }
    }

    writeEntry(this.project.root, file, {
      version: ENTRY_VERSION,
      dialect: this.project.dialect,
      schema: schema.value,
      analysis,
      at: Date.now()
    })

    return { ok: true, analysis, source: "database", entry: file }
  }

  /** A server that refuses the fingerprint query gets a value no entry matches: analysis goes live. */
  async schema(): Promise<SchemaStatus> {
    const now = Date.now()

    // Cache-only analysis never opens a connection, not even for the fingerprint.
    if (this.project.offline) {
      return (this.#schema ??= { value: null, at: now, error: OFFLINE })
    }

    if (
      this.#schema &&
      now - this.#schema.at < (this.#schema.value === null ? OFFLINE_TTL : SCHEMA_TTL)
    ) {
      return this.#schema
    }

    if (this.#schemaInFlight !== undefined) {
      return this.#schemaInFlight
    }

    const generation = this.#schemaGeneration

    const run = (async (): Promise<SchemaStatus> => {
      let io: Connection

      try {
        io = await this.#connection()
      } catch (error) {
        await this.#release()

        const next: SchemaStatus & { readonly at: number } =
          error instanceof Error && isUnreachable(error)
            ? { value: null, at: now, error: this.#reason(error) }
            : {
                value: null,
                at: now,
                error:
                  error instanceof Error && isNotMysql(error)
                    ? this.notMysql(error)
                    : this.#reason(error),
                fatal: true
              }

        if (this.#schemaGeneration === generation) {
          this.#schema = next
        }

        return next
      }

      try {
        const rows = await io.query(FINGERPRINT[this.project.dialect], [])
        const value = sha256(JSON.stringify(rows)).slice(0, 16)

        if (this.#schema?.value && this.#schema.value !== value) {
          await io.forget()
        }

        const next: SchemaStatus & { readonly at: number } = { value, at: now }

        if (this.#schemaGeneration === generation) {
          this.#schema = next
        }

        return next
      } catch (error) {
        let next: SchemaStatus & { readonly at: number }

        if (error instanceof Error && isUnreachable(error)) {
          await this.#release()
          next = { value: null, at: now, error: this.#reason(error) }
        } else {
          next = { value: `unverified ${process.pid} ${now}`, at: now }
        }

        if (this.#schemaGeneration === generation) {
          this.#schema = next
        }

        return next
      }
    })()

    this.#schemaInFlight = run

    try {
      return await run
    } finally {
      if (this.#schemaInFlight === run) {
        this.#schemaInFlight = undefined
      }
    }
  }

  /** Reads the fingerprint again now, however recent the last read; whether it changed. */
  async recheck(): Promise<boolean> {
    const before = this.#schema?.value

    this.#schemaGeneration++
    this.#schemaInFlight = undefined

    if (this.#schema) {
      this.#schema = { ...this.#schema, at: -Infinity }
    }

    return (await this.schema()).value !== before
  }

  /** Where the database was looked for, and where that came from; never the credentials. */
  cannotConnect(why: string | undefined): string {
    const { dialect, root, urlSource } = this.project
    const detail = why ? `: ${why}` : ""

    if (dialect === "sqlite") {
      return `Cannot open the database ${sqlitePath(this.#url ?? "", root)} (${urlSource})${detail}`
    }

    if (hasStrayCredentials(this.#url)) {
      return `Cannot connect to the database (${urlSource}): its URL has an "@" after the host, so nothing more is shown. Percent-encode "/", "?", "#" and "@" in the user name and password.`
    }

    return `Cannot connect to the database at ${this.where()} (${urlSource})${detail}`
  }

  /** A connection error's reason, without this session's URL or password. */
  #reason(error: unknown): string {
    const message = reason(error)

    return this.project.dialect === "sqlite" || !this.#url
      ? message
      : withoutCredentials(message, this.#url)
  }

  notMysql(cause: NotMysql): string {
    return `Cannot type-check against the database at ${this.where()} (${this.project.urlSource}): it is ${cause.server}, and Reylo type-checks MySQL statements against MySQL. Point the type check's URL at a MySQL server, 8.4 or later, with the same schema.`
  }

  /** The server, without credentials, that names this session's entries. */
  #server(): string {
    const { dialect, root } = this.project
    const url = this.#url

    if (!url) {
      return ""
    }

    if (dialect === "sqlite") {
      return sqlitePath(url, root)
    }

    try {
      const parsed = new URL(url)
      const host = parsed.host || parsed.searchParams.get("host") || ""

      return `${parsed.protocol}//${parsed.username}@${host}${parsed.pathname}`
    } catch {
      return url.replace(/\/\/[^/\s]*@/u, "//")
    }
  }

  /** The database as a person names it: host, port and database, or the SQLite file. */
  where(): string {
    const { dialect, root } = this.project
    const url = this.#url

    if (dialect === "sqlite") {
      return sqlitePath(url ?? "", root)
    }

    if (hasStrayCredentials(url)) {
      return "the database"
    }

    try {
      const parsed = new URL(url ?? "")
      const host = parsed.hostname || parsed.searchParams.get("host") || "localhost"

      return `${host}${parsed.port ? `:${parsed.port}` : ""}${parsed.pathname}`
    } catch {
      return "the database"
    }
  }

  async close(): Promise<void> {
    await this.release()
  }

  /** Closes the connection now; the next analysis opens another. */
  async release(): Promise<void> {
    clearTimeout(this.#timer)
    await this.#release()
  }

  async #release(): Promise<void> {
    const io = this.#io

    this.#io = undefined

    if (io) {
      await io.then((open) => open.close()).catch(() => undefined)
    }
  }

  #connection(): Promise<Connection> {
    if (this.#engine instanceof MissingEngine) {
      return Promise.reject(this.#engine)
    }

    const engine = this.#engine

    this.#io ??= openConnection(engine, this.project, this.#url ?? "").catch(
      async (error: unknown) => {
        if (
          error instanceof Error &&
          isUnreachable(error) &&
          error.refused &&
          this.project.refreshUrl
        ) {
          const refreshed = this.project.refreshUrl()

          if (refreshed !== undefined && refreshed !== this.#url) {
            this.#url = refreshed

            return openConnection(engine, this.project, refreshed)
          }
        }

        throw error
      }
    )

    const io = this.#io

    io.catch(() => {
      if (this.#io === io) {
        this.#io = undefined
      }
    })

    return io
  }
}

async function openConnection(
  engine: Engine,
  project: NativeProject,
  url: string
): Promise<Connection> {
  const { dialect, root } = project

  if (dialect === "sqlite") {
    const path = sqlitePath(url, root)
    const conn = await engine.open(path)
    let drivers: Promise<Array<SqliteDriver>> | undefined

    let closed = false

    let originDb:
      | Promise<{
          origins(sql: string): Array<{ readonly table: string; readonly column: string } | null>
          close(): void
        }>
      | undefined

    const openOrigins = () =>
      (originDb ??= import("node:sqlite").then(({ DatabaseSync }) => {
        const db = new DatabaseSync(path, { readOnly: path !== ":memory:" })

        if (closed) {
          db.close()
          throw new Error("Connection closed")
        }

        return {
          origins: (sql: string) =>
            db
              .prepare(sql)
              .columns()
              .map(({ table, column }) =>
                table === null || column === null ? null : { table, column }
              ),
          close: () => db.close()
        }
      }))

    return {
      analyze: (sql) => conn.analyze(sql),
      describe: () => Promise.reject(new Error("SQLite is described inside the engine")),
      query: (sql, params) => conn.query(sql, params),
      columnOrigins: async (sql) => (await openOrigins()).origins(sql),
      forget: () => conn.forget(),
      async close() {
        closed = true
        const opened = (await drivers?.catch(() => [])) ?? []

        await Promise.all(opened.map((driver) => driver.close().catch(() => undefined)))
        await originDb?.then((db) => db.close()).catch(() => undefined)
        await conn.close()
      },
      drivers: () => (drivers ??= openProjectDrivers(root, path))
    }
  }

  const conn: NativeConnection = await engine.open(url)

  return {
    analyze: (sql) => conn.analyze(sql),
    describe: (sql) => conn.describe(sql),
    query: (sql, params) => conn.query(sql, params),
    forget: () => conn.forget(),
    close: () => conn.close()
  }
}

/**
 * Host-computed catalog freshness check for opt-in `CheckSchemaDrift`.
 * Reylo 0.8 removed `analysis.fresh`, so we derive a minimal catalog check for touched tables.
 */
export async function freshnessOf(
  io: EngineIo,
  dialect: Dialect,
  analysis: Analysis
): Promise<
  { readonly query: string; readonly rows: ReadonlyArray<ReadonlyArray<string>> } | undefined
> {
  if (analysis.diagnostics.length > 0) {
    return undefined
  }

  const tables =
    analysis.capabilities !== undefined && analysis.capabilities.tables !== "unknown"
      ? Object.keys(analysis.capabilities.tables)
      : []

  if (tables.length === 0) {
    return undefined
  }

  let query: string

  if (dialect === "sqlite") {
    const parts = tables
      .map((name) => name.replace(/^main\./u, "").replaceAll("'", "''"))
      .sort()
      .map(
        (table) =>
          `select '${table}' as tbl, name, type, "notnull", pk from pragma_table_info('${table}')`
      )

    query = `${parts.join(" union all ")} order by 1, 2`
  } else {
    query = FINGERPRINT[dialect]
  }

  try {
    const raw = await io.query(query, [])

    const rows = raw.map((row) =>
      row.map((cell) => {
        if (cell === null || cell === undefined) {
          return ""
        }

        if (
          Predicate.isString(cell) ||
          Predicate.isNumber(cell) ||
          Predicate.isBigInt(cell) ||
          Predicate.isBoolean(cell)
        ) {
          return String(cell)
        }

        return JSON.stringify(cell)
      })
    )

    return { query, rows }
  } catch {
    return undefined
  }
}

/**
 * Whether an unencoded `/`, `?` or `#` ends the URL's host early and leaves an `@` after it: the
 * parsed host, port and path then hold parts of the password.
 */
function hasStrayCredentials(url: string | undefined): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*[/?#].*@/isu.test(url ?? "")
}

/**
 * A driver's message with the URL and its password, as written or decoded, taken out. A password
 * that ends the host early may be quoted in part, as a host or a port, so its pieces go too.
 */
function withoutCredentials(message: string, url: string): string {
  const stray = hasStrayCredentials(url)
  const userinfo = stray ? /^[^:]*:\/\/(.*)@/su : /^[^:]*:\/\/([^/?#]*)@/u
  const [user = "", ...rest] = (userinfo.exec(url)?.[1] ?? "").split(":")
  const password = rest.join(":")

  const secrets = [
    url,
    password,
    decoded(password),
    ...(stray ? password.split(/[/?#@:]/u).filter((piece) => piece.length > 2) : [])
  ]

  return (
    [...new Set(secrets)]
      // A password equal to the user name gives nothing away that the name does not.
      .filter((secret) => secret !== "" && secret !== user)
      .reduce((text, secret) => text.replaceAll(secret, "redacted"), message)
  )
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")

const StoredEntry = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(ENTRY_VERSION),
    dialect: Schema.Literals(["postgres", "sqlite", "mysql"]),
    schema: Schema.String,
    analysis: Schema.Record(Schema.String, Schema.Unknown),
    at: Schema.optionalKey(Schema.Finite)
  })
)

const decodeEntry = Schema.decodeUnknownOption(StoredEntry)

function readEntry(file: string): Entry | undefined {
  if (!existsSync(file)) {
    return undefined
  }

  let text: string

  try {
    text = readFileSync(file, "utf8")
  } catch {
    return undefined
  }

  const entry = decodeEntry(text)

  if (Option.isNone(entry)) {
    return undefined
  }

  // SAFETY: an entry keyed by this engine's fingerprint holds that engine's `Analysis` (above).
  return { ...entry.value, analysis: entry.value.analysis as Analysis }
}

/** Analysis also works in read-only projects, so a failed write is ignored. */
function writeEntry(root: string, file: string, entry: Entry): void {
  const dir = join(root, ".reylo")
  const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`

  try {
    mkdirSync(join(dir, "queries"), { recursive: true })

    const ignore = join(dir, ".gitignore")

    if (!existsSync(ignore)) {
      writeFileSync(
        ignore,
        "# reylo's cache: written by the type check and build steps; never committed.\n*\n"
      )
    }

    writeFileSync(temporary, `${JSON.stringify(entry)}\n`)
    renameSync(temporary, file)
  } catch {
    try {
      rmSync(temporary, { force: true })
    } catch {
      // Ignore cleanup failures in read-only or locked directories.
    }
  }
}

const NS = `not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_(toast|temp)'`

/** Reylo's schema fingerprint queries. */
const FINGERPRINT: Readonly<Record<Dialect, string>> = {
  postgres: `select md5(coalesce(string_agg(x, E'\\n' order by x), '')) from (
    select 'v ' || current_setting('server_version_num') || ' ' || current_setting('search_path') as x
    union all select 'r ' || c.oid || ' ' || n.nspname || '.' || c.relname || ' ' || c.relkind::text from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname ${NS}
    union all select 'a ' || a.attrelid || ' ' || a.attnum || ' ' || a.attname || ' ' || a.atttypid || ' ' || a.atttypmod || ' ' || a.attnotnull || ' ' || a.atthasdef || ' ' || coalesce(pg_get_expr(ad.adbin, ad.adrelid), '') || ' ' || a.attcollation from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace left join pg_attrdef ad on ad.adrelid = a.attrelid and ad.adnum = a.attnum where a.attnum > 0 and not a.attisdropped and n.nspname ${NS}
    union all select 'h ' || h.inhrelid || ' ' || h.inhparent || ' ' || h.inhseqno from pg_inherits h join pg_class c on c.oid = h.inhrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname ${NS}
    union all select 'c ' || o.conrelid || ' ' || o.contypid || ' ' || o.conname || ' ' || pg_get_constraintdef(o.oid) from pg_constraint o join pg_namespace n on n.oid = o.connamespace where n.nspname ${NS}
    union all select 'i ' || i.indexrelid || ' ' || i.indisvalid || ' ' || pg_get_indexdef(i.indexrelid) from pg_index i join pg_class c on c.oid = i.indrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname ${NS}
    union all select 'g ' || g.tgrelid || ' ' || g.tgname || ' ' || g.tgtype || ' ' || g.tgenabled::text from pg_trigger g join pg_class c on c.oid = g.tgrelid join pg_namespace n on n.oid = c.relnamespace where not g.tgisinternal and n.nspname ${NS}
    union all select 'u ' || w.ev_class || ' ' || w.rulename || ' ' || w.ev_type::text || ' ' || w.ev_enabled::text || ' ' || md5(pg_get_ruledef(w.oid)) from pg_rewrite w join pg_class c on c.oid = w.ev_class join pg_namespace n on n.oid = c.relnamespace where w.rulename <> '_RETURN' and n.nspname ${NS}
    union all select 'o ' || o.oid || ' ' || o.oprname || ' ' || o.oprleft || ' ' || o.oprright || ' ' || o.oprcode::oid from pg_operator o where o.oid >= 16384
    union all select 'e ' || e.enumtypid || ' ' || e.enumsortorder || ' ' || e.enumlabel from pg_enum e
    union all select 't ' || t.oid || ' ' || t.typname || ' ' || t.typtype::text || ' ' || t.typbasetype || ' ' || t.typnotnull from pg_type t join pg_namespace n on n.oid = t.typnamespace where n.nspname ${NS}
    union all select 'f ' || p.oid || ' ' || p.proname || ' ' || p.prorettype || ' ' || p.proretset || ' ' || p.proargtypes::text || ' ' || md5(coalesce(p.prosrc, '')) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname ${NS}
    union all select 'w ' || c.oid || ' ' || md5(pg_get_viewdef(c.oid)) from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('v', 'm') and n.nspname ${NS}
    union all select 'd ' || d.objoid || ' ' || d.objsubid || ' ' || md5(d.description) from pg_description d join pg_class c on c.oid = d.objoid join pg_namespace n on n.oid = c.relnamespace where d.classoid = 'pg_class'::regclass and d.objsubid > 0 and n.nspname ${NS}
  ) t`,
  mysql: `select concat_ws(' ', @@version, @@sql_mode, count(*), sum(crc32(x)), bit_xor(crc32(x))) from (
    select concat_ws(' ', 'c', table_name, column_name, ordinal_position, column_type, is_nullable, column_key, extra, coalesce(generation_expression, ''), md5(column_comment)) as x from information_schema.columns where table_schema = database()
    union all select concat_ws(' ', 's', table_name, index_name, non_unique, seq_in_index, column_name) from information_schema.statistics where table_schema = database()
    union all select concat_ws(' ', 'v', table_name, md5(view_definition)) from information_schema.views where table_schema = database()
    union all select concat_ws(' ', 'r', routine_name, routine_type, coalesce(dtd_identifier, ''), md5(coalesce(routine_definition, ''))) from information_schema.routines where routine_schema = database()
  ) t`,
  sqlite: `select type, name, tbl_name, coalesce(sql, '') from sqlite_schema
    union all select 'function', name, type, narg from pragma_function_list order by 1, 2, 3, 4`
}
