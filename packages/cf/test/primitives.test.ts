import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Effect, Layer } from "effect"
import { Cloudflare } from "../src/cloudflare.ts"
import { resourceKinds } from "../src/resource.ts"
import { runStack } from "../src/stack.ts"
import { Stage } from "../src/stage.ts"
import { files } from "./fake-api.ts"

describe("primitives", () => {
  it("records every Cloudflare primitive once", async () => {
    const program = Effect.gen(function* () {
      const uploads = yield* Cloudflare.R2.bucket("Uploads")
      const db = yield* Cloudflare.D1.database("AppDB", { migrations: "./migrations" })
      const cache = yield* Cloudflare.KV.namespace("Cache")
      const jobs = yield* Cloudflare.Queues.queue("Jobs", { messageRetentionSeconds: 3600 })
      const pg = yield* Cloudflare.Hyperdrive.of("Pg", {
        origin: "postgres://user:secret@db.internal:5432/app"
      })
      const events = yield* Cloudflare.Pipelines.pipeline("Events")
      const warehouse = yield* Cloudflare.Iceberg.catalog("Warehouse", { warehouse: uploads })
      const docs = yield* Cloudflare.Vectorize.index("Docs", {
        dimensions: 768,
        metric: "cosine"
      })
      const requests = yield* Cloudflare.AnalyticsEngine.dataset("Requests")
      const repos = yield* Cloudflare.Artifacts.namespace("Repos")
      const ai = yield* Cloudflare.Ai.of("Ai")
      const gateway = yield* Cloudflare.AiGateway.of("Gateway")
      const counter = yield* Cloudflare.DurableObject.of("Counter", {
        className: "Counter",
        sqlite: true
      })
      const job = yield* Cloudflare.Workflow.of("Job", { className: "Job" })
      const sandbox = yield* Cloudflare.Container.of("Sandbox", {
        className: "Sandbox",
        image: "./Dockerfile",
        maxInstances: 2
      })
      const limiter = yield* Cloudflare.RateLimit.of("Limiter", {
        namespaceId: "1001",
        limit: 100,
        period: 60
      })
      const browser = yield* Cloudflare.Browser.of("Browser")
      const loader = yield* Cloudflare.WorkerLoader.of("Loader")
      const customers = yield* Cloudflare.DispatchNamespace.of("Customers")
      const images = yield* Cloudflare.Images.of("Images")
      const mail = yield* Cloudflare.Email.of("Mail", { destinationAddress: "ops@example.com" })
      const web = yield* Cloudflare.Assets.of("Web", { directory: "./dist" })
      const route = yield* Cloudflare.Route.of("ApiRoute", {
        pattern: "api.example.com/*",
        zone: "example.com"
      })
      const hourly = yield* Cloudflare.Cron.of("Hourly", { schedule: "0 * * * *" })
      const token = yield* Cloudflare.Secret.of("ApiToken")
      const version = yield* Cloudflare.VersionMetadata.of("Version")
      const tail = yield* Cloudflare.Worker.of("Tail", {
        entrypoint: "./src/index.ts",
        directory: "workers/tail"
      })
      const api = yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        bindings: {
          Uploads: uploads,
          DB: db,
          Cache: cache,
          Jobs: jobs,
          Pg: pg,
          Counter: counter,
          Job: job,
          Sandbox: sandbox,
          Limiter: limiter,
          Version: version
        },
        assets: web,
        crons: [hourly],
        routes: [route],
        secrets: [token],
        tail
      })
      return {
        uploads,
        db,
        jobs,
        pg,
        warehouse,
        docs,
        counter,
        sandbox,
        mail,
        token,
        api,
        events,
        requests,
        repos,
        ai,
        gateway,
        browser,
        loader,
        customers,
        images,
        cache
      }
    })

    const { resources, result } = await Effect.runPromise(
      runStack(program).pipe(
        Effect.provide(Layer.mergeAll(files("."), Stage.layer({ app: "shop", name: "staging" })))
      )
    )

    const declared = new Set(resources.map((resource) => resource.kind))
    for (const kind of resourceKinds) {
      assert.equal(declared.has(kind), true, kind)
    }
    assert.equal(declared.size, resourceKinds.length)
    assert.equal(result.db.props.migrations, "./migrations")
    assert.equal(result.jobs.props.messageRetentionSeconds, 3600)
    assert.equal(result.pg.props.origin, "postgres://user:secret@db.internal:5432/app")
    assert.equal(result.warehouse.props.warehouse, result.uploads)
    assert.equal(result.docs.props.metric, "cosine")
    assert.equal(result.counter.props.sqlite, true)
    assert.equal(result.sandbox.props.maxInstances, 2)
    assert.equal(result.mail.props.destinationAddress, "ops@example.com")
    assert.deepEqual(result.token.props, {})
    assert.equal(result.api.props.bindings["Cache"], result.cache)
    assert.equal(result.api.props.crons?.[0]?.props.schedule, "0 * * * *")
    assert.equal(result.api.props.routes?.[0]?.props.pattern, "api.example.com/*")
    assert.equal(result.api.props.secrets?.[0], result.token)
    assert.equal(result.api.props.tail?.logicalName, "Tail")
    assert.equal(result.api.props.assets?.props.directory, "./dist")
  })
})
