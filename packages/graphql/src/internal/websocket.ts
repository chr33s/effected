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
 * What the protocol remembers about a connection. `operations` holds the
 * operations still running, with the payload to run them again after a
 * restart, or `null` when it was not kept.
 */
export interface ConnectionState {
  readonly initialised: boolean
  readonly connectionParams: unknown
  readonly operations: { readonly [id: string]: SubscribePayload | null }
}

export const initialState: ConnectionState = {
  initialised: false,
  connectionParams: undefined,
  operations: {}
}

/** One connection, whatever carries it. */
export interface Connection {
  readonly headers: Headers.Headers
  readonly send: (message: unknown) => Effect.Effect<void>
  readonly close: (code: number, reason: string) => Effect.Effect<void>
  readonly state: Effect.Effect<ConnectionState>
  readonly setState: (state: ConnectionState) => Effect.Effect<void>
  readonly fibers: FiberMap.FiberMap<string>
}

const withoutOperation = (state: ConnectionState, id: string): ConnectionState => ({
  ...state,
  operations: Object.fromEntries(Object.entries(state.operations).filter(([key]) => key !== id))
})

const updateState = (connection: Connection, f: (state: ConnectionState) => ConnectionState) =>
  Effect.flatMap(connection.state, (state) => connection.setState(f(state)))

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
    const { connectionParams } = yield* connection.state
    const request: Request = {
      ...payload,
      headers: connection.headers,
      connectionParams,
      transport: "websocket"
    }
    const send = connection.send
    const response = yield* server.run(request)
    if (Response.$is("Stream")(response) && !response.incremental) {
      yield* updateState(connection, (state) =>
        Object.hasOwn(state.operations, id)
          ? { ...state, operations: { ...state.operations, [id]: payload } }
          : state
      )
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
    yield* updateState(connection, (state) => withoutOperation(state, id))
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.failCause(cause)
        : Effect.logError("GraphQL operation failed", cause).pipe(
            Effect.andThen(
              connection.send({ id, type: "error", payload: [{ message: "Unexpected error." }] })
            ),
            Effect.andThen(updateState(connection, (state) => withoutOperation(state, id)))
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
    const decoded = decodeMessage(text)
    if (Option.isNone(decoded)) {
      return yield* connection.close(4400, "Invalid message received")
    }
    const state = yield* connection.state
    return yield* Match.value(decoded.value).pipe(
      Match.discriminatorsExhaustive("type")({
        connection_init: ({ payload }) =>
          state.initialised
            ? connection.close(4429, "Too many initialisation requests")
            : Effect.andThen(
                connection.setState({ ...state, initialised: true, connectionParams: payload }),
                connection.send({ type: "connection_ack" })
              ),
        ping: ({ payload }) =>
          connection.send(payload === undefined ? { type: "pong" } : { type: "pong", payload }),
        pong: () => Effect.void,
        subscribe: ({ id, payload }) =>
          Effect.gen(function* () {
            if (!state.initialised) {
              return yield* connection.close(4401, "Unauthorized")
            }
            if (
              Object.hasOwn(state.operations, id) ||
              (yield* FiberMap.has(connection.fibers, id))
            ) {
              return yield* connection.close(4409, `Subscriber for ${id} already exists`)
            }
            // Not resumable until it turns out to be a subscription.
            yield* connection.setState({
              ...state,
              operations: { ...state.operations, [id]: null }
            })
            yield* start(server, connection, id, payload)
          }),
        complete: ({ id }) =>
          Effect.andThen(
            FiberMap.remove(connection.fibers, id),
            updateState(connection, (current) => withoutOperation(current, id))
          )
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
    const state = yield* connection.state
    for (const [id, payload] of Object.entries(state.operations)) {
      if (yield* FiberMap.has(connection.fibers, id)) {
        continue
      }
      if (payload === null) {
        yield* connection.send({
          id,
          type: "error",
          payload: [{ message: "The operation was stopped by a restart." }]
        })
        yield* updateState(connection, (current) => withoutOperation(current, id))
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
    Effect.andThen(connection.state),
    Effect.flatMap((state) =>
      state.initialised ? Effect.void : connection.close(4408, "Connection initialisation timeout")
    )
  )

/** Runs the protocol over an Effect `Socket` until it closes. */
export const serve = (
  server: GraphQLServer["Service"],
  socket: Socket.Socket,
  headers: Headers.Headers,
  options?: WebSocketOptions
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const writer = yield* socket.writer
    const pull = yield* Effect.orDie(Socket.readerString(socket))
    const closed = yield* Deferred.make<void>()
    let state = initialState
    const connection: Connection = {
      headers,
      send: (message) => Effect.ignore(writer.write(JSON.stringify(message))),
      close: (code, reason) =>
        Effect.ignore(writer.write(new Socket.CloseEvent(code, reason))).pipe(
          Effect.andThen(Deferred.succeed(closed, undefined))
        ),
      state: Effect.sync(() => state),
      setState: (next) =>
        Effect.sync(() => {
          state = next
        }),
      fibers: yield* FiberMap.make<string>()
    }
    yield* Effect.forkScoped(initTimeout(connection, options))
    const read = Effect.forever(
      Effect.flatMap(pull, (texts) =>
        Effect.forEach(texts, (text) => receive(server, connection, text), { discard: true })
      )
    )
    yield* Effect.raceFirst(Effect.ignore(read), Deferred.await(closed))
  })
