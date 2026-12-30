// Regression tests for code review findings.
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  Context,
  Effect,
  Exit,
  Layer,
  Option,
  Ref,
  Schema,
  SchemaTransformation,
  Stream
} from "effect"
import { Headers } from "effect/http"
import {
  GraphQLApi,
  GraphQLApiMiddleware,
  GraphQLBuilder,
  GraphQLField,
  GraphQLGraphiQL,
  GraphQLObject,
  GraphQLPersistedDocuments,
  GraphQLScalar,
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

  it("maps OptionFromNullOr, OptionFromOptionalKey, withDecodingDefault, Unknown and large integer literals", async () => {
    const TagScalar = GraphQLScalar.make("Tag", Schema.String)
    const BigLiteral = Schema.Literal(3_000_000_000)
    const Item = Schema.Struct({
      label: Schema.OptionFromNullOr(Schema.String),
      note: Schema.OptionFromOptionalKey(Schema.String),
      tag: TagScalar.pipe(Schema.withDecodingDefault(Effect.succeed("default"))),
      raw: Schema.Unknown,
      big: BigLiteral
    }).annotate({ identifier: "Item" })

    const Api = GraphQLApi.make("nullable-transforms").add(
      GraphQLObject.Query.add(
        GraphQLField.make("item", {
          args: {
            label: Schema.OptionFromOptionalKey(Schema.String),
            tag: TagScalar.pipe(Schema.withDecodingDefaultKey(Effect.succeed("fallback"))),
            raw: Schema.optional(Schema.Unknown)
          },
          success: Item
        })
      )
    )
    const Live = GraphQLBuilder.layer(Api).pipe(
      Layer.provide(
        GraphQLBuilder.group(Api, "Query", (h) =>
          h.handle("item", ({ args }) =>
            Effect.succeed({
              label: args.label,
              note: Option.none(),
              tag: args.tag,
              raw: args.raw === undefined ? null : args.raw,
              big: 3_000_000_000 as const
            })
          )
        )
      )
    )
    const { data, sdl } = await Effect.gen(function* () {
      const server = yield* GraphQLServer.GraphQLServer
      const sdl = yield* GraphQLBuilder.printSchema
      const result = yield* server.execute({
        query: "{item(label:null, raw:null){label note tag raw big}}",
        headers: Headers.empty,
        transport: "local"
      })
      return { data: structuredClone(result), sdl }
    }).pipe(Effect.provide(Live), Effect.runPromise)

    assert.ok(sdl.includes("label: String\n"), sdl)
    assert.ok(sdl.includes("note: String\n"), sdl)
    assert.ok(sdl.includes("tag: Tag\n"), sdl)
    assert.ok(sdl.includes("raw: JSON\n"), sdl)
    assert.ok(sdl.includes("big: Float!\n"), sdl)
    assert.ok(sdl.includes("item(label: String, tag: Tag, raw: JSON): Item!"), sdl)
    assert.deepEqual(data, {
      data: {
        item: {
          label: null,
          note: null,
          tag: "fallback",
          raw: null,
          big: 3_000_000_000
        }
      }
    })
  })

  it("rejects two different GraphQL type kinds sharing a name", () => {
    const ClashScalar = GraphQLScalar.make("Clash", Schema.String)
    const ClashObj = Schema.Struct({ id: Schema.String }).annotate({ identifier: "Clash" })
    const Api = GraphQLApi.make("kind-clash").add(
      GraphQLObject.Query.add(
        GraphQLField.make("a", { success: ClashObj }),
        GraphQLField.make("b", { success: ClashScalar })
      )
    )
    const Live = GraphQLBuilder.layer(Api).pipe(
      Layer.provide(
        GraphQLBuilder.group(Api, "Query", (h) =>
          h.handleAll({ a: () => Effect.succeed({ id: "1" }), b: () => Effect.succeed("x") })
        )
      )
    )
    const exit = Effect.runSyncExit(Effect.scoped(Layer.build(Live)))
    assert.ok(Exit.isFailure(exit))
    assert.match(
      String(Exit.isFailure(exit) ? exit.cause : ""),
      /used by two different GraphQL types/
    )
  })

  it("provides layer SchemaServices to codecs during HTTP execution", async () => {
    class Prefix extends Context.Service<Prefix, string>()("test/Prefix") {}
    const Prefixed = Schema.String.pipe(
      Schema.decodeTo(
        Schema.String,
        SchemaTransformation.transformEffect({
          decode: (value) => Effect.map(Effect.service(Prefix), (p) => `${p}:${value}`),
          encode: (value) => Effect.map(Effect.service(Prefix), (p) => `${p}!${value}`)
        })
      )
    )
    const Api = GraphQLApi.make("schema-services").add(
      GraphQLObject.Query.add(
        GraphQLField.make("echo", { args: { value: Prefixed }, success: Prefixed })
      )
    )
    const Live = GraphQLBuilder.layer(Api).pipe(
      Layer.provide(
        GraphQLBuilder.group(Api, "Query", (h) =>
          h.handle("echo", ({ args }) => Effect.succeed(args.value))
        )
      ),
      Layer.provide(Layer.succeed(Prefix, "p"))
    )
    const { body, status } = await handle({ query: '{echo(value:"hi")}' }, "application/json", Live)
    assert.equal(status, 200)
    assert.deepEqual(JSON.parse(body), { data: { echo: "p!p:hi" } })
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

  it("preserves httpApiStatus on nested declared error unions", async () => {
    class Conflict extends Schema.TaggedError<Conflict, { readonly brand: unique symbol }>()(
      "Conflict",
      { message: Schema.String },
      { httpApiStatus: 409 }
    ) {}
    class Other extends Schema.TaggedError<Other, { readonly brand: unique symbol }>()("Other", {
      message: Schema.String
    }) {}
    const Nested = Schema.Union([Schema.Union([Conflict]), Other])
    class Guard extends GraphQLApiMiddleware.Service<Guard>()("test/Guard", { error: Nested }) {}
    const Api = GraphQLApi.make("nested-err")
      .add(GraphQLObject.Query.add(GraphQLField.make("ok", { success: Schema.String })))
      .middleware(Guard)
    const Live = GraphQLBuilder.layer(Api).pipe(
      Layer.provide([
        GraphQLBuilder.group(Api, "Query", (h) => h.handle("ok", () => Effect.succeed("ok"))),
        Layer.succeed(Guard, () => Effect.fail(new Conflict({ message: "dup" })))
      ])
    )
    const { body, status } = await handle(
      { query: "{ok}" },
      "application/graphql-response+json",
      Live
    )
    assert.equal(status, 409)
    assert.equal(JSON.parse(body).errors[0].extensions.code, "Conflict")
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

  it("interrupts streaming query fields when the operation is cancelled", async () => {
    let released = false
    const Api = GraphQLApi.make("stream-cancel").add(
      GraphQLObject.Query.add(
        GraphQLField.make("slowStream", { success: Schema.String, stream: true })
      )
    )
    const Live = GraphQLBuilder.layer(Api).pipe(
      Layer.provide(
        GraphQLBuilder.group(Api, "Query", (h) =>
          h.handle("slowStream", () =>
            Stream.fromEffect(Effect.sleep("5 seconds").pipe(Effect.as("hi"))).pipe(
              Stream.ensuring(
                Effect.sync(() => {
                  released = true
                })
              )
            )
          )
        )
      )
    )
    await Effect.gen(function* () {
      const server = yield* GraphQLServer.GraphQLServer
      yield* Effect.timeout(
        server.execute({ query: "{slowStream}", headers: Headers.empty, transport: "local" }),
        "20 millis"
      ).pipe(Effect.ignore)
      yield* Effect.sleep("50 millis")
    }).pipe(Effect.provide(Live), Effect.runPromise)
    assert.equal(released, true)
  })
})

const handle = async (
  body: unknown,
  accept: string,
  server: Layer.Layer<GraphQLServer.GraphQLServer> = layerServer()
) => {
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

  it("ignores @defer in unselected operations, with if: false, and with default false variables", async () => {
    const inactive = await handle({ query: "{me ...@defer(if:false){slow}}" }, "application/json")
    assert.equal(inactive.status, 200)
    const defaultFalse = await handle(
      { query: "query($d:Boolean=false){me ...@defer(if:$d){slow}}" },
      "application/json"
    )
    assert.equal(defaultFalse.status, 200)
    const unselected = await handle(
      { query: "query A{me} query B{me ...@defer{slow}}", operationName: "A" },
      "application/json"
    )
    assert.equal(unselected.status, 200)
  })

  it("rejects non-object extensions with 400", async () => {
    const { status } = await handle({ query: "{me}", extensions: "bad" }, "application/json")
    assert.equal(status, 400)
  })

  it("normalizes uppercase sha256 hashes while preserving opaque document ids", async () => {
    const query = "{me}"
    const hash = await Effect.runPromise(GraphQLPersistedDocuments.hash(query))
    const persisted = GraphQLPersistedDocuments.layerMemory({
      documents: { [`SHA256:${hash.toUpperCase()}`]: query, GetMe: query },
      capacity: 0
    })
    const server = layerServer({ persisted })
    const byUpper = await handle(
      { documentId: `sha256:${hash.toUpperCase()}` },
      "application/json",
      server
    )
    assert.equal(byUpper.status, 200)
    const byOpaque = await handle({ documentId: "GetMe" }, "application/json", server)
    assert.equal(byOpaque.status, 200)
    const wrongCaseOpaque = await handle(
      { documentId: "getme" },
      "application/graphql-response+json",
      server
    )
    assert.equal(wrongCaseOpaque.status, 404)
  })

  it("forwards custom headers and cancels the SSE reader in GraphiQL", () => {
    const html = GraphQLGraphiQL.render()
    assert.ok(html.includes("new Headers(opts && opts.headers)"))
    assert.ok(html.includes("reader.cancel()"))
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
