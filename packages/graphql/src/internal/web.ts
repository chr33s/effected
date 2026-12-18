/**
 * Shared wiring for fetch-handler transports: the HTTP handler and a runtime
 * for WebSockets, built from one memo map so they share one server.
 */
import { Effect, Layer, ManagedRuntime } from "effect"
import { HttpRouter } from "effect/http"
import { layerHttp } from "./http.ts"
import type { HttpOptions } from "./http.ts"
import { GraphQLServer } from "./model.ts"

export const subprotocol = "graphql-transport-ws"

export const isUpgrade = (request: globalThis.Request): boolean =>
  request.headers.get("upgrade")?.toLowerCase() === "websocket"

export const requestsSubprotocol = (request: globalThis.Request): boolean =>
  (request.headers.get("sec-websocket-protocol") ?? "")
    .split(",")
    .some((protocol) => protocol.trim() === subprotocol)

/** The headers a handshake response sends back for `request`. */
export const subprotocolHeaders = (request: globalThis.Request): Readonly<Record<string, string>> =>
  requestsSubprotocol(request) ? { "sec-websocket-protocol": subprotocol } : {}

export interface WebApp<E> {
  readonly handle: (request: globalThis.Request) => Promise<globalThis.Response>
  readonly runtime: ManagedRuntime.ManagedRuntime<GraphQLServer, E>
  readonly server: Promise<GraphQLServer["Service"]>
  readonly dispose: () => Promise<void>
}

export const webApp = <E>(
  server: Layer.Layer<GraphQLServer, E>,
  options?: HttpOptions & { readonly disableLogger?: boolean | undefined }
): WebApp<E> => {
  const memoMap = Layer.makeMemoMapUnsafe()
  const app = layerHttp({ ...options, websocket: false }).pipe(Layer.provide(server))
  const web = HttpRouter.toWebHandler(app, { disableLogger: options?.disableLogger, memoMap })
  const runtime = ManagedRuntime.make(server, { memoMap })
  let service: Promise<GraphQLServer["Service"]> | undefined
  return {
    handle: (request) => web.handler(request),
    runtime,
    get server() {
      service ??= runtime.runPromise(Effect.service(GraphQLServer))
      return service
    },
    dispose: async () => {
      await runtime.dispose()
      await web.dispose()
    }
  }
}
