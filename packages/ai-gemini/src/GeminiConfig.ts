/**
 * Scoped overrides for the HTTP client behind `GeminiClient`.
 *
 * @since 0.1.0
 */
import { Context, Effect } from "effect"
import { dual, flow } from "effect/Function"
import type { HttpClient } from "effect/http"

export interface Service {
  /** Wraps or replaces the `HttpClient` used for Gemini requests. */
  readonly transformClient?: ((client: HttpClient.HttpClient) => HttpClient.HttpClient) | undefined
}

/** Context reference read by `GeminiClient` on every request. */
export const GeminiConfig = Context.Reference<Service>("@chr33s/effected-ai-gemini/GeminiConfig", {
  defaultValue: () => ({})
})

/** Runs an effect with a transformed `HttpClient` for its Gemini requests. */
export const withClientTransform: {
  (
    transform: (client: HttpClient.HttpClient) => HttpClient.HttpClient
  ): <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  <A, E, R>(
    self: Effect.Effect<A, E, R>,
    transform: (client: HttpClient.HttpClient) => HttpClient.HttpClient
  ): Effect.Effect<A, E, R>
} = dual(
  2,
  <A, E, R>(
    self: Effect.Effect<A, E, R>,
    transformClient: (client: HttpClient.HttpClient) => HttpClient.HttpClient
  ) =>
    Effect.updateService(self, GeminiConfig, (config) => ({
      ...config,
      transformClient:
        config.transformClient === undefined
          ? transformClient
          : flow(config.transformClient, transformClient)
    }))
)
