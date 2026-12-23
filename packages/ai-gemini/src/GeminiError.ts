/**
 * Gemini metadata attached to `AiError` reasons.
 *
 * @since 0.1.0
 */

/** What the Gemini API reported about a failed request. */
export type GeminiErrorMetadata = {
  /** Such as `rate_limit_exceeded`. Embeddings use statuses like `RESOURCE_EXHAUSTED`. */
  readonly code: string | null
  /** The `google.rpc.ErrorInfo` reason, such as `API_KEY_INVALID`. */
  readonly errorReason: string | null
}

declare module "effect/ai/AiError" {
  export interface RateLimitErrorMetadata {
    readonly gemini?: GeminiErrorMetadata | null
  }
  export interface QuotaExhaustedErrorMetadata {
    readonly gemini?: GeminiErrorMetadata | null
  }
  export interface ContentPolicyErrorMetadata {
    readonly gemini?: GeminiErrorMetadata | null
  }
  export interface InvalidOutputErrorMetadata {
    readonly gemini?: GeminiErrorMetadata | null
  }
  export interface AuthenticationErrorMetadata {
    readonly gemini?: GeminiErrorMetadata | null
  }
  export interface InvalidRequestErrorMetadata {
    readonly gemini?: GeminiErrorMetadata | null
  }
  export interface InternalProviderErrorMetadata {
    readonly gemini?: GeminiErrorMetadata | null
  }
  export interface UnknownErrorMetadata {
    readonly gemini?: GeminiErrorMetadata | null
  }
}
