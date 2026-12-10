import { Context, Deferred, Effect, Exit, Layer, Option, Schema } from "effect"
import {
  Catalog,
  CatalogError,
  CatalogsByLocale,
  InvalidLocale,
  LoadFailed,
  LocaleTag,
  Malformed,
  NotFound
} from "../domain/schema.ts"
import { canonicalLocale } from "../runtime/locale.ts"
import {
  baseLocale,
  createTranslations,
  isPreloadedFrom,
  remember,
  resolveChain
} from "../runtime/registry.ts"
import type { Translations } from "../runtime/registry.ts"
import { I18nConfig } from "./I18nConfig.ts"

/**
 * Where compiled catalogs come from. Every catalog is decoded with the
 * `Catalog` schema, and each locale is loaded at most once per Layer.
 */
export class Catalogs extends Context.Service<
  Catalogs,
  {
    /** The locales the source has a catalog for, canonical. */
    readonly available: ReadonlyArray<LocaleTag>
    /** Load and decode one locale's catalog. */
    readonly load: (locale: LocaleTag) => Effect.Effect<Catalog, CatalogError>
  }
>()("@chr33s/effected-i18n/services/Catalogs") {
  /** A static record keyed by locale, decoded when loaded. Keys that aren't tags are ignored. */
  static fromRecord(record: Readonly<Record<string, Schema.Json>>): Layer.Layer<Catalogs> {
    const entries = new Map(Object.entries(record))
    return Layer.effect(
      Catalogs,
      make(entries.keys(), (spelling) => Effect.succeed(entries.get(spelling) ?? null))
    )
  }

  /**
   * Load each locale on demand. `load` gets a locale as `available` spells
   * it; a rejection is `LoadFailed`.
   */
  static fromLoader(
    available: ReadonlyArray<string>,
    load: (locale: string) => Promise<Schema.Json>
  ): Layer.Layer<Catalogs> {
    return Layer.effect(
      Catalogs,
      make(available, (spelling, locale) =>
        Effect.tryPromise({
          try: () => load(spelling),
          catch: (cause) => new CatalogError({ locale, reason: new LoadFailed({ cause }) })
        })
      )
    )
  }
}

const make = (
  offered: Iterable<string>,
  fetch: (spelling: string, locale: LocaleTag) => Effect.Effect<Schema.Json, CatalogError>
) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope
    // Each locale and the spelling the source uses for it (a file name, a key).
    const spellings = new Map<LocaleTag, string>()
    for (const spelling of offered) {
      const locale = canonicalLocale(spelling)
      if (locale !== null && !spellings.has(locale)) {
        spellings.set(locale, spelling)
      }
    }
    // Loads in flight or done, so concurrent callers share one fetch. A failed
    // load is dropped so the next call retries. Forked into the Layer's scope,
    // so an interrupted caller doesn't cancel it for the others.
    const loads = new Map<LocaleTag, Deferred.Deferred<Catalog, CatalogError>>()
    const start = (locale: LocaleTag, spelling: string) => {
      const deferred = Deferred.makeUnsafe<Catalog, CatalogError>()
      loads.set(locale, deferred)
      return fetch(spelling, locale).pipe(
        Effect.flatMap((input) => decodeCatalogFile(locale, input)),
        Effect.onExit((exit) => {
          if (Exit.isFailure(exit)) {
            loads.delete(locale)
          }
          return Deferred.done(deferred, exit)
        }),
        Effect.forkIn(scope, { startImmediately: true }),
        Effect.andThen(Deferred.await(deferred))
      )
    }
    const load = (locale: LocaleTag): Effect.Effect<Catalog, CatalogError> =>
      Effect.suspend(() => {
        const inFlight = loads.get(locale)
        if (inFlight !== undefined) {
          return Deferred.await(inFlight)
        }
        const spelling = spellings.get(locale)
        return spelling === undefined
          ? Effect.fail(new CatalogError({ locale, reason: new NotFound() }))
          : start(locale, spelling)
      })
    return Catalogs.of({ available: [...spellings.keys()], load })
  })

const decodeCatalogsByLocale = Schema.decodeUnknownOption(CatalogsByLocale)
const decodeCatalog = Schema.decodeUnknownEffect(Catalog)

/**
 * Decode a loaded file: the `{ [locale]: catalog }` form `fbtee translate`
 * writes, or a bare catalog. From a per-locale file it takes `locale`'s
 * entry, else the only entry (a file offered under another name, e.g. `de`
 * served from a `de-DE` file).
 */
const decodeCatalogFile = (
  locale: LocaleTag,
  input: Schema.Json
): Effect.Effect<Catalog, CatalogError> =>
  Option.match(decodeCatalogsByLocale(input), {
    onSome: (byLocale) => {
      const entries = Object.values(byLocale)
      const match = byLocale[locale] ?? (entries.length === 1 ? entries[0] : undefined)
      return match === undefined
        ? Effect.fail(new CatalogError({ locale, reason: new NotFound() }))
        : Effect.succeed(match)
    },
    onNone: () =>
      decodeCatalog(input).pipe(
        Effect.mapError((cause) => new CatalogError({ locale, reason: new Malformed({ cause }) }))
      )
  })

const decodeLocaleTag = Schema.decodeEffect(LocaleTag)

/** Decode a requested locale, failing with `InvalidLocale` for a string that isn't a tag. */
export const decodeLocale = (input: string): Effect.Effect<LocaleTag, CatalogError> =>
  decodeLocaleTag(input).pipe(
    Effect.mapError(() => new CatalogError({ locale: input, reason: new InvalidLocale() }))
  )

/**
 * Load `locale` and every available fallback (`de-CH` also loads `de`)
 * from `Catalogs`, under the `I18nConfig` in force. Fails with `NotFound`
 * when nothing in the chain is available (unless `locale` is the source
 * locale, which needs no catalog).
 */
export const loadTranslations = Effect.fnUntraced(function* (
  locale: LocaleTag
): Effect.fn.Return<Translations, CatalogError, Catalogs> {
  const config = yield* I18nConfig
  const catalogs = yield* Catalogs
  const chain = resolveChain(locale, catalogs.available, config)
  if (chain === null) {
    return yield* new CatalogError({ locale, reason: new NotFound() })
  }
  const loaded = yield* Effect.forEach(
    chain,
    (tag) => catalogs.load(tag).pipe(Effect.map((catalog) => [tag, catalog] as const)),
    { concurrency: "unbounded" }
  )
  return createTranslations(locale, catalogs.available, new Map(loaded), config)
})

/**
 * Load `locale`'s catalogs for views, so `runtime` translates it and a
 * `LocaleProvider` shows it without loading. Tags served by catalogs already
 * preloaded under the same config reuse them.
 */
export const preload = Effect.fn("preload")(function* (
  input: string
): Effect.fn.Return<void, CatalogError, Catalogs> {
  const locale = baseLocale(yield* decodeLocale(input))
  const config = yield* I18nConfig
  const { available } = yield* Catalogs
  if (!isPreloadedFrom(locale, available, config)) {
    remember(yield* loadTranslations(locale))
  }
})
