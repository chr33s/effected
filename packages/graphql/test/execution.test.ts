import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Effect, Fiber, Predicate, Ref, Stream } from "effect"
import { GraphQLClient } from "effect/graphql"
import { Headers } from "effect/http"
import { GraphQLBuilder, GraphQLServer } from "../src/index.ts"
import { Users } from "./fixtures/Api.ts"
import { errorCodes, execute, Group, run } from "./fixtures/client.ts"

describe("schema", () => {
  it("maps Effect Schemas to GraphQL types", async () => {
    const sdl = await run(GraphQLBuilder.printSchema)
    for (const expected of [
      "directive @defer",
      "directive @stream",
      "scalar DateTime",
      "enum Role {\n  ADMIN\n  MEMBER\n}",
      "union SearchResult = User | Post",
      "interface Node {\n  id: ID!\n  fingerprint: String!\n}",
      "type User implements Node {",
      "type Post implements Node {",
      "input CreateUserInput {\n  name: String!\n  role: Role\n  age: Int\n}",
      "user(id: ID!): User!",
      "users(role: Role, first: Int): [User!]!",
      "node(id: ID!): Node\n",
      "countUp(to: Int!): [Int!]!",
      "boom: String\n",
      "createUser(input: CreateUserInput!): User!",
      "countdown(from: Int!): Int!",
      '"""Display name"""\n  name: String!',
      "age: Int\n",
      "createdAt: DateTime!",
      '"""Posts written by the user"""\n  posts: [Post!]!'
    ]) {
      assert.ok(sdl.includes(expected), `expected the schema to include:\n${expected}\n\n${sdl}`)
    }
  })
})

describe("execution", () => {
  it("decodes arguments, encodes results and resolves object and interface fields", async () => {
    const result = await run(
      Effect.gen(function* () {
        const client = yield* GraphQLClient.make(Group)
        return yield* client.GetUser({ id: "1" })
      })
    )
    assert.equal(result.user.name, "Ada")
    assert.equal(result.user.role, "ADMIN")
    assert.equal(result.user.age, 36)
    assert.equal(result.user.fingerprint, "node:1")
    assert.equal(result.user.createdAt.epochMilliseconds, Date.UTC(2026, 0, 1))
    assert.deepEqual(
      result.user.posts.map((p) => p.title),
      ["Notes", "Engines"]
    )
  })

  it("runs mutations with input objects", async () => {
    const result = await run(
      Effect.gen(function* () {
        const client = yield* GraphQLClient.make(Group)
        return yield* client.CreateUser({ input: { name: "Linus", role: null } })
      })
    )
    assert.deepEqual(result.createUser, { id: "3", name: "Linus", role: "MEMBER" })
  })

  it("resolves unions", async () => {
    const result = await execute(
      '{search(text:"e"){__typename ...on User{name} ...on Post{title}}}'
    )
    assert.deepEqual(result.data?.search, [
      { __typename: "User", name: "Grace" },
      { __typename: "Post", title: "Notes" },
      { __typename: "Post", title: "Engines" },
      { __typename: "Post", title: "Compilers" }
    ])
  })

  it("resolves interfaces and inherited interface fields", async () => {
    const result = await execute(
      '{a:node(id:"2"){__typename id fingerprint ...on User{name}} b:node(id:"p2"){__typename fingerprint ...on Post{title}} c:node(id:"x"){id}}'
    )
    assert.deepEqual(result.data, {
      a: { __typename: "User", id: "2", fingerprint: "node:2", name: "Grace" },
      b: { __typename: "Post", fingerprint: "node:p2", title: "Compilers" },
      c: null
    })
  })

  it("collects streaming fields into lists", async () => {
    assert.deepEqual((await execute("{countUp(to:3)}")).data, { countUp: [1, 2, 3] })
  })

  it("batches object field lookups through a RequestResolver", async () => {
    const batches = await run(
      Effect.gen(function* () {
        const server = yield* GraphQLServer.GraphQLServer
        const result = yield* server.execute({
          query: "{users{name posts{title}}}",
          headers: Headers.fromInput({ authorization: "ada" }),
          transport: "local"
        })
        assert.equal(result.errors, undefined)
        const users = yield* Users
        return yield* users.postBatches
      })
    )
    assert.deepEqual(batches, [["1", "2"]])
  })

  it("provides middleware services to handlers", async () => {
    const result = await run(
      Effect.gen(function* () {
        const client = yield* GraphQLClient.make(Group)
        return yield* client.Me()
      })
    )
    assert.equal(result.me, "ada")
  })
})

describe("errors", () => {
  it("sends declared errors with their fields", async () => {
    const result = await execute('{user(id:"9"){id}}')
    assert.equal(result.data, null)
    assert.deepEqual(result.errors?.[0]?.extensions, { code: "UserNotFound", id: "9" })
    assert.equal(result.errors?.[0]?.message, "No user 9")
    assert.deepEqual(result.errors?.[0]?.path, ["user"])
  })

  it("fails the client call with the GraphQL error", async () => {
    const error = await run(
      Effect.gen(function* () {
        const client = yield* GraphQLClient.make(Group)
        return yield* Effect.flip(client.GetUser({ id: "9" }))
      })
    )
    const reason = error.reason
    assert.ok(Predicate.isTagged(reason, "ResponseError"))
    assert.equal(reason.errors[0]?.extensions?.code, "UserNotFound")
  })

  it("masks defects", async () => {
    const result = await execute("{boom}")
    assert.deepEqual(result.data, { boom: null })
    assert.equal(result.errors?.[0]?.message, "Unexpected error.")
    assert.deepEqual(errorCodes(result), ["INTERNAL_SERVER_ERROR"])
  })

  it("rejects invalid variables", async () => {
    const result = await execute("query($first:Int){users(first:$first){id}}", { first: "x" })
    assert.equal(result.data, undefined)
    assert.match(result.errors?.[0]?.message ?? "", /Int cannot represent/)
  })

  it("fails the operation when operation middleware fails", async () => {
    const result = await execute("{me}", undefined, null)
    assert.equal(result.data, undefined)
    assert.equal(result.errors?.[0]?.message, "Missing or invalid token")
    assert.deepEqual(errorCodes(result), ["UNAUTHENTICATED"])
  })

  it("runs field middleware", async () => {
    assert.deepEqual(errorCodes(await execute("{secret}")), ["FORBIDDEN"])
    assert.deepEqual((await execute("{secret}", undefined, "admin")).data, { secret: "42" })
  })

  it("reports validation errors without suggestions", async () => {
    const result = await execute("{usr{id}}")
    assert.equal(result.errors?.[0]?.message, 'Cannot query field "usr" on type "Query".')
  })
})

describe("subscriptions", () => {
  it("streams handler results", async () => {
    const values = await run(
      Effect.gen(function* () {
        const client = yield* GraphQLClient.make(Group)
        return yield* Stream.runCollect(client.Countdown({ from: 3 }))
      })
    )
    assert.deepEqual(
      values.map((v) => v.countdown),
      [3, 2, 1]
    )
  })

  it("streams events published by mutations", async () => {
    const names = await run(
      Effect.gen(function* () {
        const client = yield* GraphQLClient.make(Group)
        const fiber = yield* client
          .UserCreated()
          .pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped)
        yield* Effect.sleep("10 millis")
        yield* client.CreateUser({ input: { name: "Barbara" } })
        yield* client.CreateUser({ input: { name: "Edsger" } })
        return yield* Fiber.join(fiber)
      })
    )
    assert.deepEqual(
      names.map((n) => n.userCreated.name),
      ["Barbara", "Edsger"]
    )
  })

  it("closes the handler stream when the client stops reading", async () => {
    const [ticks, open] = await run(
      Effect.gen(function* () {
        const client = yield* GraphQLClient.make(Group)
        const users = yield* Users
        const ticks = yield* client.Ticks().pipe(Stream.take(3), Stream.runCollect)
        yield* Effect.sleep("10 millis")
        return [ticks, yield* Ref.get(users.openTicks)] as const
      })
    )
    assert.deepEqual(
      ticks.map((t) => t.ticks),
      [0, 1, 2]
    )
    assert.equal(open, 0)
  })
})
