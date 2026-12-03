import { Context, Effect, Layer, Schema } from "effect"
import { Catalog, CatalogNotFound } from "../domain/schema.ts"
import { availableLocaleChain, canonicalLocale, sameLocale } from "../runtime/locale.ts"
import {
  configuredCatalogs,
  fallbackOptions,
  hasCatalog,
  isRegistered,
  registerCatalog
} from "../runtime/registry.ts"
import type { CatalogSource } from "../runtime/registry.ts"

/**
 * Catalogs for Effect code (`I18n.layer`, `preload` on a server). Build a
 * source with `Catalogs.record` / `Catalogs.loader`, pass it to
 * `configure({ catalogs })` for `LocaleProvider`, and use
 * `Catalogs.layerConfigured` (or `Catalogs.layer(source)`) here.
 */
export class Catalogs extends Context.Service<Catalogs, CatalogSource>()("i18n/Catalogs") {
  /** A static record: small apps and tests. */
  static record(record: Readonly<Record<string, Catalog>>): CatalogSource {
    return {
      available: Object.keys(record),
      load: (locale) => {
        const catalog = record[locale]
        return catalog === undefined
          ? Effect.fail(new CatalogNotFound({ locale }))
          : unwrapCatalog(locale, catalog)
      }
    }
  }

  /**
   * Load each locale on demand, e.g. a chunk per locale with
   * `import(`./translations/${locale}.json`).then((m) => m.default)`, or a
   * fetch. The result is parsed before it is registered.
   */
  static loader(
    available: ReadonlyArray<string>,
    load: (locale: string) => Promise<Catalog>
  ): CatalogSource {
    return {
      available,
      load: (locale) =>
        Effect.tryPromise({
          try: () => load(locale),
          catch: () => new CatalogNotFound({ locale })
        }).pipe(Effect.flatMap((loaded) => unwrapCatalog(locale, loaded)))
    }
  }

  static layer(source: CatalogSource) {
    return Layer.succeed(Catalogs, source)
  }

  static fromRecord(record: Readonly<Record<string, Catalog>>) {
    return Catalogs.layer(Catalogs.record(record))
  }

  static fromLoader(available: ReadonlyArray<string>, load: (locale: string) => Promise<Catalog>) {
    return Catalogs.layer(Catalogs.loader(available, load))
  }

  /** The source passed to `configure({ catalogs })`, read when the Layer builds. */
  static readonly layerConfigured: Layer.Layer<Catalogs> = Layer.sync(
    Catalogs,
    () => configuredCatalogs() ?? emptySource
  )
}

const emptySource: CatalogSource = {
  available: [],
  load: (locale) => Effect.fail(new CatalogNotFound({ locale }))
}

/** `preload` against the source given to `configure`. Needs no services. */
export const preloadConfigured = (locale: string): Effect.Effect<void, CatalogNotFound> =>
  preloadWith(configuredCatalogs() ?? emptySource, locale)

const decodeCatalog = Schema.decodeUnknownEffect(Catalog)

/**
 * Parse a loaded catalog. Accepts a bare catalog or the `{ [locale]: catalog }`
 * file `fbtee translate` writes.
 */
export const unwrapCatalog = (
  locale: string,
  loaded: Catalog
): Effect.Effect<Catalog, CatalogNotFound> => {
  const notFound = () => new CatalogNotFound({ locale })
  const keys = Object.keys(loaded)
  // A wrapper's keys are all locale tags and its values all tables of
  // messages; compiled hash keys aren't tags, and message values are strings
  // or variation tables.
  const isWrapper =
    keys.length > 0 &&
    keys.every(
      (key) => /^[a-z]{2,3}(?:[-_][a-z\d]{2,8})*$/i.test(key) && canonicalLocale(key) !== null
    ) &&
    keys.every((key) => {
      const value = loaded[key]
      return typeof value === "object" && !Array.isArray(value)
    })
  if (!isWrapper) {
    return decodeCatalog(loaded).pipe(Effect.mapError(notFound))
  }
  // The requested locale's entry; else the only entry (a per-locale file
  // offered under another name, e.g. `de` served from a `de-DE` file).
  const match =
    keys.find((key) => sameLocale(key, locale)) ?? (keys.length === 1 ? keys[0] : undefined)
  return match === undefined
    ? Effect.fail(notFound())
    : decodeCatalog(loaded[match]).pipe(Effect.mapError(notFound))
}

/**
 * Load and register `locale` and every available fallback parent (`de-CH`
 * also loads `de`). Already-registered catalogs are skipped. Run it in a
 * server entry, or before hydrating, so the first render is translated.
 */
export const preload = (locale: string): Effect.Effect<void, CatalogNotFound, Catalogs> =>
  Effect.gen(function* () {
    yield* preloadWith(yield* Catalogs, locale)
  })

/** `preload` against a `Catalogs` already in hand, as a Command body captures it. */
export const preloadWith = Effect.fn("i18n/preload")(function* (
  catalogs: CatalogSource,
  locale: string
) {
  if (canonicalLocale(locale) === null) {
    return yield* new CatalogNotFound({ locale })
  }
  // The same chain the runtime resolves through, configured fallbacks included.
  const chain = availableLocaleChain(locale, catalogs.available, fallbackOptions())
  if (chain.length === 0 && !hasCatalog(locale)) {
    return yield* new CatalogNotFound({ locale })
  }
  yield* Effect.forEach(
    chain.filter((tag) => !isRegistered(tag)),
    (tag) =>
      catalogs
        .load(tag)
        .pipe(Effect.tap((catalog) => Effect.sync(() => registerCatalog(tag, catalog)))),
    { concurrency: "unbounded", discard: true }
  )
})
