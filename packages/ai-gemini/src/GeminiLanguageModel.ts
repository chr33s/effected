/**
 * Effect AI's `LanguageModel` on Gemini's Interactions API, for Gemini 4 and later.
 *
 * @since 0.1.0
 */
import { Context, Effect, Layer, Stream } from "effect"
import type { Schema } from "effect"
import { LanguageModel, Model as AiModel, Tool } from "effect/ai"
import type { AiError, Response } from "effect/ai"
import { dual } from "effect/Function"
import type { Span } from "effect/Tracer"
import { GeminiClient } from "./GeminiClient.ts"
import type {
  Content,
  CreateInteractionRequest,
  GenerationConfig,
  Interaction,
  ResponseFormat,
  Step
} from "./GeminiSchema.ts"
import { toCodecGemini } from "./GeminiStructuredOutput.ts"
import { addGenAIAnnotations } from "./GeminiTelemetry.ts"
import { prepareInput } from "./internal/prompt.ts"
import { convertInteraction, streamConverter } from "./internal/response.ts"
import { prepareResponseSchema, prepareTools } from "./internal/tools.ts"

/** Model ids listed at https://ai.google.dev/gemini-api/docs/models. Any other string works too. */
export type Model =
  | "gemini-4-carbon"
  | "gemini-4-neon"
  | "gemini-helium"
  | "gemini-4-hydrogen"
  | "gemini-nano-banana-3"

// =============================================================================
// Configuration
// =============================================================================

export type ConfigService = Omit<
  CreateInteractionRequest,
  | "model"
  | "input"
  | "system_instruction"
  | "tools"
  | "previous_interaction_id"
  | "background"
  | "generation_config"
> & {
  readonly model?: string | undefined
  /** The tool choice comes from `toolChoice` instead. */
  readonly generation_config?: Omit<GenerationConfig, "tool_choice"> | undefined
  /**
   * Constrain function calls to their schema (`validated` mode). Applies to every tool in a
   * request, and is also turned on by `Tool.Strict`. Defaults to `false`.
   */
  readonly strictJsonSchema?: boolean | undefined
}

/**
 * Request defaults and scoped overrides. Overrides replace whole fields, except
 * `generation_config`, whose fields merge one by one.
 */
export const Config = Context.Reference<ConfigService>(
  "@chr33s/effected-ai-gemini/GeminiLanguageModel/Config",
  { defaultValue: () => ({}) }
)

const mergeConfig = (
  base: ConfigService | undefined,
  overrides: ConfigService | undefined
): ConfigService => {
  const generation_config =
    base?.generation_config === undefined && overrides?.generation_config === undefined
      ? undefined
      : { ...base?.generation_config, ...overrides?.generation_config }
  return {
    ...base,
    ...overrides,
    ...(generation_config === undefined ? null : { generation_config })
  }
}

/** Adds a JSON Schema to the configured formats, in place of any other text format. */
const withSchema = (
  configured: CreateInteractionRequest["response_format"],
  schema: unknown
): CreateInteractionRequest["response_format"] => {
  const text: ResponseFormat = { type: "text", mime_type: "application/json", schema }
  const others = [configured ?? []].flat().filter((format) => format.type !== "text")
  return others.length === 0 ? text : [text, ...others]
}

// =============================================================================
// Provider options and metadata
// =============================================================================

/** A step to send back exactly as received. Response parts carry it into the prompt. */
export type StepMetadata = {
  readonly step?: Step
}

/** Citations of the text, with their position in bytes. */
export type TextMetadata = {
  readonly annotations?: ReadonlyArray<Content>
}

export type ToolCallMetadata = StepMetadata & {
  readonly signature?: string
}

export type FileOptions = {
  readonly resolution?: "low" | "medium" | "high" | "ultra_high"
  /** Such as `"agentic"` for a video, or `{ type: "static", start_offset: "10s" }`. */
  readonly processing?: Schema.Json
  /** Such as `[{ type: "image_metadata", reference_type: "mask" }]`. */
  readonly annotations?: Schema.Json
  /** Of audio, in Hz. Raw formats such as `audio/l16` cannot be played without it. */
  readonly sample_rate?: number
  readonly channels?: number
}

export type SourceMetadata = {
  /** The kind of citation, such as `url_citation`. */
  readonly source: string
  readonly uri: string
}

export type FinishMetadata = Omit<Interaction, "steps">

declare module "effect/ai/Prompt" {
  export interface TextPartOptions extends ProviderOptions {
    readonly gemini?: TextMetadata | null
  }
  export interface ReasoningPartOptions extends ProviderOptions {
    readonly gemini?: StepMetadata | null
  }
  export interface FilePartOptions extends ProviderOptions {
    readonly gemini?: FileOptions | null
  }
  export interface ToolCallPartOptions extends ProviderOptions {
    readonly gemini?: ToolCallMetadata | null
  }
  export interface ToolResultPartOptions extends ProviderOptions {
    readonly gemini?: StepMetadata | null
  }
}

declare module "effect/ai/Response" {
  export interface TextPartMetadata extends ProviderMetadata {
    readonly gemini?: TextMetadata | null
  }
  export interface TextEndPartMetadata extends ProviderMetadata {
    readonly gemini?: TextMetadata | null
  }
  export interface ReasoningPartMetadata extends ProviderMetadata {
    readonly gemini?: StepMetadata | null
  }
  export interface ReasoningStartPartMetadata extends ProviderMetadata {
    readonly gemini?: StepMetadata | null
  }
  export interface ReasoningEndPartMetadata extends ProviderMetadata {
    readonly gemini?: StepMetadata | null
  }
  export interface FilePartMetadata extends ProviderMetadata {
    readonly gemini?: FileOptions | null
  }
  export interface ToolCallPartMetadata extends ProviderMetadata {
    readonly gemini?: ToolCallMetadata | null
  }
  export interface ToolResultPartMetadata extends ProviderMetadata {
    readonly gemini?: StepMetadata | null
  }
  export interface UrlSourcePartMetadata extends ProviderMetadata {
    readonly gemini?: SourceMetadata | null
  }
  export interface DocumentSourcePartMetadata extends ProviderMetadata {
    readonly gemini?: SourceMetadata | null
  }
  export interface FinishPartMetadata extends ProviderMetadata {
    readonly gemini?: FinishMetadata | null
  }
}

// =============================================================================
// Language model
// =============================================================================

/** A Gemini model to use with `Effect.provide` or an `ExecutionPlan`. */
export const model = (
  model: (string & {}) | Model,
  config?: Omit<ConfigService, "model">
): AiModel.Model<"gemini", LanguageModel.LanguageModel, GeminiClient> =>
  AiModel.make("gemini", model, layer({ model, config }))

export const make = Effect.fnUntraced(function* (options: {
  readonly model: (string & {}) | Model
  readonly config?: Omit<ConfigService, "model"> | undefined
}): Effect.fn.Return<LanguageModel.LanguageModel, never, GeminiClient> {
  const client = yield* GeminiClient

  const makeRequest = Effect.fnUntraced(function* (
    providerOptions: LanguageModel.ProviderOptions,
    toolNameMapper: Tool.NameMapper<ReadonlyArray<Tool.Any>>
  ): Effect.fn.Return<CreateInteractionRequest, AiError.AiError> {
    const {
      model = options.model,
      strictJsonSchema = false,
      ...config
    } = mergeConfig(options.config, yield* Config)

    // Google cannot continue from an interaction it does not keep
    const { previousResponseId, incrementalPrompt } =
      config.store === false
        ? { previousResponseId: undefined, incrementalPrompt: undefined }
        : providerOptions
    const { input, systemInstruction } = yield* prepareInput({
      prompt: providerOptions.prompt,
      incrementalPrompt,
      stored: config.store !== false,
      toolNameMapper
    })
    const { tools, toolChoice } = yield* prepareTools(providerOptions, strictJsonSchema)
    const { responseFormat } = providerOptions

    const generationConfig: GenerationConfig | undefined =
      config.generation_config === undefined && toolChoice === undefined
        ? undefined
        : {
            ...config.generation_config,
            ...(toolChoice === undefined ? null : { tool_choice: toolChoice })
          }

    const request: CreateInteractionRequest = {
      ...config,
      model,
      input,
      system_instruction: systemInstruction,
      previous_interaction_id: previousResponseId,
      ...(tools.length === 0 ? null : { tools }),
      ...(generationConfig === undefined ? null : { generation_config: generationConfig }),
      ...(responseFormat.type === "json"
        ? {
            response_format: withSchema(
              config.response_format,
              yield* prepareResponseSchema(responseFormat)
            )
          }
        : null)
    }
    annotateRequest(providerOptions.span, request)
    return request
  })

  return yield* LanguageModel.make({
    codecTransformer: toCodecGemini,
    supportsSystemMessagesInHistory: Effect.succeed(true),
    generateText: Effect.fnUntraced(function* (providerOptions) {
      const toolNameMapper = new Tool.NameMapper(providerOptions.tools)
      const request = yield* makeRequest(providerOptions, toolNameMapper)
      const [body, response] = yield* client.createInteraction(request)
      const parts = yield* convertInteraction(
        { options: providerOptions, toolNameMapper, response },
        body
      )
      parts.forEach((part) => annotatePart(providerOptions.span, part))
      return parts
    }),
    streamText: (providerOptions) =>
      Effect.gen(function* () {
        const toolNameMapper = new Tool.NameMapper(providerOptions.tools)
        const request = yield* makeRequest(providerOptions, toolNameMapper)
        const [response, stream] = yield* client.createInteractionStream(request)
        const converter = yield* streamConverter({
          options: providerOptions,
          toolNameMapper,
          response
        })
        return stream.pipe(
          Stream.mapEffect(converter.event),
          Stream.flattenIterable,
          Stream.concat(Stream.fromEffectDrain(converter.end)),
          Stream.tap((part) => Effect.sync(() => annotatePart(providerOptions.span, part)))
        )
      }).pipe(Stream.unwrap)
  })
})

export const layer = (options: {
  readonly model: (string & {}) | Model
  readonly config?: Omit<ConfigService, "model"> | undefined
}): Layer.Layer<LanguageModel.LanguageModel, never, GeminiClient> =>
  Layer.effect(LanguageModel.LanguageModel, make(options))

/** Overrides request config for the given effect. */
export const withConfigOverride: {
  (overrides: ConfigService): <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  <A, E, R>(self: Effect.Effect<A, E, R>, overrides: ConfigService): Effect.Effect<A, E, R>
} = dual(
  2,
  <A, E, R>(self: Effect.Effect<A, E, R>, overrides: ConfigService): Effect.Effect<A, E, R> =>
    Effect.updateService(self, Config, (base) => mergeConfig(base, overrides))
)

// =============================================================================
// Telemetry
// =============================================================================

const annotateRequest = (span: Span, request: CreateInteractionRequest): void => {
  const config = request.generation_config
  addGenAIAnnotations(span, {
    provider: { name: "gcp.gemini" },
    operation: { name: "chat" },
    request: {
      model: request.model,
      maxTokens: config?.max_output_tokens,
      stopSequences: config?.stop_sequences
    },
    gemini: { request: { thinkingLevel: config?.thinking_level } }
  })
}

const annotatePart = (
  span: Span,
  part: Response.PartEncoded | Response.StreamPartEncoded
): void => {
  if (part.type === "response-metadata") {
    addGenAIAnnotations(span, { response: { id: part.id, model: part.modelId } })
  }
  if (part.type === "finish") {
    const { inputTokens, outputTokens } = part.usage
    addGenAIAnnotations(span, {
      response: { finishReasons: [part.reason] },
      usage: { inputTokens: inputTokens.total, outputTokens: outputTokens.total },
      gemini: { response: { status: part.metadata?.gemini?.status } }
    })
    if (inputTokens.cacheRead !== undefined) {
      span.attribute("gen_ai.usage.cache_read.input_tokens", inputTokens.cacheRead)
    }
  }
}
