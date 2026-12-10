import { Effect, Schema, SchemaIssue, SchemaTransformation } from "effect"

/**
 * A BCP 47 locale tag in canonical form. Decoding canonicalises through
 * `Intl` (`de_de` → `de-DE`) and rejects non-tags, so a `LocaleTag` never
 * needs validating again.
 */
export const LocaleTag = Schema.String.pipe(
  Schema.decodeTo(
    Schema.String.pipe(Schema.brand("LocaleTag")),
    SchemaTransformation.transformEffect<string, string>({
      decode: (input, options) => {
        const invalid = new SchemaIssue.InvalidValue(
          { expected: "a BCP 47 locale tag" },
          input,
          options
        )
        return Effect.try({
          // `Intl` throws a RangeError for anything that isn't a tag.
          try: () => Intl.getCanonicalLocales(input.trim().replaceAll("_", "-")),
          catch: () => invalid
        }).pipe(
          Effect.flatMap(([tag]) =>
            tag === undefined ? Effect.fail(invalid) : Effect.succeed(tag)
          )
        )
      },
      encode: (tag) => Effect.succeed(tag)
    })
  )
)
export type LocaleTag = typeof LocaleTag.Type

/** The language inline source strings are written in unless `I18nConfig` says otherwise. */
export const DefaultSourceLocale: LocaleTag = Schema.decodeSync(LocaleTag)("en-US")

/** Viewer gender used for gendered variations and pronouns. */
export const Gender = Schema.Literals(["male", "female", "unknown"])
export type Gender = typeof Gender.Type

/**
 * What a `LocaleProvider` shares with every reader below it. Small and
 * serialisable: compiled catalogs never go in a Model, the message log or
 * the Wire.
 */
export const LocaleState = Schema.Struct({
  locale: LocaleTag,
  gender: Gender,
  /** Locale whose catalog is loading, while a switch is in flight. */
  pending: Schema.NullOr(LocaleTag)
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

/**
 * A key of the `{ [locale]: catalog }` file. Its language must be 2 or 3
 * letters: a bare catalog's hash keys can be well-formed tags too (`abcde`),
 * and this keeps a bare catalog from being read as a per-locale file.
 */
const FileLocale = LocaleTag.check(
  Schema.makeFilter((tag: LocaleTag) => new Intl.Locale(tag).language.length <= 3, {
    expected: "a locale whose language code has 2 or 3 letters"
  })
)

/**
 * The `{ [locale]: catalog }` file `fbtee translate` writes, possibly holding
 * several locales. An empty object is an empty bare catalog, not this.
 */
export const CatalogsByLocale = Schema.Record(FileLocale, Catalog).check(Schema.isMinProperties(1))
export type CatalogsByLocale = typeof CatalogsByLocale.Type

/** The source offers no catalog for the locale, nor for any locale it falls back to. */
export class NotFound extends Schema.TaggedError<NotFound, { readonly brand: unique symbol }>()(
  "NotFound",
  {}
) {}

/** The requested locale isn't a BCP 47 tag. */
export class InvalidLocale extends Schema.TaggedError<
  InvalidLocale,
  { readonly brand: unique symbol }
>()("InvalidLocale", {}) {}

/** The loader failed: a rejected `import()`, a network error. */
export class LoadFailed extends Schema.TaggedError<LoadFailed, { readonly brand: unique symbol }>()(
  "LoadFailed",
  {
    cause: Schema.Defect()
  }
) {}

/** The loaded value isn't a catalog in either form `fbtee translate` writes. */
export class Malformed extends Schema.TaggedError<Malformed, { readonly brand: unique symbol }>()(
  "Malformed",
  {
    cause: Schema.Defect()
  }
) {}

/**
 * A catalog couldn't be loaded. `locale` is the locale asked for (the
 * fallback parent that failed, when loading a chain), and `reason` says why.
 *
 * ```ts
 * preload(locale).pipe(
 *   Effect.catchReason("CatalogError", "LoadFailed", (reason) => retryLater(reason.cause))
 * )
 * ```
 */
export class CatalogError extends Schema.TaggedError<
  CatalogError,
  { readonly brand: unique symbol }
>()("CatalogError", {
  locale: Schema.String,
  reason: Schema.Union([NotFound, InvalidLocale, LoadFailed, Malformed])
}) {
  override get message(): string {
    return `${this.reason._tag}: ${this.locale}`
  }
}
