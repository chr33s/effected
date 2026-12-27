import assert from "node:assert/strict"
import { request } from "node:http"
import { describe, it } from "node:test"
import { NodeHttpServer, NodeSocket } from "@effect/platform-node"
import { Effect, Layer, Predicate, Stream } from "effect"
import { GraphQLClient, GraphQLProtocol } from "effect/graphql"
import { HttpRouter, HttpServer } from "effect/http"
import { NetAddress } from "effect/net"
import { GraphQLServer } from "../src/index.ts"
import { ServerLive } from "./fixtures/Api.ts"
import { Group, tokenLayer } from "./fixtures/client.ts"

const App = HttpRouter.serve(GraphQLServer.layerHttp().pipe(Layer.provide(ServerLive)), {
  disableLogger: true
}).pipe(Layer.provideMerge(NodeHttpServer.layerTest))

// Runs `f` with the WebSocket URL of a server listening on a random port.
const withServer = <A>(f: (url: string) => Effect.Effect<A, unknown>): Promise<A> =>
  Effect.gen(function* () {
    const server = yield* HttpServer.HttpServer
    const address = server.address
    if (!NetAddress.isInetAddress(address)) {
      return yield* Effect.die(new Error("expected a TCP address"))
    }
    return yield* f(`ws://127.0.0.1:${address.port}/graphql`)
  }).pipe(Effect.provide(App), Effect.scoped, Effect.runPromise)

const clientLayer = (url: string, token: string | undefined) =>
  Layer.mergeAll(
    GraphQLProtocol.layerWebSocket({
      url,
      connectionParams: Effect.succeed(token === undefined ? undefined : { authorization: token })
    }),
    tokenLayer(undefined)
  ).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor))

interface Message {
  readonly type: string
  readonly id?: string
  readonly payload?: unknown
}

// Opens a raw graphql-ws socket and collects messages until it closes or `until` returns true.
const raw = (
  url: string,
  send: ReadonlyArray<Message | string>,
  until: (messages: ReadonlyArray<Message>) => boolean
) =>
  Effect.callback<{ readonly messages: ReadonlyArray<Message>; readonly code: number | undefined }>(
    (resume) => {
      const socket = new WebSocket(url, "graphql-transport-ws")
      const messages: Array<Message> = []
      socket.addEventListener("open", () => {
        for (const message of send) {
          socket.send(Predicate.isString(message) ? message : JSON.stringify(message))
        }
      })
      socket.addEventListener("message", (event) => {
        messages.push(JSON.parse(String(event.data)))
        if (until(messages)) {
          socket.close()
          resume(Effect.succeed({ messages, code: undefined }))
        }
      })
      socket.addEventListener("close", (event) =>
        resume(Effect.succeed({ messages, code: event.code }))
      )
    }
  )

// The status of a handshake with these headers.
const handshake = (url: string, headers: Readonly<Record<string, string>>) =>
  Effect.callback<number | undefined>((resume) => {
    const req = request(url.replace("ws:", "http:"), {
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-protocol": "graphql-transport-ws",
        ...headers
      }
    })
    req.on("response", (response) => {
      response.resume()
      resume(Effect.succeed(response.statusCode))
    })
    req.on("upgrade", (response, socket) => {
      socket.destroy()
      resume(Effect.succeed(response.statusCode))
    })
    req.end()
  })

describe("graphql-ws", () => {
  it("upgrades only handshakes from its own origin", async () => {
    const statuses = await withServer((url) =>
      Effect.forEach(
        [
          {},
          { origin: new URL(url).origin.replace("ws:", "http:") },
          { origin: "https://evil.example" },
          { origin: "null" },
          { origin: "https://app.example", host: "app.example:443" }
        ],
        (headers) => handshake(url, headers)
      )
    )
    assert.deepEqual(statuses, [101, 101, 403, 403, 101])
  })

  it("answers a POST body over the limit with 413", async () => {
    const status = await withServer((url) =>
      Effect.promise(() =>
        fetch(url.replace("ws:", "http:"), {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "ada" },
          body: JSON.stringify({ query: "{me}", variables: { a: "x".repeat(3 * 1024 * 1024) } })
        }).then((response) => response.status)
      )
    )
    assert.equal(status, 413)
  })

  it("runs queries and subscriptions with effect/graphql's WebSocket transport", async () => {
    const [user, countdown] = await withServer((url) =>
      Effect.gen(function* () {
        const client = yield* GraphQLClient.make(Group)
        const user = yield* client.GetUser({ id: "1" })
        const countdown = yield* Stream.runCollect(client.Countdown({ from: 3 }))
        return [user, countdown] as const
      }).pipe(Effect.provide(clientLayer(url, "ada")))
    )
    assert.equal(user.user.name, "Ada")
    assert.deepEqual(
      countdown.map((c) => c.countdown),
      [3, 2, 1]
    )
  })

  it("sends operation middleware failures as error messages", async () => {
    const error = await withServer((url) =>
      Effect.gen(function* () {
        const client = yield* GraphQLClient.make(Group)
        return yield* Effect.flip(client.Me())
      }).pipe(Effect.provide(clientLayer(url, undefined)))
    )
    assert.ok(Predicate.isTagged(error.reason, "ResponseError"))
    assert.equal(error.reason.errors[0]?.extensions?.code, "UNAUTHENTICATED")
  })

  it("streams @defer payloads as next messages", async () => {
    const { messages } = await withServer((url) =>
      raw(
        url,
        [
          { type: "connection_init", payload: { authorization: "ada" } },
          { type: "subscribe", id: "1", payload: { query: "{me ...@defer{slow}}" } }
        ],
        (received) => received.some((m) => m.type === "complete")
      )
    )
    const next = messages.filter((m) => m.type === "next").map((m) => m.payload)
    assert.deepEqual(messages[0], { type: "connection_ack" })
    assert.deepEqual(next[0], {
      data: { me: "ada" },
      pending: [{ id: "0", path: [] }],
      hasNext: true
    })
    assert.equal(next.length, 2)
  })

  it("answers ping with pong", async () => {
    const { messages } = await withServer((url) =>
      raw(url, [{ type: "connection_init" }, { type: "ping", payload: { at: 1 } }], (received) =>
        received.some((m) => m.type === "pong")
      )
    )
    assert.deepEqual(messages.at(-1), { type: "pong", payload: { at: 1 } })
  })

  it("closes with 4401 on subscribe before connection_init", async () => {
    const { code } = await withServer((url) =>
      raw(url, [{ type: "subscribe", id: "1", payload: { query: "{me}" } }], () => false)
    )
    assert.equal(code, 4401)
  })

  it("closes with 4400 on an invalid message", async () => {
    const { code } = await withServer((url) => raw(url, ["nonsense"], () => false))
    assert.equal(code, 4400)
  })

  it("closes with 4429 on a second connection_init", async () => {
    const { code } = await withServer((url) =>
      raw(url, [{ type: "connection_init" }, { type: "connection_init" }], () => false)
    )
    assert.equal(code, 4429)
  })
})
