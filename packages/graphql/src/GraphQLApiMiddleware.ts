/**
 * Middleware provided as `Context.Service` implementations, declared like
 * `HttpApiMiddleware` and `RpcMiddleware`.
 *
 * **Details**
 *
 * A middleware attached to a `GraphQLApi` wraps each operation, from parsing
 * and validation to execution, so it runs once per request, also for invalid
 * documents: use it for authentication, and
 * `provides` services such as the current user to every handler. A
 * middleware attached to a `GraphQLObject` or `GraphQLField` wraps each
 * handler call: use it for authorization or caching.
 *
 * @since 0.1.0
 */
// oxlint-disable typescript/no-explicit-any -- erased type parameters (`AnyService`) and `infer` sites, as in effect's own modules
import { Context } from "effect"
import type { Effect, Schema } from "effect"
import type { unhandled } from "effect/Types"
import type { AnyError } from "./GraphQLApiError.ts"
import type { GraphQLServerRequest } from "./GraphQLServerRequest.ts"

const TypeId = "~@chr33s/effected-graphql/GraphQLApiMiddleware"

/**
 * The field a field middleware is wrapping.
 *
 * @category models
 * @since 0.1.0
 */
export interface FieldInfo {
  readonly parentType: string
  readonly fieldName: string
  readonly path: ReadonlyArray<string | number>
}

/**
 * A middleware implementation.
 *
 * **Details**
 *
 * `effect` is the rest of the chain: the whole operation for API middleware,
 * or one handler call for object and field middleware, where `field` is set.
 * Provide the services the middleware `provides` to it, or fail with the
 * declared `error`, or a `GraphQLApiError`, instead of running it. Read the
 * request with `GraphQLServerRequest`.
 *
 * @category models
 * @since 0.1.0
 */
export type Implementation<Provides, E, R> = (
  effect: Effect.Effect<unknown, unhandled, Provides>,
  options: { readonly field: FieldInfo | undefined }
) => Effect.Effect<unknown, unhandled | E | AnyError, R | GraphQLServerRequest>

/**
 * Any middleware service class, with its type parameters erased.
 *
 * @category utility types
 * @since 0.1.0
 */
export interface AnyService extends Context.Key<any, any> {
  readonly [TypeId]: typeof TypeId
  readonly key: string
  readonly error: Schema.Top | undefined
}

/**
 * The class returned by {@link Service}.
 *
 * @category services
 * @since 0.1.0
 */
export type ServiceClass<
  Self,
  Key extends string,
  Config extends { readonly provides: any; readonly requires: any; readonly error: Schema.Top }
> = Context.Service<
  Self,
  Implementation<Config["provides"], Config["error"]["Type"], Config["requires"]>
> & {
  new (_: never): Context.ServiceClass.Shape<
    Key,
    Implementation<Config["provides"], Config["error"]["Type"], Config["requires"]>
  > & {
    readonly [TypeId]: {
      readonly provides: Config["provides"]
      readonly requires: Config["requires"]
      readonly error: Config["error"]
    }
  }
  readonly [TypeId]: typeof TypeId
  readonly key: Key
  readonly error: Schema.Top | undefined
}

/**
 * The services a middleware provides to the rest of the chain.
 *
 * @category utility types
 * @since 0.1.0
 */
export type Provides<M> = M extends { readonly [TypeId]: { readonly provides: infer P } }
  ? P
  : never

/**
 * The services a middleware implementation requires.
 *
 * @category utility types
 * @since 0.1.0
 */
export type Requires<M> = M extends { readonly [TypeId]: { readonly requires: infer R } }
  ? R
  : never

/**
 * The service identifier of a middleware class, which is what a server
 * requires for each attached middleware.
 *
 * @category utility types
 * @since 0.1.0
 */
export type Identifier<M> = M extends Context.Service<infer I, any> ? I : never

/**
 * The services the middleware tags `M` provide.
 *
 * @category utility types
 * @since 0.1.0
 */
export type ProvidesOf<M> = Provides<Identifier<M>>

/**
 * Declares a middleware tag.
 *
 * **Details**
 *
 * `provides` are services the middleware provides to handlers, `requires`
 * are services its implementation needs on each call, and `error` is the
 * Schema of the failures it may raise. Declared failures are encoded and
 * sent to the client as GraphQL errors with `extensions.code` set to their
 * `_tag`.
 *
 * **Example** (Authentication that provides the current user)
 *
 * ```ts
 * import { Context, Effect, Layer, Schema } from "effect"
 * import { GraphQLApiMiddleware, GraphQLServerRequest } from "@chr33s/effected-graphql"
 *
 * class CurrentUser extends Context.Service<CurrentUser, { readonly id: string }>()("app/CurrentUser") {}
 * class Unauthorized extends Schema.TaggedError<Unauthorized>()("Unauthorized", { message: Schema.String }) {}
 *
 * class Auth extends GraphQLApiMiddleware.Service<Auth, { provides: CurrentUser }>()("app/Auth", {
 *   error: Unauthorized
 * }) {}
 *
 * const AuthLive = Layer.succeed(Auth, (effect) =>
 *   Effect.gen(function* () {
 *     const request = yield* GraphQLServerRequest.GraphQLServerRequest
 *     const token = request.headers.authorization
 *     if (token === undefined) return yield* new Unauthorized({ message: "Missing token" })
 *     return yield* Effect.provideService(effect, CurrentUser, { id: token })
 *   })
 * )
 * ```
 *
 * @category constructors
 * @since 0.1.0
 */
export const Service =
  <
    Self,
    Config extends { readonly provides?: any; readonly requires?: any } = Record<never, never>
  >(): (<const Key extends string, E extends Schema.Top = Schema.Never>(
    key: Key,
    options?: { readonly error?: E | undefined }
  ) => ServiceClass<
    Self,
    Key,
    {
      provides: Config extends { readonly provides: infer P } ? P : never
      requires: Config extends { readonly requires: infer R } ? R : never
      error: E
    }
  >) =>
  (key: string, options?: { readonly error?: Schema.Top | undefined }) => {
    const tag = Context.Service<Self, any>()(key)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion, typescript/no-unsafe-return -- type boundary: the type parameters are phantom at runtime
    return Object.assign(tag, { [TypeId]: TypeId, error: options?.error }) as any
  }
