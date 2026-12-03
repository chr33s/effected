import { Schema } from "effect"

/** Viewer gender used for gendered variations and pronouns. */
export const Gender = Schema.Literals(["male", "female", "unknown"])
export type Gender = typeof Gender.Type

/**
 * What a `LocaleProvider` shares with every reader below it. Small and
 * serialisable: compiled catalogs live in the registry, never in a Model,
 * the message log or the Wire.
 */
export const LocaleState = Schema.Struct({
  locale: Schema.String,
  gender: Gender,
  /** Locale whose catalog is loading, while a switch is in flight. */
  pending: Schema.NullOr(Schema.String)
})
export type LocaleState = typeof LocaleState.Type

/** A translated string, or `[string, hash]` when the compiler kept the hash. */
export const Pattern = Schema.Union([Schema.String, Schema.Tuple([Schema.String, Schema.String])])
export type Pattern = typeof Pattern.Type

/**
 * One message: a pattern, or a table keyed by variation (plural category,
 * gender, enum value, `*` for the default). `__vcg: 1` marks a table that
 * varies by the viewer's gender.
 */
export type FbtTable = Pattern | { readonly [key: string]: FbtTable | number }
export const FbtTable: Schema.Codec<FbtTable> = Schema.Union([
  Pattern,
  Schema.Record(
    Schema.String,
    Schema.Union([Schema.suspend((): Schema.Codec<FbtTable> => FbtTable), Schema.Finite])
  )
])

/** A compiled catalog for one locale: `{ [hashKey]: table }` from `fbtee translate`. */
export const Catalog = Schema.Record(Schema.String, FbtTable)
export type Catalog = typeof Catalog.Type

export class CatalogNotFound extends Schema.TaggedError<
  CatalogNotFound,
  { readonly brand: unique symbol }
>()("i18n/CatalogNotFound", {
  locale: Schema.String
}) {}
