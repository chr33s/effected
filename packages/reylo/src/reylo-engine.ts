/**
 * Hosts Reylo 0.8's native analysis engine (`reylo engine <dialect>`); a leaf module.
 * Each platform's `@reylosql/engine-<os>-<arch>` optional dependency provides the binary.
 */
import { execSync, spawn, spawnSync } from "node:child_process"
import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import type { SQLInputValue } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { Option, Predicate, Schema } from "effect"
import type { Capabilities, EngineType, JsonSchema, SortKey } from "./reylo-types.ts"
import { sqlLocation } from "./sql-request.ts"

export type { Capabilities, EngineType, JsonSchema, JsonValue, SortKey } from "./reylo-types.ts"

export {
  analysisWithBases,
  bareName,
  isMysqlSet,
  isPatternField,
  jsonSchemaOf,
  withBases
} from "./reylo-types.ts"

export type Dialect = "postgres" | "sqlite" | "mysql"

/** The native engine release; @chr33s/effected-reylo-tooling pins every `@reylosql/engine-*` package to it. */
export const ENGINE_VERSION = "0.13.0"

/** The platform packages, by `<platform>-<arch>`, with `-musl` on musl Linux. */
export const PLATFORM_PACKAGES = {
  "darwin-arm64": "@reylosql/engine-darwin-arm64",
  "darwin-x64": "@reylosql/engine-darwin-x64",
  "linux-x64": "@reylosql/engine-linux-x64",
  "linux-x64-musl": "@reylosql/engine-linux-x64-musl",
  "linux-arm64": "@reylosql/engine-linux-arm64",
  "linux-arm64-musl": "@reylosql/engine-linux-arm64-musl",
  "win32-x64": "@reylosql/engine-win32-x64",
  "win32-arm64": "@reylosql/engine-win32-arm64"
} as const satisfies Readonly<Record<string, string>>

export type PlatformInfo = { readonly key: string; readonly pkg: string | undefined }

export type Diagnostic = {
  readonly message: string
  readonly start: number
  readonly length: number
  readonly code: number
  readonly server_code?: string
}

export type AnalysisParam = {
  readonly name: string
  readonly type: EngineType
  readonly nullable?: boolean
  readonly optional?: boolean
  readonly comment?: string
  readonly schema?: JsonSchema
  readonly cast?: string
  readonly delimiter?: string
  readonly members?: ReadonlyArray<{ readonly written: string; readonly schema?: JsonSchema }>
}

export type AnalysisColumn = {
  readonly name: string
  readonly type: EngineType
  readonly nullable?: boolean
  readonly comment?: string
  readonly delimiter?: string
}

export type Analysis = {
  readonly kind?: "select" | "insert" | "update" | "delete" | "merge" | "other"
  readonly comment?: string
  readonly notes?: ReadonlyArray<string>
  readonly params: ReadonlyArray<AnalysisParam>
  readonly columns: ReadonlyArray<AnalysisColumn>
  readonly cardinality: "one" | "at_most_one" | "maybeOne" | "many" | "none"
  readonly capabilities?: Capabilities
  readonly value?: true
  readonly domains?: Readonly<Record<string, string>>
  readonly cardinalityReason?: string
  readonly key?: ReadonlyArray<string>
  readonly unique?: ReadonlyArray<ReadonlyArray<string>>
  readonly order?: ReadonlyArray<SortKey>
  readonly ordered?: true
  readonly rewritten: {
    readonly sql: string
    readonly order: ReadonlyArray<string>
    readonly spans: ReadonlyArray<readonly [number, number, number, number]>
    readonly inserted?: ReadonlyArray<readonly [number, number, number]>
  }
  readonly style: "none" | "named" | "positional" | "mixed"
  readonly diagnostics: ReadonlyArray<Diagnostic>
  readonly unresolved: ReadonlyArray<string>
  readonly structured?: ReadonlyArray<{
    readonly name: string
    readonly lists: ReadonlyArray<{
      readonly start: number
      readonly end: number
      readonly entries: ReadonlyArray<string>
    }>
  }>
  readonly errors?: Readonly<Record<string, Readonly<Record<string, ReadonlyArray<string>>>>>
  readonly readOnly?: boolean
  /** Host-computed freshness check for opt-in `CheckSchemaDrift`. */
  readonly fresh?: { readonly query: string; readonly rows: ReadonlyArray<ReadonlyArray<string>> }
  /**
   * Set by the host, not the engine: per column, whether the table column it reads is declared
   * nullable (`null` for an expression). Absent when the host could not tell.
   */
  readonly origins?: ReadonlyArray<boolean | null>
}

export type Lexed = {
  readonly params: ReadonlyArray<string>
  readonly placeholders: ReadonlyArray<{
    readonly name: string
    readonly start: number
    readonly end: number
  }>
  readonly style: "none" | "named" | "positional" | "mixed"
  readonly opaque: ReadonlyArray<readonly [number, number]>
}

export type Need =
  | { readonly kind: "describe"; readonly id: string; readonly sql: string }
  | {
      readonly kind: "query"
      readonly id: string
      readonly sql: string
      readonly params: ReadonlyArray<unknown>
      readonly scope: "session" | "statement"
    }

export type Described = {
  params: Array<{ readonly oid: number }>
  columns: Array<{
    readonly name: string
    readonly oid: number
    readonly table: number
    readonly attnum: number
  }>
}

export type MysqlDescribed = {
  readonly kind: "mysql"
  readonly columns: ReadonlyArray<{
    readonly name: string
    readonly type: number
    readonly flags: number
    readonly charset: number
    readonly length: number
    readonly org_table: string
    readonly org_name: string
  }>
  readonly params: ReadonlyArray<{
    readonly type: number
    readonly flags: number
    readonly charset: number
  }>
}

type DbError = { message: string; code?: string; position?: number }

type Answer =
  | {
      readonly describe: {
        readonly params: ReadonlyArray<number>
        readonly columns: Described["columns"]
      }
    }
  | {
      readonly mysql: {
        readonly columns: MysqlDescribed["columns"]
        readonly params: MysqlDescribed["params"]
      }
    }
  | { readonly rows: ReadonlyArray<ReadonlyArray<unknown>> }
  | { readonly error: DbError }

/** What the host does for the engine when running against a host-managed database (PGlite / SQLite). */
export interface EngineIo {
  describe(sql: string): Promise<Described | MysqlDescribed>
  /** Rows as arrays of values, in column order. */
  query(sql: string, params: Array<unknown>): Promise<Array<Array<unknown>>>
  /** SQLite only: the table and column each result column reads, `null` for an expression. */
  columnOrigins?(
    sql: string
  ): Promise<Array<{ readonly table: string; readonly column: string } | null>>
}

type Config = {
  readonly env?: ReadonlyArray<string>
  readonly url?: string
  readonly direct_url?: string
  readonly allow_untyped_params?: boolean
  readonly allow_nested_arrays?: boolean
  readonly sqlcommenter?: boolean
  readonly dir?: string
}

type CoreRequest =
  | { readonly op: "ping" }
  | { readonly op: "config"; readonly text: string }
  | { readonly op: "lex"; readonly sql: string; readonly dialect: Dialect }
  | {
      readonly op: "analyze"
      readonly sql: string
      readonly dialect: Dialect
      readonly answers: Readonly<Record<string, Answer>>
    }

type ConnRequest =
  | { readonly op: "open"; readonly url: string }
  | { readonly op: "run"; readonly conn: number; readonly sql: string }
  | {
      readonly op: "query"
      readonly conn: number
      readonly sql: string
      readonly params: ReadonlyArray<unknown>
    }
  | { readonly op: "describe"; readonly conn: number; readonly sql: string }
  | { readonly op: "forget"; readonly conn: number }
  | { readonly op: "close"; readonly conn: number }

type EngineRequest = CoreRequest | ConnRequest

type CoreResponse =
  | {
      readonly status: "ok"
      readonly version: string
      readonly fingerprint: string
      readonly database?: Dialect
    }
  | { readonly status: "lexed"; readonly lexed: Lexed }
  | { readonly status: "need"; readonly needs: ReadonlyArray<Need> }
  | { readonly status: "analysis"; readonly analysis: Analysis }
  | { readonly status: "config"; readonly config: Config }
  | {
      readonly status: "configError"
      readonly error: { readonly message: string; readonly start: number; readonly end: number }
    }
  | { readonly status: "error"; readonly message: string }

type Replies = {
  readonly ping: Extract<CoreResponse, { readonly status: "ok" }>
  readonly lex: Extract<CoreResponse, { readonly status: "lexed" }>
  readonly analyze: Extract<CoreResponse, { readonly status: "need" | "analysis" }>
  readonly config: Extract<CoreResponse, { readonly status: "config" | "configError" }>
  readonly open: { readonly status: "opened"; readonly conn: number; readonly version: string }
  readonly run: { readonly status: "analysis"; readonly analysis: Analysis }
  readonly query: { readonly status: "rows"; readonly rows: Array<Array<unknown>> }
  readonly describe: {
    readonly status: "described"
    readonly params: Array<number>
    readonly columns: Described["columns"]
  }
  readonly forget: { readonly status: "ok" }
  readonly close: { readonly status: "ok" }
}

type Op = keyof Replies

type Failure =
  | { readonly status: "unreachable"; readonly message: string; readonly code?: string }
  | { readonly status: "refused"; readonly message: string; readonly code?: string }
  | { readonly status: "notMysql"; readonly server: string }
  | {
      readonly status: "error"
      readonly message: string
      readonly code?: string
      readonly position?: number
    }

type Reply = (Replies[Op] | Failure | { readonly status: string }) & { readonly id?: number }

/** A JSON line with a string `status`; other fields are kept and checked by `complete()` per op. */
const decodeReply = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.StructWithRest(Schema.Struct({ status: Schema.String }), [
      Schema.Record(Schema.String, Schema.Unknown)
    ])
  )
)

const UNREACHABLE = Symbol.for("reylo.unreachable")
const NOT_MYSQL = Symbol.for("reylo.not-mysql")

/** The database cannot be reached, as opposed to the server answering with a SQL error. */
export class Unreachable extends Error {
  readonly [UNREACHABLE] = true
  readonly refused: boolean

  constructor(cause: unknown, refused = false) {
    super(reason(cause), { cause })
    this.refused = refused
  }
}

export function isUnreachable(cause: Error): cause is Unreachable {
  return UNREACHABLE in cause && cause[UNREACHABLE] === true
}

/** The server is not MySQL (MariaDB), which the type check refuses. */
export class NotMysql extends Error {
  readonly [NOT_MYSQL] = true
  readonly server: string

  constructor(server: string) {
    super(`server is ${server}, not MySQL`)
    this.server = server
  }
}

export function isNotMysql(cause: Error): cause is NotMysql {
  return (
    NOT_MYSQL in cause &&
    cause[NOT_MYSQL] === true &&
    "server" in cause &&
    Predicate.isString(cause.server)
  )
}

/** A driver error as one line: a refused connection is an AggregateError with no message of its own. */
export function reason(cause: unknown): string {
  const own = messageOf(cause)

  if (own !== "") {
    return own
  }

  if (Predicate.hasProperty(cause, "errors") && Array.isArray(cause.errors)) {
    const joined = cause.errors
      .map(messageOf)
      .filter((message) => message !== "")
      .join("; ")

    if (joined !== "") {
      return joined
    }
  }

  if (Predicate.hasProperty(cause, "code") && Predicate.isString(cause.code) && cause.code !== "") {
    return cause.code
  }

  return String(cause)
}

function messageOf(cause: unknown): string {
  return Predicate.hasProperty(cause, "message") && Predicate.isString(cause.message)
    ? cause.message
    : ""
}

/** An engine that cannot be loaded: none installed, another version, or another database's. */
export class MissingEngine extends Error {
  constructor(message: string) {
    super(message)
    this.name = "MissingEngine"
  }
}

let muslCached: boolean | undefined

/** Whether this is a musl Linux (Alpine). */
export function isMusl(): boolean {
  if (muslCached !== undefined) {
    return muslCached
  }

  if (process.platform !== "linux") {
    muslCached = false

    return false
  }

  try {
    const raw: unknown = process.report.getReport()
    const report: unknown = Predicate.isString(raw) ? JSON.parse(raw) : raw

    if (
      Predicate.isObject(report) &&
      Predicate.hasProperty(report, "header") &&
      Predicate.isObject(report.header)
    ) {
      const glibc = Predicate.hasProperty(report.header, "glibcVersionRuntime")
        ? report.header.glibcVersionRuntime
        : undefined

      muslCached = !glibc

      return muslCached
    }
  } catch {
    // Fall through to ldd check.
  }

  try {
    muslCached = execSync("ldd --version 2>&1", { encoding: "utf8" }).includes("musl")

    return muslCached
  } catch (error) {
    const out =
      Predicate.hasProperty(error, "stdout") && Predicate.isString(error.stdout) ? error.stdout : ""

    const err =
      Predicate.hasProperty(error, "stderr") && Predicate.isString(error.stderr) ? error.stderr : ""

    muslCached = `${out}${err}`.includes("musl")

    return muslCached
  }
}

/** This platform's key and its package, which is undefined where Reylo ships no binary. */
export function platformPackage(): PlatformInfo {
  const key = `${process.platform}-${process.arch}${isMusl() ? "-musl" : ""}`

  // SAFETY: `Object.hasOwn` verified `key` is an own key of `PLATFORM_PACKAGES`.
  const pkg = Object.hasOwn(PLATFORM_PACKAGES, key)
    ? PLATFORM_PACKAGES[key as keyof typeof PLATFORM_PACKAGES]
    : undefined

  return { key, pkg }
}

/**
 * The path of the `reylo` executable: `REYLO_ENGINE_PATH`, else this platform's
 * `@reylosql/engine-<os>-<arch>` package resolved from this package or `projectDir`.
 */
export function nativeBinary(projectDir?: string): string {
  const named = process.env.REYLO_ENGINE_PATH

  if (named) {
    if (!existsSync(named)) {
      throw new MissingEngine(
        `REYLO_ENGINE_PATH names ${named}, which does not exist: point it at a reylo ${ENGINE_VERSION} executable, or unset it to use the installed engine`
      )
    }

    return named
  }

  const exe = process.platform === "win32" ? "reylo.exe" : "reylo"
  const { key, pkg } = platformPackage()

  if (pkg !== undefined) {
    const bases = [import.meta.filename]

    if (projectDir !== undefined) {
      bases.push(join(projectDir, "package.json"))
    }

    for (const base of bases) {
      const req = createRequire(base)

      for (const lookup of [
        () => join(dirname(req.resolve(`${pkg}/package.json`)), "bin", exe),
        () => req.resolve(`${pkg}/bin/${exe}`)
      ]) {
        try {
          const found = lookup()

          if (existsSync(found)) {
            return found
          }
        } catch {
          continue
        }
      }
    }
  }

  const why =
    pkg !== undefined
      ? `${pkg}@${ENGINE_VERSION} is not installed (an install with --no-optional or --omit=optional leaves it out)`
      : `reylo ships no binary for ${key}`

  throw new MissingEngine(
    `reylo's engine is missing: ${why}. Install @chr33s/effected-reylo-tooling again on a supported platform (${Object.keys(PLATFORM_PACKAGES).join(", ")}), or set REYLO_ENGINE_PATH to a reylo ${ENGINE_VERSION} executable.`
  )
}

const MAX_ANSWER_CACHE = 4096

/**
 * Answers the host may reuse when running against a host-managed database (PGlite / SQLite files).
 */
export class AnswerCache {
  readonly #entries = new Map<string, { readonly at: number; readonly answer: Answer }>()

  async get(need: Need, fetch: () => Promise<Answer>): Promise<Answer> {
    const ttl = need.kind === "query" && need.scope === "session" ? 60_000 : 5000
    const hit = this.#entries.get(need.id)

    if (hit && Date.now() - hit.at < ttl) {
      return hit.answer
    }

    const answer = await fetch()

    if (!("error" in answer)) {
      const now = Date.now()

      if (this.#entries.size >= MAX_ANSWER_CACHE) {
        for (const [key, entry] of this.#entries) {
          if (now - entry.at >= 60_000) {
            this.#entries.delete(key)
          }
        }

        if (this.#entries.size >= MAX_ANSWER_CACHE) {
          const oldest = this.#entries.keys().next().value

          if (oldest !== undefined) {
            this.#entries.delete(oldest)
          }
        }
      }

      this.#entries.delete(need.id)
      this.#entries.set(need.id, { at: now, answer })
    }

    return answer
  }

  clear(): void {
    this.#entries.clear()
  }
}

async function fulfil(need: Need, io: EngineIo): Promise<Answer> {
  try {
    if (need.kind === "describe") {
      const described = await io.describe(need.sql)

      if ("kind" in described) {
        return { mysql: { columns: described.columns, params: described.params } }
      }

      return {
        describe: {
          params: described.params.map((param) => param.oid),
          columns: described.columns
        }
      }
    }

    return { rows: await io.query(need.sql, [...need.params]) }
  } catch (error_) {
    if (error_ instanceof Error && isUnreachable(error_)) {
      throw error_
    }

    const error: DbError = { message: reason(error_) }

    if (Predicate.hasProperty(error_, "code") && Predicate.isString(error_.code)) {
      error.code = error_.code
    }

    if (Predicate.hasProperty(error_, "position") && error_.position !== undefined) {
      error.position = Number(error_.position)
    }

    return { error }
  }
}

function hasStringField<K extends string>(value: Reply, key: K): boolean {
  return Predicate.hasProperty(value, key) && Predicate.isString(value[key])
}

function hasNumberField<K extends string>(value: Reply, key: K): boolean {
  return Predicate.hasProperty(value, key) && Predicate.isNumber(value[key])
}

function hasObjectField<K extends string>(value: Reply, key: K): boolean {
  return Predicate.hasProperty(value, key) && Predicate.isObject(value[key])
}

function hasArrayField<K extends string>(value: Reply, key: K): boolean {
  return Predicate.hasProperty(value, key) && Array.isArray(value[key])
}

function complete<O extends Op>(
  op: O,
  reply: Reply
): reply is Replies[O] & { readonly id?: number } {
  switch (op) {
    case "ping":
      return (
        reply.status === "ok" &&
        hasStringField(reply, "version") &&
        hasStringField(reply, "fingerprint")
      )
    case "lex":
      return reply.status === "lexed" && hasObjectField(reply, "lexed")
    case "analyze":
      return (
        (reply.status === "need" && hasArrayField(reply, "needs")) ||
        (reply.status === "analysis" && hasObjectField(reply, "analysis"))
      )
    case "config":
      return (
        (reply.status === "config" && hasObjectField(reply, "config")) ||
        (reply.status === "configError" && hasObjectField(reply, "error"))
      )
    case "open":
      return (
        reply.status === "opened" &&
        hasNumberField(reply, "conn") &&
        hasStringField(reply, "version")
      )
    case "run":
      return reply.status === "analysis" && hasObjectField(reply, "analysis")
    case "query":
      return reply.status === "rows" && hasArrayField(reply, "rows")
    case "describe":
      return (
        reply.status === "described" &&
        hasArrayField(reply, "params") &&
        hasArrayField(reply, "columns")
      )
    case "forget":
    case "close":
      return reply.status === "ok"
  }
}

function quoted(text: string, length = 200): string {
  return JSON.stringify(text.length > length ? `${text.slice(0, length)}…` : text)
}

const unexpected = (op: Op, reply: Reply) =>
  `the engine answered ${op} with ${quoted(JSON.stringify(reply))}`

function coreAnswer(op: CoreRequest["op"], reply: Reply): CoreResponse {
  if (complete(op, reply)) {
    return reply
  }

  if (
    reply.status === "error" &&
    Predicate.hasProperty(reply, "message") &&
    Predicate.isString(reply.message)
  ) {
    return { status: "error", message: reply.message }
  }

  return { status: "error", message: unexpected(op, reply) }
}

function settled(reply: Reply): void {
  if (reply.status === "unreachable" || reply.status === "refused") {
    const message =
      Predicate.hasProperty(reply, "message") && Predicate.isString(reply.message)
        ? reply.message
        : "unreachable"

    const err: Error & { code?: string } = new Error(message)

    if (Predicate.hasProperty(reply, "code") && Predicate.isString(reply.code)) {
      err.code = reply.code
    }

    throw new Unreachable(err, reply.status === "refused")
  }

  if (reply.status === "notMysql") {
    const server =
      Predicate.hasProperty(reply, "server") && Predicate.isString(reply.server)
        ? reply.server
        : "another database"

    throw new NotMysql(server)
  }

  if (reply.status === "error") {
    const message =
      Predicate.hasProperty(reply, "message") && Predicate.isString(reply.message)
        ? reply.message
        : "engine error"

    const err: Error & { code?: string; position?: number } = new Error(message)

    if (Predicate.hasProperty(reply, "code") && Predicate.isString(reply.code)) {
      err.code = reply.code
    }

    if (Predicate.hasProperty(reply, "position") && Predicate.isNumber(reply.position)) {
      err.position = reply.position
    }

    throw err
  }
}

function answerTo<O extends Op>(op: O, reply: Reply): Replies[O] {
  settled(reply)

  if (!complete(op, reply)) {
    throw new Error(unexpected(op, reply))
  }

  return reply
}

const HOLD_INTERVAL = 1 << 30
const STDERR_KEPT = 4096
const PING_TIMEOUT = 10_000
const KEPT_ANSWERS = 512

/** One child `reylo engine <dialect>`, answering JSON-lines requests in turn. */
class Channel {
  readonly #child: ChildProcessWithoutNullStreams
  readonly #pending = new Map<number, (reply: Reply) => void>()
  #next = 1
  #buffered = ""
  #stderr = ""
  #ended: string | undefined
  #waiting: ReturnType<typeof setInterval> | undefined

  constructor(binary: string, dialect: Dialect) {
    const child = spawn(binary, ["engine", dialect], { windowsHide: true })
    this.#child = child

    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      this.#buffered += chunk
      let end: number

      while ((end = this.#buffered.indexOf("\n")) !== -1) {
        const line = this.#buffered.slice(0, end)
        this.#buffered = this.#buffered.slice(end + 1)
        this.#answer(line)
      }
    })

    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      this.#stderr = (this.#stderr + chunk).slice(-STDERR_KEPT)
    })

    child.stdin.on("error", () => undefined)
    child.on("error", (error: Error) =>
      this.#end(`the engine ${binary} could not start: ${error.message}`)
    )
    child.on("close", (code, signal) => {
      const said = this.#stderr.trim().split("\n").slice(-3).join("\n")
      this.#end(`the engine ${binary} stopped (${code ?? signal})${said ? `: ${said}` : ""}`)
    })

    child.unref()

    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      if (Predicate.hasProperty(stream, "unref") && Predicate.isFunction(stream.unref)) {
        stream.unref()
      }
    }
  }

  get ended(): boolean {
    return this.#ended !== undefined
  }

  ask(request: EngineRequest): Promise<Reply> {
    if (this.#ended !== undefined) {
      return Promise.resolve({ status: "unreachable", message: this.#ended })
    }

    const id = this.#next++
    let payload: string

    try {
      payload = `${JSON.stringify({ ...request, id })}\n`
    } catch (error) {
      return Promise.reject(error)
    }

    return new Promise<Reply>((done, fail) => {
      this.#pending.set(id, done)
      this.#hold(true)

      try {
        this.#child.stdin.write(payload)
      } catch (error) {
        this.#pending.delete(id)

        if (this.#pending.size === 0) {
          this.#hold(false)
        }
        fail(error)
      }
    })
  }

  end(): void {
    this.#ended ??= "the connection is closed"
    this.#child.stdin.end()
    this.#hold(false)
  }

  kill(): void {
    this.end()
    this.#child.kill()
  }

  #answer(line: string): void {
    const reply: Reply = Option.getOrElse(decodeReply(line), () => ({
      status: "error",
      message: `the engine wrote a line that is no answer: ${quoted(line, 120)}`
    }))

    const id = reply.id ?? this.#pending.keys().next().value
    const done = id === undefined ? undefined : this.#pending.get(id)

    if (id === undefined || !done) {
      return
    }

    this.#pending.delete(id)
    done(reply)

    if (this.#pending.size === 0) {
      this.#hold(false)
    }
  }

  #end(why: string): void {
    this.#ended ??= why

    for (const done of this.#pending.values()) {
      done({ status: "unreachable", message: this.#ended })
    }
    this.#pending.clear()
    this.#hold(false)
  }

  #hold(held: boolean): void {
    if (held) {
      this.#waiting ??= setInterval(() => undefined, HOLD_INTERVAL)
    } else if (this.#waiting !== undefined) {
      clearInterval(this.#waiting)
      this.#waiting = undefined
    }
  }
}

function callSync(binary: string, dialect: Dialect, request: string): Reply {
  const run = spawnSync(binary, ["engine", dialect, "call"], {
    input: request,
    encoding: "utf8",
    maxBuffer: 1 << 30,
    windowsHide: true
  })

  if (run.error) {
    return {
      status: "error",
      message: `the engine ${binary} could not start: ${run.error.message}`
    }
  }

  const line = (run.stdout ?? "").trim().split("\n").at(-1) ?? ""

  const reply = decodeReply(line)

  if (Option.isSome(reply)) {
    return reply.value
  }

  const said = (run.stderr ?? "").trim().split("\n").slice(-3).join("\n")

  return {
    status: "error",
    message: `the engine ${binary} stopped (${run.status ?? run.signal})${said ? `: ${said}` : ""}`
  }
}

function keptKey(request: CoreRequest): string | undefined {
  return request.op === "config" || request.op === "lex" ? JSON.stringify(request) : undefined
}

/** What a session asks of a native connection the engine holds. */
export interface NativeConnection {
  readonly version: string
  analyze(sql: string): Promise<Analysis>
  query(sql: string, params: Array<unknown>): Promise<Array<Array<unknown>>>
  describe(sql: string): Promise<Described>
  forget(): Promise<void>
  close(): Promise<void>
}

export class Engine {
  readonly binary: string
  readonly dialect: Dialect
  readonly fingerprint: string
  #core: Channel
  readonly #kept = new Map<string, CoreResponse>()

  constructor(binary: string, dialect: Dialect, fingerprint: string, core: Channel) {
    this.binary = binary
    this.dialect = dialect
    this.fingerprint = fingerprint
    this.#core = core
  }

  call(request: CoreRequest): CoreResponse {
    const key = keptKey(request)
    const hit = key === undefined ? undefined : this.#kept.get(key)

    if (hit !== undefined) {
      return hit
    }

    const answer = coreAnswer(
      request.op,
      callSync(this.binary, this.dialect, JSON.stringify(request))
    )

    return this.#remember(key, answer)
  }

  lex(sql: string, dialect: Dialect): Lexed {
    const response = this.call({ op: "lex", sql, dialect })

    if (response.status !== "lexed") {
      throw new Error(failureOf(response))
    }

    return response.lexed
  }

  async lexAsync(sql: string, dialect: Dialect): Promise<Lexed> {
    const request = { op: "lex" as const, sql, dialect }
    const key = keptKey(request)
    const hit = key === undefined ? undefined : this.#kept.get(key)
    const response = hit ?? this.#remember(key, await this.#ask(request))

    if (response.status !== "lexed") {
      throw new Error(failureOf(response))
    }

    return response.lexed
  }

  /** Analyze one statement, fulfilling the engine's needs through `io` until it answers. */
  async analyze(
    sql: string,
    dialect: Dialect,
    io: EngineIo,
    cache = new AnswerCache()
  ): Promise<Analysis> {
    const answers: Record<string, Answer> = {}

    for (let round = 0; round < 32; round++) {
      const response = await this.#ask({ op: "analyze", sql, dialect, answers })

      if (response.status === "analysis") {
        return response.analysis
      }

      if (response.status !== "need") {
        throw new Error(failureOf(response))
      }

      await Promise.all(
        response.needs.map(async (need) => {
          answers[need.id] = await cache.get(need, () => fulfil(need, io))
        })
      )
    }

    throw new Error("the analysis engine did not converge")
  }

  /** Open a live connection managed by the native engine in its own child process. */
  async open(url: string): Promise<NativeConnection> {
    const channel = new Channel(this.binary, this.dialect)

    const ask = async <O extends ConnRequest["op"]>(
      request: Extract<ConnRequest, { readonly op: O }>
    ): Promise<Replies[O]> => answerTo<O>(request.op, await channel.ask(request))

    let conn: number
    let version: string

    try {
      ;({ conn, version } = await ask({ op: "open", url }))
    } catch (error) {
      channel.end()
      throw error
    }

    return {
      version,
      analyze: async (sql) => (await ask({ op: "run", conn, sql })).analysis,
      query: async (sql, params) => (await ask({ op: "query", conn, sql, params })).rows,
      describe: async (sql) => {
        const described = await ask({ op: "describe", conn, sql })

        return { params: described.params.map((oid) => ({ oid })), columns: described.columns }
      },
      forget: async () => {
        await ask({ op: "forget", conn })
      },
      close: async () => {
        await ask({ op: "close", conn }).catch(() => undefined)
        channel.end()
      }
    }
  }

  async #ask(
    request: Extract<CoreRequest, { readonly op: "lex" | "analyze" }>
  ): Promise<CoreResponse> {
    if (this.#core.ended) {
      this.#core = new Channel(this.binary, this.dialect)
    }
    const reply = await this.#core.ask(request)

    if (reply.status === "unreachable" && "message" in reply) {
      throw new Error(String(reply.message))
    }

    return coreAnswer(request.op, reply)
  }

  #remember(key: string | undefined, answer: CoreResponse): CoreResponse {
    if (key === undefined || answer.status === "error") {
      return answer
    }

    if (this.#kept.size >= KEPT_ANSWERS) {
      const oldest = this.#kept.keys().next().value

      if (oldest !== undefined) {
        this.#kept.delete(oldest)
      }
    }
    this.#kept.set(key, answer)

    return answer
  }
}

function failureOf(response: CoreResponse): string {
  return response.status === "error" ? response.message : `unexpected ${response.status}`
}

const engines = new Map<string, Promise<Engine>>()

/** The engine of one database, loaded once per process and binary. */
export function engine(dialect: Dialect, projectDir?: string): Promise<Engine> {
  let binary: string

  try {
    binary = nativeBinary(projectDir)
  } catch (error) {
    return Promise.reject(error instanceof MissingEngine ? error : new MissingEngine(reason(error)))
  }

  const key = `${binary}\0${dialect}`
  let loading = engines.get(key)

  if (loading === undefined) {
    loading = loadEngine(binary, dialect)
    loading.catch(() => engines.delete(key))
    engines.set(key, loading)
  }

  return loading
}

async function loadEngine(binary: string, dialect: Dialect): Promise<Engine> {
  const core = new Channel(binary, dialect)
  let timer: ReturnType<typeof setTimeout> | undefined

  const late = new Promise<Reply>((done) => {
    timer = setTimeout(
      () =>
        done({ status: "error", message: `it did not answer a ping in ${PING_TIMEOUT / 1000} s` }),
      PING_TIMEOUT
    )
  })

  const answer = await Promise.race([core.ask({ op: "ping" }), late])
  clearTimeout(timer)

  const refuse = (message: string) => {
    core.kill()

    return new MissingEngine(message)
  }

  if (!complete("ping", answer)) {
    throw refuse(
      `the engine ${binary} does not answer: ${"message" in answer ? String(answer.message) : unexpected("ping", answer)}`
    )
  }

  if (answer.version !== ENGINE_VERSION) {
    throw refuse(
      `@chr33s/effected-reylo runs with reylo engine ${ENGINE_VERSION}, and ${binary} is ${answer.version}: install @chr33s/effected-reylo-tooling again or point REYLO_ENGINE_PATH at reylo ${ENGINE_VERSION}`
    )
  }

  if (answer.database !== dialect) {
    throw refuse(
      `${binary} serves ${answer.database ?? "no one database"}'s engine when asked for ${dialect}'s`
    )
  }

  return new Engine(binary, dialect, answer.fingerprint, core)
}

/** An engine to read the project file with: every dialect's engine carries the same core. */
export async function anyEngine(projectDir?: string): Promise<Engine | MissingEngine> {
  return engine("postgres", projectDir).catch((error: unknown) =>
    error instanceof MissingEngine ? error : new MissingEngine(reason(error))
  )
}

export const PROJECT_FILES = [".reylo.yaml", ".reylo.yml"] as const

const DEFAULT_ENV_FILES = [".env.local", ".env"]

export type Env = Readonly<Record<string, string | undefined>>

export type NativeProject = {
  readonly file: string | undefined
  /** The directory a relative path in the project resolves against. */
  readonly root: string
  readonly dialect: Dialect
  readonly strictParams: boolean
  readonly allowNestedArrays: boolean
  readonly sqlcommenter: boolean
  /** `REYLO_DIRECT_URL`, else `direct_url` when the file names one, else `DATABASE_URL`; never `url`. */
  readonly url: string | undefined
  /** Where the URL came from, for a diagnostic: never the URL itself. */
  readonly urlSource: string
  /** Re-runs `$(command)` substitutions in `direct_url` after an auth refusal. */
  readonly refreshUrl?: (() => string | undefined) | undefined
  /** Cache-only analysis: `.reylo/` entries only, and never a connection. */
  readonly offline: boolean
  /** The project file and the `.env` files. */
  readonly watched: ReadonlyArray<string>
  /** Why the project cannot be used, already placed (`.reylo.yaml:3:1: ...`). */
  readonly error: string | undefined
  readonly notice: string | undefined
  readonly missingUrl: string
}

function realOr(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/**
 * Whether a file found while searching up from `from` may configure it: it exists, and another
 * local user cannot have put it there. Above `from`, the file must belong to this user, to root
 * or to the owner of `from`, and neither it nor its directory may be writable by everyone (a
 * sticky directory such as `/tmp` keeps the owner's files). A `from` that is itself writable by
 * everyone, as on a mounted Windows drive, has no permissions to go by. Windows has no owner ids.
 */
export function trustedFrom(from: string): (path: string) => boolean {
  const base = resolve(from)
  const user = process.getuid?.()

  if (user === undefined) {
    return existsSync
  }

  const start = statSync(base, { throwIfNoEntry: false })
  const owners = new Set([user, 0, ...(start ? [start.uid] : [])])
  const open = start !== undefined && (start.mode & 0o002) !== 0

  return (path) => {
    if (dirname(path) === base) {
      return existsSync(path)
    }

    try {
      const file = statSync(path)
      const dir = statSync(dirname(path))

      if (!owners.has(file.uid) || !owners.has(lstatSync(path).uid)) {
        return false
      }

      return open || ((file.mode & 0o002) === 0 && (dir.mode & 0o1002) !== 0o002)
    } catch {
      return false
    }
  }
}

/**
 * The nearest directory at or above `from`, below `$HOME` / `%USERPROFILE%`, that holds a
 * `package.json`, else `from`. Stopping at the home directory prevents a stray `~/package.json`
 * from hijacking projects underneath it; {@link trustedFrom} passes over another user's.
 */
export function packageDir(from: string, env: Env = process.env): string {
  const home = process.platform === "win32" ? env.USERPROFILE : env.HOME
  const stops = home ? [resolve(home), realOr(home)] : []
  const trusted = trustedFrom(from)

  for (let dir = resolve(from); !stops.includes(dir); dir = dirname(dir)) {
    if (trusted(join(dir, "package.json"))) {
      return dir
    }

    if (dirname(dir) === dir) {
      break
    }
  }

  return resolve(from)
}

function findProjectFile(from: string, env: Env): string | undefined {
  if (env.REYLO_CONFIG) {
    return resolve(env.REYLO_CONFIG)
  }

  const dir = packageDir(from, env)

  return PROJECT_FILES.map((name) => join(dir, name)).find(trustedFrom(from))
}

function dialectOf(url: string): Dialect | undefined {
  const scheme = /^([a-z][a-z0-9+.-]*):/iu.exec(url)?.[1]?.toLowerCase()

  if (scheme === "postgres" || scheme === "postgresql") {
    return "postgres"
  }

  if (scheme === "mysql" || scheme === "mariadb") {
    return "mysql"
  }

  if (scheme === "file" || scheme === "sqlite") {
    return "sqlite"
  }

  return undefined
}

/**
 * Reads an env file as dotenv does: unquoted values end at `#`, quoted values preserve `#` and
 * multiline content, double-quoted `\n`/`\r` are unescaped (Reylo PR #227).
 */
export function readEnvFile(path: string): Map<string, string> {
  const out = new Map<string, string>()

  if (!existsSync(path)) {
    return out
  }

  const text = readFileSync(path, "utf8")
    .replace(/^\uFEFF/u, "")
    .replaceAll(/\r\n?/gu, "\n")

  const lineEnd = (from: number) => {
    const next = text.indexOf("\n", from)

    return next < 0 ? text.length : next
  }

  for (let at = 0; at < text.length;) {
    let end = lineEnd(at)
    const line = text.slice(at, end)
    const eq = /^[ \t]*#/u.test(line) ? -1 : line.indexOf("=")

    if (eq < 0) {
      at = end + 1
      continue
    }

    const name = /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*$/u.exec(
      line.slice(0, eq)
    )?.[1]

    const start = at + eq + 1 + (/^[ \t]*/u.exec(line.slice(eq + 1))?.[0].length ?? 0)

    let raw = (text.slice(start, end).split("#")[0] ?? "").replace(/[ \t]+$/u, "")

    const quote = text[start]

    if (quote === '"' || quote === "'" || quote === "`") {
      const escaped: Array<number> = []
      let close = text.indexOf(quote, start + 1)

      if (quote !== "'") {
        const isEscaped = (pos: number) => {
          let slashes = 0

          for (let k = pos - 1; k > start && text[k] === "\\"; k--) {
            slashes++
          }

          return slashes % 2 === 1
        }

        for (; close >= 0 && isEscaped(close); close = text.indexOf(quote, close + 1)) {
          escaped.push(close)
        }
      }

      const closes = [...(close >= 0 ? [close] : []), ...escaped.reverse()].find((pos) =>
        /^[ \t]*(?:#.*)?$/u.test(text.slice(pos + 1, lineEnd(pos)))
      )

      if (closes !== undefined) {
        raw = text.slice(start, closes + 1)
        end = lineEnd(closes)
      }
    }

    const firstChar = raw[0]
    let value =
      raw.length > 1 && firstChar !== undefined && /^["'`]/u.test(raw) && raw.endsWith(firstChar)
        ? raw.slice(1, -1)
        : raw

    if (raw.startsWith('"')) {
      value = value.replaceAll(String.raw`\n`, "\n").replaceAll(String.raw`\r`, "\r")
    }

    if (name !== undefined) {
      out.set(name, value)
    }
    at = end + 1
  }

  return out
}

/** `line:column`, from 1, of a UTF-8 byte offset into `text`. */
function place(text: string, offset: number): string {
  const { line, column } = sqlLocation(text, offset)

  return `${line}:${column + 1}`
}

const TYPES_KEY = /^types[ \t]*:/mu
const COMMAND_CACHE = new WeakMap<Env, Map<string, string>>()

function runSecretCommand(
  command: string,
  cwd: string,
  env: Env,
  extraEnv: Readonly<Record<string, string>>,
  fresh: boolean
): string {
  let cache = COMMAND_CACHE.get(env)

  if (cache === undefined) {
    cache = new Map()
    COMMAND_CACHE.set(env, cache)
  }

  const key = `${cwd}\0${command}\0${JSON.stringify(extraEnv)}`

  if (!fresh) {
    const cached = cache.get(key)

    if (cached !== undefined) {
      return cached
    }
  }

  const output = execSync(command, {
    cwd,
    // SAFETY: `Env` is a `Readonly<Record<string, string | undefined>>`, matching `NodeJS.ProcessEnv`.
    env: { ...env, ...extraEnv },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).replace(/\r?\n$/u, "")

  cache.set(key, output)

  return output
}

function findCommandEnd(template: string, start: number): number {
  let depth = 1
  let quote: "'" | '"' | undefined
  let j = start

  while (j < template.length && depth > 0) {
    const ch = template[j]

    if (quote === "'") {
      if (ch === "'") {
        quote = undefined
      }
      j++
    } else if (quote === '"') {
      if (ch === "\\" && j + 1 < template.length) {
        j += 2
      } else {
        if (ch === '"') {
          quote = undefined
        }
        j++
      }
    } else if (ch === "\\" && j + 1 < template.length) {
      j += 2
    } else if (ch === "'" || ch === '"') {
      quote = ch
      j++
    } else if (ch === "(") {
      depth++
      j++
    } else if (ch === ")") {
      depth--
      j++
    } else {
      j++
    }
  }

  return depth === 0 ? j : -1
}

type DirectUrlPart =
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "env"; readonly name: string }
  | { readonly kind: "command"; readonly command: string }

function parseDirectUrl(
  template: string
):
  | { readonly ok: true; readonly parts: ReadonlyArray<DirectUrlPart> }
  | { readonly ok: false; readonly error: string } {
  const parts: Array<DirectUrlPart> = []
  let i = 0
  let literal = ""

  const flush = () => {
    if (literal.length > 0) {
      parts.push({ kind: "text", value: literal })
      literal = ""
    }
  }

  while (i < template.length) {
    if (template[i] === "$" && template[i + 1] === "(") {
      const end = findCommandEnd(template, i + 2)

      if (end < 0) {
        return { ok: false, error: "unterminated $(...) command in direct_url" }
      }

      flush()
      parts.push({ kind: "command", command: template.slice(i + 2, end - 1).trim() })
      i = end
    } else if (template[i] === "$" && template[i + 1] === "{") {
      const match = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}/u.exec(template.slice(i))

      if (match?.[1] !== undefined) {
        flush()
        parts.push({ kind: "env", name: match[1] })
        i += match[0].length
      } else {
        literal += template[i]
        i++
      }
    } else {
      literal += template[i]
      i++
    }
  }

  flush()

  return { ok: true, parts }
}

function expandDirectUrl(
  template: string,
  cwd: string,
  env: Env,
  lookup: (name: string) => { readonly value: string; readonly source: string } | undefined,
  fresh: boolean
):
  | {
      readonly ok: true
      readonly value: string
      readonly hasCommand: boolean
      readonly sources: ReadonlyArray<string>
    }
  | {
      readonly ok: false
      readonly error?: string
      readonly missing: ReadonlyArray<string>
      readonly sources: ReadonlyArray<string>
    } {
  const parsed = parseDirectUrl(template)

  if (!parsed.ok) {
    return { ok: false, error: parsed.error, missing: [], sources: [] }
  }

  const missing: Array<string> = []
  const sources: Array<string> = []
  const resolvedEnv = new Map<string, string>()

  const resolveName = (name: string): string => {
    const hit = lookup(name)

    if (hit) {
      sources.push(hit.source)
      resolvedEnv.set(name, hit.value)

      return hit.value
    }

    missing.push(name)

    return ""
  }

  // Resolve all ${VAR} references first (both top-level and inside commands) before running any command.
  const expandedValues: Array<string> = []

  for (const part of parsed.parts) {
    if (part.kind === "env") {
      expandedValues.push(resolveName(part.name))
    } else if (part.kind === "command") {
      for (const match of part.command.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu)) {
        if (match[1] !== undefined) {
          resolveName(match[1])
        }
      }
    }
  }

  if (missing.length > 0) {
    return { ok: false, missing, sources }
  }

  const extraEnv = Object.fromEntries(resolvedEnv)
  let hasCommand = false
  let value = ""
  let envIndex = 0

  for (const part of parsed.parts) {
    if (part.kind === "text") {
      value += part.value
    } else if (part.kind === "env") {
      value += expandedValues[envIndex++] ?? ""
    } else {
      hasCommand = true

      try {
        value += runSecretCommand(part.command, cwd, env, extraEnv, fresh)
      } catch (error) {
        return {
          ok: false,
          error: `command $(${part.command}) failed: ${reason(error)}`,
          missing: [],
          sources
        }
      }
    }
  }

  return { ok: true, value, hasCommand, sources }
}

/** What the analysis needs `direct_url` for: a connection, only its dialect, or nothing. */
export type UrlUse = "connect" | "dialect" | "none"

/** `$(command)` runs only on an opt-in from the process environment, never a project's `.env`. */
function commandsAllowed(env: Env): boolean {
  const value = env.REYLO_ALLOW_COMMANDS?.trim().toLowerCase()

  return value === "1" || value === "true"
}

/** The dialect named before the first `$(command)`; undefined when `template` runs none. */
function commandUrl(
  template: string,
  lookup: (name: string) => { readonly value: string } | undefined
): { readonly dialect: Dialect | undefined } | undefined {
  const parsed = parseDirectUrl(template)

  if (!parsed.ok) {
    return undefined
  }

  let prefix = ""

  for (const part of parsed.parts) {
    if (part.kind === "command") {
      return { dialect: dialectOf(prefix) }
    }

    prefix += part.kind === "text" ? part.value : (lookup(part.name)?.value ?? "")
  }

  return undefined
}

/**
 * The project of `projectDir`: its file read by the engine, its URL and dialect. `configText`
 * sees the file's text before the engine does, so a caller can take keys the engine rejects;
 * `urlUse` is asked after it. A `$(command)` the use does not need is never run.
 */
export function resolveNativeProject(
  host: Engine | MissingEngine,
  projectDir: string,
  env: Env = process.env,
  configText: (text: string) => string = (text) => text,
  urlUse: () => UrlUse = () => (offlineFrom(env) ? "none" : "connect")
): NativeProject {
  const file = findProjectFile(projectDir, env)
  const root = file ? dirname(file) : packageDir(projectDir, env)
  const shown = (path: string) => (isAbsolute(path) ? relative(projectDir, path) || path : path)
  let config: Config = {}
  let error: string | undefined

  if (file) {
    let text: string | undefined

    try {
      text = readFileSync(file, "utf8")
    } catch (error_) {
      error = `Cannot read ${shown(file)}: ${reason(error_)}`
    }

    const types = text === undefined ? null : TYPES_KEY.exec(text)

    if (text !== undefined && types) {
      error = `${shown(file)}:${place(text, Buffer.byteLength(text.slice(0, types.index)))}: types: the types section was removed on 2026-10-20. Delete the section.`
    } else if (text !== undefined) {
      if (host instanceof MissingEngine) {
        error = `${shown(file)}: ${host.message}`
      } else {
        const read = configText(text)
        const response = host.call({ op: "config", text: read })

        if (response.status === "config") {
          config = response.config
        } else if (response.status === "configError") {
          error = `${shown(file)}:${place(read, response.error.start)}: ${response.error.message}`
        } else {
          error = `${shown(file)}: ${failureOf(response)}`
        }
      }
    }
  }

  const both = PROJECT_FILES.map((name) => join(root, name))

  if (!env.REYLO_CONFIG && both.every((path) => existsSync(path))) {
    error = `${both.map(shown).join(" and ")} are both project files; keep one.`
  }

  const envFiles = (config.env ?? DEFAULT_ENV_FILES).map((name) => resolve(root, name))
  const envValues = new Map<string, Map<string, string>>()

  const lookup = (name: string) => {
    const set = env[name]

    if (set !== undefined) {
      return { value: set, source: `${name} in the environment` }
    }

    for (const path of envFiles) {
      let values = envValues.get(path)

      if (values === undefined) {
        values = readEnvFile(path)
        envValues.set(path, values)
      }

      const value = values.get(name)

      if (value !== undefined) {
        return { value, source: `${name} in ${shown(path)}` }
      }
    }

    return undefined
  }

  const directUrlOverride = env.REYLO_DIRECT_URL?.trim()
  const hasDirectUrlOverride = directUrlOverride !== undefined && directUrlOverride !== ""

  const fileName = file === undefined ? ".reylo.yaml" : shown(file)
  const urlAlone = config.url !== undefined && config.direct_url === undefined

  const notice = urlAlone
    ? `${fileName}: Reylo does not read url; set direct_url to the dev database Reylo reads your types from (it uses ${hasDirectUrlOverride ? "REYLO_DIRECT_URL" : "DATABASE_URL"} meanwhile)`
    : undefined

  const missingUrl = urlAlone
    ? `No database URL: ${fileName} sets url, which Reylo does not read; set direct_url there, or DATABASE_URL in the environment, .env.local or .env.`
    : `No database URL: set DATABASE_URL in the environment, .env.local or .env, or "direct_url" in ${fileName}.`

  let url: string | undefined
  let urlSource = "DATABASE_URL"
  let refreshUrl: (() => string | undefined) | undefined
  let commandDialect: Dialect | undefined

  if (hasDirectUrlOverride) {
    url = directUrlOverride
    urlSource = "REYLO_DIRECT_URL"
  } else if (config.direct_url !== undefined) {
    const template = config.direct_url
    const use = urlUse()
    const command = commandUrl(template, lookup)

    const skipped =
      command !== undefined &&
      (use === "none" || (use === "dialect" && command.dialect !== undefined))

    commandDialect = command?.dialect

    const expanded: ReturnType<typeof expandDirectUrl> =
      command === undefined || (!skipped && commandsAllowed(env))
        ? expandDirectUrl(template, root, env, lookup, false)
        : {
            ok: false,
            missing: [],
            sources: [],
            ...(skipped
              ? null
              : {
                  error:
                    '"direct_url" holds a $(...) command, which runs only with REYLO_ALLOW_COMMANDS=1 in the environment (.env files do not count). Set it only where you trust every .reylo.yaml in the project.'
                })
          }

    urlSource = `"direct_url" in ${fileName}${expanded.sources.length > 0 ? `, ${expanded.sources.join(", ")}` : ""}`

    if (!expanded.ok) {
      if (expanded.missing.length > 0) {
        error ??= `${fileName}: "direct_url" names ${expanded.missing.map((name) => `\${${name}}`).join(", ")}, which neither the environment nor ${envFiles.map(shown).join(" nor ")} sets.`
      } else if (expanded.error !== undefined) {
        error ??= `${fileName}: ${expanded.error}`
      }
      url = undefined
    } else {
      url = expanded.value

      if (expanded.hasCommand) {
        refreshUrl = () => {
          const refreshed = expandDirectUrl(template, root, env, lookup, true)

          return refreshed.ok ? refreshed.value : undefined
        }
      }
    }
  } else {
    const hit = lookup("DATABASE_URL")

    url = hit?.value

    if (hit) {
      urlSource = hit.source
    }
  }

  let dialect = url ? dialectOf(url) : (commandDialect ?? "postgres")

  if (url && !dialect) {
    error ??= `Cannot tell the database from the URL (${urlSource}): reylo reads postgres://, postgresql://, mysql://, file: and sqlite: URLs.`
  }

  const watched = [...new Set([...(file ? [file] : []), ...both]), ...envFiles]

  if (!url && commandDialect === undefined) {
    dialect = offlineDialect(root) ?? dialect
  }

  return {
    file,
    root,
    dialect: dialect ?? "postgres",
    strictParams: !(config.allow_untyped_params ?? false),
    allowNestedArrays: config.allow_nested_arrays ?? false,
    sqlcommenter: config.sqlcommenter ?? true,
    url,
    urlSource,
    refreshUrl,
    offline: offlineFrom(env) ?? false,
    watched,
    error,
    notice,
    missingUrl
  }
}

/** `REYLO_OFFLINE` as a switch: set to `1`/`true` or `0`/`false`, else not set at all. */
export function offlineFrom(env: Env): boolean | undefined {
  const value = env.REYLO_OFFLINE?.trim().toLowerCase()

  if (value === undefined || value === "") {
    return undefined
  }

  return !(value === "0" || value === "false" || value === "no" || value === "off")
}

/** The dialect of a project without a URL: the one dialect of its `.reylo/` entries. */
function offlineDialect(root: string): Dialect | undefined {
  const entries = entryDialects(join(root, ".reylo", "queries"))

  return entries.size === 1 ? [...entries][0] : undefined
}

function entryDialects(dir: string): Set<Dialect> {
  const found = new Set<Dialect>()

  let names: Array<string>

  try {
    names = readdirSync(dir)
  } catch {
    return found
  }

  for (const name of names) {
    if (!name.endsWith(".json")) {
      continue
    }

    try {
      const parsed: unknown = JSON.parse(readFileSync(join(dir, name), "utf8"))

      if (
        Predicate.hasProperty(parsed, "dialect") &&
        (parsed.dialect === "postgres" || parsed.dialect === "sqlite" || parsed.dialect === "mysql")
      ) {
        found.add(parsed.dialect)
      }
    } catch {
      continue
    }
  }

  return found
}

/** `file:./dev.db`, `file:///abs/dev.db`, `sqlite:./dev.db`, `:memory:` → a path relative to `baseDir`. */
export function sqlitePath(url: string, baseDir: string): string {
  const stripped = url.replace(/[?#].*$/u, "")

  if (/^(?:(?:file|sqlite):(?:\/\/)?)?:memory:$/iu.test(stripped)) {
    return ":memory:"
  }

  let raw: string

  if (/^file:\/\//iu.test(url)) {
    try {
      raw = fileURLToPath(url)
    } catch {
      raw = stripped.replace(/^file:\/\//iu, "")
    }
  } else {
    raw = stripped.replace(/^(?:file|sqlite):(?:\/\/)?/iu, "")
  }

  return isAbsolute(raw) ? raw : resolve(baseDir, raw)
}

/** Whether a catalog query parameter is a value `node:sqlite` binds directly. */
export function isSqlInputValue(value: unknown): value is SQLInputValue {
  return (
    value === null ||
    Predicate.isNumber(value) ||
    Predicate.isBigInt(value) ||
    Predicate.isString(value) ||
    ArrayBuffer.isView(value)
  )
}
