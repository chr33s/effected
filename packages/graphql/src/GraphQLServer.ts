/**
 * The GraphQL server service and its transports, the counterpart of
 * `RpcServer`.
 *
 * **Details**
 *
 * `GraphQLBuilder.layer` builds the {@link GraphQLServer} service, which
 * parses, validates and runs requests. {@link layerHttp} serves it on an
 * `HttpRouter`:
 *
 * - `POST` with a JSON body runs any operation, or an array of them when
 *   `batching` is on; `GET` runs queries.
 * - Clients that accept `application/graphql-response+json` get `4xx`/`5xx`
 *   statuses for responses without `data`; `application/json` gets `200`.
 * - Subscriptions stream as Server-Sent Events (`next`, then `complete`).
 * - `@defer` and `@stream` payloads stream as `multipart/mixed` or
 *   Server-Sent Events, whichever the client accepts.
 * - WebSocket upgrades on the same path speak graphql-ws
 *   (`graphql-transport-ws`). With {@link toWebHandler}, pass the runtime's
 *   upgrade as `upgradeWebSocket`.
 *
 * `effect/graphql`'s `GraphQLProtocol.layerHttp` and
 * `GraphQLProtocol.layerWebSocket` both work against it.
 *
 * @since 0.1.0
 */
import { Effect, Predicate } from "effect"
import type { Layer } from "effect"
import { Headers } from "effect/http"
import type { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { Socket } from "effect/socket"
import { httpHandler, layerHttp as internalLayerHttp } from "./internal/http.ts"
import type { HttpOptions } from "./internal/http.ts"
import {
  isUpgrade,
  rejectOrigin,
  webApp,
  requestsSubprotocol,
  subprotocol,
  subprotocolHeaders
} from "./internal/web.ts"
import { serve as serveWebSocket } from "./internal/websocket.ts"
import {
  GraphQLServer as GraphQLServerService,
  Response as ResponseEnum
} from "./internal/model.ts"

export type { HttpOptions } from "./internal/http.ts"
export type { ExecutionResult, RunOptions } from "./internal/model.ts"
export type { WebSocketOptions } from "./internal/websocket.ts"

/**
 * The server service.
 *
 * @category services
 * @since 0.1.0
 */
export const GraphQLServer = GraphQLServerService

/**
 * The server service.
 *
 * @category services
 * @since 0.1.0
 */
export type GraphQLServer = GraphQLServerService

/**
 * The outcome of `GraphQLServer.run`: a single `Result`, or a `Stream` of
 * subscription events or incremental payloads.
 *
 * @category models
 * @since 0.1.0
 */
export type Response = ResponseEnum

/**
 * Constructors and matchers for {@link Response}.
 *
 * @category constructors
 * @since 0.1.0
 */
export const Response = ResponseEnum

/**
 * The HTTP handler of a server, for mounting anywhere an
 * `HttpServerRequest` is available.
 *
 * @category constructors
 * @since 0.1.0
 */
export const toHttpHandler: (
  server: GraphQLServer["Service"],
  options?: Omit<HttpOptions, "path">
) => (
  request: HttpServerRequest.HttpServerRequest
) => Effect.Effect<HttpServerResponse.HttpServerResponse> = httpHandler

/**
 * Adds the GraphQL route to the `HttpRouter`.
 *
 * **Example** (Serving with Node)
 *
 * ```ts
 * import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
 * import { Layer } from "effect"
 * import { HttpRouter } from "effect/http"
 * import { createServer } from "node:http"
 * import { GraphQLServer } from "@chr33s/effected-graphql"
 *
 * declare const ServerLive: Layer.Layer<GraphQLServer.GraphQLServer>
 *
 * HttpRouter.serve(GraphQLServer.layerHttp({ path: "/graphql" }).pipe(Layer.provide(ServerLive))).pipe(
 *   Layer.provide(NodeHttpServer.layer(createServer, { port: 4000 })),
 *   Layer.launch,
 *   NodeRuntime.runMain
 * )
 * ```
 *
 * @category layers
 * @since 0.1.0
 */
export const layerHttp: (
  options?: HttpOptions
) => Layer.Layer<never, never, HttpRouter.HttpRouter | GraphQLServer> = internalLayerHttp

/**
 * A fetch handler and its disposer.
 *
 * @category models
 * @since 0.1.0
 */
export interface WebHandler {
  readonly handler: (request: globalThis.Request) => Promise<globalThis.Response>
  readonly dispose: () => Promise<void>
}

/**
 * What a runtime's WebSocket upgrade returns: the server end of the socket,
 * and the response that completes the handshake.
 *
 * @category models
 * @since 0.1.0
 */
export interface WebSocketUpgradeResult {
  readonly socket: Socket.WebSocketLike
  readonly response: globalThis.Response
}

/**
 * Upgrades a web `Request` to a WebSocket, for {@link toWebHandler}. Use
 * {@link upgradeCloudflare} or {@link upgradeDeno}, or write one for another
 * runtime.
 *
 * @category models
 * @since 0.1.0
 */
export type WebSocketUpgrade = (
  request: globalThis.Request
) => WebSocketUpgradeResult | Promise<WebSocketUpgradeResult>

/**
 * The WebSocket upgrade of Cloudflare Workers. Pass the runtime's
 * `WebSocketPair`.
 *
 * **Example** (A Worker with graphql-ws)
 *
 * ```ts
 * const { handler } = GraphQLServer.toWebHandler(ServerLive, {
 *   upgradeWebSocket: GraphQLServer.upgradeCloudflare(WebSocketPair)
 * })
 * export default { fetch: handler }
 * ```
 *
 * @category constructors
 * @since 0.1.0
 */
export const upgradeCloudflare =
  (
    WebSocketPair: new () => {
      readonly 0: unknown
      readonly 1: Socket.WebSocketLike & { accept(): void }
    }
  ): WebSocketUpgrade =>
  (request) => {
    const pair = new WebSocketPair()
    const server = pair[1]
    server.accept()
    // Workers answer the handshake with a 101 carrying the client end, and
    // must echo the subprotocol themselves.
    const init = {
      status: 101,
      webSocket: pair[0],
      headers: subprotocolHeaders(request)
    }
    return {
      socket: server,
      response: new globalThis.Response(null, init)
    }
  }

/**
 * The WebSocket upgrade of Deno. Pass `Deno.upgradeWebSocket`.
 *
 * @category constructors
 * @since 0.1.0
 */
export const upgradeDeno =
  (
    upgradeWebSocket: (
      request: globalThis.Request,
      options?: { readonly protocol?: string }
    ) => { readonly socket: unknown; readonly response: globalThis.Response }
  ): WebSocketUpgrade =>
  (request) => {
    const { response, socket } = upgradeWebSocket(
      request,
      requestsSubprotocol(request) ? { protocol: subprotocol } : {}
    )
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a Deno WebSocket is a WHATWG WebSocket
    return { socket: socket as Socket.WebSocketLike, response }
  }

/**
 * Options of {@link toWebHandler}.
 *
 * @category models
 * @since 0.1.0
 */
export interface WebHandlerOptions extends HttpOptions {
  readonly disableLogger?: boolean | undefined
  /** Accept graphql-ws connections with this runtime's WebSocket upgrade. */
  readonly upgradeWebSocket?: WebSocketUpgrade | undefined
}

const hasBufferedAmount = (
  socket: Socket.WebSocketLike
): socket is Socket.WebSocketLike & { readonly bufferedAmount: number } =>
  "bufferedAmount" in socket && Predicate.isNumber(socket.bufferedAmount)

/**
 * Builds a fetch handler, `(request: Request) => Promise<Response>`, for
 * Cloudflare Workers, Deno, Bun and other runtimes with web `Request`s.
 *
 * **Details**
 *
 * With `upgradeWebSocket`, requests with `Upgrade: websocket` on any path
 * speak graphql-ws over the socket the runtime returns, with the limits and
 * `allowedOrigins` of the `websocket` option. On Bun, serve with
 * `layerHttp` and `BunHttpServer`, which upgrades requests itself.
 *
 * **Example** (A Cloudflare Worker)
 *
 * ```ts
 * import type { Layer } from "effect"
 * import { GraphQLServer } from "@chr33s/effected-graphql"
 *
 * declare const ServerLive: Layer.Layer<GraphQLServer.GraphQLServer>
 *
 * const { handler } = GraphQLServer.toWebHandler(ServerLive)
 * export default { fetch: handler }
 * ```
 *
 * @category converting
 * @since 0.1.0
 */
export const toWebHandler = <E>(
  server: Layer.Layer<GraphQLServer, E>,
  options?: WebHandlerOptions
): WebHandler => {
  const app = webApp(server, options)
  const upgrade = options?.upgradeWebSocket
  const websocketOptions = Predicate.isObject(options?.websocket) ? options.websocket : undefined
  return {
    handler: async (request) => {
      if (options?.websocket === false || upgrade === undefined || !isUpgrade(request)) {
        return app.handle(request)
      }
      const rejected = rejectOrigin(request, websocketOptions)
      if (rejected !== undefined) {
        return rejected
      }
      const service = await app.server
      const { response, socket } = await upgrade(request)
      const connection = Socket.fromWebSocket(
        Effect.acquireRelease(Effect.succeed(socket), (ws) =>
          Effect.ignore(Effect.try(() => ws.close(1001)))
        ),
        { disableReconnects: true }
      )
      app.runtime.runFork(
        Effect.scoped(
          Effect.flatMap(connection, (effectSocket) =>
            serveWebSocket(
              service,
              effectSocket,
              Headers.fromInput(request.headers),
              websocketOptions,
              // Writes to a standard WebSocket only queue, and never wait.
              () => (hasBufferedAmount(socket) ? socket.bufferedAmount : 0)
            )
          )
        )
      )
      return response
    },
    dispose: app.dispose
  }
}
