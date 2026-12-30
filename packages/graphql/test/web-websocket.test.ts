import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Schema } from "effect"
import { GraphQLServer } from "../src/index.ts"
import { ServerLive } from "./fixtures/Api.ts"

const Message = Schema.Struct({
  type: Schema.String,
  id: Schema.optional(Schema.String),
  payload: Schema.optional(Schema.Unknown)
})
type Message = typeof Message.Type
const decodeMessage = Schema.decodeUnknownSync(Schema.fromJsonString(Message))
const isMessageEvent = Schema.is(Schema.Struct({ data: Schema.String }))

// An in-memory WebSocket pair, like Cloudflare's `WebSocketPair`.
class FakeSocket extends EventTarget {
  readyState = 1
  bufferedAmount = 0
  accepted = false
  peer: FakeSocket | undefined
  accept() {
    this.accepted = true
  }
  send(data: string) {
    const peer = this.peer
    queueMicrotask(() => peer?.dispatchEvent(Object.assign(new Event("message"), { data })))
  }
  close(code = 1000, reason = "") {
    for (const socket of [this, this.peer]) {
      if (socket !== undefined && socket.readyState !== 3) {
        socket.readyState = 3
        queueMicrotask(() =>
          socket.dispatchEvent(Object.assign(new Event("close"), { code, reason }))
        )
      }
    }
  }
}

class FakePair {
  readonly 0 = new FakeSocket()
  readonly 1 = new FakeSocket()
  constructor() {
    this[0].peer = this[1]
    this[1].peer = this[0]
  }
}

// The client end of a connection: sends messages and collects replies.
const connect = (client: FakeSocket) => {
  const messages: Array<Message> = []
  const waiters: Array<() => void> = []
  client.addEventListener("message", (event) => {
    if (isMessageEvent(event)) {
      messages.push(decodeMessage(event.data))
      for (const wake of waiters.splice(0)) {
        wake()
      }
    }
  })
  const until = async (done: (messages: ReadonlyArray<Message>) => boolean) => {
    while (!done(messages)) {
      await new Promise<void>((resolve) => {
        waiters.push(resolve)
      })
    }
    return messages
  }
  return { messages, send: (message: Message) => client.send(JSON.stringify(message)), until }
}

const upgradeRequest = (protocol = "graphql-transport-ws", headers?: Record<string, string>) =>
  new Request("http://localhost/graphql", {
    headers: { upgrade: "websocket", "sec-websocket-protocol": protocol, ...headers }
  })

// A custom upgrade, as for a runtime without a built-in adapter.
const fakeUpgrade = () => {
  const pairs: Array<FakePair> = []
  const upgrade: GraphQLServer.WebSocketUpgrade = () => {
    const pair = new FakePair()
    pairs.push(pair)
    return {
      socket: pair[1],
      response: new Response(null, { status: 200, headers: { "x-upgraded": "1" } })
    }
  }
  return { pairs, upgrade }
}

// Runs `f` with a client connected to a server with these options.
const withClient = async (
  websocket: GraphQLServer.WebSocketOptions,
  f: (client: ReturnType<typeof connect>, pair: FakePair, closed: Promise<unknown>) => Promise<void>
) => {
  const { pairs, upgrade } = fakeUpgrade()
  const { dispose, handler } = GraphQLServer.toWebHandler(ServerLive, {
    disableLogger: true,
    upgradeWebSocket: upgrade,
    websocket
  })
  try {
    await handler(upgradeRequest())
    const pair = pairs[0]
    assert.ok(pair !== undefined)
    const closed = new Promise<unknown>((resolve) => {
      pair[0].addEventListener("close", (event) => {
        resolve("code" in event ? event.code : undefined)
      })
    })
    await f(connect(pair[0]), pair, closed)
  } finally {
    await dispose()
  }
}

const init: Message = { type: "connection_init", payload: { authorization: "ada" } }
const subscribe = (id: string, query: string): Message => ({
  type: "subscribe",
  id,
  payload: { query }
})

const large = (size: number): Message => ({ type: "ping", payload: "x".repeat(size) })

describe("WebSocket limits", () => {
  it("rejects handshakes from other origins before upgrading", async () => {
    const { pairs, upgrade } = fakeUpgrade()
    const { dispose, handler } = GraphQLServer.toWebHandler(ServerLive, {
      disableLogger: true,
      upgradeWebSocket: upgrade,
      websocket: { allowedOrigins: ["https://app.example"] }
    })
    const status = async (origin: string) =>
      (await handler(upgradeRequest("graphql-transport-ws", { origin }))).status
    try {
      assert.equal(await status("https://evil.example"), 403)
      assert.equal(await status("http://localhost.evil.example"), 403)
      assert.equal(await status("foo://localhost"), 403)
      assert.equal(pairs.length, 0)
      assert.equal(await status("http://localhost"), 200)
      assert.equal(await status("https://app.example"), 200)
    } finally {
      await dispose()
    }
  })

  it("disables WebSocket upgrades when websocket is false", async () => {
    const { pairs, upgrade } = fakeUpgrade()
    const { dispose, handler } = GraphQLServer.toWebHandler(ServerLive, {
      disableLogger: true,
      upgradeWebSocket: upgrade,
      websocket: false
    })
    try {
      const response = await handler(upgradeRequest())
      assert.equal(pairs.length, 0)
      assert.equal(response.status, 400)
    } finally {
      await dispose()
    }
  })

  it("closes on messages over the limits, which are lower before connection_init", async () => {
    await withClient({}, async (client, _, closed) => {
      client.send({ type: "connection_init", payload: "x".repeat(64 * 1024) })
      assert.equal(await closed, 4400)
      assert.deepEqual(client.messages, [])
    })
    await withClient({}, async (client, _, closed) => {
      client.send(init)
      client.send(large(64 * 1024))
      await client.until((m) => m.length === 2)
      client.send(large(1024 * 1024))
      assert.equal(await closed, 4400)
    })
    await withClient({ maxMessageLength: 100 }, async (client, _, closed) => {
      client.send(init)
      client.send(large(100))
      assert.equal(await closed, 4400)
    })
  })

  it("answers operations over maxOperations with an error", () =>
    withClient({ maxOperations: 2 }, async (client) => {
      client.send(init)
      for (const id of ["1", "2", "3"]) {
        client.send(subscribe(id, "subscription{userCreated{name}}"))
      }
      const messages = await client.until((m) => m.some((x) => x.id === "3"))
      assert.deepEqual(messages.at(-1), {
        id: "3",
        type: "error",
        payload: [{ message: "A connection may run 2 operations at once." }]
      })
      // Ending one makes room for another.
      client.send({ type: "complete", id: "1" })
      client.send(subscribe("4", "{me}"))
      await client.until((m) => m.some((x) => x.id === "4" && x.type === "complete"))
    }))

  it("does not repeat large ping payloads", () =>
    withClient({}, async (client) => {
      client.send({ type: "ping", payload: "x".repeat(5000) })
      client.send({ type: "ping", payload: "small" })
      assert.deepEqual(await client.until((m) => m.length === 2), [
        { type: "pong" },
        { type: "pong", payload: "small" }
      ])
    }))

  it("closes connections whose client stops reading", () =>
    withClient({}, async (client, pair, closed) => {
      client.send(init)
      client.send(subscribe("1", "subscription{ticks}"))
      await client.until((m) => m.some((x) => x.type === "next"))
      pair[1].bufferedAmount = 4 * 1024 * 1024 + 1
      assert.equal(await closed, 4503)
      const sent = client.messages.length
      client.send({ type: "ping" })
      await new Promise((resolve) => {
        setTimeout(resolve, 20)
      })
      assert.equal(client.messages.length, sent)
    }))
})

describe("toWebHandler WebSockets", () => {
  it("speaks graphql-ws over the runtime's socket", async () => {
    const { pairs, upgrade } = fakeUpgrade()
    const { dispose, handler } = GraphQLServer.toWebHandler(ServerLive, {
      disableLogger: true,
      upgradeWebSocket: upgrade
    })
    try {
      const response = await handler(upgradeRequest())
      assert.equal(response.headers.get("x-upgraded"), "1")
      const pair = pairs[0]
      assert.ok(pair !== undefined)
      const client = connect(pair[0])
      client.send({ type: "connection_init", payload: { authorization: "ada" } })
      client.send({
        type: "subscribe",
        id: "1",
        payload: { query: "subscription{countdown(from:3)}" }
      })
      const messages = await client.until((m) => m.some((x) => x.type === "complete"))
      assert.deepEqual(messages, [
        { type: "connection_ack" },
        { id: "1", type: "next", payload: { data: { countdown: 3 } } },
        { id: "1", type: "next", payload: { data: { countdown: 2 } } },
        { id: "1", type: "next", payload: { data: { countdown: 1 } } },
        { id: "1", type: "complete" }
      ])
    } finally {
      await dispose()
    }
  })

  it("shares one server between HTTP requests and WebSockets", async () => {
    const { pairs, upgrade } = fakeUpgrade()
    const { dispose, handler } = GraphQLServer.toWebHandler(ServerLive, {
      disableLogger: true,
      upgradeWebSocket: upgrade
    })
    try {
      await handler(upgradeRequest())
      const pair = pairs[0]
      assert.ok(pair !== undefined)
      const client = connect(pair[0])
      client.send({ type: "connection_init", payload: { authorization: "ada" } })
      client.send({
        type: "subscribe",
        id: "1",
        payload: { query: "subscription{userCreated{name}}" }
      })
      await client.until((m) => m.some((x) => x.type === "connection_ack"))
      await new Promise((resolve) => {
        setTimeout(resolve, 10)
      })
      const created = await handler(
        new Request("http://localhost/graphql", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "ada" },
          body: JSON.stringify({ query: 'mutation{createUser(input:{name:"Ken"}){id}}' })
        })
      )
      assert.equal(created.status, 200)
      const messages = await client.until((m) => m.some((x) => x.type === "next"))
      assert.deepEqual(messages.at(-1), {
        id: "1",
        type: "next",
        payload: { data: { userCreated: { name: "Ken" } } }
      })
      pair[0].close()
    } finally {
      await dispose()
    }
  })

  it("answers Cloudflare's handshake with a 101 carrying the client end", async () => {
    // Node cannot build a 101 Response, so record what the adapter asks for.
    const original = globalThis.Response
    const inits: Array<ResponseInit & { readonly webSocket?: unknown }> = []
    globalThis.Response = class extends original {
      constructor(body?: BodyInit | null, init?: ResponseInit & { readonly webSocket?: unknown }) {
        if (init !== undefined) {
          inits.push(init)
        }
        super(body, init?.headers === undefined ? {} : { headers: init.headers })
      }
    }
    try {
      const created: Array<FakePair> = []
      class RecordedPair extends FakePair {
        constructor() {
          super()
          created.push(this)
        }
      }
      const upgrade = GraphQLServer.upgradeCloudflare(RecordedPair)
      const { socket } = await upgrade(upgradeRequest("graphql-transport-ws"))
      const [init] = inits
      const [pair] = created
      assert.equal(init?.status, 101)
      assert.equal(init?.webSocket, pair?.[0])
      assert.deepEqual(init?.headers, { "sec-websocket-protocol": "graphql-transport-ws" })
      assert.equal(socket, pair?.[1])
      assert.equal(pair?.[1].accepted, true)
    } finally {
      globalThis.Response = original
    }
  })
})
