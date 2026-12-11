import { Effect } from "effect"
import type { Layer } from "effect"
import { NoState, StateConflict, StateError } from "./errors.ts"
import { StateStore, randomId } from "./state-model.ts"
import type { StageKey } from "./state-model.ts"

export {
  ClaimedName,
  RecordedDeployment,
  StateResource,
  StateStore,
  checkKey,
  sortResources
} from "./state-model.ts"
export type { StageKey, StateSnapshot, StateStoreApi } from "./state-model.ts"

/** Removes the apply lock for an app and stage, whoever holds it. */
export const forceUnlock = Effect.fn("effected-cf/forceUnlock")(function* (key: StageKey) {
  const store = yield* StateStore
  yield* store.forceUnlock(key)
})

/** Copies one app and stage from `from` into the provided store. Fails if the target has state. */
export const importState = Effect.fn("effected-cf/importState")(function* <E, R>(
  from: Layer.Layer<StateStore, E, R>,
  key: StageKey
) {
  const to = yield* StateStore
  const owner = yield* randomId
  const copy = Effect.gen(function* () {
    const source = yield* StateStore.use((store) => store.read(key)).pipe(Effect.provide(from))
    if (source.version === undefined) {
      return yield* new StateError({ reason: new NoState({ app: key.app, stage: key.stage }) })
    }
    const target = yield* to.read(key)
    if (target.version !== undefined) {
      return yield* new StateConflict({
        message: `the target store already has state for ${key.app}/${key.stage}`
      })
    }
    yield* to.write(key, source.resources, undefined)
    return source.resources.length
  })
  return yield* Effect.acquireRelease(to.lock(key, owner, 60_000), () =>
    to.unlock(key, owner).pipe(Effect.ignore)
  ).pipe(Effect.andThen(copy), Effect.scoped)
})
