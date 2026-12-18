/**
 * Built-in errors any handler or middleware can fail with, like
 * `HttpApiError`. They are always sent to the client, with
 * `extensions.code` set to the GraphQL convention for each and the HTTP
 * status used for responses without `data`.
 *
 * Declare your own errors on a field with `GraphQLField.make({ error })`;
 * failures that are neither declared nor built in are masked.
 *
 * @since 0.1.0
 */
import { Schema } from "effect"

const fields = {
  message: Schema.String,
  extensions: Schema.optional(Schema.Record(Schema.String, Schema.Json))
}

/**
 * The request is invalid. `extensions.code` is `BAD_REQUEST`, status `400`.
 *
 * @category errors
 * @since 0.1.0
 */
export class BadRequest extends Schema.TaggedError<BadRequest, { readonly brand: unique symbol }>(
  "@chr33s/effected-graphql/GraphQLApiError/BadRequest"
)("BadRequest", fields, { httpApiStatus: 400 }) {}

/**
 * The request is not authenticated. `extensions.code` is
 * `UNAUTHENTICATED`, status `401`.
 *
 * @category errors
 * @since 0.1.0
 */
export class Unauthenticated extends Schema.TaggedError<
  Unauthenticated,
  { readonly brand: unique symbol }
>("@chr33s/effected-graphql/GraphQLApiError/Unauthenticated")("Unauthenticated", fields, {
  httpApiStatus: 401
}) {}

/**
 * The request is not allowed. `extensions.code` is `FORBIDDEN`, status `403`.
 *
 * @category errors
 * @since 0.1.0
 */
export class Forbidden extends Schema.TaggedError<Forbidden, { readonly brand: unique symbol }>(
  "@chr33s/effected-graphql/GraphQLApiError/Forbidden"
)("Forbidden", fields, { httpApiStatus: 403 }) {}

/**
 * Something was not found. `extensions.code` is `NOT_FOUND`, status `404`.
 *
 * @category errors
 * @since 0.1.0
 */
export class NotFound extends Schema.TaggedError<NotFound, { readonly brand: unique symbol }>(
  "@chr33s/effected-graphql/GraphQLApiError/NotFound"
)("NotFound", fields, { httpApiStatus: 404 }) {}

/**
 * The server failed, with a message the client may see.
 * `extensions.code` is `INTERNAL_SERVER_ERROR`, status `500`.
 *
 * @category errors
 * @since 0.1.0
 */
export class InternalServerError extends Schema.TaggedError<
  InternalServerError,
  { readonly brand: unique symbol }
>("@chr33s/effected-graphql/GraphQLApiError/InternalServerError")("InternalServerError", fields, {
  httpApiStatus: 500
}) {}

/**
 * Any built-in error.
 *
 * @category errors
 * @since 0.1.0
 */
export type AnyError = BadRequest | Unauthenticated | Forbidden | NotFound | InternalServerError

/**
 * The Schema of every built-in error.
 *
 * @category schemas
 * @since 0.1.0
 */
export const AnyError = Schema.Union([
  BadRequest,
  Unauthenticated,
  Forbidden,
  NotFound,
  InternalServerError
])

/**
 * The `extensions.code` of each built-in error.
 *
 * @category models
 * @since 0.1.0
 */
export const codes = {
  BadRequest: "BAD_REQUEST",
  Unauthenticated: "UNAUTHENTICATED",
  Forbidden: "FORBIDDEN",
  NotFound: "NOT_FOUND",
  InternalServerError: "INTERNAL_SERVER_ERROR"
} as const satisfies Record<AnyError["_tag"], string>
