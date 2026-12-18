/**
 * GraphQL interface types.
 *
 * **Details**
 *
 * An interface is backed by an Effect Schema whose properties are the fields
 * every implementation shares. Fields added with `add` are resolved by the
 * interface's handlers (`GraphQLBuilder.group(Api, "Node", ...)`) for every
 * object type that implements it and does not define the field itself.
 *
 * Values are resolved to their object type by `__typename`, then `_tag`,
 * then the first implementation whose encoded Schema matches.
 *
 * @since 0.1.0
 */
import { Schema } from "effect"
import { objectFrom } from "./GraphQLObject.ts"
import type { GraphQLObject } from "./GraphQLObject.ts"

/**
 * Defines an interface type.
 *
 * **Example** (A `Node` interface)
 *
 * ```ts
 * import { Schema } from "effect"
 * import { GraphQLInterface, GraphQLScalar } from "@chr33s/effected-graphql"
 *
 * export const Node = GraphQLInterface.make("Node", {
 *   schema: Schema.Struct({ id: GraphQLScalar.ID })
 * })
 * ```
 *
 * @category constructors
 * @since 0.1.0
 */
export const make = <const Name extends string, S extends Schema.Top>(
  name: Name,
  options: {
    readonly schema: S
    readonly description?: string | undefined
  }
): GraphQLObject<Name, "Interface", S> =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- type boundary: the type parameters are phantom at runtime
  objectFrom({
    name,
    kind: "Interface",
    schema: options.schema,
    interfaces: [],
    fields: {},
    description: options.description,
    middlewares: []
  }) as GraphQLObject<Name, "Interface", S>

/**
 * The Schema of a field that returns an interface: the union of the
 * implementations it can return, named after the interface. Each value is
 * encoded with the implementation it matches.
 *
 * **Example** (A `node` field)
 *
 * ```ts
 * import { Schema } from "effect"
 * import { GraphQLField, GraphQLInterface, GraphQLScalar } from "@chr33s/effected-graphql"
 *
 * declare const Node: GraphQLInterface.Interface<"Node">
 * declare const User: Schema.Codec<{ readonly id: string }>
 * declare const Post: Schema.Codec<{ readonly id: string }>
 *
 * const node = GraphQLField.make("node", {
 *   args: { id: GraphQLScalar.ID },
 *   success: Schema.NullOr(GraphQLInterface.union(Node, [User, Post]))
 * })
 * ```
 *
 * @category schemas
 * @since 0.1.0
 */
export const union = <const Members extends ReadonlyArray<Schema.Top>>(
  self: Interface<string>,
  members: Members
): Schema.Union<Members> => Schema.Union(members).annotate({ identifier: self.name })

/**
 * An interface type named `Name`.
 *
 * @category models
 * @since 0.1.0
 */
// oxlint-disable-next-line typescript/no-explicit-any -- erased type parameters
export type Interface<Name extends string> = GraphQLObject<Name, "Interface", Schema.Top, any, any>
