/**
 * Implements a `GraphQLApi`, the counterpart of `HttpApiBuilder`.
 *
 * **Details**
 *
 * {@link group} implements the fields of one object, interface or root type
 * as a Layer, with `handle` for one field or `handleAll` for several, and
 * checks at compile time that every field is handled, that results match
 * `success`, and that handlers only fail with the declared `error` or a
 * `GraphQLApiError`. Services the handlers use are required by the Layer,
 * except those middleware provide. Each handler call has its own `Scope`,
 * closed when its Effect or Stream ends.
 *
 * {@link layer} builds the `GraphQLServer` from the group Layers. Serve it
 * with `GraphQLServer.layerHttp`, or call it in-process with
 * `GraphQLTest.layerProtocol`.
 *
 * @since 0.1.0
 */
// oxlint-disable typescript/no-explicit-any -- erased type parameters and `infer` sites in the handler types, as in effect's HttpApiBuilder
// oxlint-disable import/no-namespace -- sibling modules are referenced as namespaces, as in effect
import { Effect, Layer, Pipeable } from "effect"
import type { Schema, Scope, Stream } from "effect"
import { printSchema as printGraphQLSchema } from "graphql"
import type * as GraphQLApi from "./GraphQLApi.ts"
import type * as GraphQLApiError from "./GraphQLApiError.ts"
import type * as GraphQLApiMiddleware from "./GraphQLApiMiddleware.ts"
import type * as GraphQLField from "./GraphQLField.ts"
import type * as GraphQLObject from "./GraphQLObject.ts"
import type { GraphQLServerRequest } from "./GraphQLServerRequest.ts"
import { GraphQLServer } from "./internal/model.ts"
import { groupTag, make } from "./internal/server.ts"
import type { AnyHandler, Group, Options } from "./internal/server.ts"

export type { Group, Options } from "./internal/server.ts"

const HandlersTypeId = "~@chr33s/effected-graphql/GraphQLBuilder/Handlers"

// -----------------------------------------------------------------------------
// Handler types
// -----------------------------------------------------------------------------

/**
 * What a handler receives: the decoded arguments, the decoded parent value
 * for object and interface types, and the response path.
 *
 * @category models
 * @since 0.1.0
 */
export interface HandlerOptions<Args, Parent> {
  readonly args: Args
  readonly parent: Parent
  readonly path: ReadonlyArray<string | number>
}

/**
 * The decoded parent value the handlers of `O` receive.
 *
 * @category utility types
 * @since 0.1.0
 */
export type Parent<O> =
  O extends GraphQLObject.GraphQLObject<any, infer K, infer P, any, any>
    ? K extends "Object" | "Interface"
      ? P extends Schema.Top
        ? P["Type"]
        : never
      : undefined
    : never

type IsStreaming<O, F> = [O] extends [{ readonly kind: "Subscription" }]
  ? true
  : GraphQLField.IsStream<F>

/**
 * The handler of field `F` of type `O`: an `Effect`, or a `Stream` for
 * subscriptions and fields with `stream: true`.
 *
 * @category models
 * @since 0.1.0
 */
export type Handler<O, F, R> = (
  options: HandlerOptions<GraphQLField.Args<F>, Parent<O>>
) => IsStreaming<O, F> extends true
  ? Stream.Stream<GraphQLField.Success<F>, GraphQLField.Error<F> | GraphQLApiError.AnyError, R>
  : Effect.Effect<GraphQLField.Success<F>, GraphQLField.Error<F> | GraphQLApiError.AnyError, R>

/**
 * The services middleware provides to the handler of field `F` of type `O`
 * in API `A`, plus `GraphQLServerRequest`.
 *
 * @category utility types
 * @since 0.1.0
 */
export type Provided<A, O, F> =
  | GraphQLServerRequest
  | Scope.Scope
  | GraphQLApiMiddleware.ProvidesOf<GraphQLApi.Middleware<A>>
  | GraphQLApiMiddleware.ProvidesOf<GraphQLObject.Middleware<O>>
  | GraphQLApiMiddleware.ProvidesOf<GraphQLField.Middleware<F>>

type FieldNamed<O, N> = GraphQLField.WithName<GraphQLObject.Fields<O>, N>

type HandlerServices<A, O, N, H> = H extends (...args: ReadonlyArray<any>) => infer Out
  ? Out extends Effect.Effect<any, any, infer R> | Stream.Stream<any, any, infer R>
    ? Exclude<R, Provided<A, O, FieldNamed<O, N>>>
    : never
  : never

/**
 * The handlers implemented so far for the type `O` of API `A`.
 *
 * @category models
 * @since 0.1.0
 */
export interface Handlers<R, A, O, Handled extends string = never> extends Pipeable.Pipeable {
  readonly [HandlersTypeId]: typeof HandlersTypeId
  readonly "~services"?: R
  readonly "~api"?: A
  readonly "~object"?: O
  readonly "~handled"?: Handled
  /** The handlers, by field name. */
  readonly handlers: ReadonlyMap<string, AnyHandler>
  /** Implements one field. */
  handle<const N extends Exclude<GraphQLField.Name<GraphQLObject.Fields<O>>, Handled>, R1>(
    name: N,
    handler: Handler<O, FieldNamed<O, N>, R1>
  ): Handlers<R | Exclude<R1, Provided<A, O, FieldNamed<O, N>>>, A, O, Handled | N>
  /** Implements several fields. */
  handleAll<
    const H extends {
      readonly [N in Exclude<GraphQLField.Name<GraphQLObject.Fields<O>>, Handled>]?: Handler<
        O,
        FieldNamed<O, N>,
        any
      >
    }
  >(
    handlers: H
  ): Handlers<
    R | { readonly [N in keyof H]: HandlerServices<A, O, N, H[N]> }[keyof H],
    A,
    O,
    Handled | (keyof H & string)
  >
}

/**
 * The services the handlers returned by a `group` build require.
 *
 * @category utility types
 * @since 0.1.0
 */
export type Services<Return> =
  Return extends Handlers<infer R, any, any, any>
    ? R
    : Return extends Effect.Effect<Handlers<infer R, any, any, any>, any, infer RX>
      ? R | RX
      : never

/**
 * The error of a `group` build.
 *
 * @category utility types
 * @since 0.1.0
 */
export type BuildError<Return> = Return extends Effect.Effect<any, infer E, any> ? E : never

type HandlersOf<Return> = Return extends Effect.Effect<infer H, any, any> ? H : Return

/**
 * `Return` when it implements every field, or a message naming the first
 * one that is missing.
 *
 * @category utility types
 * @since 0.1.0
 */
export type ValidateReturn<Return> =
  HandlersOf<Return> extends Handlers<any, any, infer O, infer Handled>
    ? [Exclude<GraphQLField.Name<GraphQLObject.Fields<O>>, Handled>] extends [never]
      ? Return
      : `Field not handled: ${Exclude<GraphQLField.Name<GraphQLObject.Fields<O>>, Handled> & string}`
    : "Must return the implemented handlers"

const HandlersProto = {
  [HandlersTypeId]: HandlersTypeId,
  pipe() {
    // oxlint-disable-next-line eslint/prefer-rest-params -- `pipeArguments` takes the `arguments` object
    return Pipeable.pipeArguments(this, arguments)
  },
  handle(this: Handlers<any, any, any, any>, name: string, handler: AnyHandler) {
    return makeHandlers(new Map([...this.handlers, [name, handler]]))
  },
  handleAll(
    this: Handlers<any, any, any, any>,
    handlers: { readonly [name: string]: AnyHandler | undefined }
  ) {
    const next = new Map(this.handlers)
    for (const [name, handler] of Object.entries(handlers)) {
      if (handler !== undefined) {
        next.set(name, handler)
      }
    }
    return makeHandlers(next)
  }
}

const makeHandlers = (handlers: ReadonlyMap<string, AnyHandler>): Handlers<never, any, any> =>
  // oxlint-disable-next-line typescript/no-unsafe-return -- type boundary: the type parameters are phantom at runtime
  Object.assign(Object.create(HandlersProto), { handlers })

const isHandlers = (u: unknown): u is Handlers<unknown, unknown, unknown, string> =>
  Object.getPrototypeOf(u) === HandlersProto

/**
 * Implements the fields of the types named `name`, as a Layer.
 *
 * **Example** (Implementing a query)
 *
 * ```ts
 * import { Effect, Schema } from "effect"
 * import { GraphQLApi, GraphQLBuilder, GraphQLField, GraphQLObject } from "@chr33s/effected-graphql"
 *
 * const Api = GraphQLApi.make("app").add(
 *   GraphQLObject.Query.add(GraphQLField.make("hello", { args: { name: Schema.String }, success: Schema.String }))
 * )
 *
 * const QueryLive = GraphQLBuilder.group(Api, "Query", (handlers) =>
 *   handlers.handle("hello", ({ args }) => Effect.succeed(`Hello, ${args.name}!`))
 * )
 * ```
 *
 * @category constructors
 * @since 0.1.0
 */
export const group = <
  A extends GraphQLApi.Any,
  const Name extends GraphQLApi.GroupNames<A>,
  Return
>(
  api: A,
  name: Name,
  build: (handlers: Handlers<never, A, GraphQLApi.ObjectsNamed<A, Name>>) => ValidateReturn<Return>
): Layer.Layer<
  Group<GraphQLApi.Id<A>, Name>,
  BuildError<Return>,
  Exclude<Services<Return>, Scope.Scope>
> => {
  const layer = Layer.effect(
    groupTag(api.id, name),
    Effect.gen(function* () {
      // oxlint-disable-next-line typescript/no-unsafe-argument -- type boundary: an empty handler set for any type
      const result: unknown = build(makeHandlers(new Map()))
      const handlers: unknown = Effect.isEffect(result) ? yield* result : result
      if (!isHandlers(handlers)) {
        return yield* Effect.die(
          new Error(`GraphQLBuilder.group: ${name} must return the implemented handlers`)
        )
      }
      // The services handlers need are captured here and provided to each call.
      const context = yield* Effect.context<never>()
      return { handlers: handlers.handlers, context }
    })
  )
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- type boundary: the services and errors of `build` are tracked by `Return`
  return layer as Layer.Layer<
    Group<GraphQLApi.Id<A>, Name>,
    BuildError<Return>,
    Exclude<Services<Return>, Scope.Scope>
  >
}

// -----------------------------------------------------------------------------
// Layer
// -----------------------------------------------------------------------------

/**
 * The group services of every type with resolved fields in an API.
 *
 * @category utility types
 * @since 0.1.0
 */
export type Groups<A> =
  GraphQLApi.GroupNames<A> extends infer N
    ? N extends string
      ? Group<GraphQLApi.Id<A>, N>
      : never
    : never

/**
 * The services the Schemas of an API need to decode and encode.
 *
 * @category utility types
 * @since 0.1.0
 */
export type SchemaServices<A> = GraphQLField.Services<GraphQLApi.AllFields<A>>

/**
 * Builds the `GraphQLServer` for an API. It requires the group Layer of
 * every type with resolved fields, and every attached middleware. Provide
 * `GraphQLPersistedDocuments` to support persisted documents.
 *
 * **Example** (Serving an API)
 *
 * ```ts
 * import { Layer } from "effect"
 * import { HttpRouter } from "effect/http"
 * import { GraphQLBuilder, GraphQLServer } from "@chr33s/effected-graphql"
 *
 * declare const Api: import("@chr33s/effected-graphql").GraphQLApi.Any
 * declare const QueryLive: Layer.Layer<never>
 *
 * const ServerLive = GraphQLBuilder.layer(Api).pipe(Layer.provide(QueryLive))
 * const Routes = GraphQLServer.layerHttp({ path: "/graphql" }).pipe(Layer.provide(ServerLive))
 * ```
 *
 * @category layers
 * @since 0.1.0
 */
export const layer = <A extends GraphQLApi.Any>(
  api: A,
  options?: Options
): Layer.Layer<
  GraphQLServer,
  never,
  Groups<A> | GraphQLApi.MiddlewareServices<A> | SchemaServices<A>
> =>
  // `make` reads these services from its context at runtime.
  Layer.effect(GraphQLServer, make(api, options)) as Layer.Layer<
    GraphQLServer,
    never,
    Groups<A> | GraphQLApi.MiddlewareServices<A> | SchemaServices<A>
  >

/**
 * Prints the SDL of an API, for example to feed `@effect/graphql-generator`.
 *
 * @category utils
 * @since 0.1.0
 */
export const printSchema: Effect.Effect<string, never, GraphQLServer> = Effect.gen(function* () {
  const server = yield* GraphQLServer
  return printGraphQLSchema(server.schema)
})
