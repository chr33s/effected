import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { Effect, Layer } from "effect"
import { Cloudflare } from "../src/cloudflare.ts"
import { runStack } from "../src/stack.ts"
import { Stage } from "../src/stage.ts"
import { files } from "./fake-api.ts"

describe("runStack", () => {
  it("records one resource per declaration, including two buckets", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const program = Effect.gen(function* () {
      const uploads = yield* Cloudflare.R2.bucket("Uploads")
      const archive = yield* Cloudflare.R2.bucket("Archive", { locationHint: "enam" })
      const db = yield* Cloudflare.D1.database("AppDB")
      const api = yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        bindings: { Uploads: uploads, DB: db }
      })
      return { uploads, archive, db, api }
    })

    const { resources, report, result } = await Effect.runPromise(
      runStack(program, { cwd }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), Stage.layer({ app: "shop", name: "staging" })))
      )
    )

    assert.deepEqual(
      resources.map((resource) => [resource.kind, resource.physicalName]),
      [
        ["r2", "shop-uploads-staging"],
        ["r2", "shop-archive-staging"],
        ["d1", "shop-appdb-staging"],
        ["worker", "shop-api-staging"]
      ]
    )
    assert.equal(result.uploads.logicalName, "Uploads")
    assert.equal(result.archive.props.locationHint, "enam")
    assert.equal(result.api.props.entrypoint, "./src/index.ts")
    assert.equal(result.api.props.bindings["Uploads"], result.uploads)
    assert.equal(result.api.props.bindings["DB"], result.db)
    assert.deepEqual(report, { created: 3, updated: 0, deleted: 0, drifted: [], deployed: 0 })
  })

  it("returns the same resource when a declaration is repeated", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const program = Effect.gen(function* () {
      const first = yield* Cloudflare.R2.bucket("Uploads", { locationHint: "enam" })
      const second = yield* Cloudflare.R2.bucket("Uploads", { locationHint: "enam" })
      return { first, second }
    })
    const { resources, result } = await Effect.runPromise(
      runStack(program, { cwd }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), Stage.layer({ app: "shop", name: "staging" })))
      )
    )
    assert.equal(result.first, result.second)
    assert.equal(resources.length, 1)
  })

  it("fails when the same name is declared with different props", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const program = Effect.gen(function* () {
      yield* Cloudflare.R2.bucket("Uploads")
      yield* Cloudflare.R2.bucket("Uploads", { locationHint: "enam" })
    })
    const error = await Effect.runPromise(
      runStack(program, { cwd }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), Stage.layer({ app: "shop", name: "staging" }))),
        Effect.flip
      )
    )
    assert.equal(error._tag, "@chr33s/effected-cf/DuplicateDeclaration")
  })

  it("handles concurrent identical and conflicting declarations atomically", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "effected-cf-"))
    const identical = Effect.all(
      [Cloudflare.R2.bucket("Uploads"), Cloudflare.R2.bucket("Uploads")],
      { concurrency: "unbounded" }
    )
    const { resources, result } = await Effect.runPromise(
      runStack(identical, { cwd }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), Stage.layer({ app: "shop", name: "staging" })))
      )
    )
    assert.equal(resources.length, 1)
    assert.equal(result[0], result[1])

    const conflicting = Effect.all(
      [Cloudflare.R2.bucket("Uploads"), Cloudflare.R2.bucket("Uploads", { locationHint: "enam" })],
      { concurrency: "unbounded" }
    )
    const error = await Effect.runPromise(
      runStack(conflicting, { cwd }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), Stage.layer({ app: "shop", name: "staging" }))),
        Effect.flip
      )
    )
    assert.equal(error._tag, "@chr33s/effected-cf/DuplicateDeclaration")
  })
})
