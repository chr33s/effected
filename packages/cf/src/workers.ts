import { Array as Arr, Context, Effect, Layer, Option, Order, Schema } from "effect"
import { CloudflareClient, notFound, request } from "./client.ts"
import type { RequestOptions } from "./client.ts"
import { UnexpectedResponse, workerFailed } from "./errors.ts"
import type { WorkerOperation, WorkerOperationFailed } from "./errors.ts"
import type { RecordedDeployment } from "./state-model.ts"

/** A Worker script as Cloudflare reports it. */
export type LiveWorker =
  | { readonly exists: false }
  | {
      readonly exists: true
      /** `undefined` when the script has no deployment. */
      readonly deployment: RecordedDeployment | undefined
    }

export interface WorkerTarget {
  readonly logicalName: string
  readonly physicalName: string
}

export interface WorkerScriptsApi {
  /** Reads the deployment serving traffic. A missing script is `exists: false`. */
  readonly live: (worker: WorkerTarget) => Effect.Effect<LiveWorker, WorkerOperationFailed>
  /**
   * Deletes the script. `false` when it was already gone. `force` also deletes the Durable
   * Object namespaces it implements, and their data, which Cloudflare otherwise refuses.
   */
  readonly remove: (
    worker: WorkerTarget,
    options?: { readonly force?: boolean }
  ) => Effect.Effect<boolean, WorkerOperationFailed>
  /**
   * Durable Object classes each of `workers` exports, sorted, by script name. One listing of the
   * account's namespaces. A failure names the first Worker.
   */
  readonly classes: (
    workers: ReadonlyArray<WorkerTarget>
  ) => Effect.Effect<ReadonlyMap<string, ReadonlyArray<string>>, WorkerOperationFailed>
}

const DeploymentPage = Schema.Struct({
  result: Schema.Struct({
    deployments: Schema.Array(Schema.Struct({ id: Schema.String, created_on: Schema.String }))
  })
})

const decodePage = Schema.decodeUnknownEffect(DeploymentPage)

const call = <A>(
  worker: WorkerTarget,
  operation: WorkerOperation,
  run: (options: RequestOptions) => PromiseLike<A>
) => request(run, (reason) => workerFailed(worker, operation, reason))

const makeWorkerScripts = Effect.gen(function* () {
  const { api, accountId } = yield* CloudflareClient
  const account = { account_id: accountId }

  const live = Effect.fn("WorkerScripts.live")(function* (worker: WorkerTarget) {
    const page = yield* call(worker, "read", (options) =>
      api.workers.scripts.deployments.list(worker.physicalName, account, options)
    ).pipe(
      Effect.asSome,
      Effect.catchReason("@chr33s/effected-cf/WorkerOperationFailed", "ApiError", (reason, error) =>
        notFound(reason) ? Effect.succeedNone : Effect.fail(error)
      )
    )
    if (Option.isNone(page)) {
      const missing: LiveWorker = { exists: false }
      return missing
    }
    const decoded = yield* decodePage(page.value).pipe(
      Effect.mapError((cause) =>
        workerFailed(
          worker,
          "read",
          new UnexpectedResponse({ subject: `deployments of ${worker.physicalName}`, cause })
        )
      )
    )
    const latest = decoded.result.deployments[0]
    const found: LiveWorker = {
      exists: true,
      deployment: latest === undefined ? undefined : { id: latest.id, createdOn: latest.created_on }
    }
    return found
  })

  const remove = Effect.fn("WorkerScripts.remove")(function* (
    worker: WorkerTarget,
    removeOptions?: { readonly force?: boolean }
  ) {
    const params = removeOptions?.force === true ? { ...account, force: true } : account
    return yield* call(worker, "delete", (options) =>
      api.workers.scripts.delete(worker.physicalName, params, options)
    ).pipe(
      Effect.as(true),
      Effect.catchReason("@chr33s/effected-cf/WorkerOperationFailed", "ApiError", (reason, error) =>
        notFound(reason) ? Effect.succeed(false) : Effect.fail(error)
      )
    )
  })

  const classes = Effect.fn("WorkerScripts.classes")(function* (
    workers: ReadonlyArray<WorkerTarget>
  ) {
    const [first] = workers
    if (first === undefined) {
      return new Map<string, ReadonlyArray<string>>()
    }
    const scripts = new Set(workers.map((worker) => worker.physicalName))
    const found = yield* call(first, "read", async (options) => {
      const byScript = new Map<string, Set<string>>()
      for await (const namespace of api.durableObjects.namespaces.list(account, options)) {
        if (
          namespace.script !== undefined &&
          scripts.has(namespace.script) &&
          namespace.class !== undefined
        ) {
          const names = byScript.get(namespace.script) ?? new Set<string>()
          names.add(namespace.class)
          byScript.set(namespace.script, names)
        }
      }
      return byScript
    })
    return new Map(
      [...found].map(([script, names]) => [script, Arr.sort(names, Order.String)] as const)
    )
  })

  const service: WorkerScriptsApi = { live, remove, classes }
  return service
})

/** Reads Worker deployments and deletes Workers. `Account.layer` provides it too. */
export class WorkerScripts extends Context.Service<WorkerScripts, WorkerScriptsApi>()(
  "@chr33s/effected-cf/WorkerScripts"
) {
  static readonly layer: Layer.Layer<WorkerScripts, never, CloudflareClient> = Layer.effect(
    WorkerScripts,
    makeWorkerScripts
  )
}
