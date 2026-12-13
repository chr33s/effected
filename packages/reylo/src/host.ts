import * as NodeServices from "@effect/platform-node/NodeServices"
import type { Effect } from "effect"
import { Context, Layer, ManagedRuntime, Semaphore } from "effect"

/**
 * The wasm engine is one mutable memory, so analysis holds this one-permit lock. This module
 * stays external in every bundle, so a process has one lock and one runtime.
 */
export class EngineLock extends Context.Service<EngineLock, Semaphore.Semaphore>()(
  "@chr33s/effected-reylo/EngineLock"
) {
  static readonly layer: Layer.Layer<EngineLock> = Layer.effect(EngineLock, Semaphore.make(1))
}

/** Run `effect` while holding the engine. Sections do not nest: the lock is not reentrant. */
export const exclusive = <A, E, R>(
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E, R | EngineLock> => EngineLock.use((lock) => lock.withPermits(1)(effect))

export type HostServices = EngineLock | NodeServices.NodeServices

export const HostLayer: Layer.Layer<HostServices> = Layer.mergeAll(
  EngineLock.layer,
  NodeServices.layer
)

/** The process-wide runtime that bundler hooks, the loader, and the content mapper run on. */
export const host = ManagedRuntime.make(HostLayer)
