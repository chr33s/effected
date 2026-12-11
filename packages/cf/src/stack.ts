import { Context, Effect, Ref } from "effect"
import { canonicalProps, resourceKey } from "./canonical.ts"
import {
  checkConfigTargets,
  lockDirectories,
  workerDirectory,
  writeWorkerConfigs
} from "./config.ts"
import { DuplicateDeclaration } from "./errors.ts"
import { checkDeclarations, checkWrittenClasses, reconcile } from "./reconcile.ts"
import type { ReconcileOptions, ReconcileReport } from "./reconcile.ts"
import type { Resource, ResourceKind } from "./resource.ts"
import { Stage } from "./stage.ts"
import { StateStore, accountIds, checkKey, randomId } from "./state-model.ts"

const sameDeclaration = <Kind extends ResourceKind, Props>(
  stored: Resource,
  resource: Resource<Kind, Props>
): stored is Resource<Kind, Props> =>
  resourceKey(stored) === resourceKey(resource) &&
  canonicalProps(stored) === canonicalProps(resource)

/** Provided by {@link runStack}. */
export class Registry extends Context.Service<
  Registry,
  {
    readonly register: <Kind extends ResourceKind, Props>(
      resource: Resource<Kind, Props>
    ) => Effect.Effect<Resource<Kind, Props>, DuplicateDeclaration>
  }
>()("@chr33s/effected-cf/Registry") {}

export interface StackResult<A> {
  readonly result: A
  readonly resources: ReadonlyArray<Resource>
  readonly report: ReconcileReport
}

/** `reconcile`'s options, with `mode` defaulting to `plan` and `cwd` to `.`. */
export type RunStackOptions = Partial<ReconcileOptions>

const collect = Effect.fnUntraced(function* <A, E, R>(
  stack: Effect.Effect<A, E, R | Stage | Registry>
) {
  const declared = yield* Ref.make<ReadonlyArray<Resource>>([])
  const result = yield* stack.pipe(
    Effect.provideService(Registry, {
      register: <Kind extends ResourceKind, Props>(resource: Resource<Kind, Props>) =>
        Ref.modify<ReadonlyArray<Resource>, Resource<Kind, Props> | undefined>(
          declared,
          (current) => {
            const existing = current.find((item) => resourceKey(item) === resourceKey(resource))
            if (existing !== undefined) {
              return [sameDeclaration(existing, resource) ? existing : undefined, current] as const
            }
            return [resource, [...current, resource]] as const
          }
        ).pipe(
          Effect.filterOrFail(
            (entry): entry is Resource<Kind, Props> => entry !== undefined,
            () =>
              new DuplicateDeclaration({
                kind: resource.kind,
                logicalName: resource.logicalName
              })
          )
        )
    })
  )
  const resources = yield* Ref.get(declared)
  return { result, resources }
})

/** Repeating a kind and logical name returns the first resource. Differing props fail. */
export const runStack = Effect.fn("effected-cf/runStack")(function* <A, E, R>(
  stack: Effect.Effect<A, E, R | Stage | Registry>,
  options?: RunStackOptions
) {
  const stage = yield* Stage
  const { result, resources } = yield* collect(stack)
  const { mode = "plan", cwd = ".", ...rest } = options ?? {}
  const reconcileOptions: ReconcileOptions = { ...rest, mode, cwd }
  const report = yield* reconcile(
    resources,
    { app: stage.app, stage: stage.name },
    reconcileOptions
  )
  return { result, resources, report }
})

/**
 * Writes each Worker's `cloudflare.config.ts` from state without changing it or calling
 * Cloudflare. Holds each Worker directory's lock while it writes, and fails with `StateLocked`
 * while an apply, of any stage, holds one. Returns the files, relative to `cwd`.
 */
export const writeConfig = Effect.fn("effected-cf/writeConfig")(function* <A, E, R>(
  stack: Effect.Effect<A, E, R | Stage | Registry>,
  options?: {
    readonly cwd?: string
    /** As for apply: lets a config stop exporting a Durable Object class state recorded. */
    readonly deleteDurableObjects?: ReconcileOptions["deleteDurableObjects"]
  }
) {
  const stage = yield* Stage
  const key = { app: stage.app, stage: stage.name }
  const cwd = options?.cwd ?? "."
  yield* checkKey(key)
  const { resources } = yield* collect(stack)
  const { declared, layout } = yield* checkDeclarations(resources)
  yield* checkConfigTargets(cwd, layout)
  // No state lock, so a lock this stage holds is a running apply's: never reclaim it.
  yield* lockDirectories(cwd, layout.workers.map(workerDirectory), {
    app: key.app,
    stage: key.stage,
    owner: yield* randomId,
    kind: "write",
    ttlMillis: 10 * 60 * 1000
  })
  const state = yield* StateStore.use((store) => store.read(key))
  yield* checkWrittenClasses(layout, state, options?.deleteDurableObjects)
  const configs = yield* writeWorkerConfigs(cwd, declared, accountIds(state.resources), layout)
  return configs.all.map((config) => config.file)
}, Effect.scoped)
