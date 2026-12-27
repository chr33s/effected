import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Effect, Layer, Schema, Stream } from "effect"
import { GraphQLClient, GraphQLProtocol } from "effect/graphql"
import { FetchHttpClient } from "effect/http"
import { GraphQLPersistedDocuments, GraphQLServer } from "../src/index.ts"
import { layerServer, ServerLive } from "./fixtures/Api.ts"
import { Group, runWith, tokenLayer } from "./fixtures/client.ts"

type Fetch = typeof globalThis.fetch

const withHandler = async <A>(
  f: (fetch: Fetch) => Promise<A>,
  server: Layer.Layer<GraphQLServer.GraphQLServer> = ServerLive
): Promise<A> => {
  const { dispose, handler } = GraphQLServer.toWebHandler(server, {
    disableLogger: true,
    keepAlive: false,
    batching: { limit: 2 }
  })
  try {
    return await f((input, init) => handler(new Request(input, init)))
  } finally {
    await dispose()
  }
}

const post = (fetch: Fetch, body: unknown, accept: string, token = "ada") =>
  fetch("http://localhost/graphql", {
    method: "POST",
    headers: { "content-type": "application/json", accept, authorization: token },
    body: JSON.stringify(body)
  })

const sha256 = async (text: string) =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))),
    (b) => b.toString(16).padStart(2, "0")
  ).join("")

const Payload = Schema.Struct({
  data: Schema.optional(Schema.Unknown),
  hasNext: Schema.optional(Schema.Boolean),
  incremental: Schema.optional(
    Schema.Array(
      Schema.Struct({
        items: Schema.optional(Schema.Array(Schema.Finite)),
        data: Schema.optional(Schema.Unknown)
      })
    )
  )
})
const decodePayload = Schema.decodeUnknownSync(Schema.fromJsonString(Payload))

// The JSON parts of a multipart/mixed body.
const multipartParts = (body: string) =>
  body
    .split("\r\n---")
    .slice(1)
    .filter((part) => !part.startsWith("--"))
    .map((part) => decodePayload(part.slice(part.indexOf("\r\n\r\n") + 4)))

// The `next` payloads of an event stream.
const sseEvents = (body: string) =>
  body
    .split("\n\n")
    .filter((frame) => frame.startsWith("event: next"))
    .map((frame) => decodePayload(frame.slice(frame.indexOf("data: ") + 6)))

// A request body of at least `size` bytes.
const sized = (size: number) => ({ query: "{me}", variables: { a: "x".repeat(size) } })

// The statuses of a small body and of one over the default limit.
const statuses = async (options: GraphQLServer.WebHandlerOptions) => {
  const { dispose, handler } = GraphQLServer.toWebHandler(ServerLive, {
    disableLogger: true,
    ...options
  })
  try {
    const send: Fetch = (input, init) => handler(new Request(input, init))
    const small = await post(send, sized(1000), "application/json")
    const large = await post(send, sized(1024 * 1024), "application/json")
    return [small.status, large.status]
  } finally {
    await dispose()
  }
}

describe("http", () => {
  it("answers POST with application/graphql-response+json", () =>
    withHandler(async (fetch) => {
      const response = await post(fetch, { query: "{me}" }, "application/graphql-response+json")
      assert.equal(response.status, 200)
      assert.match(
        response.headers.get("content-type") ?? "",
        /application\/graphql-response\+json/
      )
      assert.deepEqual(await response.json(), { data: { me: "ada" } })
    }))

  it("uses 4xx statuses only with application/graphql-response+json", () =>
    withHandler(async (fetch) => {
      assert.equal(
        (await post(fetch, { query: "{nope}" }, "application/graphql-response+json")).status,
        400
      )
      assert.equal((await post(fetch, { query: "{nope}" }, "application/json")).status, 200)
      assert.equal(
        (await post(fetch, { query: "{me}" }, "application/graphql-response+json", "bad")).status,
        401
      )
      assert.equal((await post(fetch, { variables: {} }, "application/json")).status, 400)
    }))

  it("runs queries over GET but not mutations", () =>
    withHandler(async (fetch) => {
      const query = await fetch("http://localhost/graphql?query=%7Bme%7D", {
        headers: { accept: "application/json", authorization: "ada" }
      })
      assert.deepEqual(await query.json(), { data: { me: "ada" } })
      const mutation = await fetch(
        `http://localhost/graphql?query=${encodeURIComponent('mutation{createUser(input:{name:"x"}){id}}')}`,
        { headers: { accept: "application/graphql-response+json", authorization: "ada" } }
      )
      assert.equal(mutation.status, 405)
    }))

  it("rejects unsupported methods and content types", () =>
    withHandler(async (fetch) => {
      assert.equal((await fetch("http://localhost/graphql", { method: "PUT" })).status, 405)
      const text = await fetch("http://localhost/graphql", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "{me}"
      })
      assert.equal(text.status, 415)
    }))

  it("rejects bodies over maxBodySize", async () => {
    assert.deepEqual(await statuses({}), [200, 413])
    assert.deepEqual(await statuses({ maxBodySize: 100 }), [413, 413])
    assert.deepEqual(await statuses({ maxBodySize: "2 MiB" }), [200, 200])
    assert.deepEqual(await statuses({ maxBodySize: false }), [200, 200])
  })

  it("runs batches up to the limit", () =>
    withHandler(async (fetch) => {
      const response = await post(
        fetch,
        [{ query: "{me}" }, { query: "{countUp(to:2)}" }],
        "application/json"
      )
      assert.deepEqual(await response.json(), [
        { data: { me: "ada" } },
        { data: { countUp: [1, 2] } }
      ])
      const tooMany = await post(
        fetch,
        [{ query: "{me}" }, { query: "{me}" }, { query: "{me}" }],
        "application/json"
      )
      assert.equal(tooMany.status, 413)
    }))

  it("delivers @defer and @stream as multipart/mixed", () =>
    withHandler(async (fetch) => {
      const response = await post(
        fetch,
        { query: "{me ...@defer{slow} countUp(to:3)@stream(initialCount:1)}" },
        "multipart/mixed, application/json"
      )
      assert.match(response.headers.get("content-type") ?? "", /^multipart\/mixed; boundary="-"/)
      const parts = multipartParts(await response.text())
      assert.deepEqual(parts[0]?.data, { me: "ada", countUp: [1] })
      assert.equal(parts[0]?.hasNext, true)
      assert.equal(parts.at(-1)?.hasNext, false)
      const items = parts.flatMap((p) => (p.incremental ?? []).flatMap((i) => i.items ?? []))
      const deferred = parts.flatMap((p) => (p.incremental ?? []).map((i) => i.data))
      assert.deepEqual(items, [2, 3])
      assert.ok(deferred.some((d) => JSON.stringify(d) === '{"slow":"done"}'))
    }))

  it("delivers @defer over Server-Sent Events", () =>
    withHandler(async (fetch) => {
      const response = await post(fetch, { query: "{me ...@defer{slow}}" }, "text/event-stream")
      const events = sseEvents(await response.text())
      assert.deepEqual(events[0]?.data, { me: "ada" })
      assert.equal(events.at(-1)?.hasNext, false)
    }))

  it("rejects @defer when the client accepts only JSON", () =>
    withHandler(async (fetch) => {
      const response = await post(fetch, { query: "{me ...@defer{slow}}" }, "application/json")
      assert.equal(response.status, 406)
    }))

  it("works with effect/graphql's HTTP transport, including graphql-sse", () =>
    withHandler(async (fetch) => {
      const layer = Layer.mergeAll(
        GraphQLProtocol.layerHttp({ url: "http://localhost/graphql" }),
        tokenLayer("ada")
      ).pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))
      )
      const [user, countdown] = await runWith(layer)(
        Effect.gen(function* () {
          const client = yield* GraphQLClient.make(Group)
          const user = yield* client.GetUser({ id: "2" })
          const countdown = yield* Stream.runCollect(client.Countdown({ from: 2 }))
          return [user, countdown] as const
        })
      )
      assert.equal(user.user.name, "Grace")
      assert.equal(user.user.age, null)
      assert.deepEqual(
        countdown.map((c) => c.countdown),
        [2, 1]
      )
    }))
})

describe("persisted documents", () => {
  it("registers and runs automatic persisted queries", () =>
    withHandler(
      async (fetch) => {
        const query = "{me}"
        const extensions = { persistedQuery: { version: 1, sha256Hash: await sha256(query) } }
        const miss = await (await post(fetch, { extensions }, "application/json")).json()
        assert.equal(miss.errors[0].extensions.code, "PERSISTED_QUERY_NOT_FOUND")
        const wrong = await (
          await post(fetch, { query: "{boom}", extensions }, "application/json")
        ).json()
        assert.equal(wrong.errors[0].extensions.code, "BAD_REQUEST")
        const register = await (await post(fetch, { query, extensions }, "application/json")).json()
        assert.deepEqual(register, { data: { me: "ada" } })
        const hit = await (await post(fetch, { extensions }, "application/json")).json()
        assert.deepEqual(hit, { data: { me: "ada" } })
      },
      layerServer({ persisted: GraphQLPersistedDocuments.layerMemory() })
    ))

  it("allows only trusted documents", async () => {
    const query = "{me}"
    const id = `sha256:${await sha256(query)}`
    await withHandler(
      async (fetch) => {
        const byId = await fetch(`http://localhost/graphql?documentId=${encodeURIComponent(id)}`, {
          headers: { accept: "application/json", authorization: "ada" }
        })
        assert.deepEqual(await byId.json(), { data: { me: "ada" } })
        const known = await (await post(fetch, { query }, "application/json")).json()
        assert.deepEqual(known, { data: { me: "ada" } })
        const arbitrary = await post(
          fetch,
          { query: "{secret}" },
          "application/graphql-response+json"
        )
        assert.equal(arbitrary.status, 403)
        assert.equal((await arbitrary.json()).errors[0].extensions.code, "PERSISTED_QUERY_ONLY")
        const unknown = await post(
          fetch,
          { documentId: "sha256:0" },
          "application/graphql-response+json"
        )
        assert.equal(unknown.status, 404)
      },
      layerServer({
        persisted: GraphQLPersistedDocuments.layerMemory({
          documents: { [id]: query },
          register: false,
          allowArbitraryOperations: false
        })
      })
    )
  })
})
