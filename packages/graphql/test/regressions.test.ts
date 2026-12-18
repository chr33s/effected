// Regression tests for code review findings.
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Effect, Exit, Layer, Ref, Schema } from "effect"
import { Headers } from "effect/http"
import {
  GraphQLApi,
  GraphQLBuilder,
  GraphQLField,
  GraphQLObject,
  GraphQLPersistedDocuments,
  GraphQLServer
} from "../src/index.ts"
import { layerServer, Users } from "./fixtures/Api.ts"
import { errorCodes, execute, run } from "./fixtures/client.ts"

const local = (query: string, token = "ada") => ({
  query,
  headers: Headers.fromInput({ authorization: token }),
  transport: "local" as const
})

describe("arguments", () => {
  it("accepts non-null enum arguments, top-level and in input objects", async () => {
    assert.deepEqual((await execute("{users(role:ADMIN){name}}")).data, {
      users: [{ name: "Ada" }]
    })
    const created = await execute('mutation{createUser(input:{name:"Kay",role:ADMIN}){role}}')
    assert.deepEqual(created.data, { createUser: { role: "ADMIN" } })
  })

  it("keeps the keys of record arguments", async () => {
    const result = await execute('{echo(meta:{a:1,b:"x"})}')
    assert.deepEqual(result.data, { echo: { a: 1, b: "x" } })
  })
})

describe("types", () => {
  it("maps Schema.Int to Float, so integers beyond 32 bits resolve", async () => {
    const sdl = await run(GraphQLBuilder.printSchema)
    assert.ok(sdl.includes("big: Float!"))
    assert.ok(sdl.includes("age: Int\n"))
    assert.deepEqual((await execute("{big}")).data, { big: 3_000_000_000 })
  })

  it("rejects two different Schemas with the same input name", () => {
    const A = Schema.Struct({ a: Schema.String }).annotate({ identifier: "Thing" })
    const B = Schema.Struct({ b: Schema.String }).annotate({ identifier: "ThingInput" })
    const Api = GraphQLApi.make("collide").add(
      GraphQLObject.Query.add(
        GraphQLField.make("x", { args: { a: A }, success: Schema.String }),
        GraphQLField.make("y", { args: { b: B }, success: Schema.String })
      )
    )
    const Live = GraphQLBuilder.layer(Api).pipe(
      Layer.provide(
        GraphQLBuilder.group(Api, "Query", (handlers) =>
          handlers.handleAll({ x: () => Effect.succeed(""), y: () => Effect.succeed("") })
        )
      )
    )
    const exit = Effect.runSyncExit(Effect.scoped(Layer.build(Live)))
    assert.ok(Exit.isFailure(exit))
    assert.match(String(Exit.isFailure(exit) ? exit.cause : ""), /input name "ThingInput"/)
  })

  it("allows fields named like Object.prototype members", () => {
    assert.doesNotThrow(() =>
      GraphQLObject.Query.add(GraphQLField.make("toString", { success: Schema.String }))
    )
  })
})

describe("errors", () => {
  it("sends declared errors that encode to a string", async () => {
    const result = await execute("{limited}")
    assert.equal(result.errors?.[0]?.message, "RATE_LIMITED")
    assert.deepEqual(errorCodes(result), ["RATE_LIMITED"])
  })

  it("answers a defect outside handlers with an error result instead of dying", async () => {
    const failing = Layer.succeed(GraphQLPersistedDocuments.GraphQLPersistedDocuments, {
      get: () => Effect.die(new Error("store down")),
      register: undefined,
      allowArbitraryOperations: true
    })
    const result = await Effect.runPromise(
      Effect.flatMap(Effect.service(GraphQLServer.GraphQLServer), (server) =>
        server.execute({ documentId: "sha256:abc", headers: Headers.empty, transport: "local" })
      ).pipe(Effect.provide(layerServer({ persisted: failing })))
    )
    assert.deepEqual(errorCodes(structuredClone(result)), ["INTERNAL_SERVER_ERROR"])
  })
})

describe("cancellation", () => {
  it("interrupts handlers when the operation is interrupted", async () => {
    const waits = await run(
      Effect.gen(function* () {
        const server = yield* GraphQLServer.GraphQLServer
        yield* Effect.timeout(server.execute(local("{wait}")), "20 millis").pipe(Effect.ignore)
        yield* Effect.sleep("150 millis")
        const users = yield* Users
        return yield* Ref.get(users.waits)
      })
    )
    assert.deepEqual(waits, ["interrupted"])
  })
})

const handle = async (body: unknown, accept: string, server = layerServer()) => {
  const { dispose, handler } = GraphQLServer.toWebHandler(server, { disableLogger: true })
  try {
    const response = await handler(
      new Request("http://localhost/graphql", {
        method: "POST",
        headers: { "content-type": "application/json", accept, authorization: "ada" },
        body: JSON.stringify(body)
      })
    )
    return { status: response.status, body: await response.text() }
  } finally {
    await dispose()
  }
}

describe("http", () => {
  it("answers data: null with 200", async () => {
    const { body, status } = await handle(
      { query: '{user(id:"404"){id}}' },
      "application/graphql-response+json"
    )
    assert.equal(status, 200)
    assert.match(body, /"data":null/)
  })

  it("ignores @defer in unselected operations and with if: false", async () => {
    const inactive = await handle({ query: "{me ...@defer(if:false){slow}}" }, "application/json")
    assert.equal(inactive.status, 200)
    const unselected = await handle(
      { query: "query A{me} query B{me ...@defer{slow}}", operationName: "A" },
      "application/json"
    )
    assert.equal(unselected.status, 200)
  })

  it("rejects documents over the size limit", async () => {
    const { status } = await handle({ query: `{me}${" ".repeat(100_001)}` }, "application/json")
    assert.equal(status, 413)
  })

  it("registers automatic persisted queries only for operations allowed to run", async () => {
    const query = "{me}"
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(query))
    const sha256Hash = Array.from(new Uint8Array(digest), (b) =>
      b.toString(16).padStart(2, "0")
    ).join("")
    const extensions = { persistedQuery: { version: 1, sha256Hash } }
    const server = layerServer({ persisted: GraphQLPersistedDocuments.layerMemory() })
    const { dispose, handler } = GraphQLServer.toWebHandler(server, { disableLogger: true })
    const post = (body: unknown, token: string) =>
      handler(
        new Request("http://localhost/graphql", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: token },
          body: JSON.stringify(body)
        })
      ).then((response) => response.text())
    try {
      assert.match(await post({ query, extensions }, "bad"), /UNAUTHENTICATED/)
      assert.match(await post({ extensions }, "ada"), /PERSISTED_QUERY_NOT_FOUND/)
    } finally {
      await dispose()
    }
  })
})
