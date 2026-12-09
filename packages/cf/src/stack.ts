import { Context, Effect, Ref } from "effect"
import { canonicalProps, resourceKey } from "./canonical.ts"
import { writeWorkerConfigs } from "./config.ts"
import { DuplicateDeclaration } from "./errors.ts"
import { checkStack, reconcile } from "./reconcile.ts"
import type { ReconcileOptions, ReconcileReport } from "./reconcile.ts"
import type { Resource, ResourceKind } from "./resource.ts"
import { Stage } from "./stage.ts"
import { StateStore, checkKey } from "./state-model.ts"

type Mutable<T> = { -readonly [K in keyof T]: T[K] }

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

export interface RunStackOptions {
  /** Defaults to `plan`, which writes nothing. */
  readonly mode?: "plan" | "apply"
  /** Where `cloudflare.config.ts` is written. Defaults to `.`. */
  readonly cwd?: string
  readonly lockTtlMs?: number
}

const collect = <A, E, R>(stack: Effect.Effect<A, E, R | Stage | Registry>) =>
  Effect.gen(function* () {
    const declared = yield* Ref.make<ReadonlyArray<Resource>>([])
    const result = yield* stack.pipe(
      Effect.provideService(Registry, {
        register: <Kind extends ResourceKind, Props>(resource: Resource<Kind, Props>) =>
          Ref.modify<ReadonlyArray<Resource>, Resource<Kind, Props> | undefined>(
            declared,
            (current) => {
              const existing = current.find((item) => resourceKey(item) === resourceKey(resource))
              if (existing !== undefined) {
                return [
                  sameDeclaration(existing, resource) ? existing : undefined,
                  current
                ] as const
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
  const reconcileOptions: Mutable<ReconcileOptions> = {
    mode: options?.mode ?? "plan",
    cwd: options?.cwd ?? "."
  }
  if (options?.lockTtlMs !== undefined) {
    reconcileOptions.lockTtlMs = options.lockTtlMs
  }
  const report = yield* reconcile(
    resources,
    { app: stage.app, stage: stage.name },
    reconcileOptions
  )
  return { result, resources, report }
})

/** Writes `cloudflare.config.ts` from state without calling Cloudflare. */
export const writeConfig = Effect.fn("effected-cf/writeConfig")(function* <A, E, R>(
  stack: Effect.Effect<A, E, R | Stage | Registry>,
  options?: { readonly cwd?: string }
) {
  const stage = yield* Stage
  const key = { app: stage.app, stage: stage.name }
  yield* checkKey(key)
  const { resources } = yield* collect(stack)
  yield* checkStack(resources)
  const state = yield* StateStore.use((store) => store.read(key))
  const ids = new Map(
    state.resources
      .filter((entry) => entry.pending !== true)
      .map((entry) => [resourceKey(entry), entry.cloudflareId])
  )
  return yield* writeWorkerConfigs(options?.cwd ?? ".", resources, ids)
})
