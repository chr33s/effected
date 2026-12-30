import {
  Cache,
  Context,
  Duration,
  Effect,
  Equal,
  Exit,
  Hash,
  Layer,
  Option,
  Predicate,
  Schedule,
  Schema,
  Stream
} from "effect"
import { Base64, Hex } from "effect/encoding"
import * as SqlClient from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import type * as Statement from "effect/sql/Statement"
import { CardinalityError, SchemaDriftError } from "./cardinality.ts"
import { hasDriverBrand, statementCompiler } from "./statement-program.ts"
import type {
  StatementProgram,
  StatementValue as DriverValue,
  StatementRecord as DriverRecord
} from "./statement-program.ts"
import { isSingleRead, splitSql } from "./split-sql.ts"

export type Cardinality = "many" | "maybeOne" | "one" | "none"

export type QueryError = SqlError | Schema.SchemaError | CardinalityError | SchemaDriftError

/** When true, each execution re-reads the recorded catalog rows and fails with `SchemaDriftError` on a mismatch. */
export const CheckSchemaDrift = Context.Reference<boolean>(
  "@chr33s/effected-reylo/CheckSchemaDrift",
  {
    defaultValue: () => false
  }
)

type DriverRows = ReadonlyArray<DriverRecord>

/** A query and input queued for a native batch. Creating it does not execute SQL. */
export interface BatchQuery<A, R = never> {
  /** @internal Consumed by the dialect's batch runner. */
  readonly "~@chr33s/effected-reylo/BatchQuery": {
    readonly dialect: QueryDescriptor<Schema.Top, Schema.Top, Cardinality>["dialect"]
    readonly integers: QueryDescriptor<Schema.Top, Schema.Top, Cardinality>["integers"]
    readonly prepare: Effect.Effect<
      {
        readonly statement: Statement.Statement<DriverRecord>
        readonly decode: (rows: DriverRows) => Effect.Effect<A, QueryError, R>
      },
      QueryError,
      SqlClient.SqlClient | R
    >
  }
}

/** Cache identity is the serialized key; the statement rides along only until the miss executes. */
class CacheKey implements Equal.Equal {
  readonly id: string
  retained = false
  #execute: Effect.Effect<DriverRows, SqlError, SqlClient.SqlClient> | undefined

  constructor(id: string, execute: Effect.Effect<DriverRows, SqlError, SqlClient.SqlClient>) {
    this.id = id
    this.#execute = execute
  }

  run(): Effect.Effect<DriverRows, SqlError, SqlClient.SqlClient> {
    const effect = this.#execute

    this.#execute = undefined

    return (
      effect ?? Effect.die(new Error(`QueryCache lookup for ${this.id} had no execution handle`))
    )
  }

  [Equal.symbol](that: Equal.Equal): boolean {
    return that instanceof CacheKey && that.id === this.id
  }

  [Hash.symbol](): number {
    return Hash.string(this.id)
  }
}

/**
 * Estimated bytes of the completed entries, oldest first. An entry `Cache` itself evicts by count
 * stays listed until its turn, so the total may run high but never low.
 */
class CacheSizes {
  readonly #capacity: number
  readonly #maxBytes: number
  readonly #entries = new Map<string, { readonly key: CacheKey; readonly bytes: number }>()
  #total = 0

  constructor(capacity: number, maxBytes: number) {
    this.#capacity = capacity
    this.#maxBytes = maxBytes
  }

  has(key: CacheKey): boolean {
    return this.#entries.has(key.id)
  }

  /** Lists a completed entry and returns the older ones to evict for it. */
  add(key: CacheKey, rows: DriverRows): ReadonlyArray<CacheKey> {
    this.remove(key)

    if (this.#capacity < 1) {
      return []
    }

    const bytes = key.id.length * 2 + byteSize(rows)

    if (bytes > this.#maxBytes) {
      return []
    }

    this.#entries.set(key.id, { key, bytes })
    this.#total += bytes

    const evicted: Array<CacheKey> = []

    for (const [id, entry] of this.#entries) {
      if (
        id === key.id ||
        (this.#total <= this.#maxBytes && this.#entries.size <= this.#capacity)
      ) {
        break
      }

      this.remove(entry.key)
      evicted.push(entry.key)
    }

    return evicted
  }

  remove(key: CacheKey): void {
    this.#total -= this.#entries.get(key.id)?.bytes ?? 0
    this.#entries.delete(key.id)
  }

  clear(): void {
    this.#entries.clear()
    this.#total = 0
  }
}

export type QueryCacheOptions = {
  /** Most entries retained before the oldest is evicted. Default 1024. */
  readonly capacity?: number
  /**
   * Most bytes of parameters and rows retained, estimated, before the oldest entries are evicted.
   * A result larger than this is returned but not kept. Default 64 MiB.
   */
  readonly maxBytes?: number
  /**
   * How long a successful result stays fresh. Default forever. An expired entry still counts
   * against `capacity` and `maxBytes` until it is read again or evicted.
   */
  readonly timeToLive?: Duration.Input
}

const DEFAULT_CACHE_BYTES = 64 * 1024 * 1024

/**
 * Successful reads outside transactions memoized by client, contract, codecs, and parameters.
 * Concurrent identical calls share one execution. Failures are not kept.
 * Writes do not invalidate entries; call `invalidateAll` after a mutation the cached reads depend on.
 */
export class QueryCacheStore {
  static make(options?: QueryCacheOptions): Effect.Effect<QueryCacheStore> {
    const timeToLive = options?.timeToLive ?? Duration.infinity
    const capacity = options?.capacity ?? 1024
    let cache: Cache.Cache<CacheKey, DriverRows, SqlError, SqlClient.SqlClient>

    const sizes = new CacheSizes(capacity, options?.maxBytes ?? DEFAULT_CACHE_BYTES)
    const active = new Map<string, CacheKey>()
    const state = { generation: 0 }

    return Effect.map(
      Cache.makeWith(
        (key: CacheKey): Effect.Effect<DriverRows, SqlError, SqlClient.SqlClient> => {
          const generation = state.generation
          key.retained = false
          active.set(key.id, key)
          sizes.remove(key)

          return Effect.tap(key.run(), (rows) => {
            if (state.generation !== generation || active.get(key.id) !== key) {
              return Effect.void
            }

            const evicted = sizes.add(key, rows)
            key.retained = sizes.has(key)

            return Effect.forEach(evicted, (oldest) => Cache.invalidate(cache, oldest), {
              discard: true
            })
          })
        },
        {
          capacity,
          // A result `sizes` did not keep is too large to retain or superseded by invalidation.
          timeToLive: (exit, key) =>
            Exit.isSuccess(exit) && key.retained ? timeToLive : Duration.zero,
          requireServicesAt: "lookup"
        }
      ),
      (made) => {
        cache = made

        return new QueryCacheStore(made, sizes, active, state)
      }
    )
  }

  readonly #cache: Cache.Cache<CacheKey, DriverRows, SqlError, SqlClient.SqlClient>

  readonly #sizes: CacheSizes

  readonly #active: Map<string, CacheKey>

  readonly #state: { generation: number }

  private constructor(
    cache: Cache.Cache<CacheKey, DriverRows, SqlError, SqlClient.SqlClient>,
    sizes: CacheSizes,
    active: Map<string, CacheKey>,
    state: { generation: number }
  ) {
    this.#cache = cache
    this.#sizes = sizes
    this.#active = active
    this.#state = state
  }

  /** @internal Run `execute` once per `id` while its entry is fresh. */
  get(id: string, execute: Effect.Effect<DriverRows, SqlError, SqlClient.SqlClient>) {
    return Cache.get(this.#cache, new CacheKey(id, execute))
  }

  get invalidateAll(): Effect.Effect<void> {
    return Effect.andThen(
      Effect.sync(() => {
        this.#state.generation += 1
        this.#active.clear()
        this.#sizes.clear()
      }),
      Cache.invalidateAll(this.#cache)
    )
  }
}

/** Opt-in result cache. Provide a store from `QueryCacheStore.make()` or {@link QueryCacheLayer}. */
export const QueryCache = Context.Reference<QueryCacheStore | undefined>(
  "@chr33s/effected-reylo/QueryCache",
  {
    defaultValue: () => undefined
  }
)

/**
 * How a read outside a transaction retries a driver-marked transient `SqlError`. Provide `false`
 * to run every read once and compose `Effect.retry` yourself.
 */
export type ReadRetryPolicy = {
  /** Retries after the first attempt. */
  readonly times: number
  readonly schedule: Schedule.Schedule<unknown, SqlError>
}

export const ReadRetry = Context.Reference<ReadRetryPolicy | false>(
  "@chr33s/effected-reylo/ReadRetry",
  {
    defaultValue: () => ({ times: 3, schedule: Schedule.spaced("5 millis") })
  }
)

/** Builds one store and provides it as `QueryCache`; adds no requirement (`Layer<never>`). */
export const QueryCacheLayer = (options?: QueryCacheOptions): Layer.Layer<never> =>
  Layer.effect(QueryCache, QueryCacheStore.make(options))

export type SqlQuery<
  I,
  A,
  Row,
  C extends Cardinality = Cardinality,
  Encoding = never,
  Decoding = never
> = {
  (input: I): Effect.Effect<A, QueryError, SqlClient.SqlClient | Encoding | Decoding>
  /** Queue this input for `batch` from `@chr33s/effected-reylo/d1`. No SQL runs until the batch executes. */
  readonly batch: (input: I) => BatchQuery<A, Encoding | Decoding>
  /**
   * A `many` read in pages of `pageSize` rows (default 64), each its own statement with a
   * generated LIMIT/OFFSET. Mutations and other cardinalities run once.
   */
  readonly pages: (
    input: I,
    options?: { readonly pageSize?: number }
  ) => Stream.Stream<Row, QueryError, SqlClient.SqlClient | Encoding | Decoding>
  /**
   * One execution whose rows the driver streams (`Statement.stream`), for clients with native
   * cursors such as `@effect/sql-pg` and `@effect/sql-mysql2`. It is never retried or cached.
   * Other cardinalities run once.
   */
  readonly cursor: (
    input: I
  ) => Stream.Stream<Row, QueryError, SqlClient.SqlClient | Encoding | Decoding>
  /** @deprecated Use `pages` (`chunkSize` is its `pageSize`) or `cursor`. */
  readonly stream: (
    input: I,
    options?: { readonly chunkSize?: number }
  ) => Stream.Stream<Row, QueryError, SqlClient.SqlClient | Encoding | Decoding>
  /**
   * The same query with an explicit result cache: `store` serves its reads whatever `QueryCache`
   * provides, and `false` never caches. Writes and transactions still bypass it.
   */
  readonly withCache: (store: QueryCacheStore | false) => SqlQuery<I, A, Row, C, Encoding, Decoding>
  /** Same SQL and cardinality, with a replacement input schema, row schema, or both. */
  readonly withCodecs: <
    NextInput extends Schema.Top = never,
    NextRow extends Schema.Top = never
  >(codecs: {
    readonly input?: NextInput
    readonly row?: NextRow
  }) => SqlQuery<
    [NextInput] extends [never] ? I : NextInput["Type"],
    [NextRow] extends [never] ? A : Output<C, NextRow["Type"]>,
    [NextRow] extends [never] ? Row : NextRow["Type"],
    C,
    [NextInput] extends [never] ? Encoding : NextInput["EncodingServices"],
    [NextRow] extends [never] ? Decoding : NextRow["DecodingServices"]
  >
}

type Outputs<R> = {
  readonly many: ReadonlyArray<R>
  readonly one: R
  readonly maybeOne: Option.Option<R>
  readonly none: void
}

type Output<C extends Cardinality, R> = Outputs<R>[C]

export type FreshCatalog = {
  readonly query: string
  readonly rows: ReadonlyArray<ReadonlyArray<string>>
}

/** A schema or a thunk that constructs it lazily on first query execution. */
export type SchemaSource<S extends Schema.Top> = S | (() => S)

export type QueryDescriptor<
  ISchema extends Schema.Top,
  RSchema extends Schema.Top,
  C extends Cardinality
> = {
  /** Trace name, usually the `.sql` file stem. */
  readonly name: string
  /** Hash of the source text. Not re-exported by the generated module. */
  readonly identity: string
  /** Statement text with the dialect's placeholders, in analyzer binding order. */
  readonly sql: string
  readonly sqlHash: string
  readonly contractHash: string
  readonly cardinality: C
  /** Parameter names in the order `sql` binds them. */
  readonly order: ReadonlyArray<string>
  readonly input: SchemaSource<ISchema>
  readonly row: SchemaSource<RSchema>
  /** Catalog rows the analysis depended on. Checked only when drift checks are enabled. */
  readonly fresh?: FreshCatalog
  /** Placeholder style for `stream`. Omitted descriptors are SQLite (`?`). */
  readonly dialect?: "sqlite" | "postgres" | "mysql"
  /** Whether `sql` is a single read statement, precomputed at build time. */
  readonly isSingleRead?: boolean
  /** `number` when the schemas expect INTEGER as a JS number (D1, Durable Objects). */
  readonly integers?: "number"
  /** `false` runs reads once, leaving retries to the caller. */
  readonly retryReads?: boolean
  /** `[column, key]` pairs: driver columns renamed before `row` decodes them. */
  readonly rowNames?: ReadonlyArray<readonly [string, string]>
  /** Checked statement parts expanded from tagged expression lists at run time. */
  readonly program?: StatementProgram
  /** Original generated storage contract, retained across codec replacements. */
  readonly inputContract?: SchemaSource<Schema.Top>
  /** @internal Set by `withCache`: replaces the ambient `QueryCache`. */
  readonly cache?: QueryCacheStore | false
}

const isRetryable = (error: SqlError) => error.reason.isRetryable === true

const cacheIds = new WeakMap<Schema.Top | SqlClient.SqlClient, number>()
let nextCacheId = 1

const resolvedSchemas = new WeakMap<() => Schema.Top, Schema.Top>()

function resolveSchema<S extends Schema.Top>(source: SchemaSource<S>): S {
  if (Schema.isSchema(source)) {
    return source
  }

  const cached = resolvedSchemas.get(source)

  if (cached !== undefined) {
    return cached as S
  }

  const built = source()
  resolvedSchemas.set(source, built)

  return built
}

/** Each call reads `SqlClient` from the caller, so it joins the caller's transaction. */
export function makeQuery<
  ISchema extends Schema.Top,
  RSchema extends Schema.Top,
  const C extends Cardinality
>(
  descriptor: QueryDescriptor<ISchema, RSchema, C>
): SqlQuery<
  ISchema["Type"],
  Output<C, RSchema["Type"]>,
  RSchema["Type"],
  C,
  ISchema["EncodingServices"],
  RSchema["DecodingServices"]
> {
  const dialect = descriptor.dialect ?? "sqlite"

  if (descriptor.program !== undefined && dialect !== "postgres" && dialect !== "sqlite") {
    throw new Error("Repeated expressions require the Postgres or SQLite dialect")
  }

  const cardinality = descriptor.cardinality
  // Number-integer schemas read what the driver returns without SafeIntegers.
  const safe = descriptor.integers !== "number"
  const retryReads = descriptor.retryReads !== false
  const inputContract = descriptor.inputContract ?? descriptor.input

  const buildCompiled = () => {
    const inputSchema = resolveSchema(descriptor.input)
    const rowSchema = resolveSchema(descriptor.row)
    const compile =
      descriptor.program === undefined
        ? undefined
        : statementCompiler(descriptor.program, dialect === "sqlite" ? "sqlite" : "postgres")

    // A replacement input codec still has to produce the generated storage shape before expansion.
    const validate =
      compile === undefined
        ? undefined
        : Schema.decodeUnknownEffect(Schema.toEncoded(resolveSchema(inputContract)))

    return {
      encode: Schema.encodeEffect(inputSchema),
      compile,
      validate,
      decodeRow: renaming(Schema.decodeUnknownEffect(rowSchema), descriptor.rowNames),
      inputKey: cacheId(inputSchema),
      rowKey: cacheId(rowSchema),
      // A single read is safe to page and to retry. Writes run once.
      read: descriptor.isSingleRead ?? isSingleRead(descriptor.sql, descriptor.dialect)
    }
  }

  let compiled: ReturnType<typeof buildCompiled> | undefined
  const getCompiled = () => (compiled ??= buildCompiled())

  const prepare = Effect.fnUntraced(function* (
    state: ReturnType<typeof buildCompiled>,
    input: ISchema["Type"]
  ) {
    const encoded = yield* state.encode(input)
    const checked = state.validate === undefined ? encoded : yield* state.validate(encoded)

    if (!Predicate.isReadonlyObject(checked)) {
      return yield* Effect.die(
        new Error("Encoded query input must be an object of bound parameters")
      )
    }

    const prepared =
      state.compile === undefined
        ? {
            text: descriptor.sql,
            parameters: descriptor.order.map((name) =>
              Object.hasOwn(checked, name) ? checked[name] : undefined
            )
          }
        : isParameterRecord(checked)
          ? state.compile(checked)
          : yield* Effect.die(new Error("Encoded query input must contain only driver values"))

    if (!prepared.parameters.every(isDriverValue)) {
      return yield* Effect.die(new Error("Encoded query input must bind only driver values"))
    }
    yield* checkDrift(descriptor.fresh, descriptor.identity, retryReads)

    return { text: prepared.text, parameters: prepared.parameters }
  })

  const execute = Effect.fnUntraced(function* (input: ISchema["Type"]) {
    const state = getCompiled()
    const { text, parameters } = yield* prepare(state, input)

    const sql = yield* SqlClient.SqlClient
    const runStatement = attempt(sql, state.read && retryReads, safe, () =>
      driverRows(sql, text, parameters)
    )

    const cache = descriptor.cache === undefined ? yield* QueryCache : descriptor.cache || undefined

    // A cache must never suppress a write or cross a transaction's snapshot boundary.
    if (cache === undefined || !state.read || (yield* inTransaction(sql))) {
      return yield* decodeFor(
        cardinality,
        yield* runStatement,
        state.decodeRow,
        descriptor.identity
      )
    }

    const key = cacheKey(
      `${descriptor.contractHash}\0${text}`,
      cacheId(sql),
      state.inputKey,
      state.rowKey,
      descriptor.fresh,
      parameters
    )

    const rows = yield* cache.get(key, runStatement)

    // Cache driver values, then decode a copy for each caller. Arbitrary codec outputs
    // (including classes with private fields) cannot be cloned without losing behavior.
    return yield* decodeFor(cardinality, copyRows(rows), state.decodeRow, descriptor.identity)
  })

  const run = (input: ISchema["Type"]) =>
    Effect.withSpan(execute(input), descriptor.name, { captureStackTrace: false })

  const pages = (input: ISchema["Type"], options?: { readonly pageSize?: number }) =>
    paged(input, options?.pageSize, "pages")

  const stream = (input: ISchema["Type"], options?: { readonly chunkSize?: number }) =>
    paged(input, options?.chunkSize, "stream")

  /** Rows of a statement that is not a pageable `many` read, decoded by its cardinality. */
  const once = Effect.fnUntraced(function* (
    state: ReturnType<typeof buildCompiled>,
    sql: SqlClient.SqlClient,
    text: string,
    parameters: ReadonlyArray<DriverValue>,
    retry = state.read && retryReads
  ) {
    const rows = yield* attempt(sql, retry, safe, () => driverRows(sql, text, parameters))

    return Stream.fromIterable(
      yield* decodeStreamRows(cardinality, rows, state.decodeRow, descriptor.identity)
    )
  })

  const cursor = (input: ISchema["Type"]) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const state = getCompiled()
        const { text, parameters } = yield* prepare(state, input)
        const sql = yield* SqlClient.SqlClient

        if (cardinality !== "many") {
          return yield* once(state, sql, text, parameters, false)
        }

        return driverRows(sql, text, parameters).stream.pipe(
          Stream.mapEffect(state.decodeRow),
          Stream.provideService(SqlClient.SafeIntegers, safe)
        )
      })
    ).pipe(Stream.withSpan(`${descriptor.name}.cursor`, { captureStackTrace: false }))

  const paged = (input: ISchema["Type"], size: number | undefined, span: string) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const state = getCompiled()
        const { text, parameters } = yield* prepare(state, input)
        const sql = yield* SqlClient.SqlClient

        if (cardinality === "many" && state.read) {
          const chunkSize = yield* pageSize(size, span === "stream" ? "chunkSize" : "pageSize")
          const paged = pageSql(text, parameters.length, descriptor.dialect)

          return Stream.paginate(0, (offset: number) =>
            Effect.gen(function* () {
              const rows = yield* attempt(sql, retryReads, safe, () =>
                driverRows(sql, paged, [...parameters, chunkSize, offset])
              )

              const count = rows.length
              const decoded = yield* decodeMany(rows, state.decodeRow)
              const next = count < chunkSize ? Option.none<number>() : Option.some(offset + count)

              return [decoded, next] as const
            })
          )
        }

        return yield* once(state, sql, text, parameters)
      })
    ).pipe(Stream.withSpan(`${descriptor.name}.${span}`, { captureStackTrace: false }))

  return Object.assign(run, {
    pages,
    cursor,
    stream,
    withCache(store: QueryCacheStore | false) {
      return makeQuery({ ...descriptor, inputContract, cache: store })
    },
    batch(
      input: ISchema["Type"]
    ): BatchQuery<
      Output<C, RSchema["Type"]>,
      ISchema["EncodingServices"] | RSchema["DecodingServices"]
    > {
      return {
        "~@chr33s/effected-reylo/BatchQuery": {
          dialect: descriptor.dialect,
          integers: descriptor.integers,
          prepare: Effect.gen(function* () {
            const state = getCompiled()
            const { text, parameters } = yield* prepare(state, input)
            const sql = yield* SqlClient.SqlClient

            return {
              statement: driverRows(sql, text, parameters),
              decode: (rows: DriverRows) =>
                decodeFor(cardinality, rows, state.decodeRow, descriptor.identity)
            }
          })
        }
      }
    },
    withCodecs(codecs: { readonly input?: Schema.Top; readonly row?: Schema.Top }) {
      return makeQuery({
        ...descriptor,
        inputContract,
        input: codecs.input ?? descriptor.input,
        row: codecs.row ?? descriptor.row
      })
    }
  })
}

/** The row type argument is unchecked: drivers return records of `DriverValue`. */
function driverRows(
  sql: SqlClient.SqlClient,
  text: string,
  parameters: ReadonlyArray<DriverValue>
) {
  return sql.withoutTransforms().unsafe<DriverRecord>(text, parameters)
}

/**
 * Retry a driver-marked transient failure only for a read outside a transaction.
 * A write may have committed before the connection failed, and a Postgres deadlock
 * or serialization failure aborts the caller's transaction, so only the caller can retry those.
 */
function attempt<A>(
  sql: SqlClient.SqlClient,
  retryable: boolean,
  safeIntegers: boolean,
  make: () => Effect.Effect<A, SqlError>
) {
  const once = Effect.suspend(make).pipe(
    Effect.provideService(SqlClient.SafeIntegers, safeIntegers)
  )

  if (!retryable) {
    return once
  }

  return Effect.gen(function* () {
    const policy = yield* ReadRetry

    if (policy === false || policy.times < 1 || (yield* inTransaction(sql))) {
      return yield* once
    }

    return yield* Effect.retry(once, {
      while: isRetryable,
      times: policy.times,
      schedule: policy.schedule
    })
  })
}

function inTransaction(sql: SqlClient.SqlClient): Effect.Effect<boolean> {
  // Clients built outside `SqlClient.make` may not carry a transaction service.
  const service:
    | Context.Service<SqlClient.TransactionConnection, SqlClient.TransactionConnection.Service>
    | undefined = sql.transactionService

  if (service === undefined) {
    return Effect.succeed(false)
  }

  return Effect.map(Effect.serviceOption(service), Option.isSome)
}

const checkDrift = Effect.fnUntraced(function* (
  fresh: FreshCatalog | undefined,
  identity: string,
  retryable: boolean
) {
  if (fresh === undefined) {
    return
  }
  const enabled = yield* CheckSchemaDrift

  if (!enabled) {
    return
  }
  const sql = yield* SqlClient.SqlClient

  // Catalog cells are compared as text, so integer width does not matter here.
  const values = yield* attempt(
    sql,
    retryable,
    true,
    () => sql.withoutTransforms().unsafe(fresh.query).values
  )

  // A cell no driver produces cannot match the text analysis recorded, so it counts as drift.
  const actual = values.every(isDriverRow) ? values.map((row) => row.map(cellText)) : undefined

  if (actual === undefined || !sameCatalog(fresh.rows, actual)) {
    return yield* new SchemaDriftError({
      identity,
      expected: JSON.stringify(fresh.rows),
      actual: actual === undefined ? "unrecognized catalog values" : JSON.stringify(actual)
    })
  }
})

type RowDecoder<R, Services> = (row: DriverRecord) => Effect.Effect<R, Schema.SchemaError, Services>

/** Rename driver columns first, so a `withCodecs` row schema sees the same keys as `Row`. */
function renaming<R, Services>(
  decodeRow: RowDecoder<R, Services>,
  names: ReadonlyArray<readonly [string, string]> | undefined
): RowDecoder<R, Services> {
  if (names === undefined || names.length === 0) {
    return decodeRow
  }

  const keys = new Map(names)

  // `fromEntries` defines each key, so a `__proto__` column stays a plain property.
  return (row) =>
    decodeRow(
      Object.fromEntries(Object.entries(row).map(([key, value]) => [keys.get(key) ?? key, value]))
    )
}

type Decoders<R, Services> = {
  readonly [K in Cardinality]: () => Effect.Effect<
    Outputs<R>[K],
    Schema.SchemaError | CardinalityError,
    Services
  >
}

function decodeFor<R, C extends Cardinality, Services>(
  cardinality: C,
  rows: DriverRows,
  decodeRow: RowDecoder<R, Services>,
  identity: string
): Effect.Effect<Output<C, R>, Schema.SchemaError | CardinalityError, Services> {
  const decoders: Decoders<R, Services> = {
    none: () => Effect.void,
    one: () => decodeOne(rows, decodeRow, identity),
    maybeOne: () => decodeMaybe(rows, decodeRow, identity),
    many: () => decodeMany(rows, decodeRow)
  }

  return decoders[cardinality]()
}

function decodeStreamRows<R, Services>(
  cardinality: Cardinality,
  rows: DriverRows,
  decodeRow: RowDecoder<R, Services>,
  identity: string
) {
  if (cardinality === "none") {
    return Effect.succeed<ReadonlyArray<R>>([])
  }

  if (cardinality === "one") {
    return Effect.map(decodeOne(rows, decodeRow, identity), (row) => [row])
  }

  if (cardinality === "maybeOne") {
    return Effect.map(decodeMaybe(rows, decodeRow, identity), (value) =>
      Option.isSome(value) ? [value.value] : []
    )
  }

  return decodeMany(rows, decodeRow)
}

function decodeMany<R, Services>(rows: DriverRows, decodeRow: RowDecoder<R, Services>) {
  return Effect.forEach(rows, decodeRow)
}

const decodeOne = Effect.fnUntraced(function* <R, Services>(
  rows: DriverRows,
  decodeRow: RowDecoder<R, Services>,
  identity: string
) {
  const first = rows[0]

  if (rows.length !== 1 || first === undefined) {
    return yield* cardinalityFailure("one", rows.length, identity)
  }

  return yield* decodeRow(first)
})

const decodeMaybe = Effect.fnUntraced(function* <R, Services>(
  rows: DriverRows,
  decodeRow: RowDecoder<R, Services>,
  identity: string
) {
  if (rows.length > 1) {
    return yield* cardinalityFailure("maybeOne", rows.length, identity)
  }

  const first = rows[0]

  if (first === undefined) {
    return Option.none<R>()
  }

  return Option.some(yield* decodeRow(first))
})

function pageSize(requested: number | undefined, option: "chunkSize" | "pageSize") {
  if (requested === undefined) {
    return Effect.succeed(64)
  }

  if (!Number.isInteger(requested) || requested < 1) {
    return Effect.die(
      new Error(`${option} must be a positive integer, received ${String(requested)}`)
    )
  }

  return Effect.succeed(requested)
}

function pageSql(
  sql: string,
  bound: number,
  dialect: "sqlite" | "postgres" | "mysql" | undefined
): string {
  const body = `${splitSql(sql, dialect)[0]}\n`

  // PostgreSQL keeps ORDER BY in a subquery when that subquery has OFFSET or LIMIT.
  // OFFSET 0 is that fence, and it stays valid when the statement already has its own LIMIT.
  if (dialect === "postgres") {
    return `select * from (select * from (${body}) as _reylo_src offset 0) as _reylo_page limit $${bound + 1} offset $${bound + 2}`
  }

  return `select * from (${body}) as _reylo_page limit ? offset ?`
}

function cardinalityFailure(expected: Cardinality, received: number, identity: string) {
  return new CardinalityError({ expected, received, identity })
}

function sameCatalog(
  expected: ReadonlyArray<ReadonlyArray<string>>,
  actual: ReadonlyArray<ReadonlyArray<string>>
): boolean {
  if (expected.length !== actual.length) {
    return false
  }

  for (let i = 0; i < expected.length; i++) {
    const left = expected[i] ?? []
    const right = actual[i] ?? []

    if (left.length !== right.length) {
      return false
    }

    for (let column = 0; column < left.length; column++) {
      if ((left[column] ?? "") !== right[column]) {
        return false
      }
    }
  }

  return true
}

function isPlainRecord(value: unknown): value is object {
  if (!Predicate.isReadonlyObject(value) || Array.isArray(value)) {
    return false
  }

  const proto: unknown = Object.getPrototypeOf(value)

  return proto === Object.prototype || proto === null
}

function isParameterRecord(value: unknown): value is DriverRecord {
  return isPlainRecord(value) && Object.values(value).every((entry) => isDriverValue(entry))
}

function isDriverValue(value: unknown): value is DriverValue {
  return isDriverValueSeen(value, new WeakSet())
}

function isDriverValueSeen(value: unknown, seen: WeakSet<object>): value is DriverValue {
  if (
    Predicate.isNullish(value) ||
    Predicate.isString(value) ||
    Predicate.isNumber(value) ||
    Predicate.isBigInt(value) ||
    Predicate.isBoolean(value) ||
    Predicate.isDate(value) ||
    Predicate.isUint8Array(value) ||
    value instanceof ArrayBuffer
  ) {
    return true
  }

  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return false
    }
    seen.add(value)
    const ok = value.every((entry) => isDriverValueSeen(entry, seen))
    seen.delete(value)

    return ok
  }

  if (isPlainRecord(value)) {
    if (seen.has(value) || hasDriverBrand(value)) {
      return false
    }
    seen.add(value)
    const ok = Object.values(value).every((entry) => isDriverValueSeen(entry, seen))
    seen.delete(value)

    return ok
  }

  return false
}

function isDriverRow(row: ReadonlyArray<unknown>): row is ReadonlyArray<DriverValue> {
  return row.every(isDriverValue)
}

function isDriverList(value: DriverValue): value is ReadonlyArray<DriverValue> {
  return Array.isArray(value)
}

function isDriverRecord(value: DriverValue): value is DriverRecord {
  return (
    Predicate.isObject(value) &&
    !Predicate.isDate(value) &&
    !Predicate.isUint8Array(value) &&
    !(value instanceof ArrayBuffer)
  )
}

function cellText(value: DriverValue): string {
  if (Predicate.isNullish(value)) {
    return ""
  }

  if (Predicate.isString(value)) {
    return value
  }

  if (Predicate.isNumber(value) || Predicate.isBigInt(value)) {
    return value.toString()
  }

  if (Predicate.isBoolean(value)) {
    return value ? "1" : "0"
  }

  if (Predicate.isUint8Array(value)) {
    return Hex.encode(value)
  }

  if (value instanceof ArrayBuffer) {
    return Hex.encode(new Uint8Array(value))
  }

  return JSON.stringify(value)
}

/** A driver value's heap size, estimated: two bytes a character and a flat cost for each value. */
function byteSize(value: DriverValue): number {
  if (Predicate.isString(value)) {
    return 16 + value.length * 2
  }

  if (Predicate.isUint8Array(value) || value instanceof ArrayBuffer) {
    return 64 + value.byteLength
  }

  if (isDriverList(value)) {
    return value.reduce<number>((total, entry) => total + byteSize(entry), 16)
  }

  if (isDriverRecord(value)) {
    return Object.values(value).reduce<number>((total, entry) => total + byteSize(entry), 32)
  }

  return 16
}

/** Isolate cached driver rows before a decoder can mutate them. */
function copyRows(rows: DriverRows): DriverRows {
  return rows.map(copyRecord)
}

function copyRecord(record: DriverRecord): DriverRecord {
  return Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, copyValue(entry)]))
}

function copyValue(value: DriverValue): DriverValue {
  if (Predicate.isDate(value)) {
    return new Date(value.getTime())
  }

  if (Predicate.isUint8Array(value)) {
    return new Uint8Array(value)
  }

  if (value instanceof ArrayBuffer) {
    return value.slice(0)
  }

  if (isDriverList(value)) {
    return value.map(copyValue)
  }

  if (isDriverRecord(value)) {
    return copyRecord(value)
  }

  return value
}

function cacheId(value: Schema.Top | SqlClient.SqlClient): number {
  const existing = cacheIds.get(value)

  if (existing !== undefined) {
    return existing
  }
  const id = nextCacheId++
  cacheIds.set(value, id)

  return id
}

/** A bound parameter as JSON, with the values `JSON.stringify` cannot tell apart tagged. */
type CacheValue =
  | string
  | number
  | boolean
  | null
  | { readonly tag: "undefined" | "bigint" | "bytes" | "date" | "number"; readonly value?: string }
  | ReadonlyArray<CacheValue>
  | { readonly [key: string]: CacheValue }

function cacheKey(
  contractHash: string,
  client: number,
  input: number,
  row: number,
  fresh: FreshCatalog | undefined,
  parameters: ReadonlyArray<DriverValue>
): string {
  return JSON.stringify({
    contractHash,
    client,
    input,
    row,
    fresh: fresh === undefined ? null : { query: fresh.query, rows: fresh.rows },
    parameters: parameters.map(cacheValue)
  })
}

function cacheValue(value: DriverValue): CacheValue {
  if (value === undefined) {
    return { tag: "undefined" }
  }

  if (Predicate.isBigInt(value)) {
    return { tag: "bigint", value: value.toString() }
  }

  if (Predicate.isNumber(value) && !Number.isFinite(value)) {
    return { tag: "number", value: value.toString() }
  }

  if (Object.is(value, -0)) {
    return { tag: "number", value: "-0" }
  }

  if (Predicate.isUint8Array(value)) {
    return { tag: "bytes", value: Base64.encode(value) }
  }

  if (value instanceof ArrayBuffer) {
    return { tag: "bytes", value: Base64.encode(new Uint8Array(value)) }
  }

  if (Predicate.isDate(value)) {
    return { tag: "date", value: Number.isNaN(value.getTime()) ? "" : value.toISOString() }
  }

  if (isDriverList(value)) {
    return value.map(cacheValue)
  }

  if (isDriverRecord(value)) {
    // Wrap every record so a user's JSON object cannot impersonate one of the scalar tags.
    return {
      tag: "record",
      entries: Object.entries(value).map(([key, entry]) => [key, cacheValue(entry)])
    }
  }

  return value
}
