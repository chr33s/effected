/**
 * A GraphQL API, the counterpart of `HttpApi`: the object and interface
 * types that make up a schema, plus the middleware that wraps every
 * operation.
 *
 * @since 0.1.0
 */
// oxlint-disable typescript/no-explicit-any -- erased type parameters (`Any`) and `infer` sites, as in effect's own modules
// oxlint-disable import/no-namespace -- sibling modules are referenced as namespaces, as in effect
import { Pipeable, Predicate } from "effect"
import type * as GraphQLApiMiddleware from "./GraphQLApiMiddleware.ts"
import type * as GraphQLField from "./GraphQLField.ts"
import type * as GraphQLObject from "./GraphQLObject.ts"

const TypeId = "~@chr33s/effected-graphql/GraphQLApi"

/**
 * An API definition.
 *
 * @category models
 * @since 0.1.0
 */
export interface GraphQLApi<
  out Id extends string,
  out Objects extends GraphQLObject.Any = never,
  out Middleware = never
>
  extends Pipeable.Pipeable {
  readonly [TypeId]: typeof TypeId
  readonly id: Id
  readonly objects: ReadonlyArray<GraphQLObject.Any>
  /** Operation middleware, outermost first. */
  readonly middlewares: ReadonlyArray<GraphQLApiMiddleware.AnyService>
  readonly "~objects"?: Objects
  readonly "~middleware"?: Middleware
  /**
   * Returns a copy of this API with `objects` added. Interfaces that an
   * added object implements are included in the schema; add them here too
   * when they have fields resolved by handlers. Both must be the same value,
   * or have the same middleware.
   */
  add<const O extends ReadonlyArray<GraphQLObject.Any>>(
    ...objects: O
  ): GraphQLApi<Id, Objects | O[number], Middleware>
  /**
   * Returns a copy of this API with `middleware` wrapping every operation.
   * The services it provides are available to every handler.
   */
  middleware<M extends GraphQLApiMiddleware.AnyService>(
    middleware: M
  ): GraphQLApi<Id, Objects, Middleware | M>
}

/**
 * Any API, with its type parameters erased.
 *
 * @category utility types
 * @since 0.1.0
 */
export type Any = GraphQLApi<string, any, any>

/**
 * The id of an API.
 *
 * @category utility types
 * @since 0.1.0
 */
export type Id<A> = A extends GraphQLApi<infer I, any, any> ? I : never

/**
 * The object and interface types of an API.
 *
 * @category utility types
 * @since 0.1.0
 */
export type Objects<A> = A extends GraphQLApi<any, infer O, any> ? O : never

/**
 * The operation middleware of an API.
 *
 * @category utility types
 * @since 0.1.0
 */
export type Middleware<A> = A extends GraphQLApi<any, any, infer M> ? M : never

/**
 * The names of the types in an API with fields resolved by handlers.
 *
 * @category utility types
 * @since 0.1.0
 */
export type GroupNames<A> =
  Objects<A> extends infer O
    ? O extends GraphQLObject.GraphQLObject<infer N, any, any, infer F, any>
      ? [F] extends [never]
        ? never
        : N
      : never
    : never

/**
 * The types of an API named `Name`. Several roots of the same kind are merged.
 *
 * @category utility types
 * @since 0.1.0
 */
export type ObjectsNamed<A, Name> = Extract<Objects<A>, { readonly name: Name }>

/**
 * Every field of an API.
 *
 * @category utility types
 * @since 0.1.0
 */
export type AllFields<A> = GraphQLObject.Fields<Objects<A>>

/**
 * Every middleware service an API requires: those of the API, its types and
 * their fields.
 *
 * @category utility types
 * @since 0.1.0
 */
export type MiddlewareServices<A> =
  | GraphQLApiMiddleware.Identifier<Middleware<A>>
  | GraphQLApiMiddleware.Identifier<GraphQLObject.Middleware<Objects<A>>>
  | GraphQLApiMiddleware.Identifier<GraphQLField.Middleware<AllFields<A>>>

/**
 * Tests whether a value is a {@link GraphQLApi}.
 *
 * @category guards
 * @since 0.1.0
 */
export const isGraphQLApi = (u: unknown): u is Any => Predicate.hasProperty(u, TypeId)

const Proto = {
  [TypeId]: TypeId,
  pipe() {
    // oxlint-disable-next-line eslint/prefer-rest-params -- `pipeArguments` takes the `arguments` object
    return Pipeable.pipeArguments(this, arguments)
  },
  add(this: Any, ...objects: ReadonlyArray<GraphQLObject.Any>) {
    return makeProto(this.id, [...this.objects, ...objects], this.middlewares)
  },
  middleware(this: Any, middleware: GraphQLApiMiddleware.AnyService) {
    return makeProto(this.id, this.objects, [...this.middlewares, middleware])
  }
}

const makeProto = (
  id: string,
  objects: ReadonlyArray<GraphQLObject.Any>,
  middlewares: ReadonlyArray<GraphQLApiMiddleware.AnyService>
): Any => {
  const fieldNames = new Map<string, Set<string>>()
  for (const object of objects) {
    const names = fieldNames.get(object.name) ?? new Set<string>()
    for (const name of Object.keys(object.fields)) {
      if (names.has(name)) {
        throw new Error(`GraphQLApi: duplicate field "${object.name}.${name}"`)
      }
      names.add(name)
    }
    fieldNames.set(object.name, names)
  }
  // oxlint-disable-next-line typescript/no-unsafe-return -- type boundary: the type parameters are phantom at runtime
  return Object.assign(Object.create(Proto), { id, objects, middlewares })
}

/**
 * Builds an empty API. `id` keeps the handlers of different APIs apart.
 *
 * **Example** (An API)
 *
 * ```ts
 * import { Schema } from "effect"
 * import { GraphQLApi, GraphQLField, GraphQLObject } from "@chr33s/effected-graphql"
 *
 * class User extends Schema.Class<User>("User")({ id: Schema.String, name: Schema.String }) {}
 *
 * export const Api = GraphQLApi.make("app").add(
 *   GraphQLObject.Query.add(
 *     GraphQLField.make("user", { args: { id: Schema.String }, success: Schema.NullOr(User) })
 *   )
 * )
 * ```
 *
 * @category constructors
 * @since 0.1.0
 */
export const make = <const Id extends string>(id: Id): GraphQLApi<Id> =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- type boundary: the type parameters are phantom at runtime
  makeProto(id, [], []) as GraphQLApi<Id>
