/**
 * Effect AI's `EmbeddingModel` on Gemini's `batchEmbedContents`.
 *
 * @since 0.1.0
 */
import { Array, Context, Effect, Layer, Number, Predicate } from "effect"
import { AiError, EmbeddingModel, Model as AiModel } from "effect/ai"
import { dual } from "effect/Function"
import { GeminiClient } from "./GeminiClient.ts"
import { GeminiConfig } from "./GeminiConfig.ts"
import type { EmbedContentConfig } from "./GeminiSchema.ts"

export type Model = "gemini-embedding-2" | "gemini-embedding-001"

export type ConfigService = EmbedContentConfig & { readonly model?: string | undefined }

/** Request defaults and scoped overrides. */
export const Config = Context.Reference<ConfigService>(
  "@chr33s/effected-ai-gemini/GeminiEmbeddingModel/Config",
  { defaultValue: () => ({}) }
)

/** The most contents Gemini accepts in one `batchEmbedContents` request. */
const MAX_BATCH_SIZE = 100

/** An embedding model, with its dimensions, to use with `Effect.provide`. */
export const model = (
  model: (string & {}) | Model,
  options: {
    readonly dimensions: number
    readonly config?: Omit<ConfigService, "model" | "outputDimensionality"> | undefined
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
  readonly config?: Omit<ConfigService, "model"> | undefined
}): Effect.fn.Return<EmbeddingModel.EmbeddingModel, never, GeminiClient> {
  const client = yield* GeminiClient

  return yield* EmbeddingModel.make({
    batchKey: (context) => [
      Context.getOrUndefined(context, Config),
      Context.getOrUndefined(context, GeminiConfig)
    ],
    embedMany: Effect.fnUntraced(function* ({ inputs }) {
      const { model = options.model, ...config } = {
        ...options.config,
        ...(yield* Config)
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
      const nonEmptyCount = results.filter((vector) => vector.length > 0).length
      if (results.length !== inputs.length || nonEmptyCount !== inputs.length) {
        return yield* AiError.make({
          module: "GeminiEmbeddingModel",
          method: "embedMany",
          reason: new AiError.InvalidOutputError({
            description: `Expected ${inputs.length} non-empty embeddings, received ${nonEmptyCount} non-empty (total ${results.length})`
          })
        })
      }
      const counts = responses
        .map((response) => response.usageMetadata?.promptTokenCount)
        .filter(Predicate.isNotUndefined)
      return {
        results,
        usage: {
          inputTokens: counts.length === 0 ? undefined : Number.sumAll(counts)
        }
      }
    })
  })
})

export const layer = (options: {
  readonly model: (string & {}) | Model
  readonly config?: Omit<ConfigService, "model"> | undefined
}): Layer.Layer<EmbeddingModel.EmbeddingModel, never, GeminiClient> =>
  Layer.effect(EmbeddingModel.EmbeddingModel, make(options))

/** Overrides request config for the given effect. */
export const withConfigOverride: {
  (overrides: ConfigService): <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  <A, E, R>(self: Effect.Effect<A, E, R>, overrides: ConfigService): Effect.Effect<A, E, R>
} = dual(
  2,
  <A, E, R>(self: Effect.Effect<A, E, R>, overrides: ConfigService): Effect.Effect<A, E, R> =>
    Effect.updateService(self, Config, (base) => ({ ...base, ...overrides }))
)
