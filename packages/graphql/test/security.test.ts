// Regression tests for security findings.
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Effect, Exit, Layer, ManagedRuntime, Schema, Stream } from "effect"
import { Headers } from "effect/http"
import { getIntrospectionQuery } from "graphql"
import {
  GraphQLApi,
  GraphQLBuilder,
  GraphQLField,
  GraphQLGraphiQL,
  GraphQLInterface,
  GraphQLObject,
  GraphQLPersistedDocuments,
  GraphQLServer
} from "../src/index.ts"
import { AdminOnly, AdminOnlyLive, layerServer } from "./fixtures/Api.ts"

const local = (query: string, token: string | null = "ada") => ({
  query,
  headers: token === null ? Headers.empty : Headers.fromInput({ authorization: token }),
  transport: "local" as const
})

// Runs `queries` one after another on one server.
const executeAll = (
  queries: ReadonlyArray<string>,
  options?: Parameters<typeof layerServer>[0],
  token?: string | null
) =>
  Effect.flatMap(Effect.service(GraphQLServer.GraphQLServer), (server) =>
    Effect.forEach(queries, (query) => server.execute(local(query, token)))
  ).pipe(Effect.provide(layerServer(options)), Effect.runPromise)

const messages = (results: ReadonlyArray<GraphQLServer.ExecutionResult>) =>
  results.map((result) => result.errors?.[0]?.message)

const times = (count: number, f: (i: number) => string) =>
  Array.from({ length: count }, (_, i) => f(i)).join(" ")

describe("operation limits", () => {
  it("rejects aliases multiplied through introspection fragments", async () => {
    const query = `{__type(name:"__Schema"){fields{type{...A}}}}
      fragment A on __Type{${times(60, (i) => `a${i}:ofType{...B}`)}}
      fragment B on __Type{${times(60, (i) => `b${i}:ofType{...C}`)}}
      fragment C on __Type{${times(60, (i) => `c${i}:name`)}}`
    const [result] = await executeAll([query])
    assert.equal(result?.data, undefined)
    assert.deepEqual(
      result?.errors?.map((e) => e.message),
      [
        "The operation uses more than 200 aliases.",
        "The operation selects more than 1000 introspection fields."
      ]
    )
  })

  it("measures doubling fragments without expanding them", async () => {
    const levels = 60
    const query = `{node(id:"1"){...F0}} ${times(
      levels,
      (i) => `fragment F${i} on Node{...F${i + 1} ...on User{...F${i + 1}}}`
    )} fragment F${levels} on Node{id}`
    const started = performance.now()
    assert.deepEqual(messages(await executeAll([query])), [
      "The operation selects more than 10000 fields."
    ])
    assert.ok(performance.now() - started < 5000)
  })

  it("limits aliases, depth and tokens, and lets each limit be raised", async () => {
    const aliases = `{${times(201, (i) => `a${i}:me`)}}`
    const deep = `{user(id:"1"){${"...on User{posts{title}} ".repeat(2)}}}`
    const tokens = `{echo(meta:{a:[${"1 ".repeat(20_001)}]})}`
    assert.deepEqual(messages(await executeAll([aliases, tokens])), [
      "The operation uses more than 200 aliases.",
      "Syntax Error: Document contains more than 20000 tokens. Parsing aborted."
    ])
    assert.deepEqual(messages(await executeAll([deep], { builder: { maxDepth: 2 } })), [
      "The operation nests fields deeper than 2 levels."
    ])
    assert.deepEqual(messages(await executeAll([deep])), [undefined])
    const raised = { maxAliases: 201, maxDocumentTokens: Infinity }
    assert.deepEqual(messages(await executeAll([aliases, tokens], { builder: raised })), [
      undefined,
      undefined
    ])
  })

  it("accepts the full introspection query of GraphiQL", async () => {
    const query = getIntrospectionQuery({
      specifiedByUrl: true,
      directiveIsRepeatable: true,
      schemaDescription: true,
      inputValueDeprecation: true,
      oneOf: true
    })
    const results = await executeAll([query, getIntrospectionQuery()])
    assert.deepEqual(messages(results), [undefined, undefined])
  })

  it("does not limit trusted documents", async () => {
    const query = `{${times(201, (i) => `a${i}:me`)}}`
    const id = await Effect.runPromise(GraphQLPersistedDocuments.hash(query))
    const persisted = GraphQLPersistedDocuments.layerMemory({
      documents: { [id]: query },
      allowArbitraryOperations: false
    })
    assert.deepEqual(messages(await executeAll([query], { persisted })), [undefined])
  })
})

// Counts validations, which cached documents skip.
const validations = async (
  queries: ReadonlyArray<string>,
  options?: GraphQLBuilder.Options,
  token?: string | null
) => {
  let count = 0
  const rule = () => {
    count += 1
    return {}
  }
  await executeAll(queries, { builder: { ...options, validationRules: [rule] } }, token)
  return count
}

describe("document cache", () => {
  it("is bounded by the memory documents hold", async () => {
    // Each of these holds over 4 MB of comment tokens.
    const large = Array.from({ length: 12 }, (_, i) => `{me}#${i}${"\n#".repeat(49_000)}`)
    assert.equal(await validations(["{me}", ...large, "{me}"]), 14)
    assert.equal(
      await validations(["{me}", ...large, "{me}"], { documentCacheMaxSize: Infinity }),
      13
    )
  })

  it("does not hold documents of callers the middleware rejects", async () => {
    assert.equal(await validations(["{me}", "{me}"], undefined, null), 0)
  })
})

describe("middleware", () => {
  it("runs before validation, so rejected callers learn nothing about the schema", async () => {
    const [invalid, syntax, valid] = await executeAll(["{user}", "{", "{me}"], undefined, null)
    for (const result of [invalid, syntax, valid]) {
      assert.deepEqual(
        result?.errors?.map((e) => e.message),
        ["Missing or invalid token"]
      )
    }
    assert.match(messages(await executeAll(["{user}"]))[0] ?? "", /must have a selection/)
  })

  it("rejects copies of an interface with different middleware", () => {
    const Node = GraphQLInterface.make("Node", {
      schema: Schema.Struct({ id: Schema.String })
    }).add(GraphQLField.make("auditLog", { success: Schema.String }))
    const User = Schema.Struct({ id: Schema.String }).annotate({ identifier: "User" })
    const Guarded = Node.middleware(AdminOnly)
    const build = (registered: typeof Guarded, implemented: typeof Guarded) => {
      const Api = GraphQLApi.make("copies").add(
        GraphQLObject.Query.add(GraphQLField.make("user", { success: User })),
        registered,
        GraphQLObject.make("User", { schema: User, implements: [implemented] })
      )
      const Live = GraphQLBuilder.layer(Api).pipe(
        Layer.provide([
          GraphQLBuilder.group(Api, "Query", (h) =>
            h.handle("user", () => Effect.succeed({ id: "1" }))
          ),
          GraphQLBuilder.group(Api, "Node", (h) =>
            h.handle("auditLog", () => Effect.succeed("secret"))
          ),
          AdminOnlyLive
        ])
      )
      return Effect.runSyncExit(Effect.scoped(Layer.build(Live)))
    }
    for (const exit of [build(Guarded, Node), build(Node, Guarded)]) {
      assert.match(
        String(Exit.isFailure(exit) ? exit.cause : ""),
        /"Node\.auditLog" has different middleware/
      )
    }
    assert.ok(Exit.isSuccess(build(Guarded, Guarded)))
    assert.ok(Exit.isSuccess(build(Node, Node)))
  })
})

describe("handler scopes", () => {
  it("releases what a call acquired when the call ends", async () => {
    const events: Array<string> = []
    const resource = (name: string) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          events.push(`acquire ${name}`)
          return name
        }),
        () => Effect.sync(() => events.push(`release ${name}`))
      )
    const Api = GraphQLApi.make("scopes").add(
      GraphQLObject.Query.add(
        GraphQLField.make("value", { success: Schema.String }),
        GraphQLField.make("list", { success: Schema.String, stream: true })
      ),
      GraphQLObject.Subscription.add(GraphQLField.make("events", { success: Schema.String }))
    )
    // Reads while the resource is open, to check it is not released early.
    const stream = (name: string) =>
      Stream.fromEffect(resource(name)).pipe(
        Stream.concat(Stream.fromEffect(Effect.sync(() => events.at(-1) ?? "")))
      )
    const runtime = ManagedRuntime.make(
      GraphQLBuilder.layer(Api).pipe(
        Layer.provide([
          GraphQLBuilder.group(Api, "Query", (h) =>
            h.handle("value", () => resource("value")).handle("list", () => stream("list"))
          ),
          GraphQLBuilder.group(Api, "Subscription", (h) =>
            h.handle("events", () => stream("events"))
          )
        ])
      )
    )
    try {
      // Like the Durable Object, run operations without a scope of their own.
      const server = await runtime.runPromise(Effect.service(GraphQLServer.GraphQLServer))
      const run = async (query: string) => {
        events.length = 0
        const results = await runtime.runPromise(
          Effect.flatMap(
            server.run(local(query)),
            GraphQLServer.Response.$match({
              Result: ({ result }) => Effect.succeed([result]),
              Stream: ({ results: stream }) => Stream.runCollect(stream)
            })
          )
        )
        return { results: structuredClone(results), events: events.slice() }
      }
      assert.deepEqual(await run("{value}"), {
        results: [{ data: { value: "value" } }],
        events: ["acquire value", "release value"]
      })
      assert.deepEqual(await run("{list}"), {
        results: [{ data: { list: ["list", "acquire list"] } }],
        events: ["acquire list", "release list"]
      })
      assert.deepEqual(await run("subscription{events}"), {
        results: [{ data: { events: "events" } }, { data: { events: "acquire events" } }],
        events: ["acquire events", "release events"]
      })
    } finally {
      await runtime.dispose()
    }
  })
})

describe("GraphiQL", () => {
  it("pins every CDN file with an integrity hash", () => {
    const tags = GraphQLGraphiQL.render().match(/<(?:script|link)[^>]*unpkg\.com[^>]*>/g) ?? []
    assert.equal(tags.length, 4)
    for (const tag of tags) {
      assert.match(tag, / integrity="sha384-[\w+/]{64}"/)
      assert.match(tag, / crossorigin="anonymous"/)
    }
  })
})
