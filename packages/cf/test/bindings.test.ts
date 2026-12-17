import assert from "node:assert/strict"
import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { Effect, Layer, Predicate } from "effect"
import { Cloudflare } from "../src/cloudflare.ts"
import type { CorsRule } from "../src/cloudflare.ts"
import { ImmutableProp } from "../src/errors.ts"
import { runStack } from "../src/stack.ts"
import { Stage } from "../src/stage.ts"
import { account, fakeApi, files } from "./fake-api.ts"

const stage = Stage.layer({ app: "shop", name: "staging" })

const tempDir = () => mkdtemp(path.join(tmpdir(), "effected-cf-"))

const setup = async () => {
  const cwd = await tempDir()
  const api = fakeApi()
  const layer = Layer.mergeAll(files(cwd), account(api.client), stage)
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
    assert.deepEqual(accountFailure(mismatch), new ImmutableProp({ prop: "indexConfig" }))

    const { report } = await Effect.runPromise(
      apply(
        Cloudflare.Vectorize.index("Docs", { dimensions: 384, metric: "euclidean", adopt: true })
      )
    )
    assert.equal(report.created, 0)
    assert.equal(api.indexes.size, 1)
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
