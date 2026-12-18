// Client operations, as `@effect/graphql-generator` would emit them, and test helpers.
import { Effect, Layer, Schema } from "effect"
import type { Scope } from "effect"
import { GraphQL, GraphQLGroup, GraphQLMiddleware } from "effect/graphql"
import { Headers } from "effect/http"
import { GraphQLServer, GraphQLTest } from "../../src/index.ts"
import { ServerLive } from "./Api.ts"

const UserFields = Schema.Struct({ id: Schema.String, name: Schema.String, role: Schema.String })

export const Me = GraphQL.query("Me", {
  document: "query Me{me}",
  result: Schema.Struct({ me: Schema.String })
})

export const GetUser = GraphQL.query("GetUser", {
  document:
    "query GetUser($id:ID!){user(id:$id){id name role age createdAt fingerprint posts{title}}}",
  variables: { id: Schema.String },
  result: Schema.Struct({
    user: Schema.Struct({
      ...UserFields.fields,
      age: Schema.NullOr(Schema.Finite),
      createdAt: Schema.DateTimeUtcFromString,
      fingerprint: Schema.String,
      posts: Schema.Array(Schema.Struct({ title: Schema.String }))
    })
  })
})

export const CreateUser = GraphQL.mutation("CreateUser", {
  document: "mutation CreateUser($input:CreateUserInput!){createUser(input:$input){id name role}}",
  variables: {
    input: Schema.Struct({
      name: Schema.String,
      role: Schema.optional(Schema.NullOr(Schema.String))
    })
  },
  result: Schema.Struct({ createUser: UserFields })
})

export const Countdown = GraphQL.subscription("Countdown", {
  document: "subscription Countdown($from:Int!){countdown(from:$from)}",
  variables: { from: Schema.Finite },
  result: Schema.Struct({ countdown: Schema.Finite })
})

export const UserCreated = GraphQL.subscription("UserCreated", {
  document: "subscription UserCreated{userCreated{name}}",
  result: Schema.Struct({ userCreated: Schema.Struct({ name: Schema.String }) })
})

export const Ticks = GraphQL.subscription("Ticks", {
  document: "subscription Ticks{ticks}",
  result: Schema.Struct({ ticks: Schema.Finite })
})

export class Token extends GraphQLMiddleware.Service<Token>()("test/Token") {}

export const tokenLayer = (token: string | undefined) =>
  Layer.succeed(
    Token,
    GraphQLMiddleware.mapRequest((request) =>
      Effect.succeed(
        token === undefined
          ? request
          : { ...request, headers: Headers.set(request.headers, "authorization", token) }
      )
    )
  )

export const Group = GraphQLGroup.make(
  Me,
  GetUser,
  CreateUser,
  Countdown,
  UserCreated,
  Ticks
).middleware(Token)

export const inProcess = (token: string | undefined = "ada") =>
  Layer.mergeAll(GraphQLTest.layerProtocol, tokenLayer(token)).pipe(Layer.provideMerge(ServerLive))

export const runWith =
  <ROut, E2>(layer: Layer.Layer<ROut, E2>) =>
  <A, E>(effect: Effect.Effect<A, E, ROut | Scope.Scope>): Promise<A> =>
    Effect.runPromise(Effect.scoped(Effect.provide(effect, layer)))

export const run = <A, E>(
  effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof inProcess>> | Scope.Scope>
): Promise<A> => runWith(inProcess())(effect)

// Results are cloned: graphql-js builds null-prototype objects.
export const execute = (
  query: string,
  variables?: Schema.JsonObject,
  token: string | null = "ada"
) =>
  run(
    Effect.flatMap(Effect.service(GraphQLServer.GraphQLServer), (server) =>
      server.execute({
        query,
        variables,
        headers: token === null ? Headers.empty : Headers.fromInput({ authorization: token }),
        transport: "local"
      })
    )
  ).then((result) => structuredClone(result))

export const errorCodes = (result: GraphQLServer.ExecutionResult) =>
  result.errors?.map((e) => e.extensions?.code)
