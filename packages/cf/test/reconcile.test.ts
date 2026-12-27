import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { Effect, Layer, Predicate, Schema, Tracer } from "effect"
import { Account } from "../src/account.ts"
import type { CloudflareApi } from "../src/client.ts"
import { Cloudflare } from "../src/cloudflare.ts"
import { ApiError, ImmutableProp } from "../src/errors.ts"
import { reconcile } from "../src/reconcile.ts"
import { runStack } from "../src/stack.ts"
import { Stage } from "../src/stage.ts"
import { account, fakeApi, fileStore, files, httpError } from "./fake-api.ts"
import { StateResources } from "../src/state-model.ts"
import type { StateResource } from "../src/state-model.ts"

const origin = "postgres://user:secret@db.internal:5432/app"

const parseEntries = (text: string): ReadonlyArray<StateResource> => {
  const parsed: unknown = JSON.parse(text)
  if (typeof parsed !== "object" || parsed === null || !("resources" in parsed)) {
    return []
  }
  return Schema.decodeUnknownSync(StateResources)(parsed.resources)
}

const program = Effect.gen(function* () {
  const uploads = yield* Cloudflare.R2.bucket("Uploads")
  const cache = yield* Cloudflare.KV.namespace("Cache")
  const db = yield* Cloudflare.D1.database("AppDB", { migrations: "./migrations" })
  const jobs = yield* Cloudflare.Queues.queue("Jobs", { messageRetentionSeconds: 3600 })
  const pg = yield* Cloudflare.Hyperdrive.of("Pg", { origin })
  const token = yield* Cloudflare.Secret.of("ApiToken")
  const hourly = yield* Cloudflare.Cron.of("Hourly", { schedule: "0 * * * *" })
  const route = yield* Cloudflare.Route.of("ApiRoute", {
    pattern: "api.example.com/*",
    zone: "example.com"
  })
  const web = yield* Cloudflare.Assets.of("Web", { directory: "./dist" })
  const counter = yield* Cloudflare.DurableObject.of("Counter", {
    className: "Counter",
    sqlite: true
  })
  const ai = yield* Cloudflare.Ai.of("Ai")
  const browser = yield* Cloudflare.Browser.of("Browser")
  const images = yield* Cloudflare.Images.of("Images")
  const mail = yield* Cloudflare.Email.of("Mail", { destinationAddress: "ops@example.com" })
  const limiter = yield* Cloudflare.RateLimit.of("Limiter", {
    namespaceId: "1001",
    limit: 100,
    period: 60
  })
  const api = yield* Cloudflare.Worker.of("Api", {
    entrypoint: "./src/index.ts",
    bindings: {
      Uploads: uploads,
      Cache: cache,
      DB: db,
      Jobs: jobs,
      Pg: pg,
      Counter: counter,
      Ai: ai,
      Browser: browser,
      Images: images,
      Mail: mail,
      Limiter: limiter
    },
    assets: web,
    crons: [hourly],
    routes: [route],
    secrets: [token],
    consumes: [jobs]
  })
  return { uploads, cache, db, jobs, api }
})

const bucket = (physicalName: string) => ({
  kind: "r2" as const,
  logicalName: "Uploads",
  physicalName,
  props: {}
})

describe("reconcile", () => {
  it("plans without writing state or calling the api", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const api = fakeApi()
    const layer = Layer.mergeAll(account(api.client), Stage.layer({ app: "shop", name: "staging" }))
    const { report } = await Effect.runPromise(
      runStack(program, { cwd, mode: "plan" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer))
      )
    )
    assert.deepEqual(report, { created: 5, updated: 0, deleted: 0, drifted: [], deployed: 0 })
    assert.equal(api.buckets.size, 0)
    await assert.rejects(() => readFile(path.join(cwd, "cloudflare.config.ts"), "utf8"))
    await assert.rejects(() =>
      readFile(path.join(cwd, ".effected-cf", "shop", "staging.json"), "utf8")
    )
  })

  it("applies account resources, then updates and deletes from state", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const api = fakeApi()
    const layer = Layer.mergeAll(account(api.client), Stage.layer({ app: "shop", name: "staging" }))
    const first = await Effect.runPromise(
      runStack(program, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer))
      )
    )
    assert.deepEqual(first.report, { created: 5, updated: 0, deleted: 0, drifted: [], deployed: 0 })
    assert.equal(api.buckets.has("shop-uploads-staging"), true)
    assert.equal(api.queues.get("queue-1")?.retention, 3600)

    const state = await readFile(path.join(cwd, ".effected-cf", "shop", "staging.json"), "utf8")
    const config = await readFile(path.join(cwd, "cloudflare.config.ts"), "utf8")
    assert.equal(state.includes("postgres://"), false)
    assert.equal(state.includes("user:secret"), false)
    assert.equal(config.includes("postgres://"), false)
    assert.equal(config.includes("user:secret"), false)
    assert.match(config, /bindings\.r2\(\{ name: "shop-uploads-staging" \}\)/)
    assert.match(config, /bindings\.kv\(\{ id: "kv-shop-cache-staging" \}\)/)
    assert.match(
      config,
      /bindings\.d1\(\{ id: "d1-shop-appdb-staging", name: "shop-appdb-staging" \}\)/
    )
    assert.match(config, /bindings\.queue\(\{ name: "shop-jobs-staging" \}\)/)
    assert.match(config, /bindings\.hyperdrive\(\{ id: "hyperdrive-shop-pg-staging" \}\)/)
    assert.match(config, /Counter: exports\.durableObject\(\{ storage: "sqlite" \}\)/)
    assert.match(
      config,
      /bindings\.durableObject\(\{ worker: "shop-api-staging", exportName: "Counter" \}\)/
    )
    assert.match(config, /Ai: bindings\.ai\(\)/)
    assert.match(config, /Browser: bindings\.browser\(\)/)
    assert.match(config, /Images: bindings\.images\(\)/)
    assert.match(config, /bindings\.sendEmail\(\{ destinationAddress: "ops@example\.com" \}\)/)
    assert.match(
      config,
      /bindings\.rateLimit\(\{ namespace: "1001", simple: \{ limit: 100, period: 60 \} \}\)/
    )
    assert.match(config, /triggers\.queue\(\{ name: "shop-jobs-staging" \}\)/)
    assert.equal(config.includes("Not emitted"), false)
    assert.match(config, /ApiToken: bindings\.secret\(\)/)
    assert.match(config, /triggers\.scheduled\(\{ schedule: "0 \* \* \* \*" \}\)/)
    assert.match(
      config,
      /triggers\.fetch\(\{ pattern: "api\.example\.com\/\*", zone: "example\.com" \}\)/
    )
    assert.match(config, /directory: "\.\/dist"/)

    const second = await Effect.runPromise(
      runStack(program, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer))
      )
    )
    assert.deepEqual(second.report, {
      created: 0,
      updated: 0,
      deleted: 0,
      drifted: [],
      deployed: 0
    })

    const retained = Effect.gen(function* () {
      const uploads = yield* Cloudflare.R2.bucket("Uploads")
      const cache = yield* Cloudflare.KV.namespace("Cache")
      const db = yield* Cloudflare.D1.database("AppDB")
      const jobs = yield* Cloudflare.Queues.queue("Jobs", { messageRetentionSeconds: 7200 })
      yield* Cloudflare.Hyperdrive.of("Pg", { origin })
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        bindings: { Uploads: uploads, Cache: cache, DB: db, Jobs: jobs }
      })
    })
    // Api is not deployed by apply, so dropping Counter from its config only warns.
    const third = await Effect.runPromise(
      runStack(retained, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer))
      )
    )
    assert.deepEqual(third.report, { created: 0, updated: 1, deleted: 0, drifted: [], deployed: 0 })
    assert.equal(api.queues.get("queue-1")?.retention, 7200)

    const moved = Cloudflare.R2.bucket("Uploads", { locationHint: "enam" })
    const moveError = await Effect.runPromise(
      runStack(moved, { cwd, mode: "plan" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer)),
        Effect.flip
      )
    )
    assert.equal(Predicate.isTagged(moveError, "@chr33s/effected-cf/AccountOperationFailed"), true)
    if (Predicate.isTagged(moveError, "@chr33s/effected-cf/AccountOperationFailed")) {
      assert.equal(Schema.is(ImmutableProp)(moveError.reason), true)
      assert.equal(moveError.reason.message.includes("locationHint"), true)
    }
    assert.equal(api.buckets.has("shop-uploads-staging"), true)

    const withoutQueue = Effect.gen(function* () {
      yield* Cloudflare.R2.bucket("Uploads")
      yield* Cloudflare.KV.namespace("Cache")
      yield* Cloudflare.D1.database("AppDB")
      yield* Cloudflare.Hyperdrive.of("Pg", { origin })
    })
    const fourth = await Effect.runPromise(
      runStack(withoutQueue, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer))
      )
    )
    // The queue. The Api Worker leaves state too, but was never deployed, so nothing is deleted.
    assert.deepEqual(fourth.report, {
      created: 0,
      updated: 0,
      deleted: 1,
      drifted: [],
      deployed: 0
    })
    assert.equal(api.queues.size, 0)
    const after = await readFile(path.join(cwd, ".effected-cf", "shop", "staging.json"), "utf8")
    assert.equal(after.includes("shop-jobs-staging"), false)
  })

  it("adopts an existing bucket instead of failing the create", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const api = fakeApi()
    await api.client.r2.buckets.create({ account_id: "account", name: "shop-uploads-staging" })
    const layer = Layer.mergeAll(account(api.client), Stage.layer({ app: "shop", name: "staging" }))
    const stack = Cloudflare.R2.bucket("Uploads", { adopt: true })
    const { report } = await Effect.runPromise(
      runStack(stack, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer))
      )
    )
    assert.deepEqual(report, { created: 0, updated: 0, deleted: 0, drifted: [], deployed: 0 })
    const state = await readFile(path.join(cwd, ".effected-cf", "shop", "staging.json"), "utf8")
    assert.match(state, /shop-uploads-staging/)
  })

  it("refuses a queue retention Cloudflare will not accept", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    for (const invalid of [1, Number.NaN, 120.5]) {
      const stack = Cloudflare.Queues.queue("Jobs", { messageRetentionSeconds: invalid })
      const error = await Effect.runPromise(
        runStack(stack, { cwd, mode: "plan" }).pipe(
          Effect.provide(Layer.mergeAll(files(cwd), Stage.layer({ app: "shop", name: "staging" }))),
          Effect.flip
        )
      )
      assert.equal(error._tag, "@chr33s/effected-cf/ResourceRejected")
    }
  })

  it("refuses to clear queue retention after it has been set", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const api = fakeApi()
    const layer = Layer.mergeAll(account(api.client), Stage.layer({ app: "shop", name: "staging" }))
    const created = Cloudflare.Queues.queue("Jobs", { messageRetentionSeconds: 3600 })
    await Effect.runPromise(
      runStack(created, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer))
      )
    )
    const cleared = Cloudflare.Queues.queue("Jobs")
    const error = await Effect.runPromise(
      runStack(cleared, { cwd, mode: "plan" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer)),
        Effect.flip
      )
    )
    assert.equal(Predicate.isTagged(error, "@chr33s/effected-cf/AccountOperationFailed"), true)
    if (Predicate.isTagged(error, "@chr33s/effected-cf/AccountOperationFailed")) {
      assert.deepEqual(error.reason, new ImmutableProp({ prop: "messageRetentionSeconds" }))
    }
    assert.equal(api.queues.get("queue-1")?.retention, 3600)
  })

  it("refuses to apply without an account client", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const stack = Cloudflare.R2.bucket("Uploads")
    const error = await Effect.runPromise(
      runStack(stack, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), Stage.layer({ app: "shop", name: "staging" }))),
        Effect.flip
      )
    )
    assert.equal(error._tag, "@chr33s/effected-cf/MissingAccount")
  })

  it("rejects an R2 name Cloudflare will not accept", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const stack = Cloudflare.R2.bucket("My_Bucket")
    const error = await Effect.runPromise(
      runStack(stack, { cwd, mode: "plan" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), Stage.layer({ app: "shop", name: "staging" }))),
        Effect.flip
      )
    )
    assert.equal(error._tag, "@chr33s/effected-cf/ResourceRejected")
  })

  it("rejects a hyperdrive origin that is not a database connection string", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    for (const badOrigin of [
      "postgres://db.internal/app",
      "postgres://user:secret@db.internal:0/app"
    ]) {
      const stack = Cloudflare.Hyperdrive.of("Pg", { origin: badOrigin })
      const error = await Effect.runPromise(
        runStack(stack, { cwd, mode: "plan" }).pipe(
          Effect.provide(Layer.mergeAll(files(cwd), Stage.layer({ app: "shop", name: "staging" }))),
          Effect.flip
        )
      )
      assert.equal(error._tag, "@chr33s/effected-cf/ResourceRejected")
      assert.equal(JSON.stringify(error).includes("db.internal"), false)
    }
  })

  it("decodes percent-encoded Hyperdrive credentials and supports updates", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const api = fakeApi()
    const layer = Layer.mergeAll(account(api.client), Stage.layer({ app: "shop", name: "staging" }))
    const encoded = "postgres://app%20user:p%40ss%23word@db.internal:5432/my%20db"
    const first = await Effect.runPromise(
      runStack(Cloudflare.Hyperdrive.of("Pg", { origin: encoded }), { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer))
      )
    )
    assert.deepEqual(first.report, { created: 1, updated: 0, deleted: 0, drifted: [], deployed: 0 })
    const stored = api.configs.get("hyperdrive-shop-pg-staging")
    assert.equal(stored?.origin.user, "app user")
    assert.equal(stored?.origin.password, "p@ss#word")
    assert.equal(stored?.origin.database, "my db")

    const rotated = "postgres://app%20user:new%2Fpass@db.internal:5432/my%20db"
    const second = await Effect.runPromise(
      runStack(Cloudflare.Hyperdrive.of("Pg", { origin: rotated }), { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer))
      )
    )
    assert.deepEqual(second.report, {
      created: 0,
      updated: 1,
      deleted: 0,
      drifted: [],
      deployed: 0
    })
    assert.equal(api.configs.get("hyperdrive-shop-pg-staging")?.origin.password, "new/pass")
  })

  it("persists partial state when apply fails partway through", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const api = fakeApi()
    const failingClient: CloudflareApi = {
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
      yield* Cloudflare.R2.bucket("Uploads")
      yield* Cloudflare.KV.namespace("Cache")
    })
    const layer = Layer.mergeAll(
      account(failingClient),
      Stage.layer({ app: "shop", name: "staging" })
    )
    const error = await Effect.runPromise(
      runStack(stack, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer)),
        Effect.flip
      )
    )
    assert.equal(Predicate.isTagged(error, "@chr33s/effected-cf/AccountOperationFailed"), true)
    if (Predicate.isTagged(error, "@chr33s/effected-cf/AccountOperationFailed")) {
      assert.equal(error.operation, "create")
      assert.equal(Schema.is(ApiError)(error.reason), true)
      if (Schema.is(ApiError)(error.reason)) {
        assert.equal(error.reason.status, 500)
      }
    }
    const state = await readFile(path.join(cwd, ".effected-cf", "shop", "staging.json"), "utf8")
    const entries = parseEntries(state)
    assert.deepEqual(
      entries.map((entry) => [entry.physicalName, entry.pending === true]),
      [
        ["shop-cache-staging", true],
        ["shop-uploads-staging", false]
      ]
    )
  })

  it("reports logicalName on delete failure and ignores 404 deletes", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const api = fakeApi()
    const layer = Layer.mergeAll(account(api.client), Stage.layer({ app: "shop", name: "staging" }))
    const initial = Effect.gen(function* () {
      yield* Cloudflare.D1.database("AppDB")
      yield* Cloudflare.R2.bucket("Uploads")
    })
    await Effect.runPromise(
      runStack(initial, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer))
      )
    )
    api.databases.delete("d1-shop-appdb-staging")
    const failingDeleteClient: CloudflareApi = {
      ...api.client,
      r2: {
        buckets: {
          ...api.client.r2.buckets,
          delete: async () => {
            throw httpError(500)
          }
        }
      }
    }
    const failLayer = Layer.mergeAll(
      account(failingDeleteClient),
      Stage.layer({ app: "shop", name: "staging" })
    )
    const error = await Effect.runPromise(
      runStack(Effect.void, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), failLayer)),
        Effect.flip
      )
    )
    assert.equal(Predicate.isTagged(error, "@chr33s/effected-cf/AccountOperationFailed"), true)
    if (Predicate.isTagged(error, "@chr33s/effected-cf/AccountOperationFailed")) {
      assert.equal(error.logicalName, "Uploads")
      assert.equal(error.operation, "delete")
      assert.equal(Schema.is(ApiError)(error.reason) && error.reason.status, 500)
    }
    const state = await readFile(path.join(cwd, ".effected-cf", "shop", "staging.json"), "utf8")
    assert.equal(state.includes("shop-appdb-staging"), false)
    assert.match(state, /shop-uploads-staging/)
  })

  it("rejects invalid rate limit limits and duplicate worker env keys", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    for (const badLimit of [0, -5, Number.NaN, 1.5]) {
      const stack = Cloudflare.RateLimit.of("Limiter", {
        namespaceId: "1001",
        limit: badLimit,
        period: 60
      })
      const error = await Effect.runPromise(
        runStack(stack, { cwd, mode: "plan" }).pipe(
          Effect.provide(Layer.mergeAll(files(cwd), Stage.layer({ app: "shop", name: "staging" }))),
          Effect.flip
        )
      )
      assert.equal(error._tag, "@chr33s/effected-cf/ResourceRejected")
    }

    const api = fakeApi()
    const layer = Layer.mergeAll(account(api.client), Stage.layer({ app: "shop", name: "staging" }))
    const colliding = Effect.gen(function* () {
      const uploads = yield* Cloudflare.R2.bucket("Uploads")
      const secret = yield* Cloudflare.Secret.of("Uploads")
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        bindings: { Uploads: uploads },
        secrets: [secret]
      })
    })
    const collisionError = await Effect.runPromise(
      runStack(colliding, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer)),
        Effect.flip
      )
    )
    assert.equal(collisionError._tag, "@chr33s/effected-cf/InvalidInput")
  })

  it("keeps an account resource in state when its delete gets a 404 Cloudflare could not route", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const api = fakeApi()
    const layer = Layer.mergeAll(account(api.client), Stage.layer({ app: "shop", name: "staging" }))
    await Effect.runPromise(
      runStack(Cloudflare.KV.namespace("Cache"), { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer))
      )
    )
    const unroutable: CloudflareApi = {
      ...api.client,
      kv: {
        namespaces: {
          ...api.client.kv.namespaces,
          delete: async () => {
            throw httpError(404, [7003])
          }
        }
      }
    }
    const error = await Effect.runPromise(
      runStack(Effect.void, { cwd, mode: "apply" }).pipe(
        Effect.provide(
          Layer.mergeAll(
            files(cwd),
            account(unroutable),
            Stage.layer({ app: "shop", name: "staging" })
          )
        ),
        Effect.flip
      )
    )
    assert.equal(error._tag, "@chr33s/effected-cf/AccountOperationFailed")
    const state = await readFile(path.join(cwd, ".effected-cf", "shop", "staging.json"), "utf8")
    assert.match(state, /shop-cache-staging/)
  })

  it("rejects invalid stage names", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const error = await Effect.runPromise(
      runStack(Cloudflare.R2.bucket("Uploads"), { cwd, mode: "plan" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), Stage.layer({ app: "shop", name: "../escape" }))),
        Effect.flip
      )
    )
    assert.equal(error._tag, "@chr33s/effected-cf/InvalidInput")
  })

  it("refuses to apply more than one worker", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const api = fakeApi()
    const stack = Effect.gen(function* () {
      yield* Cloudflare.R2.bucket("Uploads")
      yield* Cloudflare.Worker.of("Api", { entrypoint: "./src/api.ts" })
      yield* Cloudflare.Worker.of("Tail", { entrypoint: "./src/tail.ts" })
    })
    const layer = Layer.mergeAll(account(api.client), Stage.layer({ app: "shop", name: "staging" }))
    const error = await Effect.runPromise(
      runStack(stack, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer)),
        Effect.flip
      )
    )
    assert.equal(error._tag, "@chr33s/effected-cf/MultipleWorkers")
    assert.equal(api.buckets.size, 0)
  })

  it("adopts existing KV, D1, Queue, and Hyperdrive resources", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const api = fakeApi()
    await api.client.kv.namespaces.create({ account_id: "account", title: "shop-cache-staging" })
    await api.client.d1.database.create({ account_id: "account", name: "shop-appdb-staging" })
    await api.client.queues.create({ account_id: "account", queue_name: "shop-jobs-staging" })
    await api.client.hyperdrive.configs.create({
      account_id: "account",
      name: "shop-pg-staging",
      origin: {
        database: "old",
        host: "old.internal",
        password: "old",
        port: 5432,
        scheme: "postgres",
        user: "old"
      }
    })
    const layer = Layer.mergeAll(account(api.client), Stage.layer({ app: "shop", name: "staging" }))
    const stack = Effect.gen(function* () {
      yield* Cloudflare.KV.namespace("Cache", { adopt: true })
      yield* Cloudflare.D1.database("AppDB", { adopt: true })
      yield* Cloudflare.Queues.queue("Jobs", { messageRetentionSeconds: 7200, adopt: true })
      yield* Cloudflare.Hyperdrive.of("Pg", { origin, adopt: true })
    })
    const { report } = await Effect.runPromise(
      runStack(stack, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer))
      )
    )
    assert.deepEqual(report, { created: 0, updated: 0, deleted: 0, drifted: [], deployed: 0 })
    assert.equal(api.queues.get("queue-1")?.retention, 7200)
    assert.equal(api.configs.get("hyperdrive-shop-pg-staging")?.origin.host, "db.internal")
  })

  it("does not mask non-conflict KV 400 errors as adoption failures", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const api = fakeApi()
    let listCalled = false
    const badRequestClient: CloudflareApi = {
      ...api.client,
      kv: {
        namespaces: {
          ...api.client.kv.namespaces,
          create: async () => {
            throw Object.assign(new Error("invalid account id"), {
              status: 400,
              errors: [{ code: 10_000, message: "invalid account id" }]
            })
          },
          async *list() {
            listCalled = true
            yield* api.namespaces.values()
          }
        }
      }
    }
    const layer = Layer.mergeAll(
      account(badRequestClient),
      Stage.layer({ app: "shop", name: "staging" })
    )
    const error = await Effect.runPromise(
      runStack(Cloudflare.KV.namespace("Cache"), { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer)),
        Effect.flip
      )
    )
    assert.equal(listCalled, false)
    assert.equal(Predicate.isTagged(error, "@chr33s/effected-cf/AccountOperationFailed"), true)
    if (Predicate.isTagged(error, "@chr33s/effected-cf/AccountOperationFailed")) {
      assert.equal(Schema.is(ApiError)(error.reason), true)
      if (Schema.is(ApiError)(error.reason)) {
        assert.equal(error.reason.status, 400)
        assert.deepEqual(error.reason.codes, [10_000])
      }
    }
  })

  it("treats a KV 400 as a conflict only when it carries code 10014", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const api = fakeApi()
    let listCalled = false
    const client: CloudflareApi = {
      ...api.client,
      kv: {
        namespaces: {
          ...api.client.kv.namespaces,
          create: async () => {
            throw Object.assign(new Error("bad request"), {
              status: 400,
              errors: [{ message: "no code" }, { code: 10_001, message: "bad title" }]
            })
          },
          async *list() {
            listCalled = true
            yield* api.namespaces.values()
          }
        }
      }
    }
    const error = await Effect.runPromise(
      runStack(Cloudflare.KV.namespace("Cache"), { cwd, mode: "apply" }).pipe(
        Effect.provide(
          Layer.mergeAll(files(cwd), account(client), Stage.layer({ app: "shop", name: "staging" }))
        ),
        Effect.flip
      )
    )
    assert.equal(listCalled, false)
    assert.equal(Predicate.isTagged(error, "@chr33s/effected-cf/AccountOperationFailed"), true)
    if (Predicate.isTagged(error, "@chr33s/effected-cf/AccountOperationFailed")) {
      assert.equal(Schema.is(ApiError)(error.reason), true)
      if (Schema.is(ApiError)(error.reason)) {
        assert.deepEqual(error.reason.codes, [10_001])
      }
    }
  })

  it("rejects an invalid R2 locationHint during plan", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const error = await Effect.runPromise(
      reconcile(
        [
          {
            kind: "r2",
            logicalName: "Uploads",
            physicalName: "shop-uploads-staging",
            props: { locationHint: "us-east-1" }
          }
        ],
        { app: "shop", stage: "staging" },
        { cwd, mode: "plan" }
      ).pipe(Effect.provide(files(cwd)), Effect.flip)
    )
    assert.equal(error._tag, "@chr33s/effected-cf/ResourceRejected")
  })

  it("sanitizes newlines in skipped binding comments and rejects conflicting DO storage", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const api = fakeApi()
    const layer = Layer.mergeAll(account(api.client), Stage.layer({ app: "shop", name: "staging" }))

    const skippedNewline = Effect.gen(function* () {
      const gw = yield* Cloudflare.Pipelines.pipeline("Gw")
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        bindings: { "Bad\nName": gw }
      })
    })
    await Effect.runPromise(
      runStack(skippedNewline, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer))
      )
    )
    const config = await readFile(path.join(cwd, "cloudflare.config.ts"), "utf8")
    assert.match(config, /\/\/ Not emitted: Bad Name \(pipeline\)\./)
    assert.equal(config.includes("\nName (pipeline)"), false)

    const conflictingDo = Effect.gen(function* () {
      const a = yield* Cloudflare.DurableObject.of("A", { className: "Counter", sqlite: true })
      const b = yield* Cloudflare.DurableObject.of("B", { className: "Counter", sqlite: false })
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        bindings: { A: a, B: b }
      })
    })
    const doError = await Effect.runPromise(
      runStack(conflictingDo, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer)),
        Effect.flip
      )
    )
    assert.equal(doError._tag, "@chr33s/effected-cf/InvalidInput")
  })

  it("rejects corrupted state files and leaves no temp files after atomic write", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const stateDir = path.join(cwd, ".effected-cf", "shop")
    await mkdir(stateDir, { recursive: true })

    await writeFile(path.join(stateDir, "staging.json"), "{not-json")
    const parseError = await Effect.runPromise(
      runStack(Cloudflare.R2.bucket("Uploads"), { cwd, mode: "plan" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), Stage.layer({ app: "shop", name: "staging" }))),
        Effect.flip
      )
    )
    assert.equal(parseError._tag, "@chr33s/effected-cf/StateError")

    await writeFile(
      path.join(stateDir, "staging.json"),
      JSON.stringify({ stage: "staging", resources: [{ kind: "invalid" }] })
    )
    const schemaError = await Effect.runPromise(
      runStack(Cloudflare.R2.bucket("Uploads"), { cwd, mode: "plan" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), Stage.layer({ app: "shop", name: "staging" }))),
        Effect.flip
      )
    )
    assert.equal(schemaError._tag, "@chr33s/effected-cf/StateError")

    await writeFile(
      path.join(stateDir, "staging.json"),
      JSON.stringify({ app: "shop", stage: "staging", version: "v1", resources: [] })
    )
    const api = fakeApi()
    const layer = Layer.mergeAll(account(api.client), Stage.layer({ app: "shop", name: "staging" }))
    await Effect.runPromise(
      runStack(Cloudflare.R2.bucket("Uploads"), { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), layer))
      )
    )
    const entries = await readdir(stateDir)
    assert.deepEqual(entries, ["staging.json"])
  })

  it("refuses to replace a resource whose physical name changed", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const api = fakeApi()
    const key = { app: "shop", stage: "staging" }
    await Effect.runPromise(
      reconcile([bucket("shop-uploads-staging")], key, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(api.client)))
      )
    )
    const error = await Effect.runPromise(
      reconcile([bucket("shop-renamed-staging")], key, { cwd, mode: "plan" }).pipe(
        Effect.provide(files(cwd)),
        Effect.flip
      )
    )
    assert.equal(Predicate.isTagged(error, "@chr33s/effected-cf/AccountOperationFailed"), true)
    if (Predicate.isTagged(error, "@chr33s/effected-cf/AccountOperationFailed")) {
      assert.deepEqual(error.reason, new ImmutableProp({ prop: "physicalName" }))
      assert.equal(error.operation, "update")
    }
  })

  it("checks props once, before plan reads state", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const key = { app: "shop", stage: "staging" }
    const rejected = [
      { kind: "queue" as const, props: { messageRetentionSeconds: "3600" } },
      { kind: "vectorize" as const, props: { dimensions: 768, metric: "manhattan" } },
      { kind: "durableObject" as const, props: { sqlite: true } },
      { kind: "rateLimit" as const, props: { namespaceId: "", limit: 10, period: 60 } }
    ]
    for (const { kind, props } of rejected) {
      const error = await Effect.runPromise(
        reconcile(
          [{ kind, logicalName: "Thing", physicalName: "shop-thing-staging", props }],
          key,
          {
            cwd,
            mode: "plan"
          }
        ).pipe(Effect.provide(files(cwd)), Effect.flip)
      )
      assert.equal(error._tag, "@chr33s/effected-cf/ResourceRejected", kind)
    }
  })

  it("traces each Cloudflare call and state operation", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const api = fakeApi()
    const spans: Array<string> = []
    const tracer = Tracer.make({
      span: (options) => {
        spans.push(options.name)
        return new Tracer.NativeSpan(options)
      }
    })
    await Effect.runPromise(
      runStack(Cloudflare.R2.bucket("Uploads"), { cwd, mode: "apply" }).pipe(
        Effect.provide(
          Layer.mergeAll(
            files(cwd),
            account(api.client),
            Stage.layer({ app: "shop", name: "staging" })
          )
        ),
        Effect.withTracer(tracer)
      )
    )
    for (const name of [
      "effected-cf/runStack",
      "effected-cf/reconcile",
      "Account.create",
      "FileStateStore.read",
      "FileStateStore.lock",
      "FileStateStore.write",
      "FileStateStore.claimed",
      "FileStateStore.unlock"
    ]) {
      assert.equal(spans.includes(name), true, name)
    }
  })
})

const kvEntry = (cloudflareId: string, logicalName: string): StateResource => ({
  kind: "kv",
  logicalName,
  physicalName: `shop-${logicalName}-staging`,
  cloudflareId,
  propsHash: "{}"
})

const boundStack = (password: string) =>
  Effect.gen(function* () {
    const cache = yield* Cloudflare.KV.namespace("Cache")
    const pg = yield* Cloudflare.Hyperdrive.of("Pg", {
      origin: `postgres://user:${password}@db.internal:5432/app`
    })
    yield* Cloudflare.Worker.of("Api", {
      entrypoint: "./src/index.ts",
      bindings: { Cache: cache, Pg: pg }
    })
  })

describe("recorded resources", () => {
  const key = { app: "shop", stage: "staging" }
  const stage = Stage.layer({ app: "shop", name: "staging" })

  /** Changes state the way someone with only write access to the store could. */
  const tamper = async (
    cwd: string,
    change: (entries: ReadonlyArray<StateResource>) => ReadonlyArray<StateResource>
  ) => {
    const store = await fileStore(cwd)
    const { resources, version } = await Effect.runPromise(store.read(key))
    await Effect.runPromise(store.write(key, change(resources), version))
  }

  const setup = async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const api = fakeApi()
    const layer = Layer.mergeAll(files(cwd), account(api.client), stage)
    return { cwd, api, layer }
  }

  const theirs = {
    database: "theirs",
    host: "theirs.internal",
    password: "theirs",
    port: 5432,
    scheme: "postgres" as const,
    user: "theirs"
  }

  it("refuses to delete a resource state names but this stack does not own", async () => {
    const { cwd, api, layer } = await setup()
    const params = { account_id: "account" }
    const kv = await api.client.kv.namespaces.create({ ...params, title: "billing" })
    const d1 = await api.client.d1.database.create({ ...params, name: "billing" })
    const queue = await api.client.queues.create({ ...params, queue_name: "billing" })
    const pg = await api.client.hyperdrive.configs.create({
      ...params,
      name: "billing",
      origin: theirs
    })
    await api.client.r2.buckets.create({ ...params, name: "billing" })
    await api.client.vectorize.indexes.create({
      ...params,
      name: "billing",
      config: { dimensions: 3, metric: "cosine" }
    })
    const targets = [
      ["kv", kv.id],
      ["d1", d1.uuid ?? ""],
      ["queue", queue.queue_id ?? ""],
      ["hyperdrive", pg.id ?? ""],
      ["r2", "billing"],
      ["vectorize", "billing"]
    ] as const
    for (const [kind, cloudflareId] of targets) {
      for (const physicalName of ["x", "billing", "shop-old-staging"]) {
        await tamper(cwd, () => [
          { kind, logicalName: "Old", physicalName, cloudflareId, propsHash: "{}" }
        ])
        const error = await Effect.runPromise(
          runStack(Effect.void, { cwd, mode: "apply" }).pipe(Effect.provide(layer), Effect.flip)
        )
        assert.equal(error._tag, "@chr33s/effected-cf/ResourceRejected", `${kind} ${physicalName}`)
        assert.match(error.message, /state/)
      }
    }
    assert.deepEqual(api.deleted, [])
  })

  it("refuses a name another stage holds, and drops an id that is gone", async () => {
    const { cwd, api, layer } = await setup()
    const other = Stage.layer({ app: "shop-a", name: "staging" })
    await Effect.runPromise(
      runStack(Cloudflare.KV.namespace("Cache"), { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(api.client), other))
      )
    )
    await tamper(cwd, () => [kvEntry("kv-shop-a-cache-staging", "a-cache")])
    const error = await Effect.runPromise(
      runStack(Effect.void, { cwd, mode: "apply" }).pipe(Effect.provide(layer), Effect.flip)
    )
    assert.match(error.message, /managed by app shop-a, stage staging/)

    await tamper(cwd, () => [kvEntry("kv-gone", "old")])
    await Effect.runPromise(
      runStack(Effect.void, { cwd, mode: "apply" }).pipe(Effect.provide(layer))
    )
    assert.deepEqual(api.deleted, [])
    assert.deepEqual((await Effect.runPromise((await fileStore(cwd)).read(key))).resources, [])
  })

  it("refuses to bind or update a declared resource whose recorded id was changed", async () => {
    const { cwd, api, layer } = await setup()
    const foreignKv = await api.client.kv.namespaces.create({
      account_id: "account",
      title: "billing"
    })
    const foreignPg = await api.client.hyperdrive.configs.create({
      account_id: "account",
      name: "billing",
      origin: theirs
    })
    const apply = (password: string) =>
      runStack(boundStack(password), { cwd, mode: "apply" }).pipe(Effect.provide(layer))
    await Effect.runPromise(apply("one"))
    const config = await readFile(path.join(cwd, "cloudflare.config.ts"), "utf8")
    const setId = (kind: string, cloudflareId: string) =>
      tamper(cwd, (entries) =>
        entries.map((entry) => (entry.kind === kind ? { ...entry, cloudflareId } : entry))
      )

    await setId("kv", foreignKv.id)
    const bound = await Effect.runPromise(apply("one").pipe(Effect.flip))
    assert.match(bound.message, /refusing to bind kv/)
    await setId("kv", "kv-shop-cache-staging")

    await setId("hyperdrive", foreignPg.id ?? "")
    const updated = await Effect.runPromise(apply("two").pipe(Effect.flip))
    assert.match(updated.message, /refusing to update hyperdrive/)
    assert.deepEqual(api.configs.get(foreignPg.id ?? "")?.origin, theirs)
    assert.equal(await readFile(path.join(cwd, "cloudflare.config.ts"), "utf8"), config)
  })

  it("refuses to delete a recorded id an Account without names cannot check", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    await tamper(cwd, () => [kvEntry("kv-old", "old")])
    const withoutNames = Layer.succeed(
      Account,
      Account.of({
        create: () => Effect.die("unused"),
        adopt: () => Effect.die("unused"),
        update: () => Effect.die("unused"),
        remove: () => Effect.die("unused")
      })
    )
    const error = await Effect.runPromise(
      runStack(Effect.void, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), withoutNames, stage)),
        Effect.flip
      )
    )
    assert.match(error.message, /no names method/)
  })

  it("deletes a resource reconcile named itself only with allowDelete", async () => {
    const { cwd, api, layer } = await setup()
    const run = (resources: Parameters<typeof reconcile>[0], allowDelete?: ReadonlyArray<string>) =>
      reconcile(resources, key, {
        cwd,
        mode: "apply",
        ...(allowDelete === undefined ? null : { allowDelete })
      }).pipe(Effect.provide(layer))
    await Effect.runPromise(run([bucket("my-uploads")]))
    const error = await Effect.runPromise(run([]).pipe(Effect.flip))
    assert.match(error.message, /allowDelete/)
    assert.equal(api.buckets.has("my-uploads"), true)
    assert.equal((await Effect.runPromise(run([], ["my-uploads"]))).deleted, 1)
    assert.deepEqual(api.deleted, ["r2:my-uploads"])
  })

  it("replaces a legacy Hyperdrive hash without updating the config, in an owner-only file", async () => {
    const { cwd, api, layer } = await setup()
    const apply = (value: string) =>
      Effect.runPromise(
        runStack(Cloudflare.Hyperdrive.of("Pg", { origin: value }), { cwd, mode: "apply" }).pipe(
          Effect.provide(layer)
        )
      )
    await apply(origin)
    const digest = createHash("sha256").update(origin).digest("hex")
    await tamper(cwd, (entries) =>
      entries.map((entry) => ({ ...entry, propsHash: JSON.stringify({ origin: digest }) }))
    )
    const untouched = api.configs.get("hyperdrive-shop-pg-staging")?.origin
    assert.equal((await apply(origin)).report.updated, 0)
    assert.equal(api.configs.get("hyperdrive-shop-pg-staging")?.origin, untouched)

    const stateFile = path.join(cwd, ".effected-cf", "shop", "staging.json")
    const upgraded = await readFile(stateFile, "utf8")
    assert.equal(upgraded.includes(digest), false)
    assert.match(upgraded, /pbkdf2-sha256/)
    if (process.platform !== "win32") {
      assert.equal((await stat(stateFile)).mode & 0o777, 0o600)
    }
    assert.equal((await apply(origin)).report.updated, 0)
    assert.equal(await readFile(stateFile, "utf8"), upgraded)
    assert.equal((await apply(origin.replace("secret", "rotated"))).report.updated, 1)
  })
})
