import assert from "node:assert/strict"
import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { Effect, Layer, Predicate } from "effect"
import { Cloudflare } from "../src/cloudflare.ts"
import type { CorsRule, LifecycleRule } from "../src/cloudflare.ts"
import type { CloudflareApi } from "../src/client.ts"
import { ConfigMismatch, ImmutableProp } from "../src/errors.ts"
import { runStack } from "../src/stack.ts"
import { Stage } from "../src/stage.ts"
import { account, fakeApi, files, httpError } from "./fake-api.ts"

const stage = Stage.layer({ app: "shop", name: "staging" })

const tempDir = () => mkdtemp(path.join(tmpdir(), "effected-cf-"))

/** `wrap` replaces parts of the fake client, such as a call that should fail. */
const setup = async (wrap: (client: CloudflareApi) => CloudflareApi = (client) => client) => {
  const cwd = await tempDir()
  const api = fakeApi()
  const layer = Layer.mergeAll(files(cwd), account(wrap(api.client)), stage)
  const apply = <A, E, R>(program: Effect.Effect<A, E, R>, mode: "plan" | "apply" = "apply") =>
    runStack(program, { cwd, mode }).pipe(Effect.provide(layer))
  return { cwd, api, apply }
}

const rule = (origin: string): CorsRule => ({
  allowed: {
    methods: ["GET", "PUT", "HEAD"],
    origins: [origin],
    headers: ["content-type", "x-amz-*"]
  },
  exposeHeaders: ["ETag"],
  maxAgeSeconds: 3600
})

const accountFailure = (error: { readonly _tag: string }) =>
  Predicate.isTagged(error, "@chr33s/effected-cf/AccountOperationFailed") &&
  Predicate.hasProperty(error, "reason")
    ? error.reason
    : undefined

describe("vectorize", () => {
  it("creates the index on apply, binds it, and deletes it once removed", async () => {
    const { cwd, api, apply } = await setup()
    const stack = Effect.gen(function* () {
      const docs = yield* Cloudflare.Vectorize.index("Docs", { dimensions: 768, metric: "cosine" })
      yield* Cloudflare.Worker.of("Api", { entrypoint: "./src/index.ts", bindings: { Docs: docs } })
    })
    const planned = await Effect.runPromise(apply(stack, "plan"))
    assert.equal(planned.report.created, 1)
    assert.equal(api.indexes.size, 0)

    const { report } = await Effect.runPromise(apply(stack))
    assert.equal(report.created, 1)
    assert.deepEqual(api.indexes.get("shop-docs-staging")?.config, {
      dimensions: 768,
      metric: "cosine"
    })
    const config = await readFile(path.join(cwd, "cloudflare.config.ts"), "utf8")
    assert.match(config, /Docs: bindings\.vectorize\(\{ name: "shop-docs-staging" \}\),/)

    const again = await Effect.runPromise(apply(stack))
    assert.deepEqual([again.report.created, again.report.updated, again.report.deleted], [0, 0, 0])

    const removed = await Effect.runPromise(
      apply(Cloudflare.Worker.of("Api", { entrypoint: "./src/index.ts" }))
    )
    assert.equal(removed.report.deleted, 1)
    assert.equal(api.indexes.size, 0)
    assert.equal(api.deleted.includes("vectorize:shop-docs-staging"), true)
  })

  it("refuses to change dimensions or metric", async () => {
    const { api, apply } = await setup()
    await Effect.runPromise(
      apply(Cloudflare.Vectorize.index("Docs", { dimensions: 768, metric: "cosine" }))
    )
    const error = await Effect.runPromise(
      apply(
        Cloudflare.Vectorize.index("Docs", { dimensions: 1024, metric: "cosine" }),
        "plan"
      ).pipe(Effect.flip)
    )
    assert.deepEqual(accountFailure(error), new ImmutableProp({ prop: "indexConfig" }))
    assert.equal(api.indexes.get("shop-docs-staging")?.config.dimensions, 768)
  })

  it("adopts an index only when its config matches", async () => {
    const { api, apply } = await setup()
    await api.client.vectorize.indexes.create({
      account_id: "account",
      name: "shop-docs-staging",
      config: { dimensions: 384, metric: "euclidean" }
    })
    const refusedDeclaration = await Effect.runPromise(
      apply(Cloudflare.Vectorize.index("Docs", { dimensions: 384, metric: "euclidean" })).pipe(
        Effect.flip
      )
    )
    assert.equal(refusedDeclaration._tag, "@chr33s/effected-cf/ResourceRejected")

    const mismatch = await Effect.runPromise(
      apply(
        Cloudflare.Vectorize.index("Docs", { dimensions: 768, metric: "euclidean", adopt: true })
      ).pipe(Effect.flip)
    )
    assert.deepEqual(
      accountFailure(mismatch),
      new ConfigMismatch({
        physicalName: "shop-docs-staging",
        declared: "768 dimensions and metric euclidean",
        found: "384 dimensions and metric euclidean"
      })
    )

    const { report } = await Effect.runPromise(
      apply(
        Cloudflare.Vectorize.index("Docs", { dimensions: 384, metric: "euclidean", adopt: true })
      )
    )
    assert.equal(report.created, 0)
    assert.equal(api.indexes.size, 1)
  })

  it("refuses to adopt an index whose config Cloudflare does not report", async () => {
    const { api, apply } = await setup((client) => ({
      ...client,
      vectorize: {
        indexes: {
          ...client.vectorize.indexes,
          async *list(params, options) {
            for await (const index of client.vectorize.indexes.list(params, options)) {
              // The fake always names its indexes.
              yield { name: index.name ?? "" }
            }
          }
        }
      }
    }))
    await api.client.vectorize.indexes.create({
      account_id: "account",
      name: "shop-docs-staging",
      config: { dimensions: 384, metric: "euclidean" }
    })
    const error = await Effect.runPromise(
      apply(
        Cloudflare.Vectorize.index("Docs", { dimensions: 768, metric: "cosine", adopt: true })
      ).pipe(Effect.flip)
    )
    assert.equal(Predicate.isTagged(accountFailure(error), "ConfigMismatch"), true)
  })

  it("rejects dimensions that are not a positive integer", async () => {
    const { apply } = await setup()
    for (const dimensions of [0, -3, 1.5]) {
      const error = await Effect.runPromise(
        apply(Cloudflare.Vectorize.index("Docs", { dimensions, metric: "cosine" }), "plan").pipe(
          Effect.flip
        )
      )
      assert.equal(error._tag, "@chr33s/effected-cf/ResourceRejected")
    }
  })
})

describe("R2 CORS", () => {
  it("puts rules on create, replaces them on change, and clears them once removed", async () => {
    const { api, apply } = await setup()
    const first = rule("https://staging.example.com")
    const created = await Effect.runPromise(apply(Cloudflare.R2.bucket("Media", { cors: [first] })))
    assert.equal(created.report.created, 1)
    assert.deepEqual(api.cors.get("shop-media-staging"), [first])

    const unchanged = await Effect.runPromise(
      apply(Cloudflare.R2.bucket("Media", { cors: [first] }))
    )
    assert.equal(unchanged.report.updated, 0)

    const second = rule("https://app.example.com")
    const changed = await Effect.runPromise(
      apply(Cloudflare.R2.bucket("Media", { cors: [second] }))
    )
    assert.equal(changed.report.updated, 1)
    assert.deepEqual(api.cors.get("shop-media-staging"), [second])

    const cleared = await Effect.runPromise(apply(Cloudflare.R2.bucket("Media")))
    assert.equal(cleared.report.updated, 1)
    assert.equal(api.cors.has("shop-media-staging"), false)

    const quiet = await Effect.runPromise(apply(Cloudflare.R2.bucket("Media", { cors: [] })))
    assert.equal(quiet.report.updated, 0)
  })

  it("records a created bucket whose rules failed, then deletes it once removed", async () => {
    let failing = true
    const { cwd, api, apply } = await setup((client) => ({
      ...client,
      r2: {
        buckets: {
          ...client.r2.buckets,
          cors: {
            ...client.r2.buckets.cors,
            update: async (name, params, options) => {
              if (failing) {
                throw httpError(400, [10_040])
              }
              return client.r2.buckets.cors.update(name, params, options)
            }
          }
        }
      }
    }))
    const declared = rule("https://app.example.com")
    const failed = await Effect.runPromise(
      apply(Cloudflare.R2.bucket("Media", { cors: [declared] })).pipe(Effect.flip)
    )
    assert.equal(failed._tag, "@chr33s/effected-cf/AccountOperationFailed")
    const state = await readFile(path.join(cwd, ".effected-cf", "shop", "staging.json"), "utf8")
    assert.doesNotMatch(state, /"pending"/)
    assert.match(state, /"cloudflareId": ?"shop-media-staging"/)

    failing = false
    const retried = await Effect.runPromise(
      apply(Cloudflare.R2.bucket("Media", { cors: [declared] }))
    )
    assert.equal(retried.report.updated, 1)
    assert.deepEqual(api.cors.get("shop-media-staging"), [declared])

    failing = true
    await Effect.runPromise(
      apply(Cloudflare.R2.bucket("Other", { cors: [declared] })).pipe(Effect.flip)
    )
    const removed = await Effect.runPromise(apply(Effect.void))
    assert.equal(removed.report.deleted, 2)
    assert.equal(api.buckets.size, 0)
  })

  it("fails to clear rules on a bucket deleted outside apply", async () => {
    const { api, apply } = await setup()
    await Effect.runPromise(
      apply(Cloudflare.R2.bucket("Media", { cors: [rule("https://app.example.com")] }))
    )
    api.buckets.delete("shop-media-staging")
    const error = await Effect.runPromise(apply(Cloudflare.R2.bucket("Media")).pipe(Effect.flip))
    assert.equal(error._tag, "@chr33s/effected-cf/AccountOperationFailed")
  })

  it("plans no change for a bucket applied before CORS existed", async () => {
    const { cwd, apply } = await setup()
    await Effect.runPromise(apply(Cloudflare.R2.bucket("Media")))
    const state = await readFile(path.join(cwd, ".effected-cf", "shop", "staging.json"), "utf8")
    assert.match(state, /"propsHash": ?"\{\\"locationHint\\":null\}"/)
    const { report } = await Effect.runPromise(apply(Cloudflare.R2.bucket("Media"), "plan"))
    assert.equal(report.updated, 0)
  })

  it("still refuses a locationHint change alongside a CORS change", async () => {
    const { apply } = await setup()
    await Effect.runPromise(apply(Cloudflare.R2.bucket("Media", { locationHint: "weur" })))
    const error = await Effect.runPromise(
      apply(
        Cloudflare.R2.bucket("Media", { locationHint: "enam", cors: [rule("https://a.example")] }),
        "plan"
      ).pipe(Effect.flip)
    )
    assert.deepEqual(accountFailure(error), new ImmutableProp({ prop: "locationHint" }))
  })

  it("applies declared rules when adopting a bucket", async () => {
    const { api, apply } = await setup()
    await api.client.r2.buckets.create({ account_id: "account", name: "shop-media-staging" })
    const declared = rule("https://app.example.com")
    await Effect.runPromise(apply(Cloudflare.R2.bucket("Media", { adopt: true, cors: [declared] })))
    assert.deepEqual(api.cors.get("shop-media-staging"), [declared])
  })

  it("rejects a rule without methods or origins", async () => {
    const { apply } = await setup()
    const invalid: ReadonlyArray<CorsRule> = [
      { allowed: { methods: [], origins: ["https://a.example"] } },
      { allowed: { methods: ["GET"], origins: [] } },
      { allowed: { methods: ["GET"], origins: ["https://a.example"] }, maxAgeSeconds: 90_000 }
    ]
    for (const cors of invalid) {
      const error = await Effect.runPromise(
        apply(Cloudflare.R2.bucket("Media", { cors: [cors] }), "plan").pipe(Effect.flip)
      )
      assert.equal(error._tag, "@chr33s/effected-cf/ResourceRejected")
    }
  })
})

describe("config bindings", () => {
  it("emits workflows, worker loader, analytics engine, AI Gateway, and artifacts", async () => {
    const { cwd, apply } = await setup()
    const stack = Effect.gen(function* () {
      const release = yield* Cloudflare.Workflow.of("Release", { className: "ReleaseWorkflow" })
      const index = yield* Cloudflare.Workflow.of("IndexBuild", { className: "IndexBuildWorkflow" })
      const counter = yield* Cloudflare.DurableObject.of("Counter", {
        className: "Counter",
        sqlite: true
      })
      const loader = yield* Cloudflare.WorkerLoader.of("Loader")
      const analytics = yield* Cloudflare.AnalyticsEngine.dataset("Analytics", {
        dataset: "analytics"
      })
      const requests = yield* Cloudflare.AnalyticsEngine.dataset("Requests")
      const gateway = yield* Cloudflare.AiGateway.of("Gateway", { id: "shop-staging-ai-gateway" })
      const fallback = yield* Cloudflare.AiGateway.of("Fallback")
      const repos = yield* Cloudflare.Artifacts.namespace("Repos")
      const glue = yield* Cloudflare.Artifacts.namespace("Glue", { namespace: "glue" })
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        bindings: {
          RELEASE_WORKFLOW: release,
          INDEX_BUILD_WORKFLOW: index,
          COUNTER: counter,
          LOADER: loader,
          ANALYTICS_ENGINE: analytics,
          REQUESTS: requests,
          AI_GATEWAY_ID: gateway,
          FALLBACK_GATEWAY_ID: fallback,
          ARTIFACTS: repos,
          GLUE: glue
        }
      })
    })
    await Effect.runPromise(apply(stack))
    const config = await readFile(path.join(cwd, "cloudflare.config.ts"), "utf8")
    assert.match(config, /^import \{ defineConfig, bindings, exports \} from "cf\/config"$/m)
    assert.doesNotMatch(config, /Not emitted/)
    const exportsBlock = [
      "    exports: {",
      '      Counter: exports.durableObject({ storage: "sqlite" }),',
      '      IndexBuildWorkflow: exports.workflow({ name: "shop-indexbuild-staging" }),',
      '      ReleaseWorkflow: exports.workflow({ name: "shop-release-staging" }),',
      "    },"
    ].join("\n")
    assert.equal(config.includes(exportsBlock), true)
    for (const line of [
      'RELEASE_WORKFLOW: bindings.workflow({ name: "shop-release-staging", worker: "shop-api-staging", exportName: "ReleaseWorkflow" }),',
      "LOADER: bindings.workerLoader(),",
      'ANALYTICS_ENGINE: bindings.analyticsEngineDataset({ name: "analytics" }),',
      'REQUESTS: bindings.analyticsEngineDataset({ name: "shop-requests-staging" }),',
      'AI_GATEWAY_ID: bindings.text("shop-staging-ai-gateway"),',
      'FALLBACK_GATEWAY_ID: bindings.text("shop-fallback-staging"),',
      'ARTIFACTS: bindings.artifacts({ namespace: "shop-repos-staging" }),',
      'GLUE: bindings.artifacts({ namespace: "glue" }),'
    ]) {
      assert.equal(config.includes(`      ${line}\n`), true, line)
    }
  })

  it("rejects a bound name Cloudflare will not accept, checking the override when there is one", async () => {
    const { apply } = await setup()
    const invalid = [
      Cloudflare.Workflow.of("Release Flow", { className: "ReleaseWorkflow" }).pipe(Effect.asVoid),
      Cloudflare.AnalyticsEngine.dataset("Requests", { dataset: "bad name" }).pipe(Effect.asVoid),
      Cloudflare.Artifacts.namespace("Repos.v2").pipe(Effect.asVoid),
      Cloudflare.AiGateway.of("Gateway", { id: "gw/1" }).pipe(Effect.asVoid)
    ]
    for (const declaration of invalid) {
      const error = await Effect.runPromise(apply(declaration, "plan").pipe(Effect.flip))
      assert.equal(error._tag, "@chr33s/effected-cf/ResourceRejected")
    }
    const overridden = await Effect.runPromise(
      apply(Cloudflare.Artifacts.namespace("Repos.v2", { namespace: "repos" }), "plan")
    )
    assert.equal(overridden.resources.length, 1)
  })

  it("binds a workflow from another Worker to the Worker that exports it", async () => {
    const { cwd, apply } = await setup()
    const stack = Effect.gen(function* () {
      const release = yield* Cloudflare.Workflow.of("Release", {
        className: "ReleaseWorkflow",
        worker: "Jobs"
      })
      yield* Cloudflare.Worker.of("Jobs", {
        entrypoint: "./src/index.ts",
        directory: "jobs",
        bindings: { RELEASE: release }
      })
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        directory: "api",
        bindings: { RELEASE: release }
      })
    })
    await Effect.runPromise(apply(stack))
    const api = await readFile(path.join(cwd, "api", "cloudflare.config.ts"), "utf8")
    const jobs = await readFile(path.join(cwd, "jobs", "cloudflare.config.ts"), "utf8")
    const binding =
      'RELEASE: bindings.workflow({ name: "shop-release-staging", worker: "shop-jobs-staging", exportName: "ReleaseWorkflow" })'
    assert.equal(api.includes(binding), true)
    assert.equal(jobs.includes(binding), true)
    assert.doesNotMatch(api, /exports\.workflow/)
    assert.match(jobs, /ReleaseWorkflow: exports\.workflow\(\{ name: "shop-release-staging" \}\)/)
  })

  it("refuses a workflow bound by two Workers without worker, or clashing with a class", async () => {
    const { apply } = await setup()
    const ambiguous = Effect.gen(function* () {
      const release = yield* Cloudflare.Workflow.of("Release", { className: "ReleaseWorkflow" })
      yield* Cloudflare.Worker.of("Jobs", {
        entrypoint: "./src/index.ts",
        directory: "jobs",
        bindings: { RELEASE: release }
      })
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        directory: "api",
        bindings: { RELEASE: release }
      })
    })
    const first = await Effect.runPromise(apply(ambiguous, "plan").pipe(Effect.flip))
    assert.equal(first._tag, "@chr33s/effected-cf/InvalidInput")
    assert.match(first.message, /Set worker on Workflow\.of/)

    const clash = Effect.gen(function* () {
      const flow = yield* Cloudflare.Workflow.of("Flow", { className: "Shared" })
      const object = yield* Cloudflare.DurableObject.of("Object", { className: "Shared" })
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        bindings: { FLOW: flow, OBJECT: object }
      })
    })
    const second = await Effect.runPromise(apply(clash, "plan").pipe(Effect.flip))
    assert.equal(second._tag, "@chr33s/effected-cf/InvalidInput")

    const twice = Effect.gen(function* () {
      const a = yield* Cloudflare.Workflow.of("A", { className: "Shared" })
      const b = yield* Cloudflare.Workflow.of("B", { className: "Shared" })
      yield* Cloudflare.Worker.of("Api", { entrypoint: "./src/index.ts", bindings: { A: a, B: b } })
    })
    const third = await Effect.runPromise(apply(twice, "plan").pipe(Effect.flip))
    assert.equal(third._tag, "@chr33s/effected-cf/InvalidInput")
  })
})

const retentionRule = (days: number): LifecycleRule => ({
  id: "retention",
  enabled: true,
  conditions: { prefix: "" },
  deleteObjectsTransition: { condition: { type: "Age", maxAge: days * 86_400 } }
})

describe("R2 lifecycle", () => {
  it("puts rules on create, replaces them on change, and clears them once removed", async () => {
    const { api, apply } = await setup()
    const first = retentionRule(365)
    const created = await Effect.runPromise(
      apply(Cloudflare.R2.bucket("Evidence", { lifecycle: [first] }))
    )
    assert.equal(created.report.created, 1)
    assert.deepEqual(api.lifecycle.get("shop-evidence-staging"), [first])

    const again = await Effect.runPromise(
      apply(Cloudflare.R2.bucket("Evidence", { lifecycle: [first] }))
    )
    assert.equal(again.report.updated, 0)

    const second = retentionRule(90)
    const updated = await Effect.runPromise(
      apply(Cloudflare.R2.bucket("Evidence", { lifecycle: [second] }))
    )
    assert.equal(updated.report.updated, 1)
    assert.deepEqual(api.lifecycle.get("shop-evidence-staging"), [second])

    const cleared = await Effect.runPromise(apply(Cloudflare.R2.bucket("Evidence")))
    assert.equal(cleared.report.updated, 1)
    assert.equal(api.lifecycle.has("shop-evidence-staging"), false)

    const quiet = await Effect.runPromise(
      apply(Cloudflare.R2.bucket("Evidence", { lifecycle: [] }))
    )
    assert.equal(quiet.report.updated, 0)
  })

  it("records a created bucket whose lifecycle update failed, then puts the rules on retry", async () => {
    let fail = true
    const { api, apply } = await setup((client) => ({
      ...client,
      r2: {
        buckets: {
          ...client.r2.buckets,
          lifecycle: {
            update: (name, params, options) =>
              fail
                ? Promise.reject(httpError(500))
                : client.r2.buckets.lifecycle.update(name, params, options)
          }
        }
      }
    }))
    const declared = retentionRule(30)
    const error = await Effect.runPromise(
      apply(Cloudflare.R2.bucket("Evidence", { lifecycle: [declared] })).pipe(Effect.flip)
    )
    assert.equal(error._tag, "@chr33s/effected-cf/AccountOperationFailed")
    assert.equal(api.buckets.has("shop-evidence-staging"), true)
    assert.equal(api.lifecycle.has("shop-evidence-staging"), false)

    fail = false
    const repaired = await Effect.runPromise(
      apply(Cloudflare.R2.bucket("Evidence", { lifecycle: [declared] }))
    )
    assert.equal(repaired.report.updated, 1)
    assert.deepEqual(api.lifecycle.get("shop-evidence-staging"), [declared])
  })

  it("applies declared lifecycle rules when adopting a bucket and rejects invalid maxAge", async () => {
    const { api, apply } = await setup()
    await api.client.r2.buckets.create({ account_id: "account", name: "shop-evidence-staging" })
    const declared = retentionRule(365)
    await Effect.runPromise(
      apply(Cloudflare.R2.bucket("Evidence", { adopt: true, lifecycle: [declared] }))
    )
    assert.deepEqual(api.lifecycle.get("shop-evidence-staging"), [declared])

    const invalid = await Effect.runPromise(
      apply(Cloudflare.R2.bucket("Bad", { lifecycle: [retentionRule(0)] }), "plan").pipe(
        Effect.flip
      )
    )
    assert.equal(invalid._tag, "@chr33s/effected-cf/ResourceRejected")
  })
})

describe("Hyperdrive caching", () => {
  const origin = "postgres://app:secret@db.example.com:5432/shop"

  it("creates with caching settings, updates them in place, and keeps existing hashes stable", async () => {
    const { api, apply } = await setup()
    const created = await Effect.runPromise(
      apply(Cloudflare.Hyperdrive.of("Db", { origin, caching: { disabled: true } }))
    )
    assert.equal(created.report.created, 1)
    assert.deepEqual(api.configs.get("hyperdrive-shop-db-staging")?.caching, { disabled: true })

    const again = await Effect.runPromise(
      apply(Cloudflare.Hyperdrive.of("Db", { origin, caching: { disabled: true } }))
    )
    assert.equal(again.report.updated, 0)

    const updated = await Effect.runPromise(
      apply(
        Cloudflare.Hyperdrive.of("Db", {
          origin,
          caching: { disabled: false, maxAge: 120, staleWhileRevalidate: 30 }
        })
      )
    )
    assert.equal(updated.report.updated, 1)
    assert.deepEqual(api.configs.get("hyperdrive-shop-db-staging")?.caching, {
      disabled: false,
      max_age: 120,
      stale_while_revalidate: 30
    })

    const reset = await Effect.runPromise(apply(Cloudflare.Hyperdrive.of("Db", { origin })))
    assert.equal(reset.report.updated, 1)
    assert.equal(api.configs.get("hyperdrive-shop-db-staging")?.caching, undefined)

    const stable = await Effect.runPromise(
      apply(Cloudflare.Hyperdrive.of("Db", { origin }), "plan")
    )
    assert.equal(stable.report.updated, 0)

    const invalid = await Effect.runPromise(
      apply(Cloudflare.Hyperdrive.of("Bad", { origin, caching: { maxAge: -1 } }), "plan").pipe(
        Effect.flip
      )
    )
    assert.equal(invalid._tag, "@chr33s/effected-cf/ResourceRejected")
  })
})

describe("worker settings and containers", () => {
  it("emits vars, versionMetadata, compatibilityFlags, workersDev, previewUrls, and domains", async () => {
    const { cwd, apply } = await setup()
    const stack = Effect.gen(function* () {
      const version = yield* Cloudflare.VersionMetadata.of("Version")
      const token = yield* Cloudflare.Secret.of("API_TOKEN")
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        compatibilityFlags: ["nodejs_compat"],
        workersDev: false,
        previewUrls: true,
        domains: [
          "shop.example",
          { hostname: "www.shop.example", production: true, previews: false }
        ],
        bindings: { CF_VERSION_METADATA: version },
        vars: { ENVIRONMENT: "staging", ORIGIN: "https://staging.shop.example" },
        secrets: [token]
      })
    })
    await Effect.runPromise(apply(stack))
    const config = await readFile(path.join(cwd, "cloudflare.config.ts"), "utf8")
    for (const line of [
      '    compatibilityFlags: ["nodejs_compat"],',
      "    workersDev: false,",
      "    previewUrls: true,",
      '    domains: ["shop.example",{"hostname":"www.shop.example","production":true,"previews":false}],',
      "      CF_VERSION_METADATA: bindings.versionMetadata(),",
      '      ENVIRONMENT: bindings.text("staging"),',
      '      ORIGIN: bindings.text("https://staging.shop.example"),',
      "      API_TOKEN: bindings.secret(),"
    ]) {
      assert.equal(config.includes(`${line}\n`), true, line)
    }
  })

  it("rejects duplicate env keys across bindings, vars, and secrets, and invalid custom domains", async () => {
    const { apply } = await setup()
    const varClash = Effect.gen(function* () {
      const version = yield* Cloudflare.VersionMetadata.of("Version")
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        bindings: { ENV: version },
        vars: { ENV: "staging" }
      })
    })
    const first = await Effect.runPromise(apply(varClash, "plan").pipe(Effect.flip))
    assert.equal(first._tag, "@chr33s/effected-cf/InvalidInput")

    const secretClash = Effect.gen(function* () {
      const secret = yield* Cloudflare.Secret.of("ENV")
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        vars: { ENV: "staging" },
        secrets: [secret]
      })
    })
    const second = await Effect.runPromise(apply(secretClash, "plan").pipe(Effect.flip))
    assert.equal(second._tag, "@chr33s/effected-cf/InvalidInput")

    const badDomain = Cloudflare.Worker.of("Api", {
      entrypoint: "./src/index.ts",
      domains: [{ hostname: "shop.example", production: false, previews: false }]
    })
    const third = await Effect.runPromise(apply(badDomain, "plan").pipe(Effect.flip))
    assert.equal(third._tag, "@chr33s/effected-cf/ResourceRejected")
  })

  it("links containers to their durable object export and emits top-level containers", async () => {
    const { cwd, apply } = await setup()
    const stack = Effect.gen(function* () {
      const sandbox = yield* Cloudflare.DurableObject.of("Sandbox", {
        className: "OperatorSandbox",
        sqlite: true
      })
      yield* Cloudflare.Container.of("SandboxContainer", {
        className: "OperatorSandbox",
        image: "./sandbox.Dockerfile",
        maxInstances: 5,
        instanceType: "standard-2"
      })
      yield* Cloudflare.Worker.of("Sandbox", {
        entrypoint: "./src/worker.ts",
        bindings: { SANDBOX: sandbox }
      })
    })
    await Effect.runPromise(apply(stack))
    const config = await readFile(path.join(cwd, "cloudflare.config.ts"), "utf8")
    assert.equal(
      config.includes(
        '      OperatorSandbox: exports.durableObject({ storage: "sqlite", container: "shop-sandboxcontainer-staging" }),\n'
      ),
      true
    )
    assert.equal(
      config.includes(
        '    { name: "shop-sandboxcontainer-staging", image: {"dockerfile":"./sandbox.Dockerfile"}, maxInstances: 5, instanceType: "standard-2" },\n'
      ),
      true
    )
  })

  it("supports image references, custom instanceType, worker disambiguation, and rejects conflicts", async () => {
    const { cwd, apply } = await setup()
    const stack = Effect.gen(function* () {
      const a = yield* Cloudflare.DurableObject.of("RunnerA", {
        className: "Runner",
        sqlite: true,
        worker: "A"
      })
      const b = yield* Cloudflare.DurableObject.of("RunnerB", {
        className: "Runner",
        sqlite: true,
        worker: "B"
      })
      yield* Cloudflare.Container.of("ContainerA", {
        className: "Runner",
        worker: "A",
        image: { reference: "registry.example/runner@sha256:abc" },
        instanceType: { vcpu: 2, memoryMib: 4096 }
      })
      yield* Cloudflare.Worker.of("A", {
        entrypoint: "./src/a.ts",
        directory: "a",
        bindings: { RUNNER: a }
      })
      yield* Cloudflare.Worker.of("B", {
        entrypoint: "./src/b.ts",
        directory: "b",
        bindings: { RUNNER: b }
      })
    })
    await Effect.runPromise(apply(stack))
    const configA = await readFile(path.join(cwd, "a", "cloudflare.config.ts"), "utf8")
    const configB = await readFile(path.join(cwd, "b", "cloudflare.config.ts"), "utf8")
    assert.equal(
      configA.includes(
        '    { name: "shop-containera-staging", image: {"reference":"registry.example/runner@sha256:abc"}, instanceType: {"vcpu":2,"memoryMib":4096} },\n'
      ),
      true
    )
    assert.doesNotMatch(configB, /containers:/)

    const ambiguous = Effect.gen(function* () {
      const a = yield* Cloudflare.DurableObject.of("RunnerA", {
        className: "Runner",
        worker: "A"
      })
      const b = yield* Cloudflare.DurableObject.of("RunnerB", {
        className: "Runner",
        worker: "B"
      })
      yield* Cloudflare.Container.of("Container", { className: "Runner" })
      yield* Cloudflare.Worker.of("A", {
        entrypoint: "./src/a.ts",
        directory: "a",
        bindings: { RUNNER: a }
      })
      yield* Cloudflare.Worker.of("B", {
        entrypoint: "./src/b.ts",
        directory: "b",
        bindings: { RUNNER: b }
      })
    })
    const err = await Effect.runPromise(apply(ambiguous, "plan").pipe(Effect.flip))
    assert.equal(err._tag, "@chr33s/effected-cf/InvalidInput")
    assert.match(err.message, /Set worker on Container\.of/)

    const duplicateClass = Effect.gen(function* () {
      const runner = yield* Cloudflare.DurableObject.of("Runner", { className: "Runner" })
      yield* Cloudflare.Container.of("First", { className: "Runner" })
      yield* Cloudflare.Container.of("Second", { className: "Runner" })
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        bindings: { RUNNER: runner }
      })
    })
    const dupClassErr = await Effect.runPromise(apply(duplicateClass, "plan").pipe(Effect.flip))
    assert.equal(dupClassErr._tag, "@chr33s/effected-cf/InvalidInput")
    assert.match(dupClassErr.message, /has more than one container/)

    const duplicateName = Effect.gen(function* () {
      const first = yield* Cloudflare.DurableObject.of("First", { className: "First" })
      const second = yield* Cloudflare.DurableObject.of("Second", { className: "Second" })
      yield* Cloudflare.Container.of("Runner", { className: "First" })
      yield* Cloudflare.Container.of("runner", { className: "Second" })
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        bindings: { FIRST: first, SECOND: second }
      })
    })
    const dupNameErr = await Effect.runPromise(apply(duplicateName, "plan").pipe(Effect.flip))
    assert.equal(dupNameErr._tag, "@chr33s/effected-cf/ResourceRejected")
    assert.match(dupNameErr.message, /also the container name/)

    const badMaxInstances = Cloudflare.Container.of("Bad", {
      className: "Runner",
      maxInstances: 0
    })
    const badMaxErr = await Effect.runPromise(apply(badMaxInstances, "plan").pipe(Effect.flip))
    assert.equal(badMaxErr._tag, "@chr33s/effected-cf/ResourceRejected")
  })
})
