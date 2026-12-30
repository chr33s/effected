/**
 * GraphQL over HTTP: `GET` and `POST`, batches, `application/json` and
 * `application/graphql-response+json`, Server-Sent Events, incremental
 * delivery over `multipart/mixed`, and WebSocket upgrades.
 */
import { ByteSize, Data, Effect, Layer, Option, Schema, Stream } from "effect"
import type { Duration } from "effect"
import { Sse } from "effect/encoding"
import { HttpIncomingMessage, HttpRouter, HttpServerResponse } from "effect/http"
import type { HttpServerRequest } from "effect/http"
import type { Request } from "../GraphQLServerRequest.ts"
import { GraphQLServer, RequestPayload, Response } from "./model.ts"
import type { ExecutionResult } from "./model.ts"
import { isOriginAllowed, serve as serveWebSocket } from "./websocket.ts"
import type { WebSocketOptions } from "./websocket.ts"

/** Options of `GraphQLServer.layerHttp`. */
export interface HttpOptions {
  /** The route path. Defaults to `/graphql`. */
  readonly path?: HttpRouter.PathInput | undefined
  /** Accept arrays of operations in one `POST`. Defaults to `false`. */
  readonly batching?: boolean | { readonly limit: number } | undefined
  /**
   * The largest `POST` body accepted, or `false` for no limit. Defaults to
   * effect's `HttpIncomingMessage.MaxBodySize` when it is set, then to 1 MiB.
   */
  readonly maxBodySize?: ByteSize.Input | false | undefined
  /** Accept graphql-ws connections on the same path. Defaults to `true`. */
  readonly websocket?: boolean | WebSocketOptions | undefined
  /**
   * How often to send a keep-alive comment on event streams, or `false` to
   * send none. Defaults to 12 seconds.
   */
  readonly keepAlive?: Duration.Input | false | undefined
}

const graphqlResponseJson = "application/graphql-response+json"
const applicationJson = "application/json"
const eventStream = "text/event-stream"
const multipartMixed = "multipart/mixed"

interface Accepts {
  readonly graphqlResponse: boolean
  readonly json: boolean
  readonly eventStream: boolean
  readonly multipart: boolean
  readonly any: boolean
}

// The media type of a header value, without parameters, lowercased.
const mediaType = (value: string): string => (value.split(";").at(0) ?? "").trim().toLowerCase()

const parseAccept = (header: string | undefined): Accepts => {
  const types = (header ?? "")
    .split(",")
    .map((part) => mediaType(part))
    .filter((t) => t !== "")
  return {
    graphqlResponse: types.includes(graphqlResponseJson),
    json: types.includes(applicationJson),
    eventStream: types.includes(eventStream),
    multipart: types.includes(multipartMixed),
    any: types.length === 0 || types.includes("*/*") || types.includes("application/*")
  }
}

const jsonResponse = (body: unknown, status: number, contentType: string) =>
  HttpServerResponse.text(JSON.stringify(body), {
    status,
    contentType: `${contentType}; charset=utf-8`
  })

const malformed = (message: string, status = 400, headers?: Readonly<Record<string, string>>) =>
  HttpServerResponse.text(JSON.stringify({ errors: [{ message }] }), {
    status,
    contentType: `${applicationJson}; charset=utf-8`,
    headers
  })

const sseFrame = (event: string, data: string) =>
  Sse.encoder.write(Sse.Event.make({ event, id: undefined, data }))

const sseResponse = (
  results: Stream.Stream<ExecutionResult>,
  keepAlive: Duration.Input | false
): HttpServerResponse.HttpServerResponse => {
  const frames = Stream.concat(
    Stream.map(results, (result) => sseFrame("next", JSON.stringify(result))),
    Stream.make(sseFrame("complete", ""))
  )
  const body =
    keepAlive === false
      ? frames
      : Stream.merge(
          frames,
          Stream.map(Stream.tick(keepAlive), () => ":\n\n"),
          { haltStrategy: "left" }
        )
  return HttpServerResponse.stream(Stream.encodeText(body), {
    contentType: `${eventStream}; charset=utf-8`,
    headers: { "cache-control": "no-cache" }
  })
}

// Incremental delivery over HTTP: each payload is one JSON part.
const multipartResponse = (
  results: Stream.Stream<ExecutionResult>
): HttpServerResponse.HttpServerResponse => {
  const parts = Stream.concat(
    Stream.map(
      results,
      (result) =>
        `\r\n---\r\nContent-Type: application/json; charset=utf-8\r\n\r\n${JSON.stringify(result)}`
    ),
    Stream.make("\r\n-----\r\n")
  )
  return HttpServerResponse.stream(Stream.encodeText(parts), {
    contentType: `${multipartMixed}; boundary="-"`,
    headers: { "cache-control": "no-cache" }
  })
}

const resultResponse = (
  response: {
    readonly result: ExecutionResult
    readonly status: number
    readonly wellFormed: boolean
  },
  accepts: Accepts
) => {
  if (!response.wellFormed) {
    return jsonResponse(
      response.result,
      response.status,
      accepts.graphqlResponse ? graphqlResponseJson : applicationJson
    )
  }
  return accepts.graphqlResponse
    ? jsonResponse(response.result, response.status, graphqlResponseJson)
    : jsonResponse(response.result, 200, applicationJson)
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

// A GET param holding JSON, or a response explaining why it is invalid.
const jsonParam = (
  url: URL,
  name: "variables" | "extensions"
): Option.Option<unknown> | HttpServerResponse.HttpServerResponse => {
  const value = url.searchParams.get(name)
  if (value === null || value === "") {
    return Option.none()
  }
  const decoded = decodeJson(value)
  return Option.isSome(decoded) ? decoded : malformed(`The ${name} param is invalid JSON.`)
}

const decodeBody = Schema.decodeUnknownOption(RequestPayload)

type Parsed = Data.TaggedEnum<{
  Single: { readonly request: Request }
  Batch: { readonly requests: ReadonlyArray<Request> }
  Invalid: { readonly response: HttpServerResponse.HttpServerResponse }
}>
const Parsed = Data.taggedEnum<Parsed>()

const readRequest = (request: HttpServerRequest.HttpServerRequest): Effect.Effect<Parsed> => {
  if (request.method === "GET") {
    if (!URL.canParse(request.url, "http://localhost")) {
      return Effect.succeed(Parsed.Invalid({ response: malformed("Invalid request URL.") }))
    }
    const url = new URL(request.url, "http://localhost")
    const variables = jsonParam(url, "variables")
    const extensions = jsonParam(url, "extensions")
    if (HttpServerResponse.isHttpServerResponse(variables)) {
      return Effect.succeed(Parsed.Invalid({ response: variables }))
    }
    if (HttpServerResponse.isHttpServerResponse(extensions)) {
      return Effect.succeed(Parsed.Invalid({ response: extensions }))
    }
    return Effect.succeed(
      Parsed.Single({
        request: {
          query: url.searchParams.get("query") ?? undefined,
          documentId: url.searchParams.get("documentId") ?? undefined,
          operationName: url.searchParams.get("operationName"),
          variables: Option.getOrUndefined(variables),
          extensions: Option.getOrUndefined(extensions),
          headers: request.headers,
          transport: "http"
        }
      })
    )
  }
  const contentType = mediaType(request.headers["content-type"] ?? "")
  if (contentType !== applicationJson && contentType !== graphqlResponseJson) {
    return Effect.succeed(
      Parsed.Invalid({
        response: malformed(
          `Unsupported Content-Type "${contentType}", expected "${applicationJson}".`,
          415
        )
      })
    )
  }
  const toRequest = (json: unknown): Request | undefined => {
    const body = decodeBody(json)
    return Option.isSome(body)
      ? { ...body.value, headers: request.headers, transport: "http" }
      : undefined
  }
  return request.json.pipe(
    Effect.map((json): Parsed => {
      if (Array.isArray(json)) {
        const requests = json.map(toRequest)
        const valid = requests.filter((r) => r !== undefined)
        return valid.length === requests.length
          ? Parsed.Batch({ requests: valid })
          : Parsed.Invalid({
              response: malformed("Every batched operation must be a JSON object.")
            })
      }
      const single = toRequest(json)
      return single === undefined
        ? Parsed.Invalid({ response: malformed("POST body must be a JSON object.") })
        : Parsed.Single({ request: single })
    }),
    Effect.catchReason("HttpServerError", "RequestParseError", ({ reason }) =>
      Effect.succeed(
        Parsed.Invalid({
          response:
            reason === "BodyTooLarge"
              ? malformed("The POST body is too large.", 413)
              : malformed("POST body sent invalid JSON.")
        })
      )
    ),
    Effect.orElseSucceed(() =>
      Parsed.Invalid({ response: malformed("POST body sent invalid JSON.") })
    )
  )
}

const defaultMaxBodySize = ByteSize.mebibytes(1)

// Reads the request, with `maxBodySize` or else the limit set around the server.
const readLimited = (
  request: HttpServerRequest.HttpServerRequest,
  maxBodySize: ByteSize.ByteSize | false | undefined
): Effect.Effect<Parsed> =>
  Effect.flatMap(HttpIncomingMessage.MaxBodySize, (inherited) => {
    const limit = maxBodySize ?? inherited ?? defaultMaxBodySize
    return Effect.provideService(
      readRequest(request),
      HttpIncomingMessage.MaxBodySize,
      limit === false ? undefined : limit
    )
  })

/** The answer to a WebSocket handshake from a page on another origin. */
export const forbiddenOrigin = {
  status: 403,
  message: "WebSocket connections from this origin are not allowed."
} as const

/** The HTTP handler of a `GraphQLServer`. */
export const httpHandler = (server: GraphQLServer["Service"], options?: HttpOptions) => {
  const keepAlive = options?.keepAlive ?? "12 seconds"
  const batchLimit =
    options?.batching === true
      ? 10
      : options?.batching === undefined || options.batching === false
        ? 0
        : options.batching.limit
  const websocket = options?.websocket ?? true
  const maxBodySize =
    options?.maxBodySize === undefined || options.maxBodySize === false
      ? options?.maxBodySize
      : ByteSize.fromInputUnsafe(options.maxBodySize)

  return Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest) {
    if (websocket !== false && request.headers.upgrade?.toLowerCase() === "websocket") {
      const websocketOptions = websocket === true ? undefined : websocket
      if (!isOriginAllowed(request.headers.origin, request.headers.host, websocketOptions)) {
        return malformed(forbiddenOrigin.message, forbiddenOrigin.status)
      }
      const socket = yield* Effect.orDie(request.upgrade)
      yield* Effect.scoped(serveWebSocket(server, socket, request.headers, websocketOptions))
      return HttpServerResponse.empty()
    }
    if (request.method !== "GET" && request.method !== "POST") {
      return malformed(`Method ${request.method} is not allowed.`, 405, { allow: "GET, POST" })
    }
    const accepts = parseAccept(request.headers.accept)
    if (
      !accepts.graphqlResponse &&
      !accepts.json &&
      !accepts.eventStream &&
      !accepts.multipart &&
      !accepts.any
    ) {
      return malformed(
        `Not acceptable, use "${graphqlResponseJson}", "${applicationJson}", "${eventStream}" or "${multipartMixed}".`,
        406
      )
    }
    const parsed = yield* readLimited(request, maxBodySize)
    if (Parsed.$is("Invalid")(parsed)) {
      return parsed.response
    }
    if (Parsed.$is("Batch")(parsed)) {
      if (batchLimit <= 0) {
        return malformed("Batched requests are not supported.")
      }
      if (parsed.requests.length > batchLimit) {
        return malformed(`Batches are limited to ${batchLimit} operations.`, 413)
      }
      const results = yield* Effect.forEach(parsed.requests, (single) => server.execute(single), {
        concurrency: "unbounded"
      })
      return jsonResponse(
        results,
        200,
        accepts.graphqlResponse ? graphqlResponseJson : applicationJson
      )
    }
    const wantsJson = accepts.graphqlResponse || accepts.json || accepts.any
    const response = yield* server.run(parsed.request, {
      allowMutations: request.method === "POST",
      allowSubscriptions: accepts.eventStream,
      allowIncremental: accepts.multipart || accepts.eventStream
    })
    return Response.$match(response, {
      Stream: ({ incremental, results }) =>
        incremental && accepts.multipart
          ? multipartResponse(results)
          : sseResponse(results, keepAlive),
      Result: (result) =>
        result.wellFormed && accepts.eventStream && !wantsJson
          ? sseResponse(Stream.make(result.result), false)
          : resultResponse(result, accepts)
    })
  })
}

/** Adds the GraphQL route to the `HttpRouter`. */
export const layerHttp = (
  options?: HttpOptions
): Layer.Layer<never, never, HttpRouter.HttpRouter | GraphQLServer> =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter
      const server = yield* GraphQLServer
      yield* router.add("*", options?.path ?? "/graphql", httpHandler(server, options))
    })
  )
