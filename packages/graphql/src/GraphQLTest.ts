/**
 * Calls a `GraphQLServer` in-process, like `HttpApiTest`.
 *
 * @since 0.1.0
 */
import { Effect, Layer, Stream } from "effect"
import { GraphQLProtocol } from "effect/graphql"
import type { Request } from "./GraphQLServerRequest.ts"
import { GraphQLServer, Response } from "./internal/model.ts"

const toRequest = (request: GraphQLProtocol.GraphQLRequest): Request => ({
  query: request.query,
  operationName: request.operationName,
  variables: request.variables,
  extensions: request.extensions,
  headers: request.headers,
  transport: "local"
})

/**
 * Provides `effect/graphql`'s `GraphQLProtocol` transport from a
 * `GraphQLServer`, so a typed `GraphQLClient` calls the server without HTTP.
 *
 * **Example** (Testing with the client)
 *
 * ```ts
 * import { Effect, Layer } from "effect"
 * import { GraphQLClient, GraphQLGroup } from "effect/graphql"
 * import { GraphQLTest } from "@chr33s/effected-graphql"
 *
 * declare const ServerLive: Layer.Layer<import("@chr33s/effected-graphql").GraphQLServer.GraphQLServer>
 * declare const Operations: GraphQLGroup.Any
 *
 * const program = Effect.gen(function* () {
 *   const client = yield* GraphQLClient.make(Operations)
 * }).pipe(Effect.provide(GraphQLTest.layerProtocol.pipe(Layer.provide(ServerLive))))
 * ```
 *
 * @category layers
 * @since 0.1.0
 */
export const layerProtocol: Layer.Layer<GraphQLProtocol.GraphQLProtocol, never, GraphQLServer> =
  Layer.effect(
    GraphQLProtocol.GraphQLProtocol,
    Effect.gen(function* () {
      const server = yield* GraphQLServer
      return GraphQLProtocol.GraphQLProtocol.of({
        execute: (request) =>
          Effect.map(
            server.run(toRequest(request), { allowSubscriptions: false, allowIncremental: false }),
            Response.$match({
              Result: ({ result, status }) => ({ body: result, status }),
              Stream: () => ({
                body: { errors: [{ message: "Use subscribe for a streamed response." }] },
                status: 400
              })
            })
          ),
        subscribe: (request) =>
          Stream.map(server.subscribe(toRequest(request)), (body) => ({ body }))
      })
    })
  )
