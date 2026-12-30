import { Effect, Layer, Option, Ref, Schema } from "effect"
import { CloudflareClient } from "./client.ts"
import { MissingId, QueryFailed, StateConflict, StateError } from "./errors.ts"
import {
  ClaimedName,
  StateStore,
  apiCallError,
  checkKey,
  checkTtl,
  decodeResourcesJson,
  emptySnapshot,
  encodeResourcesJson,
  lockedError,
  malformed,
  now,
  randomId,
  sortResources
} from "./state-model.ts"
import type { StageKey, StateResource, StateStoreApi } from "./state-model.ts"

export interface D1StateOptions {
  /** Defaults to `effected-cf-state`. Created on first apply. */
  readonly database?: string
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
    decode(rows).pipe(Effect.mapError(malformed("rows returned by D1")))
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
const makeD1StateStore = Effect.fnUntraced(function* (name: string) {
  const { api, accountId } = yield* CloudflareClient
  const databaseId = yield* Ref.make(Option.none<string>())
  const tablesReady = yield* Ref.make(false)

  /** Collects every page first, so a failed page becomes a typed reason instead of a throw. */
  const query = Effect.fnUntraced(function* (id: string, sql: string, params?: Array<string>) {
    const request =
      params === undefined ? { account_id: accountId, sql } : { account_id: accountId, sql, params }
    const pages = yield* Effect.tryPromise({
      try: async (signal) => {
        const collected: Array<{ readonly results?: Array<unknown>; readonly success?: boolean }> =
          []
        for await (const page of api.d1.database.query(id, request, { signal })) {
          collected.push(page)
        }
        return collected
      },
      catch: apiCallError
    })
    if (pages.some((page) => page.success === false)) {
      return yield* new StateError({ reason: new QueryFailed({ database: name }) })
    }
    return pages.flatMap((page) => page.results ?? [])
  })

  const find = Effect.tryPromise({
    try: async (signal) => {
      for await (const listed of api.d1.database.list(
        { account_id: accountId, name },
        { signal }
      )) {
        if (listed.name === name && listed.uuid !== undefined) {
          return Option.some(listed.uuid)
        }
      }
      return Option.none<string>()
    },
    catch: apiCallError
  })

  const create = Effect.tryPromise({
    try: (signal) => api.d1.database.create({ account_id: accountId, name }, { signal }),
    catch: apiCallError
  }).pipe(
    Effect.flatMap((created) =>
      created.uuid === undefined || created.uuid === ""
        ? Effect.fail(new StateError({ reason: new MissingId({ field: "a uuid" }) }))
        : Effect.succeed(created.uuid)
    ),
    // A concurrent first apply may have created it.
    Effect.catch((error) =>
      find.pipe(
        Effect.flatMap(Option.match({ onNone: () => Effect.fail(error), onSome: Effect.succeed }))
      )
    )
  )

  /** Cached or listed id. Never creates. */
  const lookup = Effect.gen(function* () {
    const cached = yield* Ref.get(databaseId)
    if (Option.isSome(cached)) {
      return cached
    }
    const found = yield* find
    yield* Ref.set(databaseId, found)
    return found
  })

  /** For writes: creates the database and tables if missing. */
  const ready = Effect.gen(function* () {
    const found = yield* lookup
    const id = Option.isSome(found) ? found.value : yield* create
    yield* Ref.set(databaseId, Option.some(id))
    if (!(yield* Ref.get(tablesReady))) {
      yield* query(id, schema)
      yield* Ref.set(tablesReady, true)
    }
    return id
  })

  /** For reads: never creates the database or tables. */
  const existing = Effect.gen(function* () {
    const found = yield* lookup
    if (Option.isNone(found) || (yield* Ref.get(tablesReady))) {
      return found
    }
    const tables = yield* query(
      found.value,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('effected_state', 'effected_lock')"
    ).pipe(Effect.flatMap(decodeTableRows))
    const names = new Set(tables.map((row) => row.name))
    if (!names.has("effected_state")) {
      return Option.none<string>()
    }
    if (names.has("effected_lock")) {
      yield* Ref.set(tablesReady, true)
    }
    return found
  })

  const read = Effect.fn("D1StateStore.read")(function* (key: StageKey) {
    yield* checkKey(key)
    const id = yield* existing
    if (Option.isNone(id)) {
      return emptySnapshot
    }
    const rows = yield* query(
      id.value,
      "SELECT version, resources FROM effected_state WHERE app = ? AND stage = ?",
      [key.app, key.stage]
    ).pipe(Effect.flatMap(decodeStateRows))
    const row = rows[0]
    if (row === undefined) {
      return emptySnapshot
    }
    const resources = yield* decodeResourcesJson(row.resources).pipe(
      Effect.mapError(malformed(`state row for ${key.app}/${key.stage}`))
    )
    return { resources, version: row.version }
  })

  const write = Effect.fn("D1StateStore.write")(function* (
    key: StageKey,
    resources: ReadonlyArray<StateResource>,
    expected: string | undefined
  ) {
    yield* checkKey(key)
    const id = yield* ready
    const version = yield* randomId
    const body = yield* encodeResourcesJson(sortResources(resources)).pipe(
      Effect.mapError(malformed(`state for ${key.app}/${key.stage}`))
    )
    const time = String(yield* now)
    const rows = yield* (
      expected === undefined
        ? query(
            id,
            "INSERT INTO effected_state (app, stage, version, resources, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (app, stage) DO NOTHING RETURNING version",
            [key.app, key.stage, version, body, time]
          )
        : query(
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
  const lock = Effect.fn("D1StateStore.lock")(function* (
    key: StageKey,
    owner: string,
    ttlMs: number
  ) {
    yield* checkKey(key)
    yield* checkTtl(ttlMs)
    const id = yield* ready
    const taken = yield* query(
      id,
      `INSERT INTO effected_lock (app, stage, owner, expires_at) VALUES (?, ?, ?, ${d1Now} + CAST(? AS INTEGER)) ON CONFLICT (app, stage) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at WHERE effected_lock.expires_at < ${d1Now} OR effected_lock.owner = excluded.owner RETURNING owner`,
      [key.app, key.stage, owner, String(Math.trunc(ttlMs))]
    ).pipe(Effect.flatMap(decodeOwnerRows))
    if (taken.length > 0) {
      return
    }
    const held = yield* query(
      id,
      "SELECT owner, expires_at FROM effected_lock WHERE app = ? AND stage = ?",
      [key.app, key.stage]
    ).pipe(Effect.flatMap(decodeLockRows))
    const row = held[0]
    const fallback = (yield* now) + ttlMs
    return yield* lockedError(key, row?.owner ?? "another apply", row?.expires_at ?? fallback)
  })

  const unlock = Effect.fn("D1StateStore.unlock")(function* (key: StageKey, owner: string) {
    yield* checkKey(key)
    const id = yield* existing
    if (Option.isSome(id)) {
      yield* query(
        id.value,
        "DELETE FROM effected_lock WHERE app = ? AND stage = ? AND owner = ?",
        [key.app, key.stage, owner]
      )
    }
  })

  const forceUnlock = Effect.fn("D1StateStore.forceUnlock")(function* (key: StageKey) {
    yield* checkKey(key)
    const id = yield* existing
    if (Option.isSome(id)) {
      yield* query(id.value, "DELETE FROM effected_lock WHERE app = ? AND stage = ?", [
        key.app,
        key.stage
      ])
    }
  })

  const claimed = Effect.fn("D1StateStore.claimed")(function* (key: StageKey) {
    const id = yield* existing
    if (Option.isNone(id)) {
      return []
    }
    return yield* query(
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

/** State in a D1 database. Needs `CloudflareClient`. */
export const layer = (options?: D1StateOptions) =>
  Layer.effect(StateStore, makeD1StateStore(options?.database ?? defaultStateDatabase))
