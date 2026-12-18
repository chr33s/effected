/**
 * Fields resolved by a handler, defined like `Rpc.make` and
 * `HttpApiEndpoint`: a name, the Schemas of the arguments, the success value
 * and the errors, and whether the handler streams.
 *
 * @since 0.1.0
 */
// oxlint-disable typescript/no-explicit-any -- erased type parameters (`Any`) and `infer` sites, as in effect's own modules
// oxlint-disable import/no-namespace -- sibling modules are referenced as namespaces, as in effect
import { Pipeable, Predicate, Schema } from "effect"
import type * as GraphQLApiMiddleware from "./GraphQLApiMiddleware.ts"

const TypeId = "~@chr33s/effected-graphql/GraphQLField"

/**
 * A field definition.
 *
 * **Details**
 *
 * `args` are decoded before the handler runs, and its result is encoded
 * through `success` before it is sent, so codecs such as
 * `Schema.DateTimeUtcFromString` work in both directions. Failures matching
 * `error` are encoded and sent to the client; anything else is masked.
 *
 * With `stream: true` the handler returns a `Stream` and the field is a list
 * of `success`. Clients receive the whole list, or each element as it is
 * produced with `@stream`. Fields of the `Subscription` type always stream.
 *
 * @category models
 * @since 0.1.0
 */
export interface GraphQLField<
  out Name extends string,
  out Args extends Schema.Top,
  out Success extends Schema.Top,
  out Error extends Schema.Top,
  out Streaming extends boolean,
  out Middleware = never
>
  extends Pipeable.Pipeable {
  readonly [TypeId]: typeof TypeId
  readonly name: Name
  readonly args: Args
  readonly success: Success
  readonly error: Error | undefined
  readonly stream: Streaming
  readonly description: string | undefined
  readonly deprecationReason: string | undefined
  /** Middleware attached to this field, outermost first. */
  readonly middlewares: ReadonlyArray<GraphQLApiMiddleware.AnyService>
  readonly "~middleware"?: Middleware
  /**
   * Returns a copy of this field with `middleware` wrapping each call of its
   * handler. Field middleware runs inside object middleware.
   */
  middleware<M extends GraphQLApiMiddleware.AnyService>(
    middleware: M
  ): GraphQLField<Name, Args, Success, Error, Streaming, Middleware | M>
}

/**
 * Any field, with its type parameters erased.
 *
 * @category utility types
 * @since 0.1.0
 */
export type Any = GraphQLField<string, Schema.Top, Schema.Top, Schema.Top, boolean, any>

/**
 * The name of a field.
 *
 * @category utility types
 * @since 0.1.0
 */
export type Name<F> = F extends GraphQLField<infer N, any, any, any, any, any> ? N : never

/**
 * The decoded arguments a handler receives.
 *
 * @category utility types
 * @since 0.1.0
 */
export type Args<F> = F extends GraphQLField<any, infer A, any, any, any, any> ? A["Type"] : never

/**
 * The decoded value a handler succeeds with, or each element it streams.
 *
 * @category utility types
 * @since 0.1.0
 */
export type Success<F> =
  F extends GraphQLField<any, any, infer S, any, any, any> ? S["Type"] : never

/**
 * The declared errors a handler may fail with.
 *
 * @category utility types
 * @since 0.1.0
 */
export type Error<F> = F extends GraphQLField<any, any, any, infer E, any, any> ? E["Type"] : never

/**
 * Whether a field's handler returns a `Stream`.
 *
 * @category utility types
 * @since 0.1.0
 */
export type IsStream<F> = F extends GraphQLField<any, any, any, any, infer S, any> ? S : never

/**
 * The middleware attached to a field.
 *
 * @category utility types
 * @since 0.1.0
 */
export type Middleware<F> = F extends GraphQLField<any, any, any, any, any, infer M> ? M : never

/**
 * The field named `N` of a union of fields.
 *
 * @category utility types
 * @since 0.1.0
 */
export type WithName<F, N> = Extract<F, { readonly name: N }>

/**
 * The services needed to decode a field's arguments and encode its result
 * and errors.
 *
 * @category utility types
 * @since 0.1.0
 */
export type Services<F> =
  F extends GraphQLField<any, infer A, infer S, infer E, any, any>
    ? A["DecodingServices"] | S["EncodingServices"] | E["EncodingServices"]
    : never

/**
 * Tests whether a value is a {@link GraphQLField}.
 *
 * @category guards
 * @since 0.1.0
 */
export const isGraphQLField = (u: unknown): u is Any => Predicate.hasProperty(u, TypeId)

const Proto = {
  [TypeId]: TypeId,
  pipe() {
    // oxlint-disable-next-line eslint/prefer-rest-params -- `pipeArguments` takes the `arguments` object
    return Pipeable.pipeArguments(this, arguments)
  },
  middleware(this: Any, middleware: GraphQLApiMiddleware.AnyService) {
    return makeProto({ ...this, middlewares: [...this.middlewares, middleware] })
  }
}

const makeProto = (fields: Omit<Any, typeof TypeId | "pipe" | "middleware">): Any =>
  // oxlint-disable-next-line typescript/no-unsafe-return -- type boundary: the type parameters are phantom at runtime
  Object.assign(Object.create(Proto), fields)

/**
 * Defines a field.
 *
 * **Example** (A field with arguments and a declared error)
 *
 * ```ts
 * import { Schema } from "effect"
 * import { GraphQLField } from "@chr33s/effected-graphql"
 *
 * class User extends Schema.Class<User>("User")({ id: Schema.String, name: Schema.String }) {}
 * class UserNotFound extends Schema.TaggedError<UserNotFound>()("UserNotFound", { id: Schema.String }) {}
 *
 * const user = GraphQLField.make("user", {
 *   args: { id: Schema.String },
 *   success: User,
 *   error: UserNotFound,
 *   description: "Looks up a user by id"
 * })
 * ```
 *
 * @category constructors
 * @since 0.1.0
 */
export const make = <
  const Name extends string,
  Success extends Schema.Top,
  const Args extends Schema.Struct.Fields = Record<never, never>,
  Error extends Schema.Top = Schema.Never,
  const Streaming extends boolean = false
>(
  name: Name,
  options: {
    readonly success: Success
    readonly args?: Args | undefined
    readonly error?: Error | undefined
    readonly stream?: Streaming | undefined
    readonly description?: string | undefined
    readonly deprecated?: string | undefined
  }
  // NoInfer: inside `GraphQLObject.add` the contextual type would otherwise
  // infer an omitted `error` as `Schema.Top`.
): GraphQLField<Name, Schema.Struct<Args>, Success, NoInfer<Error>, NoInfer<Streaming>> =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- type boundary: the type parameters are phantom at runtime
  makeProto({
    name,
    args: Schema.Struct(options.args ?? {}),
    success: options.success,
    error: options.error,
    stream: options.stream ?? false,
    description: options.description,
    deprecationReason: options.deprecated,
    middlewares: []
  }) as GraphQLField<Name, Schema.Struct<Args>, Success, Error, Streaming>
