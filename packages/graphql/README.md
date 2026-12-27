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

`GraphQLBuilder.layer(Api, options)` supports `maskedErrors` (default `true`), `introspection`, `incremental` (`@defer`/`@stream`, default `true`), `validationRules`, and the [limits](#limits) below. `GraphQLBuilder.printSchema` outputs SDL.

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

## Limits

Every limit has a default and can be changed. Set one to `Infinity` to turn it off (`maxBodySize`: `false`).

| `GraphQLBuilder.layer` option | Default      | Limits                                                                |
| ----------------------------- | ------------ | --------------------------------------------------------------------- |
| `maxDocumentLength`           | `100_000`    | characters in a document                                              |
| `maxDocumentTokens`           | `20_000`     | lexical tokens in a document                                          |
| `maxDepth`                    | `20`         | nested fields, not counting introspection                             |
| `maxFields`                   | `10_000`     | fields in an operation, counting a fragment each time it is spread    |
| `maxAliases`                  | `200`        | aliases in an operation, counted the same way                         |
| `maxIntrospectionFields`      | `1_000`      | fields under `__schema` and `__type` (GraphiQL's query has about 230) |
| `documentCacheSize`           | `1000`       | parsed documents in the cache                                         |
| `documentCacheMaxSize`        | `33_554_432` | estimated bytes the cached documents hold in memory                   |

`maxDocumentTokens`, `maxDepth`, `maxFields`, `maxAliases` and `maxIntrospectionFields` do not apply to trusted documents (`allowArbitraryOperations: false`). The limits count what an operation selects, not how many items its lists return: limit page sizes in handlers. Rate-limit sensitive fields such as a login in field middleware, which runs for each alias.

The HTTP transports take `maxBodySize` (default: effect's `HttpIncomingMessage.MaxBodySize` if set, then 1 MiB; larger bodies get a `413`). The `websocket` option, or the options of `GraphQLDurableObject.make` directly, takes:

| WebSocket option          | Default     | Limits                                                                                |
| ------------------------- | ----------- | ------------------------------------------------------------------------------------- |
| `allowedOrigins`          | same host   | origins whose pages may connect, besides the server's own host; `"*"` allows any      |
| `connectionInitTimeout`   | 3 seconds   | time to send `connection_init`                                                        |
| `maxConnectionInitLength` | `65_536`    | characters in a message until the connection is initialised (closes with `4400`)      |
| `maxMessageLength`        | `1_048_576` | characters in any later message (closes with `4400`)                                  |
| `maxPingLength`           | `4_096`     | characters in a `ping` whose payload the `pong` repeats                               |
| `maxOperations`           | `256`       | operations running at once on a connection (more get an `error` message)              |
| `maxBufferedAmount`       | `4_194_304` | bytes waiting to be sent with `toWebHandler` and Durable Objects (closes with `4503`) |

**Origins**: browsers send cookies with WebSocket handshakes from any site, so authenticating `graphql-ws` by cookie relies on `allowedOrigins`. A handshake whose `Origin` is not the `Host` it was sent to, or listed, gets a `403`. List your public origin when a proxy rewrites `Host`. Clients without an `Origin`, which are not browsers, may connect.

On Node, a message is read in full before `maxMessageLength` is checked: also set `websocket: { maxPayload }` on `NodeHttpServer`, which defaults to 100 MiB.

## Middleware, errors, persisted documents & testing

- **Middleware**: attach `GraphQLApiMiddleware.Service` to an API (per operation, including its parsing and validation, so rejected callers get only the middleware's error), object, or field (per call). An interface added to an API and named in `implements` must have the same middleware in both places. Read requests via `GraphQLServerRequest` (`connectionParams` holds `connection_init` on WebSockets).
- **Scopes**: each handler call has its own `Scope`, closed when its Effect or Stream ends.
- **Errors**: declared `error` and `GraphQLApiError.*` expose `message`, `extensions.code`, and encoded fields (`httpApiStatus` sets HTTP status without `data`); invalid args return `BAD_USER_INPUT`; unexpected errors/defects are masked as `INTERNAL_SERVER_ERROR`.
- **Persisted documents**: provide `GraphQLPersistedDocuments.layerMemory({ documents?, register?, allowArbitraryOperations?, capacity?, maxSize? })` (or a custom implementation) for `documentId` and APQ (`extensions.persistedQuery.sha256Hash`).
- **Testing**: `GraphQLTest.layerProtocol` connects `effect/graphql`'s `GraphQLClient` in-process, or call `GraphQLServer.GraphQLServer`'s `execute`, `subscribe`, and `run` directly.
