import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { NodeServices } from "@effect/platform-node"
import { Duration, Effect, Layer, Predicate, Redacted, Schema } from "effect"
import { CloudflareClient } from "../src/client.ts"
import type { CloudflareApi } from "../src/client.ts"
import { Cloudflare } from "../src/cloudflare.ts"
import { Deployer } from "../src/deployer.ts"
import type { DeployerApi, DeployTarget } from "../src/deployer.ts"
import { CommandFailed, Io, UnexpectedResponse, WorkerOperationFailed } from "../src/errors.ts"
import { runStack } from "../src/stack.ts"
import type { Registry, RunStackOptions } from "../src/stack.ts"
import type { Mutable } from "../src/resource.ts"
import { Stage } from "../src/stage.ts"
import { StateResources } from "../src/state-model.ts"
import { account, fakeApi, files, httpError } from "./fake-api.ts"

const stage = Stage.layer({ app: "shop", name: "staging" })

const tempDir = () => mkdtemp(path.join(tmpdir(), "effected-cf-"))

const workerState = async (cwd: string, logicalName: string) => {
  const parsed: unknown = JSON.parse(
    await readFile(path.join(cwd, ".effected-cf", "shop", "staging.json"), "utf8")
  )
  const resources = Predicate.isObject(parsed)
    ? Schema.decodeUnknownSync(StateResources)(parsed["resources"])
    : []
  return resources.find((entry) => entry.kind === "worker" && entry.logicalName === logicalName)
}

/** Records calls. `deploy` makes a deployment in the fake account, as `cf deploy` would. */
const fakeDeployer = (fake: ReturnType<typeof fakeApi>) => {
  const state = {
    calls: new Array<string>(),
    messages: new Array<string>(),
    targets: new Array<DeployTarget>(),
    code: new Map<string, string>(),
    failDeploy: false,
    failBuild: false,
    /** How long each build takes, in milliseconds. */
    buildDelay: 0,
    /** Someone else deploys the Worker while it builds. */
    deployDuringBuild: false,
    /** A class that deploy brings along. */
    classDuringBuild: undefined as string | undefined,
    skipDeployment: false,
    /** How many reads of the deployment list miss a deploy before it shows up. */
    lagReads: 0,
    /** Deployment reads fail with 500 after a deploy while set. */
    failReadsAfterDeploy: false,
    /** The first read after a deploy lists an old deployment, as a stale list might. */
    staleReadAfterDeploy: false,
    staleRead: false,
    readsFail: false,
    lagging: undefined as { name: string; reads: number } | undefined
  }
  const service: DeployerApi = {
    build: (target) =>
      Effect.sleep(Duration.millis(state.buildDelay)).pipe(
        Effect.andThen(() => {
          state.calls.push(`build ${target.logicalName}`)
          state.targets.push(target)
          if (state.deployDuringBuild) {
            fake.deploy(target.physicalName)
            if (state.classDuringBuild !== undefined) {
              fake.classes.push({ class: state.classDuringBuild, script: target.physicalName })
            }
          }
          return state.failBuild
            ? Effect.fail(
                new WorkerOperationFailed({
                  logicalName: target.logicalName,
                  operation: "build",
                  reason: new CommandFailed({
                    command: "cf build",
                    started: true,
                    exitCode: 1,
                    output: "boom"
                  })
                })
              )
            : Effect.succeed(state.code.get(target.logicalName) ?? "code-1")
        })
      ),
    deploy: (target, options) =>
      Effect.suspend(() => {
        state.calls.push(`deploy ${target.logicalName}${options.force ? " --force" : ""}`)
        state.messages.push(options.message)
        if (state.failDeploy) {
          return Effect.fail(
            new WorkerOperationFailed({
              logicalName: target.logicalName,
              operation: "deploy",
              reason: new CommandFailed({
                command: "cf deploy",
                started: true,
                exitCode: 1,
                output: "boom"
              })
            })
          )
        }
        if (state.failReadsAfterDeploy) {
          state.readsFail = true
        }
        if (state.staleReadAfterDeploy) {
          state.staleRead = true
        }
        if (state.lagReads > 0) {
          state.lagging = { name: target.physicalName, reads: state.lagReads }
        } else if (!state.skipDeployment) {
          fake.deploy(target.physicalName)
        }
        return Effect.void
      })
  }
  /** The fake account, with deployment reads that lag behind a deploy while `lagging` is set. */
  const client: CloudflareApi = {
    ...fake.client,
    workers: {
      scripts: {
        ...fake.client.workers.scripts,
        deployments: {
          list: (name, params, options) => {
            if (state.readsFail) {
              return Promise.reject(httpError(500))
            }
            if (state.staleRead) {
              state.staleRead = false
              return Promise.resolve({
                result: {
                  deployments: [{ id: "deployment-0", created_on: new Date(0).toISOString() }]
                }
              })
            }
            const lagging = state.lagging
            if (lagging !== undefined && lagging.name === name) {
              if (lagging.reads === 0) {
                state.lagging = undefined
                fake.deploy(name)
              } else {
                lagging.reads -= 1
              }
            }
            return fake.client.workers.scripts.deployments.list(name, params, options)
          }
        }
      }
    }
  }
  return { state, client, layer: Layer.succeed(Deployer, service) }
}

const managed = (compatibilityDate?: string) =>
  Effect.gen(function* () {
    const cache = yield* Cloudflare.KV.namespace("Cache")
    const config: Mutable<Parameters<typeof Cloudflare.Worker.of>[1]> = {
      entrypoint: "./src/index.ts",
      deploy: "apply",
      bindings: { Cache: cache }
    }
    if (compatibilityDate !== undefined) {
      config.compatibilityDate = compatibilityDate
    }
    yield* Cloudflare.Worker.of("Api", config)
  })

const managedAt = (directory: string) =>
  Cloudflare.Worker.of("Api", { entrypoint: "./src/index.ts", directory, deploy: "apply" })

const setup = async () => {
  const cwd = await tempDir()
  const fake = fakeApi()
  const deployer = fakeDeployer(fake)
  const layer = Layer.mergeAll(files(cwd), account(deployer.client), deployer.layer, stage)
  const run = <A, E>(stack: Effect.Effect<A, E, Stage | Registry>, options: RunStackOptions) =>
    Effect.runPromise(runStack(stack, { cwd, ...options }).pipe(Effect.provide(layer)))
  const fail = <A, E>(stack: Effect.Effect<A, E, Stage | Registry>, options: RunStackOptions) =>
    Effect.runPromise(runStack(stack, { cwd, ...options }).pipe(Effect.provide(layer), Effect.flip))
  return { cwd, fake, deployer, run, fail }
}

const reasonOf = (error: unknown) =>
  Schema.is(WorkerOperationFailed)(error) ? error.reason : undefined

describe("deploy", () => {
  it("deploys a Worker once, and again when its config or code changes", async () => {
    const { cwd, deployer, run } = await setup()
    const planned = await run(managed(), { mode: "plan" })
    assert.deepEqual(planned.report, {
      created: 1,
      updated: 0,
      deleted: 0,
      drifted: [],
      deployed: 1
    })

    const first = await run(managed(), { mode: "apply" })
    assert.deepEqual(first.report, { created: 1, updated: 0, deleted: 0, drifted: [], deployed: 1 })
    assert.deepEqual(deployer.state.calls, ["build Api", "deploy Api"])
    assert.equal(deployer.state.targets[0]?.directory, path.resolve(cwd))
    const recorded = await workerState(cwd, "Api")
    assert.equal(recorded?.deployment?.id, "deployment-1")
    assert.equal(recorded?.codeHash, "code-1")
    assert.equal(recorded?.status, "settled")
    const config = await readFile(path.join(cwd, "cloudflare.config.ts"), "utf8")
    assert.match(config, /effected-cf apply builds and deploys this Worker/)
    assert.match(config, /bindings\.kv\(\{ id: "kv-shop-cache-staging" \}\)/)

    assert.equal((await run(managed(), { mode: "plan" })).report.deployed, 0)
    const unchanged = await run(managed(), { mode: "apply" })
    assert.equal(unchanged.report.deployed, 0)
    assert.deepEqual(deployer.state.calls, ["build Api", "deploy Api", "build Api"])

    deployer.state.code.set("Api", "code-2")
    assert.equal((await run(managed(), { mode: "apply" })).report.deployed, 1)
    assert.equal((await workerState(cwd, "Api"))?.codeHash, "code-2")

    assert.equal((await run(managed("2026-12-01"), { mode: "plan" })).report.deployed, 1)
    assert.equal((await run(managed("2026-12-01"), { mode: "apply" })).report.deployed, 1)
    assert.equal((await workerState(cwd, "Api"))?.deployment?.id, "deployment-3")
  })

  it("redeploys a Worker that drifted, passing --force only for it when asked", async () => {
    const { fake, deployer, run } = await setup()
    const stack = Effect.gen(function* () {
      yield* Cloudflare.Worker.of("Api", { entrypoint: "./src/index.ts", deploy: "apply" })
      yield* Cloudflare.Worker.of("Web", {
        entrypoint: "./src/index.ts",
        directory: "web",
        deploy: "apply"
      })
    })
    await run(stack, { mode: "apply" })
    fake.deploy("shop-api-staging")

    const planned = await run(stack, { mode: "plan" })
    assert.equal(planned.report.deployed, 1)
    assert.equal(planned.report.drifted[0]?.live, "deployment-3")

    const redeployed = await run(stack, { mode: "apply" })
    assert.equal(redeployed.report.deployed, 1)
    assert.equal(redeployed.report.drifted.length, 1)
    assert.equal(deployer.state.calls.at(-1), "deploy Api")

    fake.deploy("shop-api-staging")
    deployer.state.code.set("Web", "code-2")
    const forced = await run(stack, { mode: "apply", force: true })
    assert.equal(forced.report.deployed, 2)
    assert.deepEqual(deployer.state.calls.slice(-2), ["deploy Api --force", "deploy Web"])
  })

  it("passes --force when asked for a Worker it cannot vouch for", async () => {
    const { fake, deployer, run, fail } = await setup()
    fake.deploy("shop-api-staging")
    const adopted = Cloudflare.Worker.of("Api", {
      entrypoint: "./src/index.ts",
      deploy: "apply",
      adopt: true
    })
    await run(adopted, { mode: "apply", force: true })
    assert.equal(deployer.state.calls.at(-1), "deploy Api --force")

    fake.deploy("shop-api-staging")
    deployer.state.failDeploy = true
    await fail(adopted, { mode: "apply" })
    assert.equal(deployer.state.calls.at(-1), "deploy Api")
    deployer.state.failDeploy = false
    await run(adopted, { mode: "apply", force: true })
    assert.equal(deployer.state.calls.at(-1), "deploy Api --force")

    deployer.state.code.set("Api", "code-2")
    await run(adopted, { mode: "apply", force: true })
    assert.equal(deployer.state.calls.at(-1), "deploy Api")
  })

  it("refuses to adopt a Worker that exports classes the stack does not", async () => {
    const { fake, fail, run } = await setup()
    fake.deploy("shop-api-staging")
    fake.classes.push({ class: "Legacy", script: "shop-api-staging" })
    const adopted = Cloudflare.Worker.of("Api", {
      entrypoint: "./src/index.ts",
      deploy: "apply",
      adopt: true
    })
    const error = await fail(adopted, { mode: "plan" })
    assert.equal(error._tag, "@chr33s/effected-cf/ResourceRejected")
    assert.match(error.message, /Legacy/)
    const allowed = await run(adopted, { mode: "apply", deleteDurableObjects: true })
    assert.equal(allowed.report.deployed, 1)
  })

  it("keeps a Worker deploying when cf deploy lists no new deployment in time", async () => {
    const { cwd, deployer, run } = await setup()
    await run(managed(), { mode: "apply" })
    deployer.state.skipDeployment = true
    deployer.state.code.set("Api", "code-2")
    const { report } = await run(managed(), { mode: "apply", deploymentTimeout: "1 second" })
    assert.equal(report.deployed, 1)
    const pending = await workerState(cwd, "Api")
    // Not confirmed, so the code is not taken as shipped, and its own deploy is not drift.
    assert.equal(pending?.status, "deploying")
    assert.equal(pending?.deployment?.id, "deployment-1")
    assert.equal((await run(managed(), { mode: "plan" })).report.drifted.length, 0)
    deployer.state.skipDeployment = false
    const retried = await run(managed(), { mode: "apply" })
    assert.equal(retried.report.deployed, 1)
    const recorded = await workerState(cwd, "Api")
    assert.equal(recorded?.status, "settled")
    assert.equal(recorded?.codeHash, "code-2")
  })

  it("does not redeploy when only a generated comment changes", async () => {
    const { deployer, run } = await setup()
    await run(managed(), { mode: "apply" })
    // Setting the default date drops the comment that names it; the config is otherwise the same.
    const { report } = await run(managed("2026-12-09"), { mode: "apply" })
    assert.equal(report.deployed, 0)
    assert.equal(deployer.state.calls.filter((call) => call.startsWith("deploy")).length, 1)
  })

  it("claims a new Worker before building it, so a failed build leaves it in state", async () => {
    const { cwd, deployer, fail } = await setup()
    deployer.state.failBuild = true
    await fail(managed(), { mode: "apply" })
    const claimed = await workerState(cwd, "Api")
    assert.equal(claimed?.status, "claimed")
    assert.equal(claimed?.configFile, "cloudflare.config.ts")
  })

  it("only lets the named Workers lose Durable Object classes", async () => {
    const { fake, fail } = await setup()
    fake.deploy("shop-web-staging")
    fake.classes.push({ class: "Legacy", script: "shop-web-staging" })
    const error = await fail(
      Cloudflare.Worker.of("Web", {
        entrypoint: "./src/index.ts",
        deploy: "apply",
        adopt: true
      }),
      { mode: "plan", deleteDurableObjects: ["Api"] }
    )
    assert.equal(error._tag, "@chr33s/effected-cf/ResourceRejected")
    assert.match(error.message, /Legacy/)
  })

  it("breaks a dependency cycle at a member of the cycle", async () => {
    const { deployer, run } = await setup()
    const stack = Effect.gen(function* () {
      const inC = yield* Cloudflare.DurableObject.of("InC", { className: "InC", worker: "C" })
      const inB = yield* Cloudflare.DurableObject.of("InB", { className: "InB", worker: "B" })
      yield* Cloudflare.Worker.of("A", {
        entrypoint: "./src/index.ts",
        deploy: "apply",
        bindings: { InC: inC }
      })
      yield* Cloudflare.Worker.of("B", {
        entrypoint: "./src/index.ts",
        directory: "b",
        deploy: "apply",
        bindings: { InC: inC }
      })
      yield* Cloudflare.Worker.of("C", {
        entrypoint: "./src/index.ts",
        directory: "c",
        deploy: "apply",
        bindings: { InB: inB }
      })
    })
    await run(stack, { mode: "apply" })
    assert.deepEqual(
      deployer.state.calls.filter((call) => call.startsWith("deploy")),
      ["deploy B", "deploy C", "deploy A"]
    )
  })

  it("refuses to delete a removed Worker whose live script has classes state does not know", async () => {
    const { fake, run, fail } = await setup()
    await run(Cloudflare.Worker.of("Api", { entrypoint: "./src/index.ts" }), { mode: "apply" })
    fake.deploy("shop-api-staging")
    fake.classes.push({ class: "Foo", script: "shop-api-staging" })
    const refused = await fail(Effect.void, { mode: "apply" })
    assert.equal(refused._tag, "@chr33s/effected-cf/ResourceRejected")
    assert.match(refused.message, /Foo/)
    assert.equal(fake.scripts.has("shop-api-staging"), true)
  })

  it("passes --force for a Worker that switches from external to apply when asked", async () => {
    const { fake, deployer, run } = await setup()
    const external = Cloudflare.Worker.of("Api", { entrypoint: "./src/index.ts" })
    await run(external, { mode: "apply" })
    fake.deploy("shop-api-staging")
    await run(external, { mode: "apply" })
    await run(Cloudflare.Worker.of("Api", { entrypoint: "./src/index.ts", deploy: "apply" }), {
      mode: "apply",
      force: true
    })
    assert.equal(deployer.state.calls.at(-1), "deploy Api --force")
  })

  it("tracks a moved Worker's new config even when its build fails", async () => {
    const { cwd, deployer, run, fail } = await setup()
    await run(managedAt("a"), { mode: "apply" })
    deployer.state.failBuild = true
    await fail(managedAt("b"), { mode: "apply" })
    assert.equal((await workerState(cwd, "Api"))?.configFile, "b/cloudflare.config.ts")
  })

  it("plans a deploy when a Worker binds a resource apply will create", async () => {
    const { run } = await setup()
    await run(Cloudflare.Worker.of("Api", { entrypoint: "./src/index.ts", deploy: "apply" }), {
      mode: "apply"
    })
    const planned = await run(managed(), { mode: "plan" })
    assert.equal(planned.report.deployed, 1)
    const applied = await run(managed(), { mode: "apply" })
    assert.equal(applied.report.deployed, 1)
  })

  it("does not take an older deployment from a stale list as the new one", async () => {
    const { cwd, deployer, run } = await setup()
    await run(managed(), { mode: "apply" })
    deployer.state.staleReadAfterDeploy = true
    deployer.state.code.set("Api", "code-2")
    await run(managed(), { mode: "apply" })
    assert.equal((await workerState(cwd, "Api"))?.deployment?.id, "deployment-2")
  })

  it("does not take a deployment made during the build for its own", async () => {
    const { cwd, deployer, run } = await setup()
    await run(managed(), { mode: "apply" })
    deployer.state.deployDuringBuild = true
    deployer.state.lagReads = 1
    deployer.state.code.set("Api", "code-2")
    await run(managed(), { mode: "apply" })
    assert.equal((await workerState(cwd, "Api"))?.deployment?.id, "deployment-3")
  })

  it("refuses to deploy over a script that appeared under a new Worker's name during the build", async () => {
    const { cwd, fake, deployer, fail } = await setup()
    deployer.state.deployDuringBuild = true
    const error = await fail(managed(), { mode: "apply" })
    assert.equal(error._tag, "@chr33s/effected-cf/ResourceRejected")
    // Still only claimed, so the next apply refuses it too rather than deploy over it.
    assert.equal((await workerState(cwd, "Api"))?.status, "claimed")
    deployer.state.deployDuringBuild = false
    const again = await fail(managed(), { mode: "apply" })
    assert.equal(again._tag, "@chr33s/effected-cf/ResourceRejected")
    assert.deepEqual(
      deployer.state.calls.filter((call) => call.startsWith("deploy")),
      []
    )
    assert.equal(fake.scripts.has("shop-api-staging"), true)
  })

  it("does not carry a claimed Worker's classes into an external entry", async () => {
    const { cwd, deployer, run, fail } = await setup()
    const withCounter = Effect.gen(function* () {
      const counter = yield* Cloudflare.DurableObject.of("Counter", { className: "Counter" })
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        deploy: "apply",
        bindings: { Counter: counter }
      })
    })
    deployer.state.failBuild = true
    await fail(withCounter, { mode: "apply" })
    await run(Cloudflare.Worker.of("Api", { entrypoint: "./src/index.ts" }), { mode: "apply" })
    assert.equal((await workerState(cwd, "Api"))?.durableObjects, undefined)
  })

  it("checks live classes again when someone deploys during the build", async () => {
    const { deployer, run, fail } = await setup()
    await run(managed(), { mode: "apply" })
    deployer.state.deployDuringBuild = true
    deployer.state.classDuringBuild = "Extra"
    deployer.state.code.set("Api", "code-2")
    const error = await fail(managed(), { mode: "apply", force: true })
    assert.equal(error._tag, "@chr33s/effected-cf/ResourceRejected")
    assert.match(error.message, /Extra/)
    assert.equal(deployer.state.calls.filter((call) => call.startsWith("deploy")).length, 1)
  })

  it("does not guard the classes of a Worker that was only claimed", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const deployer = fakeDeployer(fake)
    const withCounter = Effect.gen(function* () {
      const counter = yield* Cloudflare.DurableObject.of("Counter", { className: "Counter" })
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        deploy: "apply",
        bindings: { Counter: counter }
      })
    })
    deployer.state.failBuild = true
    await Effect.runPromise(
      runStack(withCounter, { cwd, mode: "apply" }).pipe(
        Effect.provide(Layer.mergeAll(files(cwd), account(deployer.client), deployer.layer, stage)),
        Effect.flip
      )
    )
    // No WorkerScripts, so every Worker is assumed to exist; the claim alone does not count.
    const planned = await Effect.runPromise(
      runStack(managed(), { cwd, mode: "plan" }).pipe(
        Effect.provide(Layer.merge(files(cwd), stage))
      )
    )
    assert.equal(planned.report.deployed, 1)
  })

  it("renews its locks through a build with the shortest lockTtl", async () => {
    const { cwd, deployer, run } = await setup()
    deployer.state.buildDelay = 700
    const { report } = await run(managed(), { mode: "apply", lockTtl: "1 second" })
    assert.equal(report.deployed, 1)
    assert.equal((await workerState(cwd, "Api"))?.status, "settled")
  })

  it("does not keep a class the user allowed to drop when a deploy is not confirmed", async () => {
    const { cwd, deployer, run } = await setup()
    const withCounter = Effect.gen(function* () {
      const counter = yield* Cloudflare.DurableObject.of("Counter", { className: "Counter" })
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        deploy: "apply",
        bindings: { Counter: counter }
      })
    })
    await run(withCounter, { mode: "apply" })
    deployer.state.skipDeployment = true
    await run(managed(), {
      mode: "apply",
      deleteDurableObjects: ["Api"],
      deploymentTimeout: "1 second"
    })
    assert.equal((await workerState(cwd, "Api"))?.durableObjects, undefined)
    deployer.state.skipDeployment = false
    const { report } = await run(managed(), { mode: "apply" })
    assert.equal(report.deployed, 1)
  })

  it("lets a class an unfinished deploy never made live be dropped", async () => {
    const { deployer, run } = await setup()
    await run(managed(), { mode: "apply" })
    const withCounter = Effect.gen(function* () {
      const counter = yield* Cloudflare.DurableObject.of("Counter", { className: "Counter" })
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        deploy: "apply",
        bindings: { Counter: counter }
      })
    })
    deployer.state.failDeploy = true
    await assert.rejects(() => run(withCounter, { mode: "apply" }))
    deployer.state.failDeploy = false
    const { report } = await run(managed(), { mode: "apply" })
    assert.equal(report.deployed, 1)
  })

  it("refuses a cf timeout out of range", async () => {
    const error = await Effect.runPromise(
      Effect.service(Deployer).pipe(
        Effect.provide(
          Deployer.layerCli({ timeout: 0 }).pipe(
            Layer.provide(
              Layer.merge(NodeServices.layer, CloudflareClient.layer(fakeApi().client, "acct-test"))
            )
          )
        ),
        Effect.flip
      )
    )
    assert.equal(error._tag, "@chr33s/effected-cf/InvalidInput")
  })

  it("builds every Worker before deploying any", async () => {
    const { deployer, run } = await setup()
    const stack = Effect.gen(function* () {
      yield* Cloudflare.Worker.of("Api", { entrypoint: "./src/index.ts", deploy: "apply" })
      yield* Cloudflare.Worker.of("Web", {
        entrypoint: "./src/index.ts",
        directory: "web",
        deploy: "apply"
      })
    })
    await run(stack, { mode: "apply" })
    assert.deepEqual(deployer.state.calls, ["build Api", "build Web", "deploy Api", "deploy Web"])
  })

  it("waits for a deployment that the list shows late", async () => {
    const { cwd, deployer, run } = await setup()
    deployer.state.lagReads = 2
    const { report } = await run(managed(), { mode: "apply" })
    assert.equal(report.deployed, 1)
    assert.equal((await workerState(cwd, "Api"))?.deployment?.id, "deployment-1")
  })

  it("keeps new Durable Object classes guarded when a deploy is not recorded", async () => {
    const { cwd, fake, deployer, run, fail } = await setup()
    const withCounter = Effect.gen(function* () {
      const counter = yield* Cloudflare.DurableObject.of("Counter", { className: "Counter" })
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        deploy: "apply",
        bindings: { Counter: counter }
      })
    })
    await run(managed(), { mode: "apply" })
    deployer.state.failDeploy = true
    await fail(withCounter, { mode: "apply" })
    const pending = await workerState(cwd, "Api")
    assert.equal(pending?.status, "deploying")
    assert.deepEqual(pending?.durableObjects, ["Counter"])

    // The failed deploy may still have shipped the class: the live listing shows it.
    fake.classes.push({ class: "Counter", script: "shop-api-staging" })
    const removed = await fail(Effect.void, { mode: "apply" })
    assert.equal(removed._tag, "@chr33s/effected-cf/ResourceRejected")
  })

  it("keeps a Worker deploying after a failed deploy and deploys it on the next apply", async () => {
    const { cwd, deployer, run, fail } = await setup()
    deployer.state.failDeploy = true
    const error = await fail(managed(), { mode: "apply" })
    assert.equal(Schema.is(CommandFailed)(reasonOf(error)), true)
    assert.equal((await workerState(cwd, "Api"))?.status, "deploying")

    deployer.state.failDeploy = false
    const retried = await run(managed(), { mode: "apply" })
    assert.equal(retried.report.deployed, 1)
    const recorded = await workerState(cwd, "Api")
    assert.equal(recorded?.status, "settled")
    assert.equal(recorded?.deployment?.id, "deployment-1")
  })

  it("refuses to redeploy a drifted Worker over classes deployed outside the stack", async () => {
    const { fake, run, fail } = await setup()
    await run(managed(), { mode: "apply" })
    fake.deploy("shop-api-staging")
    fake.classes.push({ class: "Extra", script: "shop-api-staging" })
    const error = await fail(managed(), { mode: "apply" })
    assert.equal(error._tag, "@chr33s/effected-cf/ResourceRejected")
    assert.match(error.message, /Extra/)
    const allowed = await run(managed(), { mode: "apply", deleteDurableObjects: ["Api"] })
    assert.equal(allowed.report.deployed, 1)
  })

  it("keeps a Worker deploying when its deployments cannot be read after cf deploy", async () => {
    const { cwd, deployer, run } = await setup()
    deployer.state.failReadsAfterDeploy = true
    const { report } = await run(managed(), { mode: "apply", deploymentTimeout: "1 second" })
    assert.equal(report.deployed, 1)
    assert.equal((await workerState(cwd, "Api"))?.status, "deploying")
  })

  it("checks adoption again for a Worker claimed before a build that failed", async () => {
    const { fake, deployer, fail } = await setup()
    deployer.state.failBuild = true
    await fail(managed(), { mode: "apply" })
    deployer.state.failBuild = false
    fake.deploy("shop-api-staging")
    const error = await fail(managed(), { mode: "apply" })
    assert.equal(error._tag, "@chr33s/effected-cf/ResourceRejected")
    assert.match(error.message, /adopt/)
  })

  it("drops a claimed Worker without the class guard, since it deletes nothing", async () => {
    const { fake, deployer, run, fail } = await setup()
    const withCounter = Effect.gen(function* () {
      const counter = yield* Cloudflare.DurableObject.of("Counter", { className: "Counter" })
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        deploy: "apply",
        bindings: { Counter: counter }
      })
    })
    deployer.state.failBuild = true
    await fail(withCounter, { mode: "apply" })
    fake.deploy("shop-api-staging")
    const planned = await run(Effect.void, { mode: "plan" })
    assert.equal(planned.report.deleted, 0)
    const { report } = await run(Effect.void, { mode: "apply" })
    assert.equal(report.deleted, 0)
    assert.equal(fake.scripts.has("shop-api-staging"), true)
  })

  it("deletes a Worker whose deploy started, guarding the classes it may have shipped", async () => {
    const { fake, deployer, run, fail } = await setup()
    const withCounter = Effect.gen(function* () {
      const counter = yield* Cloudflare.DurableObject.of("Counter", { className: "Counter" })
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        deploy: "apply",
        bindings: { Counter: counter }
      })
    })
    deployer.state.skipDeployment = true
    await run(withCounter, { mode: "apply", deploymentTimeout: "1 second" })
    fake.deploy("shop-api-staging")
    fake.classes.push({ class: "Counter", script: "shop-api-staging" })
    const refused = await fail(Effect.void, { mode: "apply" })
    assert.equal(refused._tag, "@chr33s/effected-cf/ResourceRejected")
    const { report } = await run(Effect.void, { mode: "apply", deleteDurableObjects: ["Api"] })
    assert.equal(report.deleted, 1)
    assert.equal(fake.scripts.has("shop-api-staging"), false)
  })

  it("plans a deploy when a Worker switches from external to apply", async () => {
    const { fake, run } = await setup()
    const external = Cloudflare.Worker.of("Api", { entrypoint: "./src/index.ts" })
    await run(external, { mode: "apply" })
    fake.deploy("shop-api-staging")
    await run(external, { mode: "apply" })
    const planned = await run(
      Cloudflare.Worker.of("Api", { entrypoint: "./src/index.ts", deploy: "apply" }),
      { mode: "plan" }
    )
    assert.equal(planned.report.deployed, 1)
  })

  it("keeps a new Worker deploying when none of its deployments is listed in time", async () => {
    const { cwd, deployer, run } = await setup()
    deployer.state.skipDeployment = true
    const { report } = await run(managed(), { mode: "apply", deploymentTimeout: "1 second" })
    assert.equal(report.deployed, 1)
    const pending = await workerState(cwd, "Api")
    assert.equal(pending?.status, "deploying")
    assert.equal(pending?.deployment, undefined)
  })

  it("drops an unsettled Worker from state without deleting a script it may not own", async () => {
    const { fake, deployer, run, fail } = await setup()
    fake.deploy("shop-api-staging")
    deployer.state.failBuild = true
    await fail(
      Cloudflare.Worker.of("Api", { entrypoint: "./src/index.ts", deploy: "apply", adopt: true }),
      { mode: "apply" }
    )
    const { report } = await run(Effect.void, { mode: "apply" })
    assert.equal(report.deleted, 0)
    assert.equal(fake.scripts.has("shop-api-staging"), true)
  })

  it("deploys a Worker after the Workers it depends on", async () => {
    const { deployer, run } = await setup()
    const stack = Effect.gen(function* () {
      const counter = yield* Cloudflare.DurableObject.of("Counter", {
        className: "Counter",
        worker: "Store"
      })
      yield* Cloudflare.Worker.of("Api", {
        entrypoint: "./src/index.ts",
        deploy: "apply",
        bindings: { Counter: counter }
      })
      yield* Cloudflare.Worker.of("Store", {
        entrypoint: "./src/index.ts",
        directory: "workers/store",
        deploy: "apply",
        bindings: { Counter: counter }
      })
      yield* Cloudflare.Worker.of("Web", { entrypoint: "./src/index.ts", directory: "web" })
    })
    const { report } = await run(stack, { mode: "apply" })
    assert.equal(report.deployed, 2)
    assert.deepEqual(
      deployer.state.calls.filter((call) => call.startsWith("deploy")),
      ["deploy Store", "deploy Api"]
    )
  })

  it("needs a Deployer to apply a Worker it deploys", async () => {
    const cwd = await tempDir()
    const fake = fakeApi()
    const layer = Layer.mergeAll(files(cwd), account(fake.client), stage)
    const planned = await Effect.runPromise(
      runStack(managed(), { cwd, mode: "plan" }).pipe(Effect.provide(layer))
    )
    assert.equal(planned.report.deployed, 1)
    const error = await Effect.runPromise(
      runStack(managed(), { cwd, mode: "apply" }).pipe(Effect.provide(layer), Effect.flip)
    )
    assert.equal(error._tag, "@chr33s/effected-cf/MissingDeployer")
    assert.equal(fake.namespaces.size, 0)
  })
})

/** Stands in for `cf`: `build` copies src.js into the Build Output, `deploy` logs its arguments. */
const fakeCf = `
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
const [command, ...args] = process.argv.slice(2)
if (existsSync("hang")) {
  await new Promise((resolve) => setTimeout(resolve, 10_000))
}
const worker = ".cloudflare/output/v1/workers/default"
if (command === "build") {
  if (existsSync("no-output")) {
    process.exit(0)
  }
  mkdirSync(worker + "/bundle", { recursive: true })
  copyFileSync("src.js", worker + "/bundle/index.js")
  if (existsSync("public")) {
    cpSync("public", worker + "/assets", { recursive: true })
  }
  writeFileSync(worker + "/bundle/index.js.map", String(Math.random()))
  writeFileSync(
    worker + "/worker.config.json",
    JSON.stringify({
      built: Math.random(),
      name: existsSync("name.txt") ? readFileSync("name.txt", "utf8").trim() : "shop-api-staging",
      manifest: {
        mainModule: "index.js",
        modules: existsSync("dot-modules")
          ? { "./index.js": { type: "esm" } }
          : { "index.js": { type: "esm" }, "index.js.map": { type: "sourcemap" } }
      }
    })
  )
  process.exit(0)
}
const token = process.env.CLOUDFLARE_API_TOKEN === "token-test" ? "passed" : "missing"
appendFileSync(
  "deploy.log",
  [command, ...args].join(" ") + " account=" + process.env.CLOUDFLARE_ACCOUNT_ID + " token=" + token + "\\n"
)
if (existsSync("fail")) {
  process.stderr.write("Aborting the upload operation because of conflicts.\\n")
  process.exit(3)
}
`

const target = (directory: string): DeployTarget => ({
  logicalName: "Api",
  physicalName: "shop-api-staging",
  directory
})

const withCli = async (command?: readonly [string, ...Array<string>]) => {
  const directory = await tempDir()
  const script = path.join(await tempDir(), "cf.mjs")
  await writeFile(script, fakeCf)
  await writeFile(path.join(directory, "src.js"), "export default {}\n")
  const cli = await Effect.runPromise(
    Effect.service(Deployer).pipe(
      Effect.provide(
        Deployer.layerCli({ command: command ?? [process.execPath, script] }).pipe(
          Layer.provide(
            Layer.merge(
              NodeServices.layer,
              CloudflareClient.layer(fakeApi().client, "acct-test", Redacted.make("token-test"))
            )
          )
        )
      )
    )
  )
  return { cli, directory }
}

describe("Deployer.layerCli", () => {
  it("fingerprints the Build Output without source maps or the generated config", async () => {
    const { cli, directory } = await withCli()
    const first = await Effect.runPromise(cli.build(target(directory)))
    const again = await Effect.runPromise(cli.build(target(directory)))
    assert.equal(first, again)
    await writeFile(path.join(directory, "src.js"), "export default { fetch() {} }\n")
    const changed = await Effect.runPromise(cli.build(target(directory)))
    assert.notEqual(changed, first)

    await mkdir(path.join(directory, "public"))
    await writeFile(path.join(directory, "public", "index.html"), "<h1>one</h1>")
    const withAssets = await Effect.runPromise(cli.build(target(directory)))
    await writeFile(path.join(directory, "public", "index.html"), "<h1>two</h1>")
    const assetChanged = await Effect.runPromise(cli.build(target(directory)))
    assert.notEqual(assetChanged, withAssets)
    await writeFile(path.join(directory, "public", "app.js.map"), "{}")
    const mapAdded = await Effect.runPromise(cli.build(target(directory)))
    assert.notEqual(mapAdded, assetChanged)
  })

  it("deploys the prebuilt output without provisioning, and reports a failure", async () => {
    const { cli, directory } = await withCli()
    await Effect.runPromise(cli.build(target(directory)))
    await Effect.runPromise(
      cli.deploy(target(directory), { force: true, message: "effected-cf apply shop/staging" })
    )
    assert.equal(
      await readFile(path.join(directory, "deploy.log"), "utf8"),
      "deploy --prebuilt --no-provision --message effected-cf apply shop/staging --force account=acct-test token=passed\n"
    )

    await writeFile(path.join(directory, "fail"), "")
    const error = await Effect.runPromise(
      cli.deploy(target(directory), { force: false, message: "m" }).pipe(Effect.flip)
    )
    assert.equal(error.operation, "deploy")
    assert.equal(Schema.is(CommandFailed)(error.reason), true)
    if (Schema.is(CommandFailed)(error.reason)) {
      assert.equal(error.reason.exitCode, 3)
      assert.match(error.reason.output, /because of conflicts/)
    }
  })

  it("hashes the code when manifest names do not match the bundle files", async () => {
    const { cli, directory } = await withCli()
    await writeFile(path.join(directory, "dot-modules"), "")
    const first = await Effect.runPromise(cli.build(target(directory)))
    await writeFile(path.join(directory, "src.js"), "export default { changed: true }\n")
    const changed = await Effect.runPromise(cli.build(target(directory)))
    assert.notEqual(changed, first)
  })

  it("refuses a Build Output that names another script", async () => {
    const { cli, directory } = await withCli()
    await writeFile(path.join(directory, "name.txt"), "shop-api-production")
    const renamed = await Effect.runPromise(cli.build(target(directory)).pipe(Effect.flip))
    assert.equal(renamed.operation, "build")
    assert.equal(Schema.is(UnexpectedResponse)(renamed.reason), true)
    await assert.rejects(() => readFile(path.join(directory, "deploy.log"), "utf8"))
  })

  it("stops a cf command that runs past its timeout", async () => {
    const directory = await tempDir()
    const script = path.join(await tempDir(), "cf.mjs")
    await writeFile(script, fakeCf)
    await writeFile(path.join(directory, "hang"), "")
    const cli = await Effect.runPromise(
      Effect.service(Deployer).pipe(
        Effect.provide(
          Deployer.layerCli({ command: [process.execPath, script], timeout: "1 second" }).pipe(
            Layer.provide(
              Layer.merge(NodeServices.layer, CloudflareClient.layer(fakeApi().client, "acct-test"))
            )
          )
        )
      )
    )
    const error = await Effect.runPromise(cli.build(target(directory)).pipe(Effect.flip))
    assert.equal(Schema.is(CommandFailed)(error.reason), true)
    if (Schema.is(CommandFailed)(error.reason)) {
      assert.match(error.reason.message, /stopped after/)
    }
  })

  it("reports a missing program and missing Build Output", async () => {
    const missing = await withCli(["effected-cf-no-such-program"])
    const notRun = await Effect.runPromise(
      missing.cli.build(target(missing.directory)).pipe(Effect.flip)
    )
    assert.equal(Schema.is(CommandFailed)(notRun.reason), true)
    if (Schema.is(CommandFailed)(notRun.reason)) {
      assert.equal(notRun.reason.exitCode, undefined)
    }

    const { cli, directory } = await withCli()
    await writeFile(path.join(directory, "no-output"), "")
    const unbuilt = await Effect.runPromise(cli.build(target(directory)).pipe(Effect.flip))
    assert.equal(unbuilt.operation, "build")
    assert.equal(Schema.is(Io)(unbuilt.reason), true)
  })
})
