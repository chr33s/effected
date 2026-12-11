import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as sleep } from "node:timers/promises"
import type { SQLInputValue } from "node:sqlite"
import { describe, it } from "node:test"
import { NodeServices } from "@effect/platform-node"
import { Effect, Fiber, FileSystem, Layer, PlatformError, Predicate, Result, Schema } from "effect"
import { TestClock } from "effect/testing"
import type { CloudflareApi } from "../src/client.ts"
import { Cloudflare as Cf } from "../src/cloudflare.ts"
import { ApiError, Io, QueryFailed, StateError } from "../src/errors.ts"
import { runStack, writeConfig } from "../src/stack.ts"
import { Stage } from "../src/stage.ts"
import { FileStateStore } from "../src/index.ts"
import { StateStore, forceUnlock, importState } from "../src/state.ts"
import type { StageKey, StateStoreApi } from "../src/state.ts"
import { account, d1Layer, d1Store, fakeApi, fileStore, files, httpError } from "./fake-api.ts"

const unavailable = (message: string) =>
  new StateError({ reason: new ApiError({ status: 502, codes: [], cause: new Error(message) }) })

const key = { app: "shop", stage: "staging" }
const stage = Stage.layer({ app: "shop", name: "staging" })

const tempDir = () => mkdtemp(path.join(tmpdir(), "effected-cf-state-"))

/** Polls in real time. Test time moves only with `TestClock`. */
const waitFor = (condition: () => boolean) =>
  TestClock.withLive(
    Effect.sleep("5 millis").pipe(Effect.repeat({ until: condition }), Effect.timeout("10 seconds"))
  )

const advanceUntil = (condition: () => boolean) =>
  TestClock.adjust("200 millis").pipe(
    Effect.andThen(TestClock.withLive(Effect.sleep("20 millis"))),
    Effect.repeat({ until: condition }),
    Effect.timeout("10 seconds")
  )

const latch = () => {
  const handle = { open: () => {} }
  const opened = new Promise<void>((resolve) => {
    handle.open = resolve
  })
  return { opened, open: () => handle.open() }
}

const slowCreate = (api: ReturnType<typeof fakeApi>) => {
  const released = latch()
  const gate = {
    started: false,
    release: released.open,
    client: {
      ...api.client,
      r2: {
        buckets: {
          ...api.client.r2.buckets,
          create: async (params: Parameters<CloudflareApi["r2"]["buckets"]["create"]>[0]) => {
            gate.started = true
            await released.opened
            return api.client.r2.buckets.create(params)
          }
        }
      }
    } satisfies CloudflareApi
  }
  return gate
}

const renewalLayer = (client: CloudflareApi, store: StateStoreApi) =>
  Layer.mergeAll(
    account(client),
    Layer.succeed(StateStore, store),
    NodeServices.layer,
    TestClock.layer(),
    stage
  )

/** Counts renewals by the first owner to lock. */
const watchLocks = (base: StateStoreApi) => {
  let owner: string | undefined
  const watched = {
    renewals: 0,
    store: {
      ...base,
      lock: (lockKey: StageKey, lockOwner: string, ttl: number) =>
        base.lock(lockKey, lockOwner, ttl).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (owner === undefined) {
                owner = lockOwner
              } else if (lockOwner === owner) {
                watched.renewals += 1
              }
            })
          )
        )
    }
  }
  return watched
}

/** D1 stand-in on node:sqlite, so the SQL really runs. */
const fakeD1 = () => {
  const sqlite = new DatabaseSync(":memory:")
  const databases = new Map<string, string>()
  let queries = 0
  const client: CloudflareApi = {
    ...fakeApi().client,
    d1: {
      database: {
        create: async (params) => {
          const uuid = `db-${params.name}`
          databases.set(params.name, uuid)
          return { uuid }
        },
        async *list(params) {
          for (const [name, uuid] of databases) {
            if (params.name === undefined || name.includes(params.name)) {
              yield { uuid, name }
            }
          }
        },
        delete: async () => {},
        async *query(_id, params) {
          queries += 1
          if (params.params === undefined && params.sql.includes(";")) {
            sqlite.exec(params.sql)
            yield { results: [], success: true }
            return
          }
          const values: Array<SQLInputValue> = params.params ?? []
          yield { results: sqlite.prepare(params.sql).all(...values), success: true }
        }
      }
    }
  }
  return { client, databases, queryCount: () => queries }
}

const program = Effect.gen(function* () {
  const uploads = yield* Cf.R2.bucket("Uploads")
  const cache = yield* Cf.KV.namespace("Cache")
  yield* Cf.Worker.of("Api", {
    entrypoint: "./src/index.ts",
    bindings: { Uploads: uploads, Cache: cache }
  })
})

describe("state stores", () => {
  it("the file store rejects a stale version and a lock held by another owner", async () => {
    const cwd = await tempDir()
    const store = await fileStore(cwd)
    const first = await Effect.runPromise(store.write(key, [], undefined))
    const stale = await Effect.runPromise(store.write(key, [], undefined).pipe(Effect.flip))
    assert.equal(stale._tag, "@chr33s/effected-cf/StateConflict")
    await Effect.runPromise(store.write(key, [], first))

    await Effect.runPromise(store.lock(key, "a", 60_000))
    await Effect.runPromise(store.lock(key, "a", 60_000))
    const locked = await Effect.runPromise(store.lock(key, "b", 60_000).pipe(Effect.flip))
    assert.equal(locked._tag, "@chr33s/effected-cf/StateLocked")
    assert.match(locked.message, /locked by a until \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    const lockFile = JSON.parse(
      await readFile(path.join(cwd, ".effected-cf", "shop", "staging.lock"), "utf8")
    )
    assert.deepEqual(Object.keys(lockFile), ["owner", "expiresAt"])
    const badKey = await Effect.runPromise(
      store.unlock({ app: "Shop", stage: "staging" }, "a").pipe(Effect.flip)
    )
    assert.equal(badKey._tag, "@chr33s/effected-cf/InvalidInput")
    await Effect.runPromise(store.unlock(key, "b"))
    const stillLocked = await Effect.runPromise(store.lock(key, "b", 60_000).pipe(Effect.flip))
    assert.equal(stillLocked._tag, "@chr33s/effected-cf/StateLocked")
    await Effect.runPromise(forceUnlock(key).pipe(Effect.provide(files(cwd))))
    await Effect.runPromise(store.lock(key, "b", -1))
    await Effect.runPromise(store.lock(key, "c", 60_000))
  })

  it("apply fails without calling the API while another apply holds the lock", async () => {
    const cwd = await tempDir()
    const api = fakeApi()
    await Effect.runPromise((await fileStore(cwd)).lock(key, "other", 60_000))
    const error = await Effect.runPromise(
      runStack(program, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), Layer.mergeAll(account(api.client), stage))),
        Effect.flip
      )
    )
    assert.equal(error._tag, "@chr33s/effected-cf/StateLocked")
    assert.equal(api.buckets.size, 0)
  })

  it("renews the lock while apply runs, so no one else can take it", async () => {
    const cwd = await tempDir()
    const api = fakeApi()
    const base = await fileStore(cwd)
    const watched = watchLocks(base)
    const gate = slowCreate(api)
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const apply = yield* Effect.forkChild(
          runStack(Cf.R2.bucket("Uploads"), { mode: "apply", cwd, lockTtl: "1 second" })
        )
        yield* waitFor(() => gate.started)
        yield* advanceUntil(() => watched.renewals >= 1)
        yield* advanceUntil(() => watched.renewals >= 2)
        const contended = yield* Effect.flip(base.lock(key, "other", 60_000))
        gate.release()
        const { report } = yield* Fiber.join(apply)
        yield* base.lock(key, "other", 60_000)
        return { report, contended: contended._tag }
      }).pipe(Effect.provide(renewalLayer(gate.client, watched.store)))
    )
    assert.deepEqual(outcome.report, {
      created: 1,
      updated: 0,
      deleted: 0,
      drifted: [],
      deployed: 0
    })
    assert.equal(outcome.contended, "@chr33s/effected-cf/StateLocked")
  })

  it("lets a renewal in flight finish before releasing the lock", async () => {
    const cwd = await tempDir()
    const api = fakeApi()
    const base = await fileStore(cwd)
    const gate = slowCreate(api)
    let owner: string | undefined
    let renewalStarted = false
    const renewalGate = latch()
    const store: StateStoreApi = {
      ...base,
      lock: (lockKey, lockOwner, ttl) =>
        Effect.suspend(() => {
          if (owner === undefined) {
            owner = lockOwner
            return base.lock(lockKey, lockOwner, ttl)
          }
          renewalStarted = true
          // Outlives interruption, like a sent HTTP request.
          return Effect.tryPromise({
            try: async () => {
              await renewalGate.opened
              await Effect.runPromise(base.lock(lockKey, lockOwner, ttl))
            },
            catch: () => unavailable("renewal failed")
          })
        })
    }
    await Effect.runPromise(
      Effect.gen(function* () {
        const apply = yield* Effect.forkChild(
          runStack(Cf.R2.bucket("Uploads"), { mode: "apply", cwd, lockTtl: "1 second" })
        )
        yield* waitFor(() => gate.started)
        yield* advanceUntil(() => renewalStarted)
        gate.release()
        yield* TestClock.withLive(Effect.sleep("50 millis"))
        renewalGate.open()
        yield* Fiber.join(apply)
      }).pipe(Effect.provide(renewalLayer(gate.client, store)))
    )
    await sleep(50)
    await Effect.runPromise(base.lock(key, "other", 60_000))
  })

  it("retries a renewal that fails once instead of stopping apply", async () => {
    const cwd = await tempDir()
    const api = fakeApi()
    const base = await fileStore(cwd)
    const gate = slowCreate(api)
    let owner: string | undefined
    let failures = 0
    let renewals = 0
    const store: StateStoreApi = {
      ...base,
      lock: (lockKey, lockOwner, ttl) =>
        Effect.suspend(() => {
          if (owner === undefined) {
            owner = lockOwner
          } else if (failures === 0) {
            failures += 1
            return Effect.fail(unavailable("502 from D1"))
          } else {
            renewals += 1
          }
          return base.lock(lockKey, lockOwner, ttl)
        })
    }
    const { report } = await Effect.runPromise(
      Effect.gen(function* () {
        const apply = yield* Effect.forkChild(
          runStack(Cf.R2.bucket("Uploads"), { mode: "apply", cwd, lockTtl: "1 second" })
        )
        yield* waitFor(() => gate.started)
        yield* advanceUntil(() => failures === 1)
        yield* advanceUntil(() => renewals === 1)
        gate.release()
        return yield* Fiber.join(apply)
      }).pipe(Effect.provide(renewalLayer(gate.client, store)))
    )
    assert.deepEqual(report, { created: 1, updated: 0, deleted: 0, drifted: [], deployed: 0 })
    assert.equal(failures, 1)
  })

  it("rejects a lock ttl that is not a whole number of seconds or more", async () => {
    const cwd = await tempDir()
    for (const lockTtl of [
      0,
      -1,
      999,
      1500.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "2 days" as const
    ]) {
      const error = await Effect.runPromise(
        runStack(Cf.R2.bucket("Uploads"), { cwd, mode: "plan", lockTtl }).pipe(
          Effect.provide(Layer.mergeAll(files(cwd), stage)),
          Effect.flip
        )
      )
      assert.equal(error._tag, "@chr33s/effected-cf/InvalidInput", String(lockTtl))
    }
  })

  it("lets only one of two callers take an expired file lock", async () => {
    const cwd = await tempDir()
    const store = await fileStore(cwd)
    for (let round = 0; round < 20; round += 1) {
      await Effect.runPromise(store.forceUnlock(key))
      await Effect.runPromise(store.lock(key, "stale", -1))
      const results = await Promise.all(
        ["a", "b"].map((owner) =>
          Effect.runPromise(Effect.result(store.lock(key, `${owner}${round}`, 60_000)))
        )
      )
      assert.equal(results.filter(Result.isSuccess).length, 1)
    }
  })

  it("refuses to adopt a resource it did not create unless the declaration allows it", async () => {
    const cwd = await tempDir()
    const api = fakeApi()
    await api.client.r2.buckets.create({ account_id: "account", name: "shop-uploads-staging" })
    const layer = Layer.mergeAll(account(api.client), stage)
    const error = await Effect.runPromise(
      runStack(Cf.R2.bucket("Uploads"), { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer)),
        Effect.flip
      )
    )
    assert.equal(error._tag, "@chr33s/effected-cf/ResourceRejected")
    const state = await Effect.runPromise((await fileStore(cwd)).read(key))
    assert.deepEqual(state.resources, [])
  })

  it("adopts a resource whose create was interrupted by an earlier apply", async () => {
    const cwd = await tempDir()
    const api = fakeApi()
    const lostResponse: CloudflareApi = {
      ...api.client,
      r2: {
        buckets: {
          ...api.client.r2.buckets,
          create: async (params) => {
            await api.client.r2.buckets.create(params)
            throw httpError(500)
          }
        }
      }
    }
    const failed = await Effect.runPromise(
      runStack(Cf.R2.bucket("Uploads"), { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), Layer.mergeAll(account(lostResponse), stage))),
        Effect.flip
      )
    )
    assert.equal(failed._tag, "@chr33s/effected-cf/AccountOperationFailed")
    const pending = await Effect.runPromise((await fileStore(cwd)).read(key))
    assert.equal(pending.resources[0]?.pending, true)

    const { report } = await Effect.runPromise(
      runStack(Cf.R2.bucket("Uploads"), { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), Layer.mergeAll(account(api.client), stage)))
      )
    )
    assert.deepEqual(report, { created: 0, updated: 0, deleted: 0, drifted: [], deployed: 0 })
    const recovered = await Effect.runPromise((await fileStore(cwd)).read(key))
    assert.equal(recovered.resources[0]?.pending, undefined)
    assert.equal(recovered.resources[0]?.cloudflareId, "shop-uploads-staging")
  })

  it("rejects a physical name another app in the same store already manages", async () => {
    const cwd = await tempDir()
    const api = fakeApi()
    const owner = Layer.mergeAll(account(api.client), Stage.layer({ app: "a-b", name: "s" }))
    await Effect.runPromise(
      runStack(Cf.R2.bucket("Cc"), { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), owner))
      )
    )
    const intruder = Layer.mergeAll(account(api.client), Stage.layer({ app: "a", name: "s" }))
    const error = await Effect.runPromise(
      runStack(Cf.R2.bucket("B-Cc"), { cwd, mode: "plan" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), intruder)),
        Effect.flip
      )
    )
    assert.equal(Predicate.isTagged(error, "@chr33s/effected-cf/ResourceRejected"), true)
    if (Predicate.isTagged(error, "@chr33s/effected-cf/ResourceRejected")) {
      assert.match(error.message, /managed by app a-b, stage s/)
    }
  })

  it("leaves an existing Hyperdrive config and queue untouched without adopt", async () => {
    const cwd = await tempDir()
    const api = fakeApi()
    const theirs = {
      database: "theirs",
      host: "theirs.internal",
      password: "theirs",
      port: 5432,
      scheme: "postgres" as const,
      user: "theirs"
    }
    await api.client.hyperdrive.configs.create({
      account_id: "account",
      name: "shop-pg-staging",
      origin: theirs
    })
    await api.client.queues.create({
      account_id: "account",
      queue_name: "shop-jobs-staging",
      settings: { message_retention_period: 600 }
    })
    const layer = Layer.mergeAll(account(api.client), stage)
    const pg = await Effect.runPromise(
      runStack(Cf.Hyperdrive.of("Pg", { origin: "postgres://me:mine@mine.internal:5432/app" }), {
        cwd,
        mode: "apply"
      }).pipe(Effect.provide(Layer.mergeAll(files(cwd), layer)), Effect.flip)
    )
    assert.equal(pg._tag, "@chr33s/effected-cf/ResourceRejected")
    assert.deepEqual(api.configs.get("hyperdrive-shop-pg-staging")?.origin, theirs)
    const jobs = await Effect.runPromise(
      runStack(Cf.Queues.queue("Jobs", { messageRetentionSeconds: 7200 }), {
        cwd,
        mode: "apply"
      }).pipe(Effect.provide(Layer.mergeAll(files(cwd), layer)), Effect.flip)
    )
    assert.equal(jobs._tag, "@chr33s/effected-cf/ResourceRejected")
    assert.equal(api.queues.get("queue-1")?.retention, 600)
  })

  it("does not keep an adoption grant after a create found someone else's resource", async () => {
    const cwd = await tempDir()
    const api = fakeApi()
    await api.client.r2.buckets.create({ account_id: "account", name: "shop-uploads-staging" })
    const listFails: CloudflareApi = {
      ...api.client,
      r2: {
        buckets: {
          ...api.client.r2.buckets,
          list: async () => {
            throw httpError(503)
          }
        }
      }
    }
    const adopting = await Effect.runPromise(
      runStack(Cf.R2.bucket("Uploads", { adopt: true }), { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), Layer.mergeAll(account(listFails), stage))),
        Effect.flip
      )
    )
    assert.equal(adopting._tag, "@chr33s/effected-cf/AccountOperationFailed")
    assert.deepEqual((await Effect.runPromise((await fileStore(cwd)).read(key))).resources, [])

    const layer = Layer.mergeAll(account(api.client), stage)
    const refused = await Effect.runPromise(
      runStack(Cf.R2.bucket("Uploads"), { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer)),
        Effect.flip
      )
    )
    assert.equal(refused._tag, "@chr33s/effected-cf/ResourceRejected")
    await Effect.runPromise(
      runStack(Effect.void, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer))
      )
    )
    assert.deepEqual(api.deleted, [])
  })

  it("marks every create pending at once and drops the markers it never tried", async () => {
    const cwd = await tempDir()
    const api = fakeApi()
    const kvFails: CloudflareApi = {
      ...api.client,
      kv: {
        namespaces: {
          ...api.client.kv.namespaces,
          create: async () => {
            throw httpError(500)
          }
        }
      }
    }
    const stack = Effect.gen(function* () {
      yield* Cf.R2.bucket("Uploads")
      yield* Cf.KV.namespace("Cache")
      yield* Cf.Queues.queue("Jobs")
    })
    const error = await Effect.runPromise(
      runStack(stack, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), Layer.mergeAll(account(kvFails), stage))),
        Effect.flip
      )
    )
    assert.equal(error._tag, "@chr33s/effected-cf/AccountOperationFailed")
    const state = await Effect.runPromise((await fileStore(cwd)).read(key))
    assert.deepEqual(
      state.resources.map((entry) => [entry.physicalName, entry.pending === true]),
      [
        ["shop-cache-staging", true],
        ["shop-uploads-staging", false]
      ]
    )
  })

  it("drops the state store's own resource from state without deleting it", async () => {
    const cwd = await tempDir()
    const api = fakeApi()
    const layer = Layer.mergeAll(account(api.client), stage)
    await Effect.runPromise(
      runStack(Cf.D1.database("State"), { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer))
      )
    )
    const reserving: StateStoreApi = {
      ...(await fileStore(cwd)),
      reserved: [{ kind: "d1", physicalName: "shop-state-staging" }]
    }
    const { report } = await Effect.runPromise(
      runStack(Effect.void, { cwd, mode: "apply" }).pipe(
        Effect.provide(
          Layer.mergeAll(layer, Layer.succeed(StateStore, reserving), NodeServices.layer)
        )
      )
    )
    assert.deepEqual(report, { created: 0, updated: 0, deleted: 0, drifted: [], deployed: 0 })
    assert.equal(api.databases.has("d1-shop-state-staging"), true)
    assert.deepEqual((await Effect.runPromise((await fileStore(cwd)).read(key))).resources, [])
  })

  it("writeConfig rejects a stack apply would reject", async () => {
    const cwd = await tempDir()
    const stack = Effect.gen(function* () {
      const limiter = yield* Cf.RateLimit.of("Limiter", { namespaceId: "1", limit: 0, period: 60 })
      yield* Cf.Worker.of("Api", { entrypoint: "./src/index.ts", bindings: { Limiter: limiter } })
    })
    const error = await Effect.runPromise(
      writeConfig(stack, { cwd }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), stage)),
        Effect.flip
      )
    )
    assert.equal(error._tag, "@chr33s/effected-cf/ResourceRejected")
  })

  it("fails the cross-stage check when another app's state cannot be listed", async () => {
    const cwd = await tempDir()
    const api = fakeApi()
    await Effect.runPromise(
      runStack(Cf.R2.bucket("Cc"), { cwd, mode: "apply" }).pipe(
        Effect.provide(
          Layer.mergeAll(files(cwd), account(api.client), Stage.layer({ app: "a-b", name: "s" }))
        )
      )
    )
    const denied = path.join(cwd, ".effected-cf", "a-b")
    const denying = Layer.effect(
      FileSystem.FileSystem,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        return FileSystem.FileSystem.of({
          ...fs,
          readDirectory: (directory, options) =>
            directory === denied
              ? Effect.fail(
                  PlatformError.systemError({
                    // oxlint-disable-next-line anti-slop-effect/no-manual-tagged-construction -- systemError is the constructor; it takes the reason tag as an option
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "readDirectory",
                    pathOrDescriptor: directory
                  })
                )
              : fs.readDirectory(directory, options)
        })
      })
    )
    const layer = FileStateStore.layer(cwd).pipe(
      Layer.provide(denying),
      Layer.provideMerge(NodeServices.layer)
    )
    const store = await Effect.runPromise(Effect.service(StateStore).pipe(Effect.provide(layer)))
    const error = await Effect.runPromise(store.claimed({ app: "a", stage: "s" }).pipe(Effect.flip))
    assert.equal(Schema.is(Io)(error.reason), true)

    const plan = await Effect.runPromise(
      runStack(Cf.R2.bucket("B-Cc"), { cwd, mode: "plan" }).pipe(
        Effect.provide(Layer.mergeAll(layer, Stage.layer({ app: "a", name: "s" }))),
        Effect.flip
      )
    )
    assert.equal(plan._tag, "@chr33s/effected-cf/StateError")
  })

  it("skips stray files beside app directories in the state directory", async () => {
    const cwd = await tempDir()
    const api = fakeApi()
    await Effect.runPromise(
      runStack(Cf.R2.bucket("Cc"), { cwd, mode: "apply" }).pipe(
        Effect.provide(
          Layer.mergeAll(files(cwd), account(api.client), Stage.layer({ app: "a-b", name: "s" }))
        )
      )
    )
    await writeFile(path.join(cwd, ".effected-cf", ".DS_Store"), "")
    const store = await fileStore(cwd)
    assert.deepEqual(await Effect.runPromise(store.claimed({ app: "a", stage: "s" })), [
      { app: "a-b", stage: "s", kind: "r2", physicalName: "a-b-cc-s" }
    ])
  })

  it("skips another stage's malformed state file in the cross-stage check", async () => {
    const cwd = await tempDir()
    const api = fakeApi()
    await Effect.runPromise(
      runStack(Cf.R2.bucket("Cc"), { cwd, mode: "apply" }).pipe(
        Effect.provide(
          Layer.mergeAll(files(cwd), account(api.client), Stage.layer({ app: "a-b", name: "s" }))
        )
      )
    )
    await mkdir(path.join(cwd, ".effected-cf", "other"))
    await writeFile(path.join(cwd, ".effected-cf", "other", "s.json"), "{ not json")
    await writeFile(path.join(cwd, ".effected-cf", "a-b", "t.json"), '{"app":"a-b"}')
    const store = await fileStore(cwd)
    assert.deepEqual(await Effect.runPromise(store.claimed({ app: "a", stage: "s" })), [
      { app: "a-b", stage: "s", kind: "r2", physicalName: "a-b-cc-s" }
    ])
    const report = await Effect.runPromise(
      runStack(Cf.R2.bucket("Uploads"), { cwd, mode: "plan" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), Stage.layer({ app: "a", name: "s" }))),
        Effect.map((result) => result.report)
      )
    )
    assert.equal(report.created, 1)
  })

  it("rejects an invalid app name", async () => {
    const cwd = await tempDir()
    const error = await Effect.runPromise(
      runStack(Cf.R2.bucket("Uploads"), { cwd }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), Stage.layer({ app: "Shop", name: "staging" }))),
        Effect.flip
      )
    )
    assert.equal(error._tag, "@chr33s/effected-cf/InvalidInput")
  })
})

describe("D1 state store", () => {
  it("uses the state database another first apply created at the same time", async () => {
    const d1 = fakeD1()
    const racing: CloudflareApi = {
      ...d1.client,
      d1: {
        database: {
          ...d1.client.d1.database,
          create: async (params) => {
            await d1.client.d1.database.create(params)
            throw httpError(409)
          }
        }
      }
    }
    const store = await d1Store(racing)
    await Effect.runPromise(store.write(key, [], undefined))
    assert.deepEqual([...d1.databases.keys()], ["effected-cf-state"])
  })

  it("plans without creating the database, then applies and keeps state in D1", async () => {
    const cwd = await tempDir()
    const api = fakeApi()
    const d1 = fakeD1()
    const layer = Layer.mergeAll(account(api.client), d1Layer(d1.client), NodeServices.layer, stage)
    const plan = await Effect.runPromise(
      runStack(program, { cwd, mode: "plan" }).pipe(Effect.provide(layer))
    )
    assert.deepEqual(plan.report, { created: 2, updated: 0, deleted: 0, drifted: [], deployed: 0 })
    assert.equal(d1.databases.size, 0)

    const applied = await Effect.runPromise(
      runStack(program, { cwd, mode: "apply" }).pipe(Effect.provide(layer))
    )
    assert.deepEqual(applied.report, {
      created: 2,
      updated: 0,
      deleted: 0,
      drifted: [],
      deployed: 0
    })
    assert.deepEqual([...d1.databases.keys()], ["effected-cf-state"])
    await assert.rejects(() => readFile(path.join(cwd, ".effected-cf", "shop", "staging.json")))

    const again = await Effect.runPromise(
      runStack(program, { cwd, mode: "apply" }).pipe(Effect.provide(layer))
    )
    assert.deepEqual(again.report, { created: 0, updated: 0, deleted: 0, drifted: [], deployed: 0 })

    const config = await readFile(path.join(cwd, "cloudflare.config.ts"), "utf8")
    const otherCwd = await tempDir()
    const written = await Effect.runPromise(
      writeConfig(program, { cwd: otherCwd }).pipe(
        Effect.provide(Layer.mergeAll(d1Layer(d1.client), NodeServices.layer, stage))
      )
    )
    assert.deepEqual(written, ["cloudflare.config.ts"])
    assert.equal(await readFile(path.join(otherCwd, "cloudflare.config.ts"), "utf8"), config)
  })

  it("compares versions, locks per app and stage, and lists other apps' names", async () => {
    const d1 = fakeD1()
    const store = await d1Store(d1.client)
    const entry = {
      kind: "r2" as const,
      logicalName: "Uploads",
      physicalName: "shop-uploads-staging",
      cloudflareId: "shop-uploads-staging",
      propsHash: "{}"
    }
    const first = await Effect.runPromise(store.write(key, [entry], undefined))
    const conflict = await Effect.runPromise(store.write(key, [], undefined).pipe(Effect.flip))
    assert.equal(conflict._tag, "@chr33s/effected-cf/StateConflict")
    const stale = await Effect.runPromise(store.write(key, [], "not-the-version").pipe(Effect.flip))
    assert.equal(stale._tag, "@chr33s/effected-cf/StateConflict")
    assert.deepEqual(await Effect.runPromise(store.read(key)), {
      resources: [entry],
      version: first
    })

    await Effect.runPromise(store.lock(key, "a", 60_000))
    await Effect.runPromise(store.lock(key, "a", 60_000))
    const locked = await Effect.runPromise(store.lock(key, "b", 60_000).pipe(Effect.flip))
    assert.equal(Predicate.isTagged(locked, "@chr33s/effected-cf/StateLocked"), true)
    if (Predicate.isTagged(locked, "@chr33s/effected-cf/StateLocked")) {
      assert.equal(locked.owner, "a")
    }
    await Effect.runPromise(store.lock({ app: "shop", stage: "prod" }, "b", 60_000))
    await Effect.runPromise(store.unlock(key, "a"))
    await Effect.runPromise(store.lock(key, "b", -1))
    await Effect.runPromise(store.lock(key, "c", 60_000))
    await Effect.runPromise(store.forceUnlock(key))
    await Effect.runPromise(store.lock(key, "d", 60_000))

    assert.deepEqual(await Effect.runPromise(store.claimed(key)), [])
    assert.deepEqual(await Effect.runPromise(store.claimed({ app: "other", stage: "staging" })), [
      { app: "shop", stage: "staging", kind: "r2", physicalName: "shop-uploads-staging" }
    ])
  })

  it("fails with a typed reason when D1 reports an unsuccessful query", async () => {
    const d1 = fakeD1()
    const unsuccessful: CloudflareApi = {
      ...d1.client,
      d1: {
        database: {
          ...d1.client.d1.database,
          async *query() {
            yield { results: [], success: false }
          }
        }
      }
    }
    const store = await d1Store(unsuccessful)
    const error = await Effect.runPromise(store.write(key, [], undefined).pipe(Effect.flip))
    assert.equal(Predicate.isTagged(error, "@chr33s/effected-cf/StateError"), true)
    if (Predicate.isTagged(error, "@chr33s/effected-cf/StateError")) {
      assert.deepEqual(error.reason, new QueryFailed({ database: "effected-cf-state" }))
    }
  })

  it("rejects a declaration that uses the state database's own name", async () => {
    const cwd = await tempDir()
    const d1 = fakeD1()
    const error = await Effect.runPromise(
      runStack(Cf.D1.database("State"), { cwd, mode: "plan" }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            d1Layer(d1.client, { database: "shop-state-staging" }),
            stage
          )
        ),
        Effect.flip
      )
    )
    assert.equal(error._tag, "@chr33s/effected-cf/ResourceRejected")
  })

  it("imports file state once and refuses to overwrite existing D1 state", async () => {
    const cwd = await tempDir()
    const api = fakeApi()
    await Effect.runPromise(
      runStack(program, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(api.client), stage))
      )
    )
    const d1 = fakeD1()
    const target = d1Layer(d1.client)
    const copied = await Effect.runPromise(
      importState(FileStateStore.layer(cwd), key).pipe(
        Effect.provide(Layer.mergeAll(target, NodeServices.layer))
      )
    )
    // Two account resources and the Worker.
    assert.equal(copied, 3)
    const again = await Effect.runPromise(
      importState(FileStateStore.layer(cwd), key).pipe(
        Effect.provide(Layer.mergeAll(target, NodeServices.layer)),
        Effect.flip
      )
    )
    assert.equal(again._tag, "@chr33s/effected-cf/StateConflict")

    const plan = await Effect.runPromise(
      runStack(program, { cwd: await tempDir(), mode: "plan" }).pipe(
        Effect.provide(Layer.mergeAll(target, NodeServices.layer, stage))
      )
    )
    assert.deepEqual(plan.report, { created: 0, updated: 0, deleted: 0, drifted: [], deployed: 0 })
  })
})
