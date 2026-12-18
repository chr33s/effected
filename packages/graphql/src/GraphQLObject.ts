/**
 * GraphQL object and interface types, the counterpart of `HttpApiGroup`: a
 * named set of fields implemented together with `GraphQLBuilder.group`.
 *
 * **Details**
 *
 * The `Query`, `Mutation` and `Subscription` roots start empty; add fields to
 * them with `add`. Object types made with {@link make} are backed by an
 * Effect Schema: its properties become fields resolved by property access,
 * and `add` adds fields resolved by handlers, which receive the decoded
 * parent. Wherever the Schema appears in another field, it maps to this
 * type.
 *
 * @since 0.1.0
 */
// oxlint-disable typescript/no-explicit-any -- erased type parameters (`Any`) and `infer` sites, as in effect's own modules
// oxlint-disable import/no-namespace -- sibling modules are referenced as namespaces, as in effect
import { Pipeable, Predicate } from "effect"
import type { Schema } from "effect"
import type * as GraphQLApiMiddleware from "./GraphQLApiMiddleware.ts"
import type * as GraphQLField from "./GraphQLField.ts"

const TypeId = "~@chr33s/effected-graphql/GraphQLObject"

/**
 * The kinds of type with fields.
 *
 * @category models
 * @since 0.1.0
 */
export type Kind = "Query" | "Mutation" | "Subscription" | "Object" | "Interface"

/**
 * An object or interface type.
 *
 * @category models
 * @since 0.1.0
 */
export interface GraphQLObject<
  out Name extends string,
  out K extends Kind,
  out Parent extends Schema.Top | undefined,
  out Fields extends GraphQLField.Any = never,
  out Middleware = never
>
  extends Pipeable.Pipeable {
  readonly [TypeId]: typeof TypeId
  readonly name: Name
  readonly kind: K
  /** The Schema of the parent value, for object and interface types. */
  readonly schema: Parent
  /** The interfaces an object type implements. */
  readonly interfaces: ReadonlyArray<AnyInterface>
  /** The fields resolved by handlers, by name. */
  readonly fields: { readonly [name: string]: GraphQLField.Any }
  readonly description: string | undefined
  /** Middleware attached to this type, outermost first. */
  readonly middlewares: ReadonlyArray<GraphQLApiMiddleware.AnyService>
  readonly "~fields"?: Fields
  readonly "~middleware"?: Middleware
  /** Returns a copy of this type with `fields` added. Field names must be unique. */
  add<const F extends ReadonlyArray<GraphQLField.Any>>(
    ...fields: F
  ): GraphQLObject<Name, K, Parent, Fields | F[number], Middleware>
  /**
   * Returns a copy of this type with `middleware` wrapping each call of each
   * of its handlers. Object middleware runs outside field middleware.
   */
  middleware<M extends GraphQLApiMiddleware.AnyService>(
    middleware: M
  ): GraphQLObject<Name, K, Parent, Fields, Middleware | M>
}

/**
 * Any object or interface type.
 *
 * @category utility types
 * @since 0.1.0
 */
export type Any = GraphQLObject<string, Kind, Schema.Top | undefined, any, any>

/**
 * Any interface type.
 *
 * @category utility types
 * @since 0.1.0
 */
export type AnyInterface = GraphQLObject<string, "Interface", Schema.Top, any, any>

/**
 * The name of a type.
 *
 * @category utility types
 * @since 0.1.0
 */
export type Name<O> = O extends GraphQLObject<infer N, any, any, any, any> ? N : never

/**
 * The fields of a type.
 *
 * @category utility types
 * @since 0.1.0
 */
export type Fields<O> = O extends GraphQLObject<any, any, any, infer F, any> ? F : never

/**
 * The middleware attached to a type.
 *
 * @category utility types
 * @since 0.1.0
 */
export type Middleware<O> = O extends GraphQLObject<any, any, any, any, infer M> ? M : never

/**
 * Tests whether a value is a {@link GraphQLObject}.
 *
 * @category guards
 * @since 0.1.0
 */
export const isGraphQLObject = (u: unknown): u is Any => Predicate.hasProperty(u, TypeId)

const Proto = {
  [TypeId]: TypeId,
  pipe() {
    // oxlint-disable-next-line eslint/prefer-rest-params -- `pipeArguments` takes the `arguments` object
    return Pipeable.pipeArguments(this, arguments)
  },
  add(this: Any, ...fields: ReadonlyArray<GraphQLField.Any>) {
    const next = { ...this.fields }
    for (const field of fields) {
      if (Object.hasOwn(next, field.name)) {
        throw new Error(`GraphQLObject: duplicate field "${this.name}.${field.name}"`)
      }
      next[field.name] = field
    }
    return objectFrom({ ...this, fields: next })
  },
  middleware(this: Any, middleware: GraphQLApiMiddleware.AnyService) {
    return objectFrom({ ...this, middlewares: [...this.middlewares, middleware] })
  }
}

/** @internal */
export const objectFrom = (
  options: Omit<Any, typeof TypeId | "pipe" | "add" | "middleware" | "~fields" | "~middleware">
): Any =>
  // oxlint-disable-next-line typescript/no-unsafe-return -- type boundary: the type parameters are phantom at runtime
  Object.assign(Object.create(Proto), options)

const root = <const K extends "Query" | "Mutation" | "Subscription">(
  kind: K
): GraphQLObject<K, K, undefined> =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- type boundary: the type parameters are phantom at runtime
  objectFrom({
    name: kind,
    kind,
    schema: undefined,
    interfaces: [],
    fields: {},
    description: undefined,
    middlewares: []
  }) as GraphQLObject<K, K, undefined>

/**
 * The `Query` root. Handlers return an `Effect`, or a `Stream` for fields
 * with `stream: true`. Several `Query` values in one API are merged.
 *
 * @category constructors
 * @since 0.1.0
 */
export const Query: GraphQLObject<"Query", "Query", undefined> = root("Query")

/**
 * The `Mutation` root. Root mutation fields run one after another, in
 * document order.
 *
 * @category constructors
 * @since 0.1.0
 */
export const Mutation: GraphQLObject<"Mutation", "Mutation", undefined> = root("Mutation")

/**
 * The `Subscription` root. Handlers return a `Stream`, and each element is
 * sent as one result.
 *
 * @category constructors
 * @since 0.1.0
 */
export const Subscription: GraphQLObject<"Subscription", "Subscription", undefined> =
  root("Subscription")

/**
 * Defines an object type from an Effect Schema.
 *
 * **Example** (A user with resolved posts, implementing `Node`)
 *
 * ```ts
 * import { Schema } from "effect"
 * import { GraphQLField, GraphQLInterface, GraphQLObject } from "@chr33s/effected-graphql"
 *
 * const Node = GraphQLInterface.make("Node", { schema: Schema.Struct({ id: Schema.String }) })
 *
 * class Post extends Schema.Class<Post>("Post")({ id: Schema.String, title: Schema.String }) {}
 * class User extends Schema.Class<User>("User")({ id: Schema.String, name: Schema.String }) {}
 *
 * const UserObject = GraphQLObject.make("User", { schema: User, implements: [Node] }).add(
 *   GraphQLField.make("posts", { success: Schema.Array(Post) })
 * )
 * ```
 *
 * @category constructors
 * @since 0.1.0
 */
export const make = <const Name extends string, S extends Schema.Top>(
  name: Name,
  options: {
    readonly schema: S
    readonly implements?: ReadonlyArray<AnyInterface> | undefined
    readonly description?: string | undefined
  }
): GraphQLObject<Name, "Object", S> =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- type boundary: the type parameters are phantom at runtime
  objectFrom({
    name,
    kind: "Object",
    schema: options.schema,
    interfaces: options.implements ?? [],
    fields: {},
    description: options.description,
    middlewares: []
  }) as GraphQLObject<Name, "Object", S>
