/**
 * Effect AI's `EmbeddingModel` on Gemini's `batchEmbedContents`.
 *
 * @since 0.1.0
 */
import { Array, Context, Effect, Layer } from "effect"
import { AiError, EmbeddingModel, Model as AiModel } from "effect/ai"
import { dual } from "effect/Function"
import { GeminiClient } from "./GeminiClient.ts"
import { GeminiConfig } from "./GeminiConfig.ts"
import type { EmbedContentConfig } from "./GeminiSchema.ts"

export type Model = "gemini-embedding-2" | "gemini-embedding-001"

/** Request defaults and scoped overrides. */
export class Config extends Context.Service<
  Config,
  EmbedContentConfig & { readonly model?: string | undefined }
>()("@chr33s/effected-ai-gemini/GeminiEmbeddingModel/Config") {}

/** The most contents Gemini accepts in one `batchEmbedContents` request. */
const MAX_BATCH_SIZE = 100

/** An embedding model, with its dimensions, to use with `Effect.provide`. */
export const model = (
  model: (string & {}) | Model,
  options: {
    readonly dimensions: number
    readonly config?: Omit<typeof Config.Service, "model" | "outputDimensionality"> | undefined
  }
): AiModel.Model<
  "gemini",
  EmbeddingModel.EmbeddingModel | EmbeddingModel.Dimensions,
  GeminiClient
> =>
  AiModel.make(
    "gemini",
    model,
    Layer.merge(
      layer({ model, config: { ...options.config, outputDimensionality: options.dimensions } }),
      Layer.succeed(EmbeddingModel.Dimensions, options.dimensions)
    )
  )

export const make = Effect.fnUntraced(function* (options: {
  readonly model: (string & {}) | Model
  readonly config?: Omit<typeof Config.Service, "model"> | undefined
}): Effect.fn.Return<EmbeddingModel.EmbeddingModel, never, GeminiClient> {
  const client = yield* GeminiClient

  return yield* EmbeddingModel.make({
    batchKey: (context) => [
      Context.getOrUndefined(context, Config),
      Context.getOrUndefined(context, GeminiConfig)
    ],
    embedMany: Effect.fnUntraced(function* ({ inputs }) {
      const services = yield* Effect.context<never>()
      const { model = options.model, ...config } = {
        ...options.config,
        ...Context.getOrUndefined(services, Config)
      }
      const responses = yield* Effect.forEach(Array.chunksOf(inputs, MAX_BATCH_SIZE), (chunk) =>
        client.batchEmbedContents({
          model,
          contents: chunk.map((text) => ({ parts: [{ text }] })),
          config
        })
      )
      const results = responses.flatMap((response) =>
        (response.embeddings ?? []).map((embedding) => [...(embedding.values ?? [])])
      )
      if (results.length !== inputs.length || results.some((vector) => vector.length === 0)) {
        return yield* AiError.make({
          module: "GeminiEmbeddingModel",
          method: "embedMany",
          reason: new AiError.InvalidOutputError({
            description: `Expected ${inputs.length} non-empty embeddings, received ${results.length}`
          })
        })
      }
      const counts = responses.flatMap((response) => response.usageMetadata?.promptTokenCount ?? [])
      return {
        results,
        usage: {
          inputTokens:
            counts.length === 0 ? undefined : counts.reduce((total, count) => total + count, 0)
        }
      }
    })
  })
})

export const layer = (options: {
  readonly model: (string & {}) | Model
  readonly config?: Omit<typeof Config.Service, "model"> | undefined
}): Layer.Layer<EmbeddingModel.EmbeddingModel, never, GeminiClient> =>
  Layer.effect(EmbeddingModel.EmbeddingModel, make(options))

/** Overrides request config for the given effect. */
export const withConfigOverride: {
  (
    overrides: typeof Config.Service
  ): <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, Exclude<R, Config>>
  <A, E, R>(
    self: Effect.Effect<A, E, R>,
    overrides: typeof Config.Service
  ): Effect.Effect<A, E, Exclude<R, Config>>
} = dual(
  2,
  <A, E, R>(
    self: Effect.Effect<A, E, R>,
    overrides: typeof Config.Service
  ): Effect.Effect<A, E, Exclude<R, Config>> =>
    Effect.contextWith((services: Context.Context<never>) =>
      Effect.provideService(self, Config, {
        ...Context.getOrUndefined(services, Config),
        ...overrides
      })
    )
)
