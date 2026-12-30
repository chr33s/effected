import assert from "node:assert/strict"
import { after, before, describe, it } from "node:test"
import { Schema } from "effect"
import { GraphQLDurableObject } from "../src/index.ts"
import { ServerLive } from "./fixtures/Api.ts"

const Message = Schema.Struct({
  type: Schema.String,
  id: Schema.optional(Schema.String),
  payload: Schema.optional(Schema.Unknown)
})
type Message = typeof Message.Type
const decodeMessage = Schema.decodeUnknownSync(Schema.fromJsonString(Message))

const Attachment = Schema.Struct({
  graphql: Schema.Struct({
    headers: Schema.Record(Schema.String, Schema.String),
    initialised: Schema.Boolean,
    operations: Schema.Record(Schema.String, Schema.Unknown)
  })
})
const decodeAttachment = Schema.decodeUnknownSync(Attachment)

// A hibernatable Workers WebSocket: `sent` is what the client receives.
class FakeWebSocket {
  bufferedAmount = 0
  stalled = false
  attachment: unknown = undefined
  readonly sent: Array<Message> = []
  closed: { readonly code: number | undefined; readonly reason: string | undefined } | undefined
  send(message: string) {
    if (this.stalled) {
      this.bufferedAmount += message.length
    }
    this.sent.push(decodeMessage(message))
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason }
  }
  serializeAttachment(value: unknown) {
    this.attachment = structuredClone(value)
  }
  // oxlint-disable-next-line quality/no-unknown-returns -- mirrors the Workers API
  deserializeAttachment(): unknown {
    return this.attachment
  }
}

class FakePair {
  readonly 0 = { client: true }
  readonly 1 = new FakeWebSocket()
}

// A Durable Object's `ctx`: accepted sockets outlive the object instance.
class FakeState {
  readonly sockets: Array<FakeWebSocket> = []
  acceptWebSocket(ws: FakeWebSocket) {
    this.sockets.push(ws)
  }
  getWebSockets(): ReadonlyArray<FakeWebSocket> {
    return this.sockets
  }
}

// Node cannot build a 101 Response, so record what the adapter asks for.
const handshakes: Array<ResponseInit & { readonly webSocket?: unknown }> = []
const OriginalResponse = globalThis.Response
before(() => {
  globalThis.Response = class extends OriginalResponse {
    constructor(body?: BodyInit | null, init?: ResponseInit & { readonly webSocket?: unknown }) {
      if (init?.status === 101) {
        handshakes.push(init)
        super(body, { status: 200 })
      } else {
        super(body, init)
      }
    }
  }
})
after(() => {
  globalThis.Response = OriginalResponse
})

const until = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) {
    await new Promise((resolve) => {
      setTimeout(resolve, 5)
    })
  }
  assert.ok(done(), "timed out")
}

const make = (state: FakeState, options?: Partial<GraphQLDurableObject.Options<FakeWebSocket>>) =>
  GraphQLDurableObject.make(state, ServerLive, {
    WebSocketPair: FakePair,
    disableLogger: true,
    ...options
  })

const upgrade = (object: ReturnType<typeof make>, state: FakeState) =>
  object
    .fetch(
      new Request("http://localhost/graphql", {
        headers: {
          upgrade: "websocket",
          "sec-websocket-protocol": "graphql-transport-ws",
          authorization: "ada",
          cookie: "secret"
        }
      })
    )
    .then(() => {
      const ws = state.sockets.at(-1)
      assert.ok(ws !== undefined)
      return ws
    })

const send = (object: ReturnType<typeof make>, ws: FakeWebSocket, message: Message) =>
  object.webSocketMessage(ws, JSON.stringify(message))

const createUser = (object: ReturnType<typeof make>, name: string) =>
  object.fetch(
    new Request("http://localhost/graphql", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "ada" },
      body: JSON.stringify({ query: `mutation{createUser(input:{name:"${name}"}){id}}` })
    })
  )

describe("GraphQLDurableObject", () => {
  it("answers HTTP requests", async () => {
    const object = make(new FakeState())
    try {
      const response = await object.fetch(
        new Request("http://localhost/graphql", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "ada" },
          body: JSON.stringify({ query: "{me}" })
        })
      )
      assert.deepEqual(await response.json(), { data: { me: "ada" } })
    } finally {
      await object.dispose()
    }
  })

  it("accepts hibernatable WebSockets and keeps their state in the attachment", async () => {
    const state = new FakeState()
    const object = make(state)
    try {
      const ws = await upgrade(object, state)
      const handshake = handshakes.at(-1)
      assert.equal(handshake?.status, 101)
      assert.deepEqual(handshake?.headers, { "sec-websocket-protocol": "graphql-transport-ws" })
      // Only the listed headers are kept.
      assert.deepEqual(decodeAttachment(ws.attachment).graphql.headers, { authorization: "ada" })

      await send(object, ws, { type: "connection_init" })
      await send(object, ws, {
        type: "subscribe",
        id: "1",
        payload: { query: "subscription{countdown(from:2)}" }
      })
      await until(() => ws.sent.some((m) => m.type === "complete"))
      assert.deepEqual(ws.sent, [
        { type: "connection_ack" },
        { id: "1", type: "next", payload: { data: { countdown: 2 } } },
        { id: "1", type: "next", payload: { data: { countdown: 1 } } },
        { id: "1", type: "complete" }
      ])
      const saved = decodeAttachment(ws.attachment).graphql
      assert.equal(saved.initialised, true)
      assert.deepEqual(saved.operations, {})
    } finally {
      await object.dispose()
    }
  })

  it("resumes subscriptions after hibernation", async () => {
    const state = new FakeState()
    const first = make(state)
    const ws = await upgrade(first, state)
    await send(first, ws, { type: "connection_init" })
    await send(first, ws, {
      type: "subscribe",
      id: "s",
      payload: { query: "subscription{userCreated{name}}" }
    })
    // Kept for resuming once it turns out to be a subscription.
    await until(() => decodeAttachment(ws.attachment).graphql.operations["s"] !== null)
    // Hibernation drops the object and everything in memory, but not the socket.
    await first.dispose()

    const second = make(state)
    try {
      await new Promise((resolve) => {
        setTimeout(resolve, 20)
      })
      assert.equal((await createUser(second, "Margaret")).status, 200)
      await until(() => ws.sent.some((m) => m.type === "next"))
      assert.deepEqual(ws.sent.at(-1), {
        id: "s",
        type: "next",
        payload: { data: { userCreated: { name: "Margaret" } } }
      })
    } finally {
      await second.dispose()
    }
  })

  it("ends operations that did not fit in the attachment after hibernation", async () => {
    const state = new FakeState()
    const first = make(state)
    const ws = await upgrade(first, state)
    await send(first, ws, { type: "connection_init" })
    const query = `subscription{userCreated{name}}${" ".repeat(3000)}`
    await send(first, ws, { type: "subscribe", id: "big", payload: { query } })
    assert.deepEqual(decodeAttachment(ws.attachment).graphql.operations, { big: null })
    await first.dispose()

    const second = make(state)
    try {
      await until(() => ws.sent.some((m) => m.type === "error"))
      assert.deepEqual(ws.sent.at(-1), {
        id: "big",
        type: "error",
        payload: [{ message: "The operation was stopped by a restart." }]
      })
      assert.deepEqual(decodeAttachment(ws.attachment).graphql.operations, {})
    } finally {
      await second.dispose()
    }
  })

  it("stops operations and reciprocates when the client closes", async () => {
    const state = new FakeState()
    const object = make(state)
    try {
      const ws = await upgrade(object, state)
      await send(object, ws, { type: "connection_init" })
      await send(object, ws, {
        type: "subscribe",
        id: "s",
        payload: { query: "subscription{userCreated{name}}" }
      })
      await object.webSocketClose(ws, 1005, "")
      assert.deepEqual(ws.closed, { code: 1000, reason: "" })
      await createUser(object, "Alan")
      await new Promise((resolve) => {
        setTimeout(resolve, 20)
      })
      assert.deepEqual(
        ws.sent.map((m) => m.type),
        ["connection_ack"]
      )
    } finally {
      await object.dispose()
    }
  })

  it("ends interrupted queries after hibernation instead of running them again", async () => {
    const state = new FakeState()
    const first = make(state)
    const ws = await upgrade(first, state)
    await send(first, ws, { type: "connection_init" })
    await send(first, ws, { type: "subscribe", id: "q", payload: { query: "{slow}" } })
    // Hibernation interrupts the query before it answers.
    await first.dispose()

    const second = make(state)
    try {
      await until(() => ws.sent.some((m) => m.type === "error"))
      assert.deepEqual(
        ws.sent.map((m) => m.type),
        ["connection_ack", "error"]
      )
    } finally {
      await second.dispose()
    }
  })

  it("restarts a connection whose state did not fit in the attachment", async () => {
    const state = new FakeState()
    const first = make(state)
    const ws = await first
      .fetch(
        new Request("http://localhost/graphql", {
          headers: { upgrade: "websocket", authorization: "x".repeat(3000) }
        })
      )
      .then(() => state.sockets.at(-1))
    assert.ok(ws !== undefined)
    const saved = Schema.decodeUnknownSync(
      Schema.Struct({
        graphql: Schema.Struct({ complete: Schema.Boolean, headers: Schema.Unknown })
      })
    )(ws.attachment)
    assert.deepEqual(saved.graphql, { complete: false, headers: {} })
    await first.dispose()

    const second = make(state)
    try {
      await until(() => ws.closed !== undefined)
      assert.deepEqual(ws.closed, { code: 1012, reason: "Service restart" })
    } finally {
      await second.dispose()
    }
  })

  it("accepts operation ids named like Object.prototype members", async () => {
    const state = new FakeState()
    const object = make(state)
    try {
      const ws = await upgrade(object, state)
      await send(object, ws, { type: "connection_init" })
      await send(object, ws, { type: "subscribe", id: "constructor", payload: { query: "{me}" } })
      await until(() => ws.sent.some((m) => m.type === "complete"))
      assert.equal(ws.closed, undefined)
      assert.deepEqual(ws.sent[1], {
        id: "constructor",
        type: "next",
        payload: { data: { me: "ada" } }
      })
    } finally {
      await object.dispose()
    }
  })

  it("rejects handshakes from other origins", async () => {
    const state = new FakeState()
    const object = make(state)
    try {
      const response = await object.fetch(
        new Request("http://localhost/graphql", {
          headers: { upgrade: "websocket", origin: "https://evil.example" }
        })
      )
      assert.equal(response.status, 403)
      assert.equal(state.sockets.length, 0)
    } finally {
      await object.dispose()
    }
  })

  it("does not serialize large connection params again for each message", async () => {
    const state = new FakeState()
    const object = make(state, { maxConnectionInitLength: Infinity, maxMessageLength: Infinity })
    try {
      const ws = await upgrade(object, state)
      const payload = Array.from({ length: 400_000 }, (_, i) => i)
      await send(object, ws, { type: "connection_init", payload })
      const started = performance.now()
      for (let i = 0; i < 1000; i++) {
        await send(object, ws, { type: "subscribe", id: "s", payload: { query: "{wait}" } })
        await send(object, ws, { type: "complete", id: "s" })
      }
      assert.ok(performance.now() - started < 5000)
      assert.equal(ws.closed, undefined)
    } finally {
      await object.dispose()
    }
  })

  it("closes on a connection_init over the limit", async () => {
    const state = new FakeState()
    const object = make(state)
    try {
      const ws = await upgrade(object, state)
      await send(object, ws, { type: "connection_init", payload: "x".repeat(64 * 1024) })
      assert.deepEqual(ws.closed, { code: 4400, reason: "Message too large" })
      assert.equal(decodeAttachment(ws.attachment).graphql.initialised, false)
    } finally {
      await object.dispose()
    }
  })

  it("closes connections whose client stops reading", async () => {
    const state = new FakeState()
    const object = make(state, { maxBufferedAmount: 10_000 })
    try {
      const ws = await upgrade(object, state)
      ws.stalled = true
      await send(object, ws, { type: "connection_init" })
      await send(object, ws, {
        type: "subscribe",
        id: "s",
        payload: { query: "subscription{ticks}" }
      })
      await until(() => ws.closed !== undefined)
      assert.deepEqual(ws.closed, { code: 4503, reason: "Client reads too slowly" })
      const sent = ws.sent.length
      assert.ok(ws.bufferedAmount < 11_000)
      ws.bufferedAmount = 0
      await send(object, ws, { type: "ping", payload: "x" })
      assert.equal(ws.sent.length, sent)
    } finally {
      await object.dispose()
    }
  })

  it("closes with 4401 on subscribe before connection_init", async () => {
    const state = new FakeState()
    const object = make(state)
    try {
      const ws = await upgrade(object, state)
      await send(object, ws, { type: "subscribe", id: "1", payload: { query: "{me}" } })
      assert.deepEqual(ws.closed, { code: 4401, reason: "Unauthorized" })
    } finally {
      await object.dispose()
    }
  })

  it("does not rehydrate a socket after webSocketClose", async () => {
    const state = new FakeState()
    const object = make(state)
    try {
      const ws = await upgrade(object, state)
      await send(object, ws, { type: "connection_init" })
      await send(object, ws, {
        type: "subscribe",
        id: "s",
        payload: { query: "subscription{userCreated{name}}" }
      })
      await until(() => decodeAttachment(ws.attachment).graphql.operations["s"] !== null)
      await object.webSocketClose(ws, 1000, "")
      const count = ws.sent.length
      // Late message on the closed socket must be ignored instead of restoring subscriptions.
      await send(object, ws, { type: "ping", payload: "late" })
      await createUser(object, "Grace2")
      await new Promise((resolve) => {
        setTimeout(resolve, 20)
      })
      assert.equal(ws.sent.length, count)
    } finally {
      await object.dispose()
    }
  })

  it("enforces connectionInitTimeout after waking an uninitialised socket", async () => {
    const state = new FakeState()
    const first = make(state, { connectionInitTimeout: "1 hour" })
    const ws = await upgrade(first, state)
    await first.dispose()

    const second = make(state, { connectionInitTimeout: "20 millis" })
    try {
      await until(() => ws.closed !== undefined)
      assert.deepEqual(ws.closed, { code: 4408, reason: "Connection initialisation timeout" })
    } finally {
      await second.dispose()
    }
  })
})
