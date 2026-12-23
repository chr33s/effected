/**
 * The subset of the Gemini API (`v1beta`) wire format used by this package.
 *
 * Response enums are plain strings, and steps are open records, so what Google adds later still
 * decodes and can be sent back exactly as received.
 *
 * @see https://ai.google.dev/api/interactions-api
 * @since 0.1.0
 */
import { Schema } from "effect"

const JsonObject = Schema.Record(Schema.String, Schema.Json)
const Tagged = Schema.StructWithRest(Schema.Struct({ type: Schema.String }), [JsonObject])

// =============================================================================
// Steps
// =============================================================================

/** A `text`, `image`, `audio`, `video` or `document` block. */
export const Content = Tagged
export type Content = typeof Content.Type

/** One entry of an interaction's timeline, such as `user_input`, `thought` or `function_call`. */
export const Step = Tagged
export type Step = typeof Step.Type

/** Incremental data for a step. */
export const StepDelta = Tagged
export type StepDelta = typeof StepDelta.Type

// =============================================================================
// Create interaction request
// =============================================================================

export interface FunctionTool {
  readonly type: "function"
  readonly name: string
  readonly description?: string | undefined
  readonly parameters?: unknown
}

export type Tool = FunctionTool | (object & { readonly type: string })

export type ToolChoiceMode = "auto" | "any" | "none" | "validated"

export type ToolChoice =
  | ToolChoiceMode
  | {
      readonly allowed_tools: {
        readonly mode?: ToolChoiceMode | undefined
        readonly tools?: ReadonlyArray<string> | undefined
      }
    }

export interface SafetySetting {
  readonly type:
    | "hate_speech"
    | "dangerous_content"
    | "harassment"
    | "sexually_explicit"
    | "jailbreak"
  readonly threshold: "block_low_and_above" | "block_medium_and_above" | "block_only_high" | "off"
  readonly method?: "severity" | "probability" | undefined
}

/** `temperature`, `top_p` and `top_k` are left out: Gemini 4 ignores or rejects them. */
export interface GenerationConfig {
  readonly max_output_tokens?: number | undefined
  /** `minimal` and `xhigh` are not supported by every model. */
  readonly thinking_level?: "minimal" | "low" | "medium" | "high" | "xhigh" | undefined
  /** `auto` returns thought summaries as reasoning parts. */
  readonly thinking_summaries?: "auto" | "none" | undefined
  readonly stop_sequences?: ReadonlyArray<string> | undefined
  readonly seed?: number | undefined
  readonly tool_choice?: ToolChoice | undefined
  /** Streams partial arguments. Only for streams whose tools are all functions. */
  readonly stream_function_call_arguments?: boolean | undefined
  readonly image_config?: object | undefined
}

export type ResponseFormat =
  | {
      readonly type: "text"
      readonly mime_type?: "application/json" | "text/plain" | undefined
      readonly schema?: unknown
    }
  | {
      readonly type: "image"
      readonly mime_type?: "image/jpeg" | "image/png" | undefined
      readonly delivery?: "inline" | "uri" | undefined
      readonly aspect_ratio?: string | undefined
      readonly image_size?: "512" | "1K" | "2K" | "4K" | "8K" | undefined
      readonly background?: "auto" | "transparent" | "opaque" | undefined
    }
  | (object & { readonly type: "audio" | "video" })

export interface CreateInteractionRequest {
  readonly model: string
  readonly input?: string | ReadonlyArray<Step> | undefined
  readonly system_instruction?: string | undefined
  readonly tools?: ReadonlyArray<Tool> | undefined
  readonly generation_config?: GenerationConfig | undefined
  readonly response_format?: ResponseFormat | ReadonlyArray<ResponseFormat> | undefined
  readonly previous_interaction_id?: string | undefined
  /** Whether Google keeps the interaction. Defaults to `true`. */
  readonly store?: boolean | undefined
  readonly background?: boolean | undefined
  /** From an interaction that ended with `requires_continuation`. */
  readonly continuation_token?: string | undefined
  readonly cache_control?: "off" | { readonly mode: "off" } | undefined
  readonly service_tier?: "flex" | "standard" | "priority" | undefined
  readonly safety_settings?: ReadonlyArray<SafetySetting> | undefined
  readonly labels?: Readonly<Record<string, string>> | undefined
}

// =============================================================================
// Interaction
// =============================================================================

export const Usage = Schema.Struct({
  /** Includes cached tokens, but not tool-use tokens. */
  total_input_tokens: Schema.optionalKey(Schema.Int),
  total_cached_tokens: Schema.optionalKey(Schema.Int),
  total_tool_use_tokens: Schema.optionalKey(Schema.Int),
  /** Does not include thought tokens. */
  total_output_tokens: Schema.optionalKey(Schema.Int),
  total_thought_tokens: Schema.optionalKey(Schema.Int),
  total_tokens: Schema.optionalKey(Schema.Int),
  input_tokens_by_modality: Schema.optionalKey(Schema.Json),
  output_tokens_by_modality: Schema.optionalKey(Schema.Json),
  cached_tokens_by_modality: Schema.optionalKey(Schema.Json),
  tool_use_tokens_by_modality: Schema.optionalKey(Schema.Json),
  grounding_tool_count: Schema.optionalKey(Schema.Json)
})
export type Usage = typeof Usage.Type

/** `steps` has what the model generated. It is left out of stream events. */
export const Interaction = Schema.Struct({
  /** Missing when the interaction is not stored. */
  id: Schema.optionalKey(Schema.String),
  status: Schema.String,
  model: Schema.optionalKey(Schema.String),
  steps: Schema.optionalKey(Schema.Array(Step)),
  usage: Schema.optionalKey(Usage),
  service_tier: Schema.optionalKey(Schema.String),
  continuation_token: Schema.optionalKey(Schema.String),
  errors: Schema.optionalKey(Schema.Json)
})
export type Interaction = typeof Interaction.Type

// =============================================================================
// Stream events
// =============================================================================

export const InteractionCreated = Schema.Struct({
  event_type: Schema.Literal("interaction.created"),
  event_id: Schema.optionalKey(Schema.String),
  interaction: Interaction
})

export const InteractionStatusUpdate = Schema.Struct({
  event_type: Schema.Literal("interaction.status_update"),
  event_id: Schema.optionalKey(Schema.String),
  status: Schema.String,
  continuation_token: Schema.optionalKey(Schema.String),
  usage: Schema.optionalKey(Usage)
})

export const StepStarted = Schema.Struct({
  event_type: Schema.Literal("step.start"),
  event_id: Schema.optionalKey(Schema.String),
  index: Schema.Int,
  step: Step
})

export const StepDeltaReceived = Schema.Struct({
  event_type: Schema.Literal("step.delta"),
  event_id: Schema.optionalKey(Schema.String),
  index: Schema.Int,
  delta: StepDelta
})

export const StepStopped = Schema.Struct({
  event_type: Schema.Literal("step.stop"),
  event_id: Schema.optionalKey(Schema.String),
  index: Schema.Int
})

export const InteractionCompleted = Schema.Struct({
  event_type: Schema.Literal("interaction.completed"),
  event_id: Schema.optionalKey(Schema.String),
  interaction: Interaction
})

export const InteractionEvent = Schema.Union([
  InteractionCreated,
  InteractionStatusUpdate,
  StepStarted,
  StepDeltaReceived,
  StepStopped,
  InteractionCompleted
])
export type InteractionEvent = typeof InteractionEvent.Type

// =============================================================================
// Embeddings
// =============================================================================

export interface EmbedContentConfig {
  /** Not supported by `gemini-embedding-2`, which takes the task as a prefix of the text. */
  readonly taskType?:
    | "RETRIEVAL_QUERY"
    | "RETRIEVAL_DOCUMENT"
    | "SEMANTIC_SIMILARITY"
    | "CLASSIFICATION"
    | "CLUSTERING"
    | "QUESTION_ANSWERING"
    | "FACT_VERIFICATION"
    | "CODE_RETRIEVAL_QUERY"
    | undefined
  readonly title?: string | undefined
  readonly outputDimensionality?: number | undefined
  readonly autoTruncate?: boolean | undefined
}

export interface EmbedContent {
  readonly parts: ReadonlyArray<
    | { readonly text: string }
    | { readonly inlineData: { readonly mimeType: string; readonly data: string } }
    | { readonly fileData: { readonly mimeType?: string; readonly fileUri: string } }
  >
}

export interface BatchEmbedContentsRequest {
  readonly model: string
  /** One embedding is returned per content, in order. */
  readonly contents: ReadonlyArray<EmbedContent>
  readonly config?: EmbedContentConfig | undefined
}

export const BatchEmbedContentsResponse = Schema.Struct({
  embeddings: Schema.optionalKey(
    Schema.Array(Schema.Struct({ values: Schema.optionalKey(Schema.Array(Schema.Finite)) }))
  ),
  usageMetadata: Schema.optionalKey(
    Schema.Struct({ promptTokenCount: Schema.optionalKey(Schema.Int) })
  )
})
export type BatchEmbedContentsResponse = typeof BatchEmbedContentsResponse.Type

// =============================================================================
// Errors
// =============================================================================

/** `code` is a string such as `rate_limit_exceeded`, or the HTTP status for embeddings. */
export const ErrorResponse = Schema.Struct({
  error: Schema.Struct({
    code: Schema.optionalKey(Schema.Union([Schema.String, Schema.Int])),
    message: Schema.optionalKey(Schema.String),
    status: Schema.optionalKey(Schema.String),
    /** `google.rpc` details. Only the fields this package reads are kept. */
    details: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          reason: Schema.optionalKey(Schema.String),
          retryDelay: Schema.optionalKey(Schema.String)
        })
      )
    )
  })
})
export type ErrorResponse = typeof ErrorResponse.Type
