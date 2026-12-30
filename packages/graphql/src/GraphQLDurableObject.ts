/**
 * Serves a `GraphQLServer` from a Cloudflare Durable Object, with graphql-ws
 * over the WebSocket Hibernation API.
 *
 * **Details**
 *
 * The Durable Object accepts WebSockets with `ctx.acceptWebSocket`, so it can
 * hibernate while connections are idle. Each connection's protocol state,
 * its connection params, the headers listed in `persistHeaders` and the
 * operations still running, is kept in the socket's attachment. When the
 * object wakes, operations that were running start again: a subscription
 * resumes from the next event, without the events published while it slept.
 *
 * An attachment holds at most 2,048 bytes. Operations whose payload does not
 * fit end with an error after a restart instead of resuming.
 *
 * **Example** (A Durable Object)
 *
 * ```ts
 * import { DurableObject } from "cloudflare:workers"
 * import { GraphQLDurableObject } from "@chr33s/effected-graphql"
 *
 * export class GraphQL extends DurableObject {
 *   readonly graphql = GraphQLDurableObject.make(this.ctx, ServerLive, { WebSocketPair })
 *
 *   fetch(request: Request) {
 *     return this.graphql.fetch(request)
 *   }
 *   webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
 *     return this.graphql.webSocketMessage(ws, message)
 *   }
 *   webSocketClose(ws: WebSocket, code: number, reason: string) {
 *     return this.graphql.webSocketClose(ws, code, reason)
 *   }
 *   webSocketError(ws: WebSocket, error: unknown) {
 *     return this.graphql.webSocketError(ws, error)
 *   }
 * }
 * ```
 *
 * @since 0.1.0
 */
import { Effect, Exit, FiberMap, Option, Predicate, Schema, Scope } from "effect"
import type { Layer } from "effect"
import { Headers } from "effect/http"
import type { HttpOptions } from "./internal/http.ts"
import { GraphQLServer } from "./internal/model.ts"
import { isUpgrade, rejectOrigin, webApp, subprotocolHeaders } from "./internal/web.ts"
import {
  initialState,
  initTimeout,
  limitsOf,
  receive,
  restore,
  slowClient,
  SubscribePayload
} from "./internal/websocket.ts"
import type { Connection, ConnectionState, WebSocketOptions } from "./internal/websocket.ts"

/**
 * The members of a Workers `WebSocket` the adapter uses.
 *
 * @category models
 * @since 0.1.0
 */
export interface HibernatableWebSocket {
  /** The bytes sent but not yet transmitted, checked against `maxBufferedAmount`. */
  readonly bufferedAmount?: number | undefined
  send(message: string): void
  close(code?: number, reason?: string): void
  serializeAttachment(value: unknown): void
  // oxlint-disable-next-line quality/no-unknown-returns -- the Workers API returns what was serialized; it is decoded with a Schema
  deserializeAttachment(): unknown
}

/**
 * The members of a Durable Object's `ctx` the adapter uses.
 *
 * @category models
 * @since 0.1.0
 */
export interface DurableObjectState<WS extends HibernatableWebSocket> {
  acceptWebSocket(ws: WS, tags?: Array<string>): void
  getWebSockets(tag?: string): ReadonlyArray<WS>
}

/**
 * Options of {@link make}.
 *
 * @category models
 * @since 0.1.0
 */
export interface Options<WS extends HibernatableWebSocket>
  extends Omit<HttpOptions, "websocket">, WebSocketOptions {
  /** The runtime's `WebSocketPair`. */
  readonly WebSocketPair: new () => { readonly 0: unknown; readonly 1: WS }
  /** Request headers kept for operations that run after the object wakes. Defaults to `["authorization"]`. */
  readonly persistHeaders?: ReadonlyArray<string> | undefined
  readonly disableLogger?: boolean | undefined
}

/**
 * The methods a Durable Object class forwards to.
 *
 * @category models
 * @since 0.1.0
 */
export interface GraphQLDurableObject<WS extends HibernatableWebSocket> {
  readonly fetch: (request: globalThis.Request) => Promise<globalThis.Response>
  readonly webSocketMessage: (ws: WS, message: string | ArrayBuffer) => Promise<void>
  readonly webSocketClose: (ws: WS, code: number, reason: string) => Promise<void>
  readonly webSocketError: (ws: WS, error: unknown) => Promise<void>
  readonly dispose: () => Promise<void>
}

const attachmentLimit = 2048

const Attachment = Schema.Struct({
  graphql: Schema.Struct({
    headers: Schema.Record(Schema.String, Schema.String),
    initialised: Schema.Boolean,
    /** False when the connection params or headers did not fit. */
    complete: Schema.Boolean,
    connectionParams: Schema.optional(Schema.Unknown),
    operations: Schema.Record(Schema.String, Schema.NullOr(SubscribePayload))
  })
})
type Attachment = typeof Attachment.Type

const decodeAttachment = Schema.decodeUnknownOption(Attachment)

const byteLength = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength

// Makes the attachment for a connection's state, within the size limit.
// Operation payloads go first, which only stops those operations resuming;
// then connection params, headers and operations, which marks the attachment
// incomplete so the connection restarts instead of running without them after
// a wake. Each value is serialized once to learn its size, so saving the state
// again does not cost more the larger the values clients sent.
const attachments = (
  headers: Readonly<Record<string, string>>
): ((state: ConnectionState) => Attachment) => {
  const headerBytes = byteLength(headers)
  const payloadBytes = new WeakMap<SubscribePayload, number>()
  const bytesOf = (payload: SubscribePayload): number => {
    const bytes = payloadBytes.get(payload) ?? byteLength(payload)
    payloadBytes.set(payload, bytes)
    return bytes
  }
  let params = { value: undefined as unknown, bytes: 0 }
  const paramBytes = (value: unknown): number => {
    if (params.value !== value) {
      params = {
        value,
        bytes: value === undefined ? 0 : byteLength(value) + ',"connectionParams":'.length
      }
    }
    return params.bytes
  }

  return (state) => {
    const make = (
      complete: boolean,
      operations: Attachment["graphql"]["operations"],
      kept: Partial<Pick<Attachment["graphql"], "headers" | "connectionParams">>
    ): Attachment => ({
      graphql: { headers: {}, initialised: state.initialised, complete, ...kept, operations }
    })
    const emptyBytes = byteLength(make(false, {}, {}))
    // Every operation as `"id":null,`, stopping once they cannot fit.
    let idBytes = 0
    for (const id of state.operations.keys()) {
      idBytes += Math.max(id.length, id.length > attachmentLimit ? 0 : byteLength(id)) + 6
      if (emptyBytes + idBytes > attachmentLimit + 2) {
        return make(false, {}, {})
      }
    }
    // The last operation has no comma after it.
    const minimum = emptyBytes + Math.max(idBytes - 1, 0)
    const operations = new Map(state.operations)
    let total = minimum - 1 + headerBytes - 2 + paramBytes(state.connectionParams)
    for (const payload of operations.values()) {
      total += payload === null ? 0 : bytesOf(payload) - 4
    }
    for (const [id, payload] of [...operations].toReversed()) {
      if (total <= attachmentLimit) {
        break
      }
      if (payload !== null) {
        operations.set(id, null)
        total -= bytesOf(payload) - 4
      }
    }
    const saved = Object.fromEntries(operations)
    if (total <= attachmentLimit) {
      return make(true, saved, { headers, connectionParams: state.connectionParams })
    }
    return minimum + headerBytes - 2 <= attachmentLimit
      ? make(false, saved, { headers })
      : make(false, minimum <= attachmentLimit ? saved : {}, {})
  }
}

/**
 * Serves `server` from a Durable Object. Call it once per object, in a field
 * initializer or the constructor, and forward `fetch` and the WebSocket
 * handlers to it.
 *
 * @category constructors
 * @since 0.1.0
 */
export const make = <WS extends HibernatableWebSocket, E>(
  ctx: DurableObjectState<WS>,
  server: Layer.Layer<GraphQLServer, E>,
  options: Options<WS>
): GraphQLDurableObject<WS> => {
  const app = webApp(server, options)
  const runtime = app.runtime
  const persistHeaders = (options.persistHeaders ?? ["authorization"]).map((name) =>
    name.toLowerCase()
  )
  const connections = new Map<
    WS,
    { readonly connection: Connection; readonly scope: Scope.Closeable }
  >()
  const limits = limitsOf(options)
  // Sockets closed by the server, whose late messages are ignored.
  const closed = new WeakSet<WS>()

  const forget = (ws: WS) =>
    Effect.suspend(() => {
      const entry = connections.get(ws)
      connections.delete(ws)
      return entry === undefined ? Effect.void : Scope.close(entry.scope, Exit.void)
    })

  const closeSocket = (ws: WS, code: number, reason: string) =>
    Effect.suspend(() => {
      if (closed.has(ws)) {
        return Effect.void
      }
      closed.add(ws)
      return Effect.ignore(Effect.try(() => ws.close(code, reason)))
    })

  // The connection of `ws`, from memory or, after waking, its attachment.
  // `undefined` when the attachment was incomplete: the connection is closed
  // with 1012 so the client reconnects and initialises again.
  const connectionFor = (
    ws: WS,
    requestHeaders?: Headers.Headers
  ): Effect.Effect<Connection | undefined> =>
    Effect.gen(function* () {
      const existing = connections.get(ws)
      if (existing !== undefined) {
        return existing.connection
      }
      if (closed.has(ws)) {
        return undefined
      }
      const saved = Option.map(decodeAttachment(ws.deserializeAttachment()), (a) => a.graphql)
      const kept = Option.match(saved, {
        onNone: () =>
          Object.fromEntries(
            persistHeaders.flatMap((name) => {
              const value = requestHeaders?.[name]
              return value === undefined ? [] : [[name, value]]
            })
          ),
        onSome: (a) => a.headers
      })
      const state: ConnectionState = Option.match(saved, {
        onNone: initialState,
        onSome: (a) => ({
          initialised: a.initialised,
          connectionParams: a.connectionParams,
          operations: new Map(Object.entries(a.operations))
        })
      })
      const toAttachment = attachments(kept)
      const scope = yield* Scope.make()
      const fibers = yield* Scope.provide(FiberMap.make<string>(), scope)
      const connection: Connection = {
        headers: requestHeaders ?? Headers.fromInput(kept),
        send: (message) =>
          Effect.suspend(() => {
            if (closed.has(ws)) {
              return Effect.void
            }
            if ((ws.bufferedAmount ?? 0) > limits.maxBufferedAmount) {
              // Detached, as `send` may run in a fiber that `forget` interrupts.
              return closeSocket(ws, slowClient.code, slowClient.reason).pipe(
                Effect.andThen(Effect.forkDetach(forget(ws), { startImmediately: true })),
                Effect.asVoid
              )
            }
            return Effect.ignore(Effect.try(() => ws.send(JSON.stringify(message))))
          }),
        close: (code, reason) => Effect.andThen(closeSocket(ws, code, reason), forget(ws)),
        state,
        save: Effect.sync(() => {
          ws.serializeAttachment(toAttachment(state))
        }),
        limits,
        fibers
      }
      connections.set(ws, { connection, scope })
      if (Option.isSome(saved) && !saved.value.complete) {
        yield* connection.close(1012, "Service restart")
        return undefined
      }
      if (Option.isNone(saved)) {
        yield* connection.save
      }
      if (!state.initialised) {
        yield* Effect.forkIn(initTimeout(connection, options), scope)
      }
      return connection
    })

  // Runs `f` with the server and the connection of `ws`, restoring its
  // operations first in case the object just woke.
  const withConnection = (
    ws: WS,
    f: (server: GraphQLServer["Service"], connection: Connection) => Effect.Effect<void>
  ) =>
    runtime.runPromise(
      Effect.gen(function* () {
        const service = yield* GraphQLServer
        const woke = !connections.has(ws)
        const connection = yield* connectionFor(ws)
        if (connection !== undefined) {
          if (woke) {
            yield* restore(service, connection)
          }
          yield* f(service, connection)
        }
      })
    )

  // Operations that were running when the object hibernated start again.
  for (const ws of ctx.getWebSockets()) {
    if (Option.isSome(decodeAttachment(ws.deserializeAttachment()))) {
      void withConnection(ws, () => Effect.void).catch(() => undefined)
    }
  }

  const close = (ws: WS, code: number, reason: string) => {
    closed.add(ws)
    return runtime.runPromise(forget(ws)).then(() => {
      try {
        // Reciprocate the close; codes such as 1005 cannot be sent back.
        ws.close(code >= 3000 || code === 1000 ? code : 1000, reason)
      } catch {
        // The socket is already closed.
      }
    })
  }

  return {
    fetch: async (request) => {
      if (!isUpgrade(request)) {
        return app.handle(request)
      }
      const rejected = rejectOrigin(request, options)
      if (rejected !== undefined) {
        return rejected
      }
      const pair = new options.WebSocketPair()
      const ws = pair[1]
      ctx.acceptWebSocket(ws)
      try {
        await runtime.runPromise(connectionFor(ws, Headers.fromInput(request.headers)))
      } catch {
        // Do not leave an accepted socket without a connection.
        closed.add(ws)
        await runtime.runPromise(forget(ws)).catch(() => undefined)
        try {
          ws.close(1011, "Internal error")
        } catch {
          // The socket is already closed.
        }
        return new globalThis.Response(null, { status: 500 })
      }
      const init = {
        status: 101,
        // Workers answer the handshake with the client end of the pair.
        webSocket: pair[0],
        headers: subprotocolHeaders(request)
      }
      return new globalThis.Response(null, init)
    },
    webSocketMessage: (ws, message) =>
      withConnection(ws, (service, connection) =>
        receive(
          service,
          connection,
          Predicate.isString(message) ? message : new TextDecoder().decode(message)
        )
      ),
    webSocketClose: (ws, code, reason) => close(ws, code, reason),
    webSocketError: (ws) => close(ws, 1011, "WebSocket error"),
    dispose: async () => {
      // Interrupts operations but keeps their state, as hibernation does.
      for (const { scope } of connections.values()) {
        await Effect.runPromise(Scope.close(scope, Exit.void))
      }
      connections.clear()
      await app.dispose()
    }
  }
}
