import type { Catalog, Gender, LocaleState, LocaleTag } from "../domain/schema.ts"
import { DefaultSourceLocale } from "../domain/schema.ts"
import type { I18nSettings } from "../services/I18nConfig.ts"
import { BoundedCache } from "./cache.ts"
import { createRuntime } from "./fbtee.ts"
import type { FbteeRuntime } from "./fbtee.ts"
import { availableLocaleChain, canonicalLocale, localeHierarchy } from "./locale.ts"

/**
 * The catalogs views translate from. Views are pure and synchronous, can't
 * reach a service, and catalogs are too large for a Model, so preloaded
 * locales live here. Entries are written once and never changed, so
 * concurrent server requests can share them.
 */

/** A locale ready to translate: its catalogs in fallback order and the config they were loaded under. */
export interface Translations {
  readonly locale: LocaleTag
  /** The locales the `Catalogs` it was loaded from offer. */
  readonly available: ReadonlyArray<LocaleTag>
  readonly catalogs: ReadonlyMap<LocaleTag, Catalog>
  readonly config: I18nSettings
  /** The translator for a viewer gender, made once per gender. */
  readonly runtime: (gender: Gender) => FbteeRuntime
}

const makeRuntime = (
  locale: LocaleTag,
  gender: Gender,
  catalogs: ReadonlyMap<LocaleTag, Catalog>,
  config: I18nSettings
): FbteeRuntime =>
  createRuntime({
    locale,
    gender,
    catalogs: () => catalogs,
    // The catalog set never changes, so the fallback chain is computed once.
    version: () => 0,
    sourceLocale: config.sourceLocale,
    fallbackLocales: config.fallbackLocales,
    onMissingTranslation: config.onMissingTranslation
  })

export const createTranslations = (
  locale: LocaleTag,
  available: ReadonlyArray<LocaleTag>,
  catalogs: ReadonlyMap<LocaleTag, Catalog>,
  config: I18nSettings
): Translations => {
  const runtimes = new Map<Gender, FbteeRuntime>()
  return {
    locale,
    available,
    catalogs,
    config,
    runtime: (gender) => {
      let cached = runtimes.get(gender)
      if (cached === undefined) {
        cached = makeRuntime(locale, gender, catalogs, config)
        runtimes.set(gender, cached)
      }
      return cached
    }
  }
}

/**
 * The catalogs `locale` loads, in fallback order, or null when there are
 * none and it isn't the source locale.
 */
export const resolveChain = (
  locale: LocaleTag,
  available: ReadonlyArray<LocaleTag>,
  config: I18nSettings
): ReadonlyArray<LocaleTag> | null => {
  const chain = availableLocaleChain(locale, available, config)
  return chain.length === 0 && !localeHierarchy(config.sourceLocale).includes(locale) ? null : chain
}

/** `locale` without extension and private-use subtags (`de-x-a1` → `de`). */
export const baseLocale = (locale: LocaleTag): LocaleTag =>
  canonicalLocale(new Intl.Locale(locale).baseName) ?? locale

interface Bundle {
  readonly id: string
  readonly catalogs: ReadonlyMap<LocaleTag, Catalog>
  readonly config: I18nSettings
}

interface Source {
  readonly available: ReadonlyArray<LocaleTag>
  readonly config: I18nSettings
  /** By resolved chain. */
  readonly bundles: Map<string, Bundle>
}

// Keyed by config and resolved catalog chain, not by tag, so the count is
// bounded by the app's catalogs and configs and nothing is evicted. Only the
// per-tag memos below are LRU, and a miss there is rebuilt from these.
const sources = new Map<string, Source>()

const sourceKey = (available: ReadonlyArray<LocaleTag>, config: I18nSettings) =>
  JSON.stringify([[...available].sort(), config.sourceLocale, config.fallbackLocales ?? null])

const resolved = new BoundedCache<LocaleTag, { base: LocaleTag; bundle: Bundle | null }>(1024)
const preloadedRuntimes = new BoundedCache<string, FbteeRuntime>(1024)

const bundleFor = (base: LocaleTag, source: Source) => {
  const chain = resolveChain(base, source.available, source.config)
  if (chain === null) {
    return undefined
  }
  const bundle = source.bundles.get(chain.join(","))
  return bundle === undefined ? undefined : { chain, bundle }
}

// Views have no config, so a tag matches any source's chain, preferring one
// with a catalog of the tag's own language over one reached by fallbacks only.
const find = (locale: LocaleTag) =>
  resolved.getOrSet(locale, () => {
    const base = baseLocale(locale)
    const own = new Set([...localeHierarchy(base), base])
    let fallback: Bundle | null = null
    for (const source of sources.values()) {
      const found = bundleFor(base, source)
      if (found !== undefined) {
        if (
          found.chain.some((tag) => own.has(tag)) ||
          localeHierarchy(source.config.sourceLocale).includes(base)
        ) {
          return { base, bundle: found.bundle }
        }
        fallback ??= found.bundle
      }
    }
    return { base, bundle: fallback }
  })

/** True once `locale` is preloaded from these catalogs under this config. */
export const isPreloadedFrom = (
  locale: LocaleTag,
  available: ReadonlyArray<LocaleTag>,
  config: I18nSettings
): boolean => {
  const source = sources.get(sourceKey(available, config))
  return source !== undefined && bundleFor(baseLocale(locale), source) !== undefined
}

/**
 * Keep `translations` for views. The first entry for a catalog chain stays,
 * so a translator in use never changes under a render.
 */
export const remember = (translations: Translations): void => {
  const key = sourceKey(translations.available, translations.config)
  let source = sources.get(key)
  if (source === undefined) {
    source = { available: translations.available, config: translations.config, bundles: new Map() }
    sources.set(key, source)
  }
  const chain = resolveChain(baseLocale(translations.locale), source.available, source.config)
  const id = chain?.join(",")
  if (id !== undefined && !source.bundles.has(id)) {
    source.bundles.set(id, {
      id: `${key}\u0000${id}`,
      catalogs: translations.catalogs,
      config: source.config
    })
    resolved.clear()
  }
}

/** True once `preload(locale)` has succeeded: views render `locale` translated. */
export const isPreloaded = (locale: LocaleTag): boolean => find(locale).bundle !== null

// Translators for locales with nothing preloaded: the inline source strings.
const untranslated = new BoundedCache<string, FbteeRuntime>(256)
const noCatalogs: ReadonlyMap<LocaleTag, Catalog> = new Map()

/**
 * The translator for a shared `LocaleState`. Cached, so calling it every
 * render is cheap.
 * A locale not preloaded renders the inline source strings: a
 * `LocaleProvider` only shows such a locale when it is its source. With no
 * state it is `en-US`, so library components render untranslated rather
 * than fail.
 */
export function runtime<M = never>(
  state?: Pick<LocaleState, "locale"> & Partial<Pick<LocaleState, "gender">>
): FbteeRuntime<M> {
  const locale = state?.locale ?? DefaultSourceLocale
  const gender = state?.gender ?? "unknown"
  const { base, bundle } = find(locale)
  if (bundle !== null) {
    return preloadedRuntimes.getOrSet(`${bundle.id}\u0000${base}\u0000${gender}`, () =>
      makeRuntime(base, gender, bundle.catalogs, bundle.config)
    )
  }
  return untranslated.getOrSet(`${locale}\u0000${gender}`, () =>
    createRuntime({
      locale,
      gender,
      catalogs: () => noCatalogs,
      version: () => 0,
      sourceLocale: locale
    })
  )
}
