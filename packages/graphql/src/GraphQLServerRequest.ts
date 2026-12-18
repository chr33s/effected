/**
 * The GraphQL request being executed, as a service every handler and
 * middleware can read, like `HttpServerRequest`.
 *
 * @since 0.1.0
 */
import { Context } from "effect"
import type { Headers } from "effect/http"

/**
 * How a request reached the server.
 *
 * @category models
 * @since 0.1.0
 */
export type Transport = "http" | "websocket" | "local"

/**
 * The request being executed.
 *
 * **Details**
 *
 * A request carries either `query`, the document text, or `documentId`, the
 * id of a persisted document (see `GraphQLPersistedDocuments`). `variables`
 * and `extensions` are validated as JSON objects before execution.
 *
 * Over WebSockets, `headers` are those of the upgrade request and
 * `connectionParams` is the `connection_init` payload.
 *
 * @category services
 * @since 0.1.0
 */
export class GraphQLServerRequest extends Context.Service<
  GraphQLServerRequest,
  {
    readonly query?: string | undefined
    readonly documentId?: string | undefined
    readonly operationName?: string | null | undefined
    readonly variables?: unknown
    readonly extensions?: unknown
    readonly headers: Headers.Headers
    readonly connectionParams?: unknown
    readonly transport: Transport
  }
>()("@chr33s/effected-graphql/GraphQLServerRequest") {}

/**
 * The shape of {@link GraphQLServerRequest}.
 *
 * @category models
 * @since 0.1.0
 */
export type Request = GraphQLServerRequest["Service"]
