# @chr33s/effected-graphql

A schema-first GraphQL server for [Effect](https://effect.website). Types are Effect Schemas, handlers are Effects and Streams, and the API is shaped like `effect/http-api`:

| `effect/http-api`   | `@chr33s/effected-graphql`                                                              |
| ------------------- | --------------------------------------------------------------------------------------- |
| `HttpApi`           | `GraphQLApi.make("id").add(...).middleware(...)`                                        |
| `HttpApiGroup`      | `GraphQLObject.Query`, `GraphQLObject.make`, `GraphQLInterface.make`                    |
| `HttpApiEndpoint`   | `GraphQLField.make(name, { args, success, error, stream })`                             |
| `HttpApiBuilder`    | `GraphQLBuilder.group(Api, "Query", (h) => h.handle(...))`, `GraphQLBuilder.layer(Api)` |
| `HttpApiMiddleware` | `GraphQLApiMiddleware.Service`                                                          |
| `HttpApiError`      | `GraphQLApiError.Unauthenticated`, `Forbidden`, `NotFound`, ...                         |
| `HttpServerRequest` | `GraphQLServerRequest.GraphQLServerRequest`                                             |
| `HttpApiScalar`     | `GraphQLGraphiQL.layer`                                                                 |
| `HttpApiTest`       | `GraphQLTest.layerProtocol`                                                             |

`GraphQLServer.layerHttp` serves it over HTTP, Server-Sent Events, `multipart/mixed` and graphql-ws, and `effect/graphql`'s client works against every transport. Parsing, validation and execution use [graphql-js](https://github.com/graphql/graphql-js) 17.

## Install

```sh
npm install @chr33s/effected-graphql effect
```

`effect` 4.2 or later is a peer dependency.

## Define the API

Keep the definition apart from its handlers, as with `HttpApi`.

```ts
import { Schema } from "effect"
import {
  GraphQLApi,
  GraphQLField,
  GraphQLInterface,
  GraphQLObject,
  GraphQLScalar
} from "@chr33s/effected-graphql"

export const DateTime = GraphQLScalar.make("DateTime", Schema.DateTimeUtcFromString)
export const Role = Schema.Literals(["ADMIN", "MEMBER"]).annotate({ identifier: "Role" })

export class Post extends Schema.Class<Post>("Post")({
  id: GraphQLScalar.ID,
  title: Schema.String
}) {}
export class User extends Schema.Class<User>("User")({
  id: GraphQLScalar.ID,
  name: Schema.String,
  role: Role,
  createdAt: DateTime
}) {}

export class UserNotFound extends Schema.TaggedError<UserNotFound>()(
  "UserNotFound",
  { id: Schema.String, message: Schema.String },
  { httpApiStatus: 404 }
) {}

// An interface: its Schema's properties are shared fields, and `add`
// declares fields its handlers resolve for every implementation.
export const Node = GraphQLInterface.make("Node", {
  schema: Schema.Struct({ id: GraphQLScalar.ID })
}).add(GraphQLField.make("fingerprint", { success: Schema.String }))

const Query = GraphQLObject.Query.add(
  GraphQLField.make("user", { args: { id: GraphQLScalar.ID }, success: User, error: UserNotFound }),
  GraphQLField.make("users", {
    args: { role: Schema.optional(Role) },
    success: Schema.Array(User)
  }),
  // A field that returns an interface: the union of its implementations.
  GraphQLField.make("node", {
    args: { id: GraphQLScalar.ID },
    success: Schema.NullOr(GraphQLInterface.union(Node, [User, Post]))
  }),
  // A streaming field: a list the client can receive item by item with @stream.
  GraphQLField.make("feed", { success: Post, stream: true })
)

const Mutation = GraphQLObject.Mutation.add(
  GraphQLField.make("createUser", { args: { name: Schema.String }, success: User })
)

const Subscription = GraphQLObject.Subscription.add(
  GraphQLField.make("userCreated", { success: User })
)

// An object type backed by a Schema, with a field resolved from the parent.
const UserObject = GraphQLObject.make("User", { schema: User, implements: [Node] }).add(
  GraphQLField.make("posts", { success: Schema.Array(Post) })
)
const PostObject = GraphQLObject.make("Post", { schema: Post, implements: [Node] })

export const Api = GraphQLApi.make("app").add(
  Query,
  Mutation,
  Subscription,
  Node,
  UserObject,
  PostObject
)
```

The server maps the encoded side of each Schema:

| Schema                                                                          | GraphQL                                                     |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `Schema.String`, template literals                                              | `String`                                                    |
| `GraphQLScalar.Int`, integers checked with `Schema.isInt32`                     | `Int`                                                       |
| other numbers, including `Schema.Int` (it may exceed 32 bits)                   | `Float`                                                     |
| `Schema.Boolean`                                                                | `Boolean`                                                   |
| `Schema.Literals([...])` with an `identifier`                                   | `enum`                                                      |
| `Schema.Class`, `GraphQLObject.make`, or a `Schema.Struct` with an `identifier` | `type`, or `input` (named `<identifier>Input`) in arguments |
| `GraphQLInterface.make`, `GraphQLInterface.union`                               | `interface`                                                 |
| `Schema.Union` of objects with an `identifier`                                  | `union`                                                     |
| `Schema.Array(A)`, or `stream: true`                                            | `[A]`                                                       |
| `Schema.NullOr`, `Schema.optional`                                              | nullable; everything else is `!`                            |
| `Schema.Json`, `Schema.Unknown`, records                                        | `JSON`                                                      |
| `GraphQLScalar.make("Name", schema)`, `GraphQLScalar.ID`                        | `scalar Name`, `ID`                                         |

Union and interface values resolve to their object type by `__typename`, then `_tag`, then the first member whose encoded Schema matches. Arguments are decoded before a handler runs and results encoded after, so transformations such as `Schema.DateTimeUtcFromString` work both ways.

## Implement it

`GraphQLBuilder.group` implements one type as a Layer. `handle` implements a field and `handleAll` several; the compiler checks that every field is handled once, that results match `success`, and that handlers fail only with the declared `error` or a `GraphQLApiError`. Handlers receive `{ args, parent, path }`. Services they use are required by the Layer, except those middleware provide.

```ts
import { Effect, Layer, Stream } from "effect"
import { GraphQLBuilder } from "@chr33s/effected-graphql"

const QueryLive = GraphQLBuilder.group(Api, "Query", (handlers) =>
  handlers
    .handle("user", ({ args }) =>
      Effect.gen(function* () {
        const users = yield* Users
        const user = yield* users.find(args.id)
        if (user === undefined)
          return yield* new UserNotFound({ id: args.id, message: `No user ${args.id}` })
        return user
      })
    )
    .handleAll({
      users: ({ args }) => Effect.flatMap(Effect.service(Users), (users) => users.list(args.role)),
      node: ({ args }) => Effect.flatMap(Effect.service(Nodes), (nodes) => nodes.find(args.id)),
      feed: () => Stream.unwrap(Effect.map(Effect.service(Posts), (posts) => posts.feed))
    })
)

// Subscription handlers return a Stream. A build can also be an Effect.
const SubscriptionLive = GraphQLBuilder.group(Api, "Subscription", (handlers) =>
  Effect.map(Effect.service(Users), (users) => handlers.handle("userCreated", () => users.created))
)

const NodeLive = GraphQLBuilder.group(Api, "Node", (handlers) =>
  handlers.handle("fingerprint", ({ parent }) => Effect.succeed(`node:${parent.id}`))
)

const UserLive = GraphQLBuilder.group(Api, "User", (handlers) =>
  handlers.handle("posts", ({ parent }) =>
    Effect.flatMap(Effect.service(Posts), (posts) => posts.byAuthor(parent.id))
  )
)

export const ServerLive = GraphQLBuilder.layer(Api).pipe(
  Layer.provide([QueryLive, MutationLive, SubscriptionLive, NodeLive, UserLive]),
  Layer.provide([Users.layer, Posts.layer, Nodes.layer])
)
```

Handlers run concurrently on one runtime, so `Effect.request` with a `RequestResolver` batches lookups across sibling fields: `{ users { posts { title } } }` loads every user's posts in one call.

`GraphQLBuilder.layer(Api, options)` takes `maskedErrors` (default `true`), `introspection`, `incremental` (`@defer`/`@stream`, default `true`), `validationRules`, `documentCacheSize` and `maxDocumentLength` (default 100,000 characters; longer documents get `413`). `GraphQLBuilder.printSchema` prints the SDL, for `@effect/graphql-generator`.

## Serve it

```ts
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { Layer } from "effect"
import { HttpRouter } from "effect/http"
import { createServer } from "node:http"
import { GraphQLGraphiQL, GraphQLServer } from "@chr33s/effected-graphql"

const Routes = Layer.mergeAll(
  GraphQLServer.layerHttp({ path: "/graphql", batching: { limit: 10 } }),
  GraphQLGraphiQL.layer({ path: "/graphiql", endpoint: "/graphql" })
).pipe(Layer.provide(ServerLive))

HttpRouter.serve(Routes).pipe(
  Layer.provide(NodeHttpServer.layer(createServer, { port: 4000 })),
  Layer.launch,
  NodeRuntime.runMain
)
```

Or as a fetch handler for Cloudflare Workers, Deno and other runtimes with web `Request`s. Pass the runtime's WebSocket upgrade to accept graphql-ws; HTTP requests and WebSockets share one server.

```ts
// Cloudflare Workers
const { handler } = GraphQLServer.toWebHandler(ServerLive, {
  upgradeWebSocket: GraphQLServer.upgradeCloudflare(WebSocketPair)
})
export default { fetch: handler }

// Deno
const { handler } = GraphQLServer.toWebHandler(ServerLive, {
  upgradeWebSocket: GraphQLServer.upgradeDeno(Deno.upgradeWebSocket)
})
Deno.serve(handler)
```

For another runtime, pass a function from the `Request` to `{ socket, response }`, where `socket` is the server end of a standard `WebSocket`. On Bun, serve `GraphQLServer.layerHttp` with `BunHttpServer` from `@effect/platform-bun`, which upgrades requests itself.

### Durable Objects

`GraphQLDurableObject.make` serves the API from a Cloudflare Durable Object and accepts WebSockets with the Hibernation API, so the object can sleep while connections are idle.

```ts
import { DurableObject } from "cloudflare:workers"
import { GraphQLDurableObject } from "@chr33s/effected-graphql"

export class GraphQL extends DurableObject {
  readonly graphql = GraphQLDurableObject.make(this.ctx, ServerLive, { WebSocketPair })

  fetch(request: Request) {
    return this.graphql.fetch(request)
  }
  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    return this.graphql.webSocketMessage(ws, message)
  }
  webSocketClose(ws: WebSocket, code: number, reason: string) {
    return this.graphql.webSocketClose(ws, code, reason)
  }
  webSocketError(ws: WebSocket, error: unknown) {
    return this.graphql.webSocketError(ws, error)
  }
}
```

Each connection's graphql-ws state is kept in its socket attachment: whether it was initialised, its connection params, the request headers listed in `persistHeaders` (default `["authorization"]`), and the operations still running. When the object wakes, subscriptions start again and resume from the next event; events published while it slept are not replayed. Queries and mutations that were interrupted end with an error instead of running twice. Attachments hold at most 2,048 bytes: a subscription whose document does not fit ends with an error after a wake, and a connection whose params or headers do not fit is closed with `1012` after a wake, so the client reconnects and initialises again.

| Request                                                                     | Response                                                                |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `POST` JSON `{ query \| documentId, operationName, variables, extensions }` | any operation                                                           |
| `POST` JSON array, with `batching` on                                       | a JSON array of results, run concurrently                               |
| `GET ?query=` or `?documentId=`                                             | queries only; mutations are `405`                                       |
| `Accept: application/graphql-response+json`                                 | `4xx`/`5xx` for responses without a `data` entry; `data: null` is `200` |
| `Accept: application/json`                                                  | `200` unless the request is malformed                                   |
| subscription, `Accept: text/event-stream`                                   | Server-Sent Events: `next` per result, then `complete`                  |
| `@defer`/`@stream`, `Accept: multipart/mixed`                               | one JSON part per payload                                               |
| `@defer`/`@stream`, `Accept: text/event-stream`                             | one `next` event per payload                                            |
| `@defer`/`@stream`, JSON only                                               | `406`                                                                   |
| `Upgrade: websocket`, `graphql-transport-ws`                                | graphql-ws: queries, mutations, subscriptions and incremental payloads  |

## Middleware

Middleware attached to the API wraps each operation, once per request, and can provide services to every handler. Middleware attached to an object type or field wraps each handler call. Implementations read the request from `GraphQLServerRequest`; over graphql-ws, `connectionParams` holds the `connection_init` payload.

```ts
import { Context, Effect, Layer } from "effect"
import {
  GraphQLApiError,
  GraphQLApiMiddleware,
  GraphQLServerRequest
} from "@chr33s/effected-graphql"

class CurrentUser extends Context.Service<CurrentUser, { readonly id: string }>()(
  "app/CurrentUser"
) {}

class Auth extends GraphQLApiMiddleware.Service<Auth, { provides: CurrentUser }>()("app/Auth") {}

const AuthLive = Layer.succeed(Auth, (effect) =>
  Effect.gen(function* () {
    const request = yield* GraphQLServerRequest.GraphQLServerRequest
    const token = request.headers.authorization
    if (token === undefined)
      return yield* new GraphQLApiError.Unauthenticated({ message: "Missing token" })
    return yield* Effect.provideService(effect, CurrentUser, { id: token })
  })
)

class AdminOnly extends GraphQLApiMiddleware.Service<AdminOnly, { requires: CurrentUser }>()(
  "app/AdminOnly"
) {}

// Auth wraps every operation; AdminOnly wraps each call of `secret`.
const Query = GraphQLObject.Query.add(
  GraphQLField.make("secret", { success: Schema.String }).middleware(AdminOnly)
)
export const Api = GraphQLApi.make("app").add(Query).middleware(Auth)
```

Handlers can use `CurrentUser` without their group Layer requiring it. `GraphQLBuilder.layer(Api)` requires `Auth` and `AdminOnly`. Declare middleware failures with `GraphQLApiMiddleware.Service()(key, { error })`.

## Errors

| Failure                                                                                         | Sent to the client                                                           |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| The field's or a middleware's declared `error`                                                  | its `message`, `extensions.code` set to its `_tag`, its other encoded fields |
| `GraphQLApiError.BadRequest`, `Unauthenticated`, `Forbidden`, `NotFound`, `InternalServerError` | its `message`, `extensions.code` `BAD_REQUEST`, `UNAUTHENTICATED`, ...       |
| Arguments that don't decode                                                                     | `Invalid arguments: ...`, `BAD_USER_INPUT`                                   |
| Anything else, including defects                                                                | `Unexpected error.`, `INTERNAL_SERVER_ERROR`, logged with its cause          |

An `httpApiStatus` annotation sets the HTTP status of a response without `data`.

## Persisted documents

Provide `GraphQLPersistedDocuments` to `GraphQLBuilder.layer` to run documents by id (`documentId`, usually `sha256:<hex>`) or by automatic persisted query hash (`extensions.persistedQuery.sha256Hash`).

```ts
import { GraphQLPersistedDocuments } from "@chr33s/effected-graphql"
import manifest from "./persisted-documents.json" with { type: "json" }

// Automatic persisted queries: unknown hashes answer PERSISTED_QUERY_NOT_FOUND,
// and the client's retry with the query registers it, once the document is
// valid and operation middleware (such as auth) lets it run.
const Apq = GraphQLPersistedDocuments.layerMemory({ capacity: 1000, maxSize: 10_000_000 })

// Trusted documents: only the manifest may run.
const Trusted = GraphQLPersistedDocuments.layerMemory({
  documents: manifest,
  register: false,
  allowArbitraryOperations: false
})

const ServerLive = GraphQLBuilder.layer(Api).pipe(Layer.provide([QueryLive, Trusted]))
```

Implement the service yourself to keep documents in a database or KV store.

## Testing

`GraphQLTest.layerProtocol` provides `effect/graphql`'s client transport from the server, so a typed `GraphQLClient` calls it in-process:

```ts
const program = Effect.gen(function* () {
  const client = yield* GraphQLClient.make(GraphQLGroup.make(GetUser))
  return yield* client.GetUser({ id: "1" })
}).pipe(Effect.provide(GraphQLTest.layerProtocol.pipe(Layer.provideMerge(ServerLive))))
```

Or call `GraphQLServer.GraphQLServer`'s `execute`, `subscribe` and `run` directly.
