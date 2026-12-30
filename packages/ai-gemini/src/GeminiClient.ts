/**
 * Low-level service for the Gemini API. Requests go straight through Effect's
 * `HttpClient`, and failures map to `AiError`.
 *
 * @since 0.1.0
 */
import {
  Array,
  Context,
  Effect,
  Layer,
  Redacted,
  Result,
  Schema,
  SchemaTransformation,
  Stream
} from "effect"
import type { Config } from "effect"
import type { AiError } from "effect/ai"
import { Sse } from "effect/encoding"
import { identity } from "effect/Function"
import { Headers, HttpBody, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { GeminiConfig } from "./GeminiConfig.ts"
import {
  BatchEmbedContentsResponse,
  ErrorResponse,
  Interaction,
  InteractionEvent
} from "./GeminiSchema.ts"
import type { BatchEmbedContentsRequest, CreateInteractionRequest } from "./GeminiSchema.ts"
import {
  mapErrorResponse,
  mapHttpClientError,
  mapSchemaError,
  mapSseError
} from "./internal/errors.ts"

export interface Service {
  /**
   * The configured client, for endpoints without a helper here. It adds the base URL and API key,
   * and fails on error statuses.
   */
  readonly client: HttpClient.HttpClient

  /** Calls `interactions.create`. */
  readonly createInteraction: (
    request: CreateInteractionRequest
  ) => Effect.Effect<
    [body: Interaction, response: HttpClientResponse.HttpClientResponse],
    AiError.AiError
  >

  /** Calls `interactions.create` with `stream: true`. Unknown event types are skipped. */
  readonly createInteractionStream: (
    request: CreateInteractionRequest
  ) => Effect.Effect<
    [
      response: HttpClientResponse.HttpClientResponse,
      stream: Stream.Stream<InteractionEvent, AiError.AiError>
    ],
    AiError.AiError
  >

  /** Calls `models.batchEmbedContents`. */
  readonly batchEmbedContents: (
    request: BatchEmbedContentsRequest
  ) => Effect.Effect<BatchEmbedContentsResponse, AiError.AiError>
}

export class GeminiClient extends Context.Service<GeminiClient, Service>()(
  "@chr33s/effected-ai-gemini/GeminiClient"
) {}

export interface Options {
  /** Sent as `x-goog-api-key`. Leave it out for proxies, or to authenticate in `transformClient`. */
  readonly apiKey?: Redacted.Redacted<string> | undefined
  /** Defaults to `https://generativelanguage.googleapis.com/v1beta`. */
  readonly apiUrl?: string | undefined
  /** Wraps the HTTP client, for example to add retries or logging. */
  readonly transformClient?: ((client: HttpClient.HttpClient) => HttpClient.HttpClient) | undefined
}

const API_KEY_HEADER = "x-goog-api-key"

const withRedactedHeaders = Effect.updateService(
  Headers.CurrentRedactedNames,
  Array.append(API_KEY_HEADER)
)

/** `gemini-x` becomes `models/gemini-x`. Names with a collection, like `tunedModels/x`, are kept. */
const modelResource = (model: string): string => {
  const normalized = model.replace(/^\/+/, "")
  return normalized.includes("/") ? normalized : `models/${normalized}`
}

/** A generated image arrives in one event, and a 4K one can pass the default limit of 10 MiB. */
const MAX_EVENT_SIZE = 64 * 1024 * 1024

const KNOWN_EVENTS = new Set<string>([
  "error",
  ...InteractionEvent.members.map((member) => member.fields.event_type.literal)
])

const ErrorEvent = Schema.Struct({
  event_type: Schema.Literal("error"),
  ...ErrorResponse.fields
})

/** Google may add event types. Only those match, so a malformed known event still fails. */
const UnknownEvent = Schema.Struct({
  event_type: Schema.String.pipe(
    Schema.check(Schema.makeFilter((type: string) => !KNOWN_EVENTS.has(type)))
  )
}).pipe(
  Schema.decodeTo(
    Schema.Null,
    SchemaTransformation.transform({ decode: () => null, encode: () => ({ event_type: "" }) })
  )
)

const decodeEvent = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Union([InteractionEvent, ErrorEvent, UnknownEvent]))
)

const decodeInteraction = HttpClientResponse.schemaBodyJson(Interaction)
const decodeBatchEmbedContents = HttpClientResponse.schemaBodyJson(BatchEmbedContentsResponse)

const responseStream = (
  response: HttpClientResponse.HttpClientResponse
): Stream.Stream<InteractionEvent, AiError.AiError> =>
  response.stream.pipe(
    Stream.decodeText(),
    // Gemini sends no `retry:` fields, but a proxy might, and the decoder fails on them
    Stream.splitLines,
    Stream.filter((line) => !line.startsWith("retry:")),
    Stream.map((line) => `${line}\n`),
    Stream.pipeThroughChannel(Sse.decode({ maxEventSize: MAX_EVENT_SIZE })),
    Stream.takeWhile((event) => event.data.trim() !== "[DONE]"),
    Stream.filterMapEffect(
      Effect.fnUntraced(function* ({ data }) {
        if (data.trim() === "") {
          return Result.failVoid
        }
        const decoded = yield* decodeEvent(data)
        if (decoded === null) {
          return Result.failVoid
        }
        if (decoded.event_type === "error") {
          return yield* mapErrorResponse({
            method: "createInteractionStream",
            response,
            status: undefined,
            body: data,
            error: decoded
          })
        }
        return Result.succeed(decoded)
      })
    ),
    Stream.catchTags({
      Retry: (error) => Stream.die(error),
      SseError: (error) => Stream.fail(mapSseError(error, "createInteractionStream")),
      HttpClientError: (error) =>
        Stream.fromEffect(mapHttpClientError(error, "createInteractionStream")),
      SchemaError: (error) => Stream.fail(mapSchemaError(error, "createInteractionStream"))
    }),
    Stream.takeUntil((event) => event.event_type === "interaction.completed")
  )

export const make = Effect.fnUntraced(function* (
  options: Options
): Effect.fn.Return<Service, never, HttpClient.HttpClient> {
  const baseClient = yield* HttpClient.HttpClient

  const httpClient = baseClient.pipe(
    HttpClient.mapRequest((request) =>
      request.pipe(
        HttpClientRequest.prependUrl(
          options.apiUrl ?? "https://generativelanguage.googleapis.com/v1beta"
        ),
        options.apiKey === undefined
          ? identity
          : HttpClientRequest.setHeader(API_KEY_HEADER, Redacted.value(options.apiKey)),
        HttpClientRequest.acceptJson
      )
    ),
    HttpClient.filterStatusOk,
    options.transformClient ?? identity,
    // Also covers requests made with the exposed client
    HttpClient.transformResponse(withRedactedHeaders)
  )

  const post = (path: string, body: unknown) =>
    Effect.flatMap(GeminiConfig, (config) =>
      (config.transformClient?.(httpClient) ?? httpClient).execute(
        HttpClientRequest.post(path, { body: HttpBody.jsonUnsafe(body) })
      )
    ).pipe(withRedactedHeaders)

  const createInteraction: Service["createInteraction"] = (request) =>
    post("/interactions", request).pipe(
      Effect.flatMap((response) =>
        Effect.map(
          decodeInteraction(response),
          (decoded): [Interaction, HttpClientResponse.HttpClientResponse] => [decoded, response]
        )
      ),
      Effect.catchTags({
        HttpClientError: (error) => mapHttpClientError(error, "createInteraction"),
        SchemaError: (error) => Effect.fail(mapSchemaError(error, "createInteraction"))
      })
    )

  const createInteractionStream: Service["createInteractionStream"] = (request) =>
    post("/interactions", { ...request, stream: true }).pipe(
      Effect.map(
        (
          response
        ): [
          HttpClientResponse.HttpClientResponse,
          Stream.Stream<InteractionEvent, AiError.AiError>
        ] => [response, responseStream(response)]
      ),
      Effect.catchTag("HttpClientError", (error) =>
        mapHttpClientError(error, "createInteractionStream")
      )
    )

  const batchEmbedContents: Service["batchEmbedContents"] = ({ model, contents, config }) => {
    const resource = modelResource(model)
    const hasConfig =
      config !== undefined && Object.values(config).some((value) => value !== undefined)
    return post(`/${resource}:batchEmbedContents`, {
      requests: contents.map((content) => ({
        model: resource,
        content,
        ...(hasConfig ? { embedContentConfig: config } : null)
      }))
    }).pipe(
      Effect.flatMap(decodeBatchEmbedContents),
      Effect.catchTags({
        HttpClientError: (error) => mapHttpClientError(error, "batchEmbedContents"),
        SchemaError: (error) => Effect.fail(mapSchemaError(error, "batchEmbedContents"))
      })
    )
  }

  return GeminiClient.of({
    client: httpClient,
    createInteraction,
    createInteractionStream,
    batchEmbedContents
  })
})

export const layer = (options: Options): Layer.Layer<GeminiClient, never, HttpClient.HttpClient> =>
  Layer.effect(GeminiClient, make(options))

/** Like `layer`, with the settings loaded from `Config`. */
export const layerConfig = (options?: {
  readonly apiKey?: Config.Config<Redacted.Redacted<string> | undefined> | undefined
  readonly apiUrl?: Config.Config<string> | undefined
  readonly transformClient?: Options["transformClient"]
}): Layer.Layer<GeminiClient, Config.ConfigError, HttpClient.HttpClient> =>
  Layer.effect(
    GeminiClient,
    Effect.gen(function* () {
      const apiKey = options?.apiKey === undefined ? undefined : yield* options.apiKey
      const apiUrl = options?.apiUrl === undefined ? undefined : yield* options.apiUrl
      return yield* make({ apiKey, apiUrl, transformClient: options?.transformClient })
    })
  )
