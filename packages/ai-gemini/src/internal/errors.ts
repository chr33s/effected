import {
  Clock,
  Duration,
  Effect,
  Match,
  Option,
  Predicate,
  Redactable,
  Result,
  Schema
} from "effect"
import { AiError } from "effect/ai"
import type { Sse } from "effect/encoding"
import { Headers } from "effect/http"
import type { HttpClientError, HttpClientResponse } from "effect/http"
import { ErrorResponse } from "../GeminiSchema.ts"
import type { GeminiErrorMetadata } from "../GeminiError.ts"

const MODULE = "GeminiClient"

const decodeErrorResponse = Schema.decodeUnknownOption(Schema.fromJsonString(ErrorResponse))

export const mapSchemaError = (error: Schema.SchemaError, method: string): AiError.AiError =>
  AiError.make({
    module: MODULE,
    method,
    reason: AiError.InvalidResponseError.fromSchemaError(error)
  })

export const mapSseError = (error: Sse.SseError, method: string): AiError.AiError =>
  AiError.make({
    module: MODULE,
    method,
    reason: new AiError.InvalidResponseError({ description: error.message })
  })

export const mapHttpClientError = (
  error: HttpClientError.HttpClientError,
  method: string
): Effect.Effect<never, AiError.AiError> => {
  const networkError = (reason: HttpClientError.RequestError) =>
    Effect.fail(
      AiError.make({
        module: MODULE,
        method,
        reason: new AiError.NetworkError({
          reason: reason._tag,
          method: reason.request.method,
          url: reason.request.url,
          description: reason.description
        })
      })
    )
  const invalidOutput = (description: string) =>
    Effect.fail(
      AiError.make({
        module: MODULE,
        method,
        reason: new AiError.InvalidOutputError({ description })
      })
    )
  return Match.valueTags(error.reason, {
    TransportError: networkError,
    EncodeError: networkError,
    InvalidUrlError: networkError,
    StatusCodeError: (reason) => mapStatusCodeError(reason, method),
    DecodeError: (reason) => invalidOutput(reason.description ?? "Failed to decode response"),
    EmptyBodyError: (reason) => invalidOutput(reason.description ?? "Response body was empty")
  })
}

const mapStatusCodeError = Effect.fnUntraced(function* (
  { response }: HttpClientError.StatusCodeError,
  method: string
) {
  const body = yield* Effect.orElseSucceed(response.text, () => undefined)
  return yield* mapErrorResponse({
    method,
    response,
    status: response.status,
    body,
    error: Option.getOrUndefined(decodeErrorResponse(body))
  })
})

/** Input or output that Google refused. */
const BLOCKED_CODES = new Set([
  "blocklist",
  "content_blocked",
  "image_other",
  "image_prohibited_content",
  "image_recitation",
  "image_safety",
  "jailbreak",
  "language",
  "prohibited_content",
  "recitation",
  "safety",
  "spii"
])

/** The model generated something unusable. */
const GENERATION_CODES = new Set([
  "malformed_function_call",
  "malformed_tool_call",
  "missing_thought_signature",
  "no_image",
  "too_many_tool_calls",
  "unexpected_tool_call"
])

/**
 * Errors in the middle of a stream only have a code: a documented one, or else the name of the HTTP
 * status. Anything not listed is a server error.
 */
const STATUSES = new Map([
  ["invalid_request", 400],
  ["failed_precondition", 400],
  ["parameter_unknown", 400],
  ["authentication", 401],
  ["payment_required", 402],
  ["permission_denied", 403],
  ["not_found", 404],
  ["model_not_found", 404],
  ["already_exists", 409],
  ["aborted", 409],
  ["out_of_range", 416],
  ["rate_limit_exceeded", 429],
  ["quota_exceeded", 429],
  ["too_many_requests", 429],
  ["cancelled", 499],
  ["bad_request", 400],
  ["unauthorized", 401],
  ["forbidden", 403],
  ["method_not_allowed", 405],
  ["not_acceptable", 406],
  ["request_timeout", 408],
  ["conflict", 409],
  ["gone", 410],
  ["length_required", 411],
  ["precondition_failed", 412],
  ["content_too_large", 413],
  ["payload_too_large", 413],
  ["request_entity_too_large", 413],
  ["uri_too_long", 414],
  ["unsupported_media_type", 415],
  ["range_not_satisfiable", 416],
  ["requested_range_not_satisfiable", 416],
  ["unprocessable_content", 422],
  ["unprocessable_entity", 422],
  ["client_closed_request", 499]
])

/** Statuses besides 400 that mean the request itself has to change. */
const INVALID_REQUEST_STATUSES = new Set([404, 405, 406, 410, 411, 412, 413, 414, 415, 416, 422])

/**
 * Fails with the reason for an error envelope. `status` is undefined for an error in the middle of
 * a stream, whose response was a 200.
 */
export const mapErrorResponse = Effect.fnUntraced(function* (options: {
  readonly method: string
  readonly response: HttpClientResponse.HttpClientResponse
  readonly status: number | undefined
  readonly body: string | undefined
  readonly error: ErrorResponse | undefined
}): Effect.fn.Return<never, AiError.AiError> {
  const now = yield* Clock.currentTimeMillis
  return yield* AiError.make({
    module: MODULE,
    method: options.method,
    reason: toReason({ ...options, now })
  })
})

const toReason = ({
  response,
  status: httpStatus,
  body,
  error,
  now
}: {
  readonly response: HttpClientResponse.HttpClientResponse
  readonly status: number | undefined
  readonly body: string | undefined
  readonly error: ErrorResponse | undefined
  readonly now: number
}): AiError.AiErrorReason => {
  const details = error?.error.details ?? []
  const errorReason = details.find((detail) => detail.reason !== undefined)?.reason ?? null
  const rawCode = error?.error.code
  const code = typeof rawCode === "string" ? rawCode : (error?.error.status ?? null)
  const normalizedCode = code?.toLowerCase() ?? null
  const status = httpStatus ?? STATUSES.get(normalizedCode ?? "") ?? 500
  const gemini: GeminiErrorMetadata = { code, errorReason }
  const metadata = { gemini }
  const http = {
    response: httpResponseDetails(response),
    body
  }
  const description = AiError.buildErrorDescription({
    status,
    message: error?.error.message,
    method: response.request.method,
    url: response.request.url,
    errorType: code,
    body
  })

  if (normalizedCode !== null && BLOCKED_CODES.has(normalizedCode)) {
    return new AiError.ContentPolicyError({ description, metadata, http })
  }
  if (normalizedCode !== null && GENERATION_CODES.has(normalizedCode)) {
    return new AiError.InvalidOutputError({ description, metadata })
  }
  // Waiting does not help until credits are added or the daily quota resets
  if (status === 402 || normalizedCode === "quota_exceeded") {
    return new AiError.QuotaExhaustedError({ metadata, http })
  }
  // For embeddings, an invalid API key is a 400, not a 401
  if (errorReason === "API_KEY_INVALID") {
    return new AiError.AuthenticationError({ kind: "InvalidKey", description, metadata, http })
  }
  if (INVALID_REQUEST_STATUSES.has(status)) {
    return new AiError.InvalidRequestError({ description, metadata, http })
  }
  if (status === 429) {
    const retryDelay = details.find((detail) => detail.retryDelay !== undefined)?.retryDelay
    return new AiError.RateLimitError({
      retryAfter: headerRetryAfter(response, now) ?? parseRetryDelay(retryDelay),
      metadata,
      http
    })
  }
  return AiError.reasonFromHttpStatus({ status, description, metadata, http })
}

const redactHeaders = (response: HttpClientResponse.HttpClientResponse): Record<string, string> => {
  const redacted = Redactable.redact(response.headers)
  return Predicate.isObject(redacted)
    ? Object.fromEntries(Object.entries(redacted).map(([name, value]) => [name, String(value)]))
    : {}
}

export const httpResponseDetails = (response: HttpClientResponse.HttpClientResponse) => ({
  status: response.status,
  headers: redactHeaders(response)
})

const headerRetryAfter = (
  response: HttpClientResponse.HttpClientResponse,
  now: number
): Duration.Duration | undefined => {
  const raw = response.headers["retry-after"]
  if (raw === undefined) {
    return undefined
  }
  const parsed = Headers.parseRetryAfter(raw)
  return Result.isSuccess(parsed) ? Headers.retryAfterDelay(parsed.success, now) : undefined
}

/** Parses a `google.rpc.RetryInfo` delay, such as `"34.07s"`. */
const parseRetryDelay = (raw: string | undefined): Duration.Duration | undefined => {
  const seconds = /^(\d+(?:\.\d+)?)s$/.exec(raw ?? "")?.[1]
  if (seconds === undefined) {
    return undefined
  }
  const parsed = Number(seconds)
  return Number.isFinite(parsed) ? Duration.seconds(parsed) : undefined
}
