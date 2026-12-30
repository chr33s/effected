import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { setTimeout } from "node:timers/promises"
import { NodeServices } from "@effect/platform-node"
import { Effect, FileSystem, Layer, Option, Path, Predicate, Schema } from "effect"
import { Account } from "../src/account.ts"
import type { CloudflareApi } from "../src/client.ts"
import { Cloudflare } from "../src/cloudflare.ts"
import { configDirectory, lockDirectories, removeStaleConfigs } from "../src/config.ts"
import { ApiError, ImmutableProp, UnexpectedResponse } from "../src/errors.ts"
import { fileLocks } from "../src/fs.ts"
import { reconcile } from "../src/reconcile.ts"
import { runStack, writeConfig } from "../src/stack.ts"
import type { Registry } from "../src/stack.ts"
import { Stage } from "../src/stage.ts"
import { StateResources, StateStore } from "../src/state-model.ts"
import type { Resource } from "../src/resource.ts"
import type { StateResource } from "../src/state-model.ts"
import { account, fakeApi, files, httpError } from "./fake-api.ts"

const stage = Stage.layer({ app: "shop", name: "staging" })

const tempDir = () => mkdtemp(path.join(tmpdir(), "effected-cf-"))

const readState = async (cwd: string): Promise<ReadonlyArray<StateResource>> => {
  const parsed: unknown = JSON.parse(
    await readFile(path.join(cwd, ".effected-cf", "shop", "staging.json"), "utf8")
  )
  return Predicate.isObject(parsed)
    ? Schema.decodeUnknownSync(StateResources)(parsed["resources"])
    : []
}

const workerEntry = async (cwd: string, logicalName: string) =>
  (await readState(cwd)).find(
    (entry) => entry.kind === "worker" && entry.logicalName === logicalName
  )

const api = Cloudflare.Worker.of("Api", { entrypoint: "./src/index.ts" })

const queueConsumer = (adopt: boolean) =>
  Effect.gen(function* () {
    const jobs = yield* Cloudflare.Queues.queue("Jobs")
    yield* Cloudflare.Worker.of("Api", {
      entrypoint: "./src/index.ts",
      consumes: [jobs],
      adopt
    })
  })

const rawWorker = (physicalName: string) => ({
  kind: "worker" as const,
  logicalName: "Api",
  physicalName,
  props: { entrypoint: "./src/index.ts", bindings: {} }
})

const exporting = (classes: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const bindings: Record<string, Resource> = {}
    for (const className of classes) {
      bindings[className] = yield* Cloudflare.DurableObject.of(className, { className })
    }
    yield* Cloudflare.Worker.of("Api", { entrypoint: "./src/index.ts", bindings })
  })

const at = (directory: string) =>
  Cloudflare.Worker.of("Api", { entrypoint: "./src/index.ts", directory })

const withCache = (directory: string) =>
  Effect.gen(function* () {
    const cache = yield* Cloudflare.KV.namespace("Cache")
    yield* Cloudflare.Worker.of("Api", {
      entrypoint: "./src/index.ts",
      directory,
      bindings: { Cache: cache }
    })
  })

const heldBy = (stageName: string, expiresAt: number) =>
  JSON.stringify({
    owner: `shop/${stageName}#apply:other`,
    expiresAt,
    app: "shop",
    stage: stageName,
    kind: "apply"
  })

describe("workers", () => {
  it("records a Worker and reports deployments made outside apply as drift", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const layer = Layer.mergeAll(files(cwd), account(fake.client), stage)
    const run = (mode: "plan" | "apply") =>
      Effect.runPromise(runStack(api, { cwd, mode }).pipe(Effect.provide(layer)))

    const first = await run("apply")
    assert.deepEqual(first.report, { created: 0, updated: 0, deleted: 0, drifted: [], deployed: 0 })
    const recorded = await workerEntry(cwd, "Api")
    assert.equal(recorded?.physicalName, "shop-api-staging")
    assert.equal(recorded?.deployment, undefined)

    fake.deploy("shop-api-staging")
    const deployed = {
      logicalName: "Api",
      physicalName: "shop-api-staging",
      recorded: undefined,
      live: "deployment-1",
      exists: true
    }
    assert.deepEqual((await run("plan")).report.drifted, [deployed])
    assert.deepEqual((await run("apply")).report.drifted, [deployed])
    assert.equal((await workerEntry(cwd, "Api"))?.deployment?.id, "deployment-1")
    assert.deepEqual((await run("plan")).report.drifted, [])

    fake.deploy("shop-api-staging")
    assert.deepEqual((await run("plan")).report.drifted, [
      { ...deployed, recorded: "deployment-1", live: "deployment-2" }
    ])

    fake.scripts.delete("shop-api-staging")
    assert.deepEqual((await run("plan")).report.drifted, [
      { ...deployed, recorded: "deployment-1", live: undefined, exists: false }
    ])
  })

  it("refuses an existing Worker unless adopted, and deletes it before account resources", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    fake.deploy("shop-api-staging")
    const layer = Layer.mergeAll(files(cwd), account(fake.client), stage)

    const rejected = await Effect.runPromise(
      runStack(queueConsumer(false), { cwd, mode: "apply" }).pipe(
        Effect.provide(layer),
        Effect.flip
      )
    )
    assert.equal(rejected._tag, "@chr33s/effected-cf/ResourceRejected")
    assert.equal(fake.queues.size, 0)

    const planRejected = await Effect.runPromise(
      runStack(queueConsumer(false), { cwd, mode: "plan" }).pipe(Effect.provide(layer), Effect.flip)
    )
    assert.equal(planRejected._tag, "@chr33s/effected-cf/ResourceRejected")

    const adopted = await Effect.runPromise(
      runStack(queueConsumer(true), { cwd, mode: "apply" }).pipe(Effect.provide(layer))
    )
    assert.deepEqual(adopted.report, {
      created: 1,
      updated: 0,
      deleted: 0,
      drifted: [],
      deployed: 0
    })
    assert.equal((await workerEntry(cwd, "Api"))?.deployment?.id, "deployment-1")
    const config = await readFile(path.join(cwd, "cloudflare.config.ts"), "utf8")
    assert.match(config, /triggers\.queue\(\{ name: "shop-jobs-staging" \}\)/)

    const removed = await Effect.runPromise(
      runStack(Effect.void, { cwd, mode: "apply" }).pipe(Effect.provide(layer))
    )
    assert.deepEqual(removed.report, {
      created: 0,
      updated: 0,
      deleted: 2,
      drifted: [],
      deployed: 0
    })
    assert.deepEqual(fake.deleted, ["worker:shop-api-staging", "queue:queue-1"])
    assert.deepEqual(await readState(cwd), [])
  })

  it("refuses to delete a script state names but this stack does not own", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const layer = Layer.mergeAll(files(cwd), account(fake.client), stage)
    fake.deploy("billing-api")
    const store = await Effect.runPromise(
      Effect.service(StateStore).pipe(Effect.provide(files(cwd)))
    )
    const key = { app: "shop", stage: "staging" }
    let version: string | undefined
    for (const [physicalName, cloudflareId] of [
      ["billing-api", "billing-api"],
      ["shop-old-staging", "billing-api"]
    ] as const) {
      version = await Effect.runPromise(
        store.write(
          key,
          [{ kind: "worker", logicalName: "Old", physicalName, cloudflareId, propsHash: "x" }],
          version
        )
      )
      for (const mode of ["plan", "apply"] as const) {
        const error = await Effect.runPromise(
          runStack(Effect.void, { cwd, mode }).pipe(Effect.provide(layer), Effect.flip)
        )
        assert.equal(error._tag, "@chr33s/effected-cf/ResourceRejected")
        assert.match(error.message, /billing-api/)
      }
    }
    assert.deepEqual(fake.deleted, [])
    assert.equal(fake.scripts.has("billing-api"), true)
  })

  it("keeps a Worker in state when Cloudflare refuses to delete it", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const layer = Layer.mergeAll(files(cwd), account(fake.client), stage)
    await Effect.runPromise(runStack(api, { cwd, mode: "apply" }).pipe(Effect.provide(layer)))
    fake.deploy("shop-api-staging")
    const referenced: CloudflareApi = {
      ...fake.client,
      workers: {
        scripts: {
          ...fake.client.workers.scripts,
          delete: async () => {
            throw httpError(400, [10_064])
          }
        }
      }
    }
    const error = await Effect.runPromise(
      runStack(Effect.void, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(referenced), stage)),
        Effect.flip
      )
    )
    assert.equal(Predicate.isTagged(error, "@chr33s/effected-cf/WorkerOperationFailed"), true)
    if (Predicate.isTagged(error, "@chr33s/effected-cf/WorkerOperationFailed")) {
      assert.equal(error.operation, "delete")
      assert.equal(error.logicalName, "Api")
      assert.equal(Schema.is(ApiError)(error.reason) && error.reason.status, 400)
    }
    assert.notEqual(await workerEntry(cwd, "Api"), undefined)
    assert.equal(fake.scripts.has("shop-api-staging"), true)
  })

  it("refuses to delete a Worker that exports Durable Objects unless asked", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const layer = Layer.mergeAll(files(cwd), account(fake.client), stage)
    const withCounter = Effect.gen(function* () {
      const counter = yield* Cloudflare.DurableObject.of("Counter", {
        className: "Counter",
        sqlite: true
      })
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        bindings: { Counter: counter }
      })
    })
    await Effect.runPromise(
      runStack(withCounter, { cwd, mode: "apply" }).pipe(Effect.provide(layer))
    )
    assert.deepEqual((await workerEntry(cwd, "Api"))?.durableObjects, ["Counter"])
    fake.deploy("shop-api-staging")
    fake.classes.push({ class: "Counter", script: "shop-api-staging" })

    for (const mode of ["plan", "apply"] as const) {
      const error = await Effect.runPromise(
        runStack(Effect.void, { cwd, mode }).pipe(Effect.provide(layer), Effect.flip)
      )
      assert.equal(error._tag, "@chr33s/effected-cf/ResourceRejected", mode)
      assert.match(error.message, /Counter/)
    }
    assert.notEqual(await workerEntry(cwd, "Api"), undefined)

    fake.deploy("shop-api-staging")
    const allowed = await Effect.runPromise(
      runStack(Effect.void, { cwd, mode: "apply", deleteDurableObjects: true }).pipe(
        Effect.provide(layer)
      )
    )
    assert.equal(allowed.report.deleted, 1)
    assert.deepEqual(await readState(cwd), [])
  })

  it("writes one config per Worker directory and links Workers to each other", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const layer = Layer.mergeAll(files(cwd), account(fake.client), stage)
    const stack = Effect.gen(function* () {
      const counter = yield* Cloudflare.DurableObject.of("Counter", {
        className: "Counter",
        sqlite: true,
        worker: "Store"
      })
      const tail = yield* Cloudflare.Worker.of("Tail", {
        entrypoint: "./src/index.ts",
        directory: "workers/tail"
      })
      const store = yield* Cloudflare.Worker.of("Store", {
        entrypoint: "./src/index.ts",
        directory: "./workers/store/",
        bindings: { Counter: counter }
      })
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        bindings: { Counter: counter, Store: store },
        tail
      })
    })
    await Effect.runPromise(runStack(stack, { cwd, mode: "apply" }).pipe(Effect.provide(layer)))

    const apiConfig = await readFile(path.join(cwd, "cloudflare.config.ts"), "utf8")
    assert.match(
      apiConfig,
      /Counter: bindings\.durableObject\(\{ worker: "shop-store-staging", exportName: "Counter" \}\)/
    )
    assert.match(apiConfig, /Store: bindings\.worker\(\{ worker: "shop-store-staging" \}\)/)
    assert.match(apiConfig, /tailConsumers: \[\{ worker: "shop-tail-staging" \}\]/)
    assert.equal(apiConfig.includes("exports"), false)

    const storeConfig = await readFile(
      path.join(cwd, "workers", "store", "cloudflare.config.ts"),
      "utf8"
    )
    assert.match(storeConfig, /Counter: exports\.durableObject\(\{ storage: "sqlite" \}\)/)
    assert.match(storeConfig, /name: "shop-store-staging"/)
    const tailConfig = await readFile(
      path.join(cwd, "workers", "tail", "cloudflare.config.ts"),
      "utf8"
    )
    assert.match(tailConfig, /name: "shop-tail-staging"/)

    assert.deepEqual((await workerEntry(cwd, "Store"))?.durableObjects, ["Counter"])
    assert.equal((await workerEntry(cwd, "Api"))?.durableObjects, undefined)

    const otherCwd = await tempDir()
    const written = await Effect.runPromise(
      writeConfig(stack, { cwd: otherCwd }).pipe(Effect.provide(Layer.merge(files(cwd), stage)))
    )
    assert.deepEqual(written, [
      "workers/tail/cloudflare.config.ts",
      "workers/store/cloudflare.config.ts",
      "cloudflare.config.ts"
    ])
    assert.equal(await readFile(path.join(otherCwd, "cloudflare.config.ts"), "utf8"), apiConfig)
  })

  it("rejects shared directories, unsafe directories, and unclear Durable Object owners", async () => {
    const cwd = await tempDir()
    const plan = <A, E>(stack: Effect.Effect<A, E, Stage | Registry>) =>
      Effect.runPromise(
        runStack(stack, { cwd, mode: "plan" }).pipe(
          Effect.provide(Layer.merge(files(cwd), stage)),
          Effect.flip
        )
      )

    const shared = await plan(
      Effect.gen(function* () {
        yield* Cloudflare.Worker.of("Api", { entrypoint: "./src/index.ts" })
        yield* Cloudflare.Worker.of("Web", { entrypoint: "./src/web.ts", directory: "./" })
      })
    )
    assert.equal(shared._tag, "@chr33s/effected-cf/MultipleWorkers")

    for (const directory of ["../outside", "/abs", "a/../../b", String.raw`C:\work`, ".."]) {
      const error = await plan(
        Cloudflare.Worker.of("Api", { entrypoint: "./src/index.ts", directory })
      )
      assert.equal(error._tag, "@chr33s/effected-cf/ResourceRejected", directory)
    }

    const ambiguous = await plan(
      Effect.gen(function* () {
        const counter = yield* Cloudflare.DurableObject.of("Counter", { className: "Counter" })
        yield* Cloudflare.Worker.of("Api", {
          entrypoint: "./src/index.ts",
          bindings: { Counter: counter }
        })
        yield* Cloudflare.Worker.of("Web", {
          entrypoint: "./src/index.ts",
          directory: "web",
          bindings: { Counter: counter }
        })
      })
    )
    assert.equal(ambiguous._tag, "@chr33s/effected-cf/InvalidInput")
    assert.match(ambiguous.message, /Api and Web/)

    const missing = await plan(
      Effect.gen(function* () {
        const counter = yield* Cloudflare.DurableObject.of("Counter", {
          className: "Counter",
          worker: "Store"
        })
        yield* Cloudflare.Worker.of("Api", {
          entrypoint: "./src/index.ts",
          bindings: { Counter: counter }
        })
      })
    )
    assert.equal(missing._tag, "@chr33s/effected-cf/InvalidInput")
  })

  it("leaves Workers alone without WorkerScripts, but needs it to deploy one", async () => {
    const cwd = await tempDir()
    const planned = await Effect.runPromise(
      runStack(api, { cwd, mode: "plan" }).pipe(Effect.provide(Layer.merge(files(cwd), stage)))
    )
    assert.deepEqual(planned.report, {
      created: 0,
      updated: 0,
      deleted: 0,
      drifted: [],
      deployed: 0
    })

    const accountOnly = Layer.succeed(
      Account,
      Account.of({
        create: () => Effect.die("unused"),
        adopt: () => Effect.die("unused"),
        update: () => Effect.die("unused"),
        remove: () => Effect.die("unused")
      })
    )
    await Effect.runPromise(
      runStack(api, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), accountOnly, stage))
      )
    )
    // Nothing changed, so no state was written.
    await assert.rejects(() => readState(cwd))

    const error = await Effect.runPromise(
      runStack(Cloudflare.Worker.of("Api", { entrypoint: "./src/index.ts", deploy: "apply" }), {
        cwd,
        mode: "apply"
      }).pipe(Effect.provide(Layer.mergeAll(files(cwd), accountOnly, stage)), Effect.flip)
    )
    assert.equal(error._tag, "@chr33s/effected-cf/MissingWorkerScripts")
  })

  it("refuses to rename a recorded Worker and to record a name another stage holds", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const key = { app: "shop", stage: "staging" }
    await Effect.runPromise(
      reconcile([rawWorker("shop-api-staging")], key, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.merge(files(cwd), account(fake.client)))
      )
    )
    const renamed = await Effect.runPromise(
      reconcile([rawWorker("shop-renamed-staging")], key, { cwd, mode: "plan" }).pipe(
        Effect.provide(files(cwd)),
        Effect.flip
      )
    )
    assert.equal(Predicate.isTagged(renamed, "@chr33s/effected-cf/WorkerOperationFailed"), true)
    if (Predicate.isTagged(renamed, "@chr33s/effected-cf/WorkerOperationFailed")) {
      assert.deepEqual(renamed.reason, new ImmutableProp({ prop: "physicalName" }))
    }

    const claimed = await Effect.runPromise(
      reconcile(
        [rawWorker("shop-api-staging")],
        { app: "shop", stage: "prod" },
        {
          cwd,
          mode: "plan"
        }
      ).pipe(Effect.provide(files(cwd)), Effect.flip)
    )
    assert.equal(claimed._tag, "@chr33s/effected-cf/ResourceRejected")
  })

  it("fails with a typed reason when deployments cannot be read", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const garbled: CloudflareApi = {
      ...fake.client,
      workers: {
        scripts: {
          ...fake.client.workers.scripts,
          deployments: { list: async () => ({ result: { deployments: "none" } }) }
        }
      }
    }
    // Plan only reports drift, so a read it cannot make is a warning.
    const planned = await Effect.runPromise(
      runStack(api, { cwd, mode: "plan" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(garbled), stage))
      )
    )
    assert.deepEqual(planned.report.drifted, [])
    // Apply needs the read to delete a removed Worker, so it fails.
    await Effect.runPromise(
      runStack(api, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(fake.client), stage))
      )
    )
    const error = await Effect.runPromise(
      runStack(Effect.void, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(garbled), stage)),
        Effect.flip
      )
    )
    assert.equal(Predicate.isTagged(error, "@chr33s/effected-cf/WorkerOperationFailed"), true)
    if (Predicate.isTagged(error, "@chr33s/effected-cf/WorkerOperationFailed")) {
      assert.equal(error.operation, "read")
      assert.equal(Schema.is(UnexpectedResponse)(error.reason), true)
    }
  })

  it("deletes removed Workers before the Workers they reference", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const layer = Layer.mergeAll(files(cwd), account(fake.client), stage)
    const stack = Effect.gen(function* () {
      const auth = yield* Cloudflare.Worker.of("Auth", {
        entrypoint: "./src/index.ts",
        directory: "auth"
      })
      yield* Cloudflare.Worker.of("Gateway", {
        entrypoint: "./src/index.ts",
        bindings: { Auth: auth }
      })
    })
    await Effect.runPromise(runStack(stack, { cwd, mode: "apply" }).pipe(Effect.provide(layer)))
    assert.deepEqual((await workerEntry(cwd, "Gateway"))?.dependsOn, ["Auth"])
    fake.deploy("shop-auth-staging")
    fake.deploy("shop-gateway-staging")
    await Effect.runPromise(
      runStack(Effect.void, { cwd, mode: "apply" }).pipe(Effect.provide(layer))
    )
    assert.deepEqual(fake.deleted, ["worker:shop-gateway-staging", "worker:shop-auth-staging"])
  })

  it("keeps a Worker whose logical name changes only in case, and rejects two with one script name", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const layer = Layer.mergeAll(files(cwd), account(fake.client), stage)
    await Effect.runPromise(runStack(api, { cwd, mode: "apply" }).pipe(Effect.provide(layer)))
    fake.deploy("shop-api-staging")
    const renamed = await Effect.runPromise(
      runStack(Cloudflare.Worker.of("API", { entrypoint: "./src/index.ts" }), {
        cwd,
        mode: "apply"
      }).pipe(Effect.provide(layer))
    )
    assert.equal(renamed.report.deleted, 0)
    assert.deepEqual(fake.deleted, [])
    assert.equal(await workerEntry(cwd, "Api"), undefined)
    assert.equal((await workerEntry(cwd, "API"))?.deployment?.id, "deployment-1")

    const both = await Effect.runPromise(
      runStack(
        Effect.gen(function* () {
          yield* Cloudflare.Worker.of("Api", { entrypoint: "./src/index.ts" })
          yield* Cloudflare.Worker.of("API", { entrypoint: "./src/index.ts", directory: "b" })
        }),
        { cwd, mode: "plan" }
      ).pipe(Effect.provide(layer), Effect.flip)
    )
    assert.equal(both._tag, "@chr33s/effected-cf/ResourceRejected")

    const sameDirectory = await Effect.runPromise(
      runStack(
        Effect.gen(function* () {
          yield* Cloudflare.Worker.of("Api", { entrypoint: "./src/index.ts", directory: "Api" })
          yield* Cloudflare.Worker.of("Web", { entrypoint: "./src/index.ts", directory: "api" })
        }),
        { cwd, mode: "plan" }
      ).pipe(Effect.provide(layer), Effect.flip)
    )
    assert.equal(sameDirectory._tag, "@chr33s/effected-cf/MultipleWorkers")
  })

  it("only warns when an external Worker's config stops exporting a class", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const layer = Layer.mergeAll(files(cwd), account(fake.client), stage)
    await Effect.runPromise(
      runStack(exporting(["Counter", "Session"]), { cwd, mode: "apply" }).pipe(
        Effect.provide(layer)
      )
    )
    fake.deploy("shop-api-staging")
    // Recorded classes of a Worker apply does not deploy are only the config it last wrote.
    await Effect.runPromise(
      runStack(exporting(["Counter"]), { cwd, mode: "apply" }).pipe(Effect.provide(layer))
    )
    assert.deepEqual((await workerEntry(cwd, "Api"))?.durableObjects, ["Counter"])
  })

  it("treats a 404 Cloudflare could not route as an error, not a missing Worker", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const unroutable: CloudflareApi = {
      ...fake.client,
      workers: {
        scripts: {
          delete: async () => {
            throw httpError(404, [7003])
          },
          deployments: {
            list: async () => {
              throw httpError(404, [7003])
            }
          }
        }
      }
    }
    await Effect.runPromise(
      runStack(api, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(fake.client), stage))
      )
    )
    const error = await Effect.runPromise(
      runStack(Effect.void, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(unroutable), stage)),
        Effect.flip
      )
    )
    assert.equal(Predicate.isTagged(error, "@chr33s/effected-cf/WorkerOperationFailed"), true)
    assert.notEqual(await workerEntry(cwd, "Api"), undefined)
  })

  it("plans without drift when the token cannot read Workers", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    await Effect.runPromise(
      runStack(api, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(fake.client), stage))
      )
    )
    const denied: CloudflareApi = {
      ...fake.client,
      workers: {
        scripts: {
          delete: async () => {
            throw httpError(403, [10_000])
          },
          deployments: {
            list: async () => {
              throw httpError(403, [10_000])
            }
          }
        }
      }
    }
    const planned = await Effect.runPromise(
      runStack(api, { cwd, mode: "plan" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(denied), stage))
      )
    )
    assert.deepEqual(planned.report.drifted, [])
    const before = await workerEntry(cwd, "Api")
    await Effect.runPromise(
      runStack(api, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(denied), stage))
      )
    )
    assert.deepEqual(await workerEntry(cwd, "Api"), before)
    const removal = await Effect.runPromise(
      runStack(Effect.void, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(denied), stage)),
        Effect.flip
      )
    )
    assert.equal(removal._tag, "@chr33s/effected-cf/WorkerOperationFailed")
  })

  it("removes the config of a Worker that is removed or moves, and keeps hand-written files", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const layer = Layer.mergeAll(files(cwd), account(fake.client), stage)
    const apply = <A, E>(stack: Effect.Effect<A, E, Stage | Registry>) =>
      Effect.runPromise(runStack(stack, { cwd, mode: "apply" }).pipe(Effect.provide(layer)))
    await apply(at("api"))
    await apply(at("services/api"))
    await assert.rejects(() => readFile(path.join(cwd, "api", "cloudflare.config.ts"), "utf8"))
    assert.equal((await workerEntry(cwd, "Api"))?.configFile, "services/api/cloudflare.config.ts")

    await writeFile(path.join(cwd, "services", "api", "cloudflare.config.ts"), "// mine\n")
    await apply(Effect.void)
    assert.equal(
      await readFile(path.join(cwd, "services", "api", "cloudflare.config.ts"), "utf8"),
      "// mine\n"
    )
    await apply(at("web"))
    await apply(Effect.void)
    await assert.rejects(() => readFile(path.join(cwd, "web", "cloudflare.config.ts"), "utf8"))
  })

  it("drops a claimed Worker without WorkerScripts, since that needs no Worker call", async () => {
    const cwd = await tempDir()
    const store = await Effect.runPromise(
      Effect.service(StateStore).pipe(Effect.provide(files(cwd)))
    )
    await Effect.runPromise(
      store.write(
        { app: "shop", stage: "staging" },
        [
          {
            kind: "worker",
            logicalName: "Api",
            physicalName: "shop-api-staging",
            cloudflareId: "shop-api-staging",
            propsHash: "x",
            status: "claimed"
          }
        ],
        undefined
      )
    )
    const accountOnly = Layer.succeed(
      Account,
      Account.of({
        create: () => Effect.die("unused"),
        adopt: () => Effect.die("unused"),
        update: () => Effect.die("unused"),
        remove: () => Effect.die("unused")
      })
    )
    await Effect.runPromise(
      runStack(Effect.void, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), accountOnly, stage))
      )
    )
    assert.deepEqual(await readState(cwd), [])
  })

  it("applies a stack without Workers when only Account is provided", async () => {
    const cwd = await tempDir()
    const accountOnly = Layer.succeed(
      Account,
      Account.of({
        create: () => Effect.die("unused"),
        adopt: () => Effect.die("unused"),
        update: () => Effect.die("unused"),
        remove: () => Effect.die("unused")
      })
    )
    const { report } = await Effect.runPromise(
      runStack(Effect.void, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), accountOnly, stage))
      )
    )
    assert.deepEqual(report, { created: 0, updated: 0, deleted: 0, drifted: [], deployed: 0 })
  })

  it("removes a moved Worker's old config even when apply fails later", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    await Effect.runPromise(
      runStack(withCache("api"), { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(fake.client), stage))
      )
    )
    const failingDelete: CloudflareApi = {
      ...fake.client,
      kv: {
        namespaces: {
          ...fake.client.kv.namespaces,
          delete: async () => {
            throw httpError(500)
          }
        }
      }
    }
    await Effect.runPromise(
      runStack(at("apps/api"), { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(failingDelete), stage)),
        Effect.flip
      )
    )
    await assert.rejects(() => readFile(path.join(cwd, "api", "cloudflare.config.ts"), "utf8"))
    assert.match(
      await readFile(path.join(cwd, "apps", "api", "cloudflare.config.ts"), "utf8"),
      /shop-api-staging/
    )
  })

  it("keeps the config when a directory changes only in case on a case-insensitive disk", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const layer = Layer.mergeAll(files(cwd), account(fake.client), stage)
    await Effect.runPromise(runStack(at("Api"), { cwd, mode: "apply" }).pipe(Effect.provide(layer)))
    await Effect.runPromise(runStack(at("api"), { cwd, mode: "apply" }).pipe(Effect.provide(layer)))
    assert.match(
      await readFile(path.join(cwd, "api", "cloudflare.config.ts"), "utf8"),
      /shop-api-staging/
    )
  })

  it("refuses to overwrite a config it did not write, in plan and before any change", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    await mkdir(path.join(cwd, "api"))
    await writeFile(path.join(cwd, "api", "cloudflare.config.ts"), "// mine\n")
    const withCache = Effect.gen(function* () {
      yield* Cloudflare.KV.namespace("Cache")
      yield* at("api")
    })
    for (const mode of ["plan", "apply"] as const) {
      const error = await Effect.runPromise(
        runStack(withCache, { cwd, mode }).pipe(
          Effect.provide(Layer.mergeAll(files(cwd), account(fake.client), stage)),
          Effect.flip
        )
      )
      assert.equal(error._tag, "@chr33s/effected-cf/InvalidInput", mode)
    }
    assert.equal(fake.namespaces.size, 0)
    assert.equal(await readFile(path.join(cwd, "api", "cloudflare.config.ts"), "utf8"), "// mine\n")
  })

  it("plans no delete for a removed Worker that was never deployed", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const layer = Layer.mergeAll(files(cwd), account(fake.client), stage)
    await Effect.runPromise(runStack(api, { cwd, mode: "apply" }).pipe(Effect.provide(layer)))
    const planned = await Effect.runPromise(
      runStack(Effect.void, { cwd, mode: "plan" }).pipe(Effect.provide(layer))
    )
    assert.equal(planned.report.deleted, 0)
    const applied = await Effect.runPromise(
      runStack(Effect.void, { cwd, mode: "apply" }).pipe(Effect.provide(layer))
    )
    assert.equal(applied.report.deleted, 0)
  })

  it("rejects a deploymentTimeout out of range in plan too", async () => {
    const cwd = await tempDir()
    for (const deploymentTimeout of ["20 minutes", "0 seconds"] as const) {
      const error = await Effect.runPromise(
        runStack(api, { cwd, mode: "plan", deploymentTimeout }).pipe(
          Effect.provide(Layer.merge(files(cwd), stage)),
          Effect.flip
        )
      )
      assert.equal(error._tag, "@chr33s/effected-cf/InvalidInput", deploymentTimeout)
    }
  })

  it("keeps another stage's config at the same path when a Worker is removed", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const stageLayer = (name: string) =>
      Layer.mergeAll(files(cwd), account(fake.client), Stage.layer({ app: "shop", name }))
    const apply = <A, E>(stack: Effect.Effect<A, E, Stage | Registry>, name: string) =>
      Effect.runPromise(
        runStack(stack, { cwd, mode: "apply" }).pipe(Effect.provide(stageLayer(name)))
      )
    await apply(at("api"), "preview")
    await apply(at("api"), "dev")
    await apply(Effect.void, "preview")
    assert.match(
      await readFile(path.join(cwd, "api", "cloudflare.config.ts"), "utf8"),
      /shop-api-dev/
    )
  })

  it("refuses a duplicate env key before creating anything", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const colliding = Effect.gen(function* () {
      const cache = yield* Cloudflare.KV.namespace("Cache")
      const secret = yield* Cloudflare.Secret.of("Cache")
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        bindings: { Cache: cache },
        secrets: [secret]
      })
    })
    const error = await Effect.runPromise(
      runStack(colliding, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(fake.client), stage)),
        Effect.flip
      )
    )
    assert.equal(error._tag, "@chr33s/effected-cf/InvalidInput")
    assert.equal(fake.namespaces.size, 0)
  })

  it("locks each Worker directory until it expires, and releases it after", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const lockFile = path.join(cwd, ".cloudflare", "effected-cf.lock")
    const layer = Layer.mergeAll(files(cwd), account(fake.client), stage)
    await mkdir(path.join(cwd, ".cloudflare"))

    await writeFile(lockFile, heldBy("production", Date.now() + 60_000))
    const locked = await Effect.runPromise(
      runStack(api, { cwd, mode: "apply" }).pipe(Effect.provide(layer), Effect.flip)
    )
    assert.equal(locked._tag, "@chr33s/effected-cf/StateLocked")

    await writeFile(lockFile, heldBy("production", Date.now() - 1))
    await Effect.runPromise(runStack(api, { cwd, mode: "apply" }).pipe(Effect.provide(layer)))
    await assert.rejects(() => readFile(lockFile, "utf8"))

    // A live lock of the same stage holds too: it expires within its lifetime after a crash.
    await writeFile(lockFile, heldBy("staging", Date.now() + 60_000))
    const ownStage = await Effect.runPromise(
      runStack(api, { cwd, mode: "apply" }).pipe(Effect.provide(layer), Effect.flip)
    )
    assert.equal(ownStage._tag, "@chr33s/effected-cf/StateLocked")
    await writeFile(lockFile, heldBy("staging", Date.now() - 1))
    await Effect.runPromise(runStack(api, { cwd, mode: "apply" }).pipe(Effect.provide(layer)))
    await assert.rejects(() => readFile(lockFile, "utf8"))
  })

  it("removes the root config 0.2 wrote when the Worker moves to a directory", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const layer = Layer.mergeAll(files(cwd), account(fake.client), stage)
    await writeFile(
      path.join(cwd, "cloudflare.config.ts"),
      '// Generated by @chr33s/effected-cf. Do not edit.\nexport default defineConfig({\n  worker: {\n    name: "shop-api-staging",\n  },\n})\n'
    )
    await Effect.runPromise(runStack(at("api"), { cwd, mode: "apply" }).pipe(Effect.provide(layer)))
    await assert.rejects(() => readFile(path.join(cwd, "cloudflare.config.ts"), "utf8"))
  })

  it("does not read a removed Worker that was only claimed", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const store = await Effect.runPromise(
      Effect.service(StateStore).pipe(Effect.provide(files(cwd)))
    )
    await Effect.runPromise(
      store.write(
        { app: "shop", stage: "staging" },
        [
          {
            kind: "worker",
            logicalName: "Api",
            physicalName: "shop-api-staging",
            cloudflareId: "shop-api-staging",
            propsHash: "x",
            status: "claimed"
          }
        ],
        undefined
      )
    )
    const failing: CloudflareApi = {
      ...fake.client,
      workers: {
        scripts: {
          ...fake.client.workers.scripts,
          deployments: {
            list: async () => {
              throw httpError(500)
            }
          }
        }
      }
    }
    await Effect.runPromise(
      runStack(Effect.void, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(failing), stage))
      )
    )
    assert.deepEqual(await readState(cwd), [])
  })

  it("takes the directory lock before changing anything", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    await mkdir(path.join(cwd, ".cloudflare"))
    await writeFile(
      path.join(cwd, ".cloudflare", "effected-cf.lock"),
      heldBy("production", Date.now() + 60_000)
    )
    const withCache = Effect.gen(function* () {
      const cache = yield* Cloudflare.KV.namespace("Cache")
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        bindings: { Cache: cache }
      })
    })
    const error = await Effect.runPromise(
      runStack(withCache, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(fake.client), stage)),
        Effect.flip
      )
    )
    assert.equal(error._tag, "@chr33s/effected-cf/StateLocked")
    assert.equal(fake.namespaces.size, 0)
  })

  it("records a moved Worker's config path even when Workers cannot be read", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    await Effect.runPromise(
      runStack(api, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(fake.client), stage))
      )
    )
    const denied: CloudflareApi = {
      ...fake.client,
      workers: {
        scripts: {
          ...fake.client.workers.scripts,
          deployments: {
            list: async () => {
              throw httpError(403, [10_000])
            }
          }
        }
      }
    }
    await Effect.runPromise(
      runStack(at("api"), { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(denied), stage))
      )
    )
    assert.equal((await workerEntry(cwd, "Api"))?.configFile, "api/cloudflare.config.ts")
  })

  it("writeConfig never takes over a directory an apply of its own stage holds", async () => {
    const cwd = await tempDir()
    await mkdir(path.join(cwd, ".cloudflare"))
    await writeFile(
      path.join(cwd, ".cloudflare", "effected-cf.lock"),
      heldBy("staging", Date.now() + 60_000)
    )
    const error = await Effect.runPromise(
      writeConfig(api, { cwd }).pipe(Effect.provide(Layer.merge(files(cwd), stage)), Effect.flip)
    )
    assert.equal(error._tag, "@chr33s/effected-cf/StateLocked")
    await assert.rejects(() => readFile(path.join(cwd, "cloudflare.config.ts"), "utf8"))
  })

  it("locks the directory a stale config is removed from", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const layer = Layer.mergeAll(files(cwd), account(fake.client), stage)
    await Effect.runPromise(
      runStack(at("shared"), { cwd, mode: "apply" }).pipe(Effect.provide(layer))
    )
    // Apply removed the empty .cloudflare it created for its lock.
    await assert.rejects(() => stat(path.join(cwd, "shared", ".cloudflare")))
    await mkdir(path.join(cwd, "shared", ".cloudflare"))
    await writeFile(
      path.join(cwd, "shared", ".cloudflare", "effected-cf.lock"),
      heldBy("production", Date.now() + 60_000)
    )
    const error = await Effect.runPromise(
      runStack(at("own"), { cwd, mode: "apply" }).pipe(Effect.provide(layer), Effect.flip)
    )
    assert.equal(error._tag, "@chr33s/effected-cf/StateLocked")
    assert.match(
      await readFile(path.join(cwd, "shared", "cloudflare.config.ts"), "utf8"),
      /shop-api-staging/
    )
  })

  it("applies external Workers when the token cannot list Durable Object classes", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const layer = (client: CloudflareApi) => Layer.mergeAll(files(cwd), account(client), stage)
    await Effect.runPromise(
      runStack(api, { cwd, mode: "apply" }).pipe(Effect.provide(layer(fake.client)))
    )
    fake.deploy("shop-api-staging")
    const noClasses: CloudflareApi = {
      ...fake.client,
      durableObjects: {
        namespaces: {
          // oxlint-disable-next-line require-yield -- the listing is refused before any page
          async *list() {
            throw httpError(403, [10_000])
          }
        }
      }
    }
    const { report } = await Effect.runPromise(
      runStack(api, { cwd, mode: "apply" }).pipe(Effect.provide(layer(noClasses)))
    )
    assert.equal(report.drifted.length, 1)
  })

  it("deletes without force when the live script exports no classes", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const layer = Layer.mergeAll(files(cwd), account(fake.client), stage)
    const withCounter = Effect.gen(function* () {
      const counter = yield* Cloudflare.DurableObject.of("Counter", { className: "Counter" })
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        bindings: { Counter: counter }
      })
    })
    await Effect.runPromise(
      runStack(withCounter, { cwd, mode: "apply" }).pipe(Effect.provide(layer))
    )
    fake.deploy("shop-api-staging")
    await Effect.runPromise(
      runStack(Effect.void, { cwd, mode: "apply", deleteDurableObjects: ["Api"] }).pipe(
        Effect.provide(layer)
      )
    )
    assert.deepEqual(fake.deleted, ["worker:shop-api-staging"])
    assert.deepEqual(fake.forced, [])
  })

  it("does not recreate a deleted directory or lock one it would not touch", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const layer = Layer.mergeAll(files(cwd), account(fake.client), stage)
    await Effect.runPromise(runStack(at("old"), { cwd, mode: "apply" }).pipe(Effect.provide(layer)))
    await rm(path.join(cwd, "old"), { recursive: true })
    await Effect.runPromise(runStack(at("new"), { cwd, mode: "apply" }).pipe(Effect.provide(layer)))
    await assert.rejects(() => stat(path.join(cwd, "old")))

    // Another stage's root config, and its lock, are not this stage's concern.
    const other = await tempDir()
    await writeFile(
      path.join(other, "cloudflare.config.ts"),
      '// Generated by @chr33s/effected-cf. Do not edit.\n    name: "shop-api-production",\n'
    )
    await mkdir(path.join(other, ".cloudflare"))
    await writeFile(
      path.join(other, ".cloudflare", "effected-cf.lock"),
      heldBy("production", Date.now() + 60_000)
    )
    await Effect.runPromise(
      runStack(at("apps/api"), { cwd: other, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(other), account(fake.client), stage))
      )
    )
    assert.match(await readFile(path.join(other, "cloudflare.config.ts"), "utf8"), /production/)
  })

  it("ignores a config path in state that leaves cwd", async () => {
    const cwd = await tempDir()
    const outside = await tempDir()
    const target = path.join(outside, "cloudflare.config.ts")
    await writeFile(
      target,
      '// Generated by @chr33s/effected-cf. Do not edit.\n    name: "shop-api-staging",\n'
    )
    const store = await Effect.runPromise(
      Effect.service(StateStore).pipe(Effect.provide(files(cwd)))
    )
    await Effect.runPromise(
      store.write(
        { app: "shop", stage: "staging" },
        [
          {
            kind: "worker",
            logicalName: "Api",
            physicalName: "shop-api-staging",
            cloudflareId: "shop-api-staging",
            propsHash: "x",
            status: "settled",
            configFile: path.relative(cwd, target)
          }
        ],
        undefined
      )
    )
    const fake = fakeApi()
    await Effect.runPromise(
      runStack(api, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(fake.client), stage))
      )
    )
    assert.match(await readFile(target, "utf8"), /shop-api-staging/)
  })

  it("never takes over a lock writeConfig of its own stage holds", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    await mkdir(path.join(cwd, ".cloudflare"))
    await writeFile(
      path.join(cwd, ".cloudflare", "effected-cf.lock"),
      JSON.stringify({
        owner: "shop/staging#write:other",
        expiresAt: Date.now() + 60_000,
        app: "shop",
        stage: "staging",
        kind: "write"
      })
    )
    const error = await Effect.runPromise(
      runStack(api, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(fake.client), stage)),
        Effect.flip
      )
    )
    assert.equal(error._tag, "@chr33s/effected-cf/StateLocked")
  })

  it("only warns about live classes of a Worker apply does not deploy", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const layer = Layer.mergeAll(files(cwd), account(fake.client), stage)
    await Effect.runPromise(runStack(api, { cwd, mode: "apply" }).pipe(Effect.provide(layer)))
    fake.deploy("shop-api-staging")
    fake.classes.push({ class: "Foo", script: "shop-api-staging" })
    const { report } = await Effect.runPromise(
      runStack(api, { cwd, mode: "apply" }).pipe(Effect.provide(layer))
    )
    assert.equal(report.drifted.length, 1)
  })

  it("removes the folders a directory lock created when apply fails", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const failing: CloudflareApi = {
      ...fake.client,
      kv: {
        namespaces: {
          ...fake.client.kv.namespaces,
          create: async () => {
            throw httpError(500)
          }
        }
      }
    }
    const stack = Effect.gen(function* () {
      const cache = yield* Cloudflare.KV.namespace("Cache")
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        directory: "apps/new",
        bindings: { Cache: cache }
      })
    })
    await Effect.runPromise(
      runStack(stack, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(failing), stage)),
        Effect.flip
      )
    )
    await assert.rejects(() => stat(path.join(cwd, "apps")))
  })

  it("writeConfig refuses a config that drops a class apply deployed, unless asked", async () => {
    const cwd = await tempDir()
    const store = await Effect.runPromise(
      Effect.service(StateStore).pipe(Effect.provide(files(cwd)))
    )
    await Effect.runPromise(
      store.write(
        { app: "shop", stage: "staging" },
        [
          {
            kind: "worker",
            logicalName: "Api",
            physicalName: "shop-api-staging",
            cloudflareId: "shop-api-staging",
            propsHash: "x",
            status: "settled",
            deployedBy: "apply",
            deployment: { id: "deployment-1", createdOn: new Date(0).toISOString() },
            durableObjects: ["Counter"]
          }
        ],
        undefined
      )
    )
    const managedApi = Cloudflare.Worker.of("Api", {
      entrypoint: "./src/index.ts",
      deploy: "apply"
    })
    const other = await tempDir()
    const error = await Effect.runPromise(
      writeConfig(managedApi, { cwd: other }).pipe(
        Effect.provide(Layer.merge(files(cwd), stage)),
        Effect.flip
      )
    )
    assert.equal(error._tag, "@chr33s/effected-cf/ResourceRejected")
    const written = await Effect.runPromise(
      writeConfig(managedApi, { cwd: other, deleteDurableObjects: ["Api"] }).pipe(
        Effect.provide(Layer.merge(files(cwd), stage))
      )
    )
    assert.deepEqual(written, ["cloudflare.config.ts"])
  })

  it("removes a moved config whose content changed while Workers could not be read", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    await Effect.runPromise(
      runStack(at("a"), { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(fake.client), stage))
      )
    )
    const denied: CloudflareApi = {
      ...fake.client,
      workers: {
        scripts: {
          ...fake.client.workers.scripts,
          deployments: {
            list: async () => {
              throw httpError(403, [10_000])
            }
          }
        }
      }
    }
    const withCache = Effect.gen(function* () {
      const cache = yield* Cloudflare.KV.namespace("Cache")
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        directory: "a",
        bindings: { Cache: cache }
      })
    })
    await Effect.runPromise(
      runStack(withCache, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(denied), stage))
      )
    )
    // A checkout may turn line endings into CRLF; the recorded hash still matches.
    const file = path.join(cwd, "a", "cloudflare.config.ts")
    await writeFile(file, (await readFile(file, "utf8")).replaceAll("\n", "\r\n"))
    await Effect.runPromise(
      runStack(at("b"), { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(fake.client), stage))
      )
    )
    await assert.rejects(() => readFile(file, "utf8"))
  })

  it("renews its own lock in place and reports another holder", async () => {
    const cwd = await tempDir()
    const file = path.join(cwd, "lock")
    const locks = await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const pathService = yield* Path.Path
        return fileLocks(fs, pathService)
      }).pipe(Effect.provide(NodeServices.layer))
    )
    await Effect.runPromise(locks.take(file, "me", Date.now() + 60_000))
    const renewed = await Effect.runPromise(locks.renew(file, "me", Date.now() + 60_000))
    assert.equal(renewed._tag, "None")
    assert.match(await readFile(file, "utf8"), /"owner":"me"/)
    const other = await Effect.runPromise(locks.renew(file, "you", Date.now() + 60_000))
    assert.equal(other._tag, "Some")
    // Taking its own lock again extends it in place.
    assert.equal(
      (await Effect.runPromise(locks.take(file, "me", Date.now() + 120_000)))._tag,
      "None"
    )
    assert.match(await readFile(file, "utf8"), /"owner":"me"/)
    // A lock about to expire is not renewed: someone may take it meanwhile.
    const soon = path.join(cwd, "soon")
    await Effect.runPromise(locks.take(soon, "me", Date.now() + 100))
    assert.equal(
      (await Effect.runPromise(locks.renew(soon, "me", Date.now() + 60_000)))._tag,
      "Some"
    )
  })

  it("leaves an unchanged config untouched", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const layer = Layer.mergeAll(files(cwd), account(fake.client), stage)
    await Effect.runPromise(runStack(api, { cwd, mode: "apply" }).pipe(Effect.provide(layer)))
    const file = path.join(cwd, "cloudflare.config.ts")
    const before = (await stat(file)).mtimeMs
    await setTimeout(20)
    await Effect.runPromise(runStack(api, { cwd, mode: "apply" }).pipe(Effect.provide(layer)))
    assert.equal((await stat(file)).mtimeMs, before)
  })

  it("removes a config writeConfig rewrote when its Worker moves", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const layer = Layer.mergeAll(files(cwd), account(fake.client), stage)
    await Effect.runPromise(runStack(at("a"), { cwd, mode: "apply" }).pipe(Effect.provide(layer)))
    const withCron = Effect.gen(function* () {
      const hourly = yield* Cloudflare.Cron.of("Hourly", { schedule: "0 * * * *" })
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        directory: "a",
        crons: [hourly]
      })
    })
    await Effect.runPromise(
      writeConfig(withCron, { cwd }).pipe(Effect.provide(Layer.merge(files(cwd), stage)))
    )
    await Effect.runPromise(runStack(at("b"), { cwd, mode: "apply" }).pipe(Effect.provide(layer)))
    await assert.rejects(() => readFile(path.join(cwd, "a", "cloudflare.config.ts"), "utf8"))
  })

  it("claims its own expired lock like any other", async () => {
    const cwd = await tempDir()
    const file = path.join(cwd, "lock")
    const locks = await Effect.runPromise(
      Effect.gen(function* () {
        return fileLocks(yield* FileSystem.FileSystem, yield* Path.Path)
      }).pipe(Effect.provide(NodeServices.layer))
    )
    await writeFile(file, JSON.stringify({ owner: "me", expiresAt: Date.now() - 1 }))
    assert.equal(
      (await Effect.runPromise(locks.take(file, "me", Date.now() + 60_000)))._tag,
      "None"
    )
    assert.match(await readFile(file, "utf8"), /"owner":"me"/)
  })

  it("keeps every JavaScript line terminator out of generated comments", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const stack = Effect.gen(function* () {
      const gateway = yield* Cloudflare.Pipelines.pipeline("Gw")
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        bindings: { ["Bad\u2028Name\u2029Here"]: gateway }
      })
    })
    await Effect.runPromise(
      runStack(stack, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(fake.client), stage))
      )
    )
    const config = await readFile(path.join(cwd, "cloudflare.config.ts"), "utf8")
    assert.equal(/[\u2028\u2029]/.test(config), false)
    assert.match(config, /Not emitted: Bad Name Here \(pipeline\)/)
  })

  it("treats a directory lock it cannot read as held", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    await mkdir(path.join(cwd, ".cloudflare"))
    await writeFile(path.join(cwd, ".cloudflare", "effected-cf.lock"), "{ not a lock")
    const error = await Effect.runPromise(
      runStack(api, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(fake.client), stage)),
        Effect.flip
      )
    )
    assert.equal(error._tag, "@chr33s/effected-cf/StateLocked")
  })

  it("takes over an empty lock file, and holds one it cannot read until a day after it was written", async () => {
    const cwd = await tempDir()
    const file = path.join(cwd, "lock")
    const locks = await Effect.runPromise(
      Effect.gen(function* () {
        return fileLocks(yield* FileSystem.FileSystem, yield* Path.Path)
      }).pipe(Effect.provide(NodeServices.layer))
    )
    await writeFile(file, "")
    assert.equal(
      (await Effect.runPromise(locks.take(file, "me", Date.now() + 60_000)))._tag,
      "None"
    )
    await writeFile(file, "{ not a lock")
    const held = await Effect.runPromise(locks.take(file, "me", Date.now() + 60_000))
    assert.ok(Option.exists(held, (lock) => lock.expiresAt > Date.now() + 86_000_000))
    const old = new Date(Date.now() - 86_400_000 - 60_000)
    await utimes(file, old, old)
    assert.equal(
      (await Effect.runPromise(locks.take(file, "me", Date.now() + 60_000)))._tag,
      "None"
    )
    assert.deepEqual(
      (await readdir(cwd)).filter((name) => name.endsWith(".old")),
      []
    )
  })

  it("normalizes configDirectory and deduplicates equivalent directory locks", async () => {
    const cwd = await tempDir()
    assert.equal(configDirectory("./api/cloudflare.config.ts"), "api")
    assert.equal(configDirectory(String.raw`api\sub\cloudflare.config.ts`), "api/sub")
    await Effect.runPromise(
      lockDirectories(cwd, ["api", "./api", "api/."], {
        app: "shop",
        stage: "staging",
        owner: "me",
        kind: "apply",
        ttlMillis: 60_000
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )
    const removed = await Effect.runPromise(
      removeStaleConfigs(cwd, [{ file: "../outside.ts", physicalName: "x" }], []).pipe(
        Effect.provide(NodeServices.layer)
      )
    )
    assert.equal(removed.length, 0)
  })
})
