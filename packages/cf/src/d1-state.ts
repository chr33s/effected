import { Config, Effect, Layer, Option, Redacted, Ref, Schema } from "effect"
import { StateConflict, StateError } from "./errors.ts"
import {
  ClaimedName,
  StateStore,
  checkKey,
  checkTtl,
  decodeResourcesJson,
  failWith,
  lockedError,
  now,
  randomId,
  sortResources
} from "./state-model.ts"
import type { StateStoreApi } from "./state-model.ts"

interface RequestOptions {
  readonly signal?: AbortSignal
}

/** The subset of the `cloudflare` client the D1 store calls. */
export interface D1StateApi {
  readonly d1: {
    readonly database: {
      readonly create: (
        params: { readonly account_id: string; readonly name: string },
        options?: RequestOptions
      ) => Promise<{ readonly uuid?: string }>
      readonly list: (
        params: { readonly account_id: string; readonly name?: string },
        options?: RequestOptions
      ) => AsyncIterable<{ readonly uuid?: string; readonly name?: string }>
      readonly query: (
        databaseId: string,
        params: { readonly account_id: string; readonly sql: string; params?: Array<string> },
        options?: RequestOptions
      ) => AsyncIterable<{ readonly results?: Array<unknown>; readonly success?: boolean }>
    }
  }
}

export interface D1StateOptions {
  readonly client: D1StateApi
  readonly accountId: string
  /** Defaults to `effected-cf-state`. Created on first apply. */
  readonly database?: string
}

export interface D1StateConfigOptions {
  /** Defaults to `effected-cf-state`. */
  readonly database?: string
  /** Defaults to `CLOUDFLARE_API_TOKEN`. */
  readonly apiTokenKey?: string
  /** Defaults to `CLOUDFLARE_ACCOUNT_ID`. */
  readonly accountIdKey?: string
}

export const defaultStateDatabase = "effected-cf-state"

const schema = `CREATE TABLE IF NOT EXISTS effected_state (
  app TEXT NOT NULL,
  stage TEXT NOT NULL,
  version TEXT NOT NULL,
  resources TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (app, stage)
);
CREATE TABLE IF NOT EXISTS effected_lock (
  app TEXT NOT NULL,
  stage TEXT NOT NULL,
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (app, stage)
)`

/** Epoch milliseconds on D1's clock. */
const d1Now = "CAST(unixepoch('subsec') * 1000 AS INTEGER)"

const decodeRows = <A>(row: Schema.Codec<A, unknown>) => {
  const decode = Schema.decodeUnknownEffect(Schema.Array(row))
  return (rows: ReadonlyArray<unknown>) =>
    decode(rows).pipe(Effect.mapError(failWith("D1 returned rows in an unexpected shape")))
}

const decodeStateRows = decodeRows(
  Schema.Struct({ version: Schema.String, resources: Schema.String })
)
const decodeLockRows = decodeRows(
  Schema.Struct({ owner: Schema.String, expires_at: Schema.Finite })
)
const decodeVersionRows = decodeRows(Schema.Struct({ version: Schema.String }))
const decodeOwnerRows = decodeRows(Schema.Struct({ owner: Schema.String }))
const decodeTableRows = decodeRows(Schema.Struct({ name: Schema.String }))
const decodeClaimRows = decodeRows(ClaimedName)

/** One row per app and stage. Reads never create the database or tables. */
const makeD1StateStore = Effect.fn("effected-cf/makeD1StateStore")(function* (
  options: D1StateOptions
) {
  const { client, accountId } = options
  const name = options.database ?? defaultStateDatabase
  const databaseId = yield* Ref.make(Option.none<string>())
  const tablesReady = yield* Ref.make(false)

  const run = (id: string, sql: string, params?: Array<string>) =>
    Effect.tryPromise({
      try: async (signal) => {
        const rows: Array<unknown> = []
        const request =
          params === undefined
            ? { account_id: accountId, sql }
            : { account_id: accountId, sql, params }
        for await (const result of client.d1.database.query(id, request, { signal })) {
          if (result.success === false) {
            throw new Error(`D1 query failed on ${name}`)
          }
          rows.push(...(result.results ?? []))
        }
        return rows
      },
      catch: failWith(`could not query D1 database ${name}`)
    })

  const find = Effect.tryPromise({
    try: async (signal) => {
      for await (const listed of client.d1.database.list(
        { account_id: accountId, name },
        { signal }
      )) {
        if (listed.name === name && listed.uuid !== undefined) {
          return Option.some(listed.uuid)
        }
      }
      return Option.none<string>()
    },
    catch: failWith("could not list D1 databases")
  })

  const create = Effect.tryPromise({
    try: (signal) => client.d1.database.create({ account_id: accountId, name }, { signal }),
    catch: failWith(`could not create D1 database ${name}`)
  }).pipe(
    Effect.flatMap((created) =>
      created.uuid === undefined
        ? Effect.fail(new StateError({ message: `D1 create for ${name} did not return a uuid` }))
        : Effect.succeed(created.uuid)
    ),
    // A concurrent first apply may have created it.
    Effect.catch((error) =>
      find.pipe(
        Effect.flatMap(Option.match({ onNone: () => Effect.fail(error), onSome: Effect.succeed }))
      )
    )
  )

  const database = (allowCreate: boolean) =>
    Effect.gen(function* () {
      const cached = yield* Ref.get(databaseId)
      if (Option.isSome(cached)) {
        return cached
      }
      const found = yield* find
      const id = Option.isSome(found) || !allowCreate ? found : Option.some(yield* create)
      yield* Ref.set(databaseId, id)
      return id
    })

  /** For writes: creates the database and tables if missing. */
  const ready = Effect.gen(function* () {
    const id = yield* database(true).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(new StateError({ message: `D1 database ${name} could not be found` })),
          onSome: Effect.succeed
        })
      )
    )
    if (!(yield* Ref.get(tablesReady))) {
      yield* run(id, schema)
      yield* Ref.set(tablesReady, true)
    }
    return id
  })

  /** For reads: never creates anything. */
  const existing = Effect.gen(function* () {
    const found = yield* database(false)
    if (Option.isNone(found) || (yield* Ref.get(tablesReady))) {
      return found
    }
    const tables = yield* run(
      found.value,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effected_state'"
    ).pipe(Effect.flatMap(decodeTableRows))
    if (tables.length === 0) {
      return Option.none<string>()
    }
    yield* Ref.set(tablesReady, true)
    return found
  })

  const read: StateStoreApi["read"] = (key) =>
    Effect.gen(function* () {
      yield* checkKey(key)
      const id = yield* existing
      if (Option.isNone(id)) {
        return { resources: [], version: undefined }
      }
      const rows = yield* run(
        id.value,
        "SELECT version, resources FROM effected_state WHERE app = ? AND stage = ?",
        [key.app, key.stage]
      ).pipe(Effect.flatMap(decodeStateRows))
      const row = rows[0]
      if (row === undefined) {
        return { resources: [], version: undefined }
      }
      const resources = yield* decodeResourcesJson(row.resources).pipe(
        Effect.mapError(failWith(`state row for ${key.app}/${key.stage} is not valid`))
      )
      return { resources, version: row.version }
    })

  const write: StateStoreApi["write"] = (key, resources, expected) =>
    Effect.gen(function* () {
      yield* checkKey(key)
      const id = yield* ready
      const version = yield* randomId
      const body = JSON.stringify(sortResources(resources))
      const time = String(yield* now)
      const rows = yield* (
        expected === undefined
          ? run(
              id,
              "INSERT INTO effected_state (app, stage, version, resources, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (app, stage) DO NOTHING RETURNING version",
              [key.app, key.stage, version, body, time]
            )
          : run(
              id,
              "UPDATE effected_state SET version = ?, resources = ?, updated_at = ? WHERE app = ? AND stage = ? AND version = ? RETURNING version",
              [version, body, time, key.app, key.stage, expected]
            )
      ).pipe(Effect.flatMap(decodeVersionRows))
      if (rows.length === 0) {
        return yield* new StateConflict({
          message: `state for ${key.app}/${key.stage} changed since it was read`
        })
      }
      return version
    })

  /** Expiry uses D1's clock, so callers with skewed clocks agree on the holder. */
  const lock: StateStoreApi["lock"] = (key, owner, ttlMs) =>
    Effect.gen(function* () {
      yield* checkKey(key)
      yield* checkTtl(ttlMs)
      const id = yield* ready
      const taken = yield* run(
        id,
        `INSERT INTO effected_lock (app, stage, owner, expires_at) VALUES (?, ?, ?, ${d1Now} + CAST(? AS INTEGER)) ON CONFLICT (app, stage) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at WHERE effected_lock.expires_at < ${d1Now} OR effected_lock.owner = excluded.owner RETURNING owner`,
        [key.app, key.stage, owner, String(Math.trunc(ttlMs))]
      ).pipe(Effect.flatMap(decodeOwnerRows))
      if (taken.length > 0) {
        return
      }
      const held = yield* run(
        id,
        "SELECT owner, expires_at FROM effected_lock WHERE app = ? AND stage = ?",
        [key.app, key.stage]
      ).pipe(Effect.flatMap(decodeLockRows))
      const row = held[0]
      const fallback = (yield* now) + ttlMs
      return yield* lockedError(key, row?.owner ?? "another apply", row?.expires_at ?? fallback)
    })

  const unlock: StateStoreApi["unlock"] = (key, owner) =>
    Effect.gen(function* () {
      yield* checkKey(key)
      const id = yield* existing
      if (Option.isSome(id)) {
        yield* run(
          id.value,
          "DELETE FROM effected_lock WHERE app = ? AND stage = ? AND owner = ?",
          [key.app, key.stage, owner]
        )
      }
    })

  const forceUnlock: StateStoreApi["forceUnlock"] = (key) =>
    Effect.gen(function* () {
      yield* checkKey(key)
      const id = yield* existing
      if (Option.isSome(id)) {
        yield* run(id.value, "DELETE FROM effected_lock WHERE app = ? AND stage = ?", [
          key.app,
          key.stage
        ])
      }
    })

  const claimed: StateStoreApi["claimed"] = (key) =>
    Effect.gen(function* () {
      const id = yield* existing
      if (Option.isNone(id)) {
        return []
      }
      return yield* run(
        id.value,
        "SELECT s.app AS app, s.stage AS stage, json_extract(r.value, '$.kind') AS kind, json_extract(r.value, '$.physicalName') AS physicalName FROM effected_state AS s, json_each(s.resources) AS r WHERE NOT (s.app = ? AND s.stage = ?)",
        [key.app, key.stage]
      ).pipe(Effect.flatMap(decodeClaimRows))
    })

  const store: StateStoreApi = {
    read,
    write,
    lock,
    unlock,
    forceUnlock,
    claimed,
    reserved: [{ kind: "d1", physicalName: name }]
  }
  return store
})

const makeD1StateStoreFromConfig = Effect.fn("effected-cf/makeD1StateStoreFromConfig")(function* (
  makeClient: (apiToken: string) => D1StateApi,
  options?: D1StateConfigOptions
) {
  const apiToken = yield* Config.Redacted(options?.apiTokenKey ?? "CLOUDFLARE_API_TOKEN")
  const accountId = yield* Config.NonEmptyString(options?.accountIdKey ?? "CLOUDFLARE_ACCOUNT_ID")
  const client = makeClient(Redacted.value(apiToken))
  return yield* options?.database === undefined
    ? makeD1StateStore({ client, accountId })
    : makeD1StateStore({ client, accountId, database: options.database })
})

export const layer = (options: D1StateOptions) =>
  Layer.effect(StateStore, makeD1StateStore(options))

/** Reads `CLOUDFLARE_API_TOKEN` (redacted) and `CLOUDFLARE_ACCOUNT_ID` from config. */
export const layerConfig = (
  makeClient: (apiToken: string) => D1StateApi,
  options?: D1StateConfigOptions
) => Layer.effect(StateStore, makeD1StateStoreFromConfig(makeClient, options))
