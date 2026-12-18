/**
 * Custom GraphQL scalars from Effect Schemas.
 *
 * **Details**
 *
 * Without annotations, the server maps the encoded side of a Schema to the
 * built-in scalars: strings to `String`, integers checked to the 32-bit range
 * (such as `GraphQLScalar.Int` or `Schema.isInt32`) to `Int`, other numbers
 * to `Float`, booleans to `Boolean`, and `Schema.Json`,
 * `Schema.Unknown` and records to `JSON`. {@link make} names a scalar instead,
 * for example a `DateTime` encoded as an ISO string.
 *
 * @since 0.1.0
 */
import { Schema } from "effect"

/**
 * The annotation key that names the GraphQL scalar of a Schema.
 *
 * @category annotations
 * @since 0.1.0
 */
export const annotationKey = "@chr33s/effected-graphql/scalar"

/**
 * The options of a named scalar.
 *
 * @category models
 * @since 0.1.0
 */
export interface Annotation {
  readonly name: string
  readonly description?: string | undefined
  readonly specifiedByURL?: string | undefined
}

/**
 * Maps a Schema to a named GraphQL scalar. Values are encoded and decoded by
 * the Schema itself; the scalar passes the encoded value through.
 *
 * **Example** (A `DateTime` scalar)
 *
 * ```ts
 * import { Schema } from "effect"
 * import { GraphQLScalar } from "@chr33s/effected-graphql"
 *
 * export const DateTime = GraphQLScalar.make("DateTime", Schema.DateTimeUtcFromString, {
 *   specifiedByURL: "https://scalars.graphql.org/andimarek/date-time"
 * })
 * ```
 *
 * @category constructors
 * @since 0.1.0
 */
export const make = <S extends Schema.Top>(
  name: string,
  schema: S,
  options?: Omit<Annotation, "name">
): S["Rebuild"] => schema.annotate({ [annotationKey]: { name, ...options } satisfies Annotation })

/**
 * The built-in `Int` scalar: a 32-bit signed integer, as GraphQL defines it.
 * `Schema.Int` (any safe integer) maps to `Float` instead, since it may not
 * fit.
 *
 * @category schemas
 * @since 0.1.0
 */
export const Int = make("Int", Schema.Finite.check(Schema.isInt32()))

/**
 * The built-in `ID` scalar, decoded as a string.
 *
 * @category schemas
 * @since 0.1.0
 */
export const ID = make("ID", Schema.String)

/**
 * A `JSON` scalar for arbitrary JSON values.
 *
 * @category schemas
 * @since 0.1.0
 */
export const JSON = make("JSON", Schema.Json)
