# @chr33s/effected-graphql

Schema-first GraphQL server for [Effect](https://effect.website), shaped like `effect/http-api`. Types are Effect Schemas, handlers are Effects and Streams, and execution uses [graphql-js](https://github.com/graphql/graphql-js) 17.

| `effect/http-api`   | `@chr33s/effected-graphql`                                                                      |
| ------------------- | ----------------------------------------------------------------------------------------------- |
| `HttpApi`           | `GraphQLApi.make("id").add(...).middleware(...)`                                                |
| `HttpApiGroup`      | `GraphQLObject.Query`, `GraphQLObject.make`, `GraphQLInterface.make`                            |
| `HttpApiEndpoint`   | `GraphQLField.make(name, { args, success, error, stream })`                                     |
| `HttpApiBuilder`    | `GraphQLBuilder.group(...)`, `GraphQLBuilder.layer(Api)`                                        |
| `HttpApiMiddleware` | `GraphQLApiMiddleware.Service`                                                                  |
| `HttpApiError`      | `GraphQLApiError.BadRequest`, `Unauthenticated`, `Forbidden`, `NotFound`, `InternalServerError` |
| `HttpServerRequest` | `GraphQLServerRequest.GraphQLServerRequest`                                                     |
| `HttpApiScalar`     | `GraphQLGraphiQL.layer`                                                                         |
| `HttpApiTest`       | `GraphQLTest.layerProtocol`                                                                     |

Serves over HTTP, SSE, `multipart/mixed`, and `graphql-ws` (compatible with `effect/graphql` clients).

## Install

```sh
npm install @chr33s/effected-graphql effect
```

Requires `effect` 4.2+ as a peer dependency.

## Define and implement

```ts
import { Effect, Layer, Schema } from "effect"
import {
  GraphQLApi,
  GraphQLBuilder,
  GraphQLField,
  GraphQLObject,
  GraphQLScalar
} from "@chr33s/effected-graphql"

class User extends Schema.Class<User>("User")({
  id: GraphQLScalar.ID,
  name: Schema.String
}) {}

class UserNotFound extends Schema.TaggedError<UserNotFound>()(
  "UserNotFound",
  { id: Schema.String, message: Schema.String },
  { httpApiStatus: 404 }
) {}

const Query = GraphQLObject.Query.add(
  GraphQLField.make("user", { args: { id: GraphQLScalar.ID }, success: User, error: UserNotFound }),
  GraphQLField.make("feed", { success: User, stream: true })
)

export const Api = GraphQLApi.make("app").add(Query, UserObject)

const QueryLive = GraphQLBuilder.group(Api, "Query", (h) =>
  h
    .handle("user", ({ args }) =>
      Effect.gen(function* () {
        const user = yield* (yield* Users).find(args.id)
        return user ?? yield* new UserNotFound({ id: args.id, message: `No user ${args.id}` })
      })
    )
    .handle("feed", () => Stream.unwrap(Effect.map(Effect.service(Users), (u) => u.feed)))
)

export const ServerLive = GraphQLBuilder.layer(Api).pipe(
  Layer.provide([QueryLive, UserLive]),
  Layer.provide(Users.layer)
)
```

`GraphQLBuilder.layer(Api, options)` supports `maskedErrors` (default `true`), `introspection`, `incremental` (`@defer`/`@stream`, default `true`), `validationRules`, `documentCacheSize`, and `maxDocumentLength` (default `100_000`). `GraphQLBuilder.printSchema` outputs SDL.

### Schema mapping

| Effect Schema                                             | GraphQL                         |
| --------------------------------------------------------- | ------------------------------- |
| `Schema.String`, template literals                        | `String`                        |
| `GraphQLScalar.Int` (32-bit checked)                      | `Int`                           |
| other numbers (including `Schema.Int`)                    | `Float`                         |
| `Schema.Boolean`                                          | `Boolean`                       |
| `Schema.Literals([...])` with `identifier`                | `enum`                          |
| `Schema.Class`, `GraphQLObject.make`, identified `Struct` | `type` (or `<id>Input` in args) |
| `GraphQLInterface.make`, `GraphQLInterface.union`         | `interface`                     |
| `Schema.Union` of identified objects                      | `union`                         |
| `Schema.Array(A)` or `stream: true`                       | `[A]`                           |
| `Schema.NullOr`, `Schema.optional`                        | nullable (else `!`)             |
| `Schema.Json`, `Schema.Unknown`, records                  | `JSON`                          |
| `GraphQLScalar.make(name, schema)`, `GraphQLScalar.ID`    | `scalar name`, `ID`             |

## Serve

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

For web runtimes (HTTP + `graphql-ws` on one handler):

```ts
// Cloudflare Workers
const { handler } = GraphQLServer.toWebHandler(ServerLive, {
  upgradeWebSocket: GraphQLServer.upgradeCloudflare(WebSocketPair)
})
export default { fetch: handler }

// Deno: upgradeWebSocket: GraphQLServer.upgradeDeno(Deno.upgradeWebSocket)
// Cloudflare Durable Object (Hibernation API): GraphQLDurableObject.make(this.ctx, ServerLive, { WebSocketPair })
```

On Bun, serve `GraphQLServer.layerHttp` with `BunHttpServer`. `GraphQLDurableObject` persists `connectionParams`, `persistHeaders` (default `["authorization"]`), and active operations in socket attachments (2,048-byte limit; subscriptions resume on wake).

## Middleware, errors, persisted documents & testing

- **Middleware**: attach `GraphQLApiMiddleware.Service` to an API (per operation), object, or field (per call). Read requests via `GraphQLServerRequest` (`connectionParams` holds `connection_init` on WebSockets).
- **Errors**: declared `error` and `GraphQLApiError.*` expose `message`, `extensions.code`, and encoded fields (`httpApiStatus` sets HTTP status without `data`); invalid args return `BAD_USER_INPUT`; unexpected errors/defects are masked as `INTERNAL_SERVER_ERROR`.
- **Persisted documents**: provide `GraphQLPersistedDocuments.layerMemory({ documents?, register?, allowArbitraryOperations?, capacity?, maxSize? })` (or a custom implementation) for `documentId` and APQ (`extensions.persistedQuery.sha256Hash`).
- **Testing**: `GraphQLTest.layerProtocol` connects `effect/graphql`'s `GraphQLClient` in-process, or call `GraphQLServer.GraphQLServer`'s `execute`, `subscribe`, and `run` directly.
