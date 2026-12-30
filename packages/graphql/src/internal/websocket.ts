/**
 * The graphql-ws (`graphql-transport-ws`) protocol.
 *
 * The protocol runs over a {@link Connection}: a way to send and close, the
 * connection's state, and the fibers of its operations. {@link serve} runs it
 * over an Effect `Socket`; the Durable Object adapter keeps the state in the
 * socket's attachment so it survives hibernation.
 */
import { Cause, Deferred, Duration, Effect, FiberMap, Match, Option, Schema, Stream } from "effect"
import type { Scope } from "effect"
import type { Headers } from "effect/http"
import { Socket } from "effect/socket"
import type { Request } from "../GraphQLServerRequest.ts"
import { RequestPayload, Response } from "./model.ts"
import type { GraphQLServer } from "./model.ts"

/** Options of the WebSocket transport. */
export interface WebSocketOptions {
  /** How long a client has to send `connection_init`. Defaults to 3 seconds. */
  readonly connectionInitTimeout?: Duration.Input | undefined
  /**
   * Origins, such as `https://app.example`, whose pages may connect besides
   * those on the server's own host, or `"*"` for any. Browsers send cookies
   * with cross-site handshakes, so other origins are answered with a 403.
   * Clients that send no `Origin` header, which are not browsers, may connect.
   */
  readonly allowedOrigins?: ReadonlyArray<string> | "*" | undefined
  /** The longest message accepted, in characters. Defaults to `1_048_576`. */
  readonly maxMessageLength?: number | undefined
  /**
   * The longest message accepted until the connection is initialised, in
   * characters, which bounds the `connection_init` payload the server keeps.
   * Defaults to `65_536`.
   */
  readonly maxConnectionInitLength?: number | undefined
  /** The longest `ping` whose payload the `pong` repeats, in characters. Defaults to `4_096`. */
  readonly maxPingLength?: number | undefined
  /** How many operations a connection may have running. Defaults to `256`. */
  readonly maxOperations?: number | undefined
  /**
   * How many bytes may wait to be sent before the connection is closed, on
   * runtimes whose sockets report `bufferedAmount` and cannot be waited on.
   * Defaults to `4_194_304`.
   */
  readonly maxBufferedAmount?: number | undefined
}

/** The limits of a connection, with their defaults. */
export type Limits = Readonly<
  Record<
    | "maxMessageLength"
    | "maxConnectionInitLength"
    | "maxPingLength"
    | "maxOperations"
    | "maxBufferedAmount",
    number
  >
>

export const limitsOf = (options?: WebSocketOptions): Limits => ({
  maxMessageLength: options?.maxMessageLength ?? 1024 * 1024,
  maxConnectionInitLength: options?.maxConnectionInitLength ?? 64 * 1024,
  maxPingLength: options?.maxPingLength ?? 4096,
  maxOperations: options?.maxOperations ?? 256,
  maxBufferedAmount: options?.maxBufferedAmount ?? 4 * 1024 * 1024
})

/** Sent when a client reads too slowly; it may reconnect. */
export const slowClient = { code: 4503, reason: "Client reads too slowly" } as const

const parseUrl = (url: string): URL | undefined => (URL.canParse(url) ? new URL(url) : undefined)

/** Whether a handshake with these `Origin` and `Host` headers may be upgraded. */
export const isOriginAllowed = (
  origin: string | undefined,
  host: string | undefined,
  options?: WebSocketOptions
): boolean => {
  const allowed = options?.allowedOrigins ?? []
  if (origin === undefined || allowed === "*") {
    return true
  }
  if (allowed.some((entry) => entry.toLowerCase() === origin.toLowerCase())) {
    return true
  }
  // Parsing `Host` with the origin's protocol drops the default port. The
  // protocols are not compared: a proxy may have terminated TLS.
  const url = parseUrl(origin)
  if (
    url === undefined ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.host === "" ||
    host === undefined
  ) {
    return false
  }
  const hostUrl = parseUrl(`${url.protocol}//${host}`)
  return (
    hostUrl !== undefined &&
    hostUrl.username === "" &&
    hostUrl.password === "" &&
    hostUrl.pathname === "/" &&
    hostUrl.search === "" &&
    hostUrl.hash === "" &&
    hostUrl.host === url.host
  )
}

export const SubscribePayload = RequestPayload
export type SubscribePayload = RequestPayload

const ClientMessage = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("connection_init"),
    payload: Schema.optional(Schema.Unknown)
  }),
  Schema.Struct({ type: Schema.Literal("ping"), payload: Schema.optional(Schema.Unknown) }),
  Schema.Struct({ type: Schema.Literal("pong"), payload: Schema.optional(Schema.Unknown) }),
  Schema.Struct({
    type: Schema.Literal("subscribe"),
    id: Schema.String,
    payload: SubscribePayload
  }),
  Schema.Struct({ type: Schema.Literal("complete"), id: Schema.String })
])
type ClientMessage = typeof ClientMessage.Type

const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(ClientMessage))

/**
 * What the protocol remembers about a connection, updated in place so that a
 * message costs the same however many operations are open. `operations` holds the
 * operations still running, with the payload to run them again after a
 * restart, or `null` when it was not kept.
 */
export interface ConnectionState {
  initialised: boolean
  connectionParams: unknown
  readonly operations: Map<string, SubscribePayload | null>
}

export const initialState = (): ConnectionState => ({
  initialised: false,
  connectionParams: undefined,
  operations: new Map()
})

/** One connection, whatever carries it. */
export interface Connection {
  readonly headers: Headers.Headers
  readonly send: (message: unknown) => Effect.Effect<void>
  readonly close: (code: number, reason: string) => Effect.Effect<void>
  readonly state: ConnectionState
  /** Called after each change to `state`. */
  readonly save: Effect.Effect<void>
  readonly limits: Limits
  readonly fibers: FiberMap.FiberMap<string>
}

const forgetOperation = (connection: Connection, id: string): Effect.Effect<void> =>
  Effect.suspend(() => (connection.state.operations.delete(id) ? connection.save : Effect.void))

/**
 * Runs an operation and sends its results. It is forgotten when it ends or
 * fails, but not when it is interrupted. Only subscriptions keep their
 * payload, so only they run again after a restart: a query or mutation that
 * was interrupted ends with an error instead of running twice.
 */
const runOperation = (
  server: GraphQLServer["Service"],
  connection: Connection,
  id: string,
  payload: SubscribePayload
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const { connectionParams, operations } = connection.state
    const request: Request = {
      ...payload,
      headers: connection.headers,
      connectionParams,
      transport: "websocket"
    }
    const send = connection.send
    const response = yield* server.run(request)
    if (Response.$is("Stream")(response) && !response.incremental && operations.has(id)) {
      operations.set(id, payload)
      yield* connection.save
    }
    yield* Response.$match(response, {
      Result: ({ executed, result }) =>
        executed
          ? Effect.andThen(
              send({ id, type: "next", payload: result }),
              send({ id, type: "complete" })
            )
          : send({ id, type: "error", payload: result.errors ?? [] }),
      Stream: ({ results }) =>
        Effect.andThen(
          Stream.runForEach(results, (result) => send({ id, type: "next", payload: result })),
          send({ id, type: "complete" })
        )
    })
    yield* forgetOperation(connection, id)
  }).pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) =>
        Effect.logError("GraphQL operation failed", cause).pipe(
          Effect.andThen(
            connection.send({ id, type: "error", payload: [{ message: "Unexpected error." }] })
          ),
          Effect.andThen(forgetOperation(connection, id))
        )
    )
  )

const start = (
  server: GraphQLServer["Service"],
  connection: Connection,
  id: string,
  payload: SubscribePayload
) =>
  FiberMap.run(connection.fibers, id, runOperation(server, connection, id, payload), {
    onlyIfMissing: true
  })

/** Handles one text frame. */
export const receive = (
  server: GraphQLServer["Service"],
  connection: Connection,
  text: string
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const { limits, state } = connection
    const maxLength = state.initialised
      ? limits.maxMessageLength
      : Math.min(limits.maxConnectionInitLength, limits.maxMessageLength)
    if (text.length > maxLength) {
      return yield* connection.close(4400, "Message too large")
    }
    const decoded = decodeMessage(text)
    if (Option.isNone(decoded)) {
      return yield* connection.close(4400, "Invalid message received")
    }
    return yield* Match.value(decoded.value).pipe(
      Match.discriminatorsExhaustive("type")({
        connection_init: ({ payload }) =>
          Effect.gen(function* () {
            if (state.initialised) {
              return yield* connection.close(4429, "Too many initialisation requests")
            }
            state.initialised = true
            state.connectionParams = payload
            yield* connection.save
            yield* connection.send({ type: "connection_ack" })
          }),
        ping: ({ payload }) =>
          connection.send(
            payload === undefined || text.length > limits.maxPingLength
              ? { type: "pong" }
              : { type: "pong", payload }
          ),
        pong: () => Effect.void,
        subscribe: ({ id, payload }) =>
          Effect.gen(function* () {
            if (!state.initialised) {
              return yield* connection.close(4401, "Unauthorized")
            }
            if (state.operations.has(id) || (yield* FiberMap.has(connection.fibers, id))) {
              return yield* connection.close(4409, `Subscriber for ${id} already exists`)
            }
            if (state.operations.size >= limits.maxOperations) {
              return yield* connection.send({
                id,
                type: "error",
                payload: [
                  { message: `A connection may run ${limits.maxOperations} operations at once.` }
                ]
              })
            }
            // Not resumable until it turns out to be a subscription.
            state.operations.set(id, null)
            yield* connection.save
            yield* start(server, connection, id, payload)
          }),
        complete: ({ id }) =>
          Effect.andThen(FiberMap.remove(connection.fibers, id), forgetOperation(connection, id))
      })
    )
  })

/**
 * Runs the operations the state remembers that are not running, as after a
 * restart. Operations whose payload was not kept end with an error.
 */
export const restore = (
  server: GraphQLServer["Service"],
  connection: Connection
): Effect.Effect<void> =>
  Effect.gen(function* () {
    for (const [id, payload] of connection.state.operations) {
      if (yield* FiberMap.has(connection.fibers, id)) {
        continue
      }
      if (payload === null) {
        yield* connection.send({
          id,
          type: "error",
          payload: [{ message: "The operation was stopped by a restart." }]
        })
        yield* forgetOperation(connection, id)
      } else {
        yield* start(server, connection, id, payload)
      }
    }
  })

/** Closes the connection unless `connection_init` arrives in time. */
export const initTimeout = (
  connection: Connection,
  options?: WebSocketOptions
): Effect.Effect<void> =>
  Effect.sleep(Duration.fromInputUnsafe(options?.connectionInitTimeout ?? "3 seconds")).pipe(
    Effect.andThen(
      Effect.suspend(() =>
        connection.state.initialised
          ? Effect.void
          : connection.close(4408, "Connection initialisation timeout")
      )
    )
  )

/**
 * Runs the protocol over an Effect `Socket` until it closes. Pass
 * `bufferedAmount` for a socket whose writes do not wait for the client.
 */
export const serve = (
  server: GraphQLServer["Service"],
  socket: Socket.Socket,
  headers: Headers.Headers,
  options?: WebSocketOptions,
  bufferedAmount: () => number = () => 0
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const writer = yield* socket.writer
    const pull = yield* Effect.orDie(Socket.readerString(socket))
    const closed = yield* Deferred.make<void>()
    const limits = limitsOf(options)
    let closing = false
    const connection: Connection = {
      headers,
      send: (message) =>
        Effect.suspend(() => {
          if (closing) {
            return Effect.void
          }
          return bufferedAmount() > limits.maxBufferedAmount
            ? connection.close(slowClient.code, slowClient.reason)
            : Effect.ignore(writer.write(JSON.stringify(message)))
        }),
      close: (code, reason) =>
        Effect.suspend(() => {
          if (closing) {
            return Effect.void
          }
          closing = true
          return Effect.ignore(writer.write(new Socket.CloseEvent(code, reason))).pipe(
            Effect.andThen(Deferred.succeed(closed, undefined))
          )
        }),
      state: initialState(),
      save: Effect.void,
      limits,
      fibers: yield* FiberMap.make<string>()
    }
    yield* Effect.forkScoped(initTimeout(connection, options))
    const read = Effect.forever(
      Effect.flatMap(pull, (texts) =>
        Effect.forEach(
          texts,
          (text) => (closing ? Effect.void : receive(server, connection, text)),
          { discard: true }
        )
      )
    )
    yield* Effect.raceFirst(Effect.ignore(read), Deferred.await(closed))
  })
