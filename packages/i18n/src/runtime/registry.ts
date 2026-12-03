import type { Effect } from "effect"
import type { Catalog, CatalogNotFound, LocaleState } from "../domain/schema.ts"
import { createRuntime } from "./fbtee.ts"
import type { FbteeRuntime, MissingTranslation } from "./fbtee.ts"
import { availableLocaleChain, canonicalLocale, localeHierarchy, localeIdentity } from "./locale.ts"
import type { FallbackLocales, FallbackOptions } from "./locale.ts"

/**
 * Process-wide catalog registry and runtime cache.
 *
 * @effect/ui views are pure and synchronous, so they can't `yield*` a
 * translator. A view reads the `LocaleState` its `LocaleProvider` shares and
 * resolves a runtime here. Catalogs are immutable per locale, so one registry
 * is safe across concurrent server requests; the locale lives in the tree.
 * Catalogs are keyed by canonical locale, so `de_DE` and `de-DE` are one.
 */

/** Where compiled catalogs come from. Build one with `Catalogs.record` or `Catalogs.loader`. */
export interface CatalogSource {
  readonly available: ReadonlyArray<string>
  readonly load: (locale: string) => Effect.Effect<Catalog, CatalogNotFound>
}

export interface RegistryOptions {
  /**
   * The app's catalogs. `LocaleProvider` loads from here, so it needs no
   * Layer; `Catalogs.layerConfigured` gives Effect code the same source.
   */
  readonly catalogs?: CatalogSource
  /** Language of the inline source strings. Defaults to `en-US`. */
  readonly sourceLocale?: string
  readonly fallbackLocales?: FallbackLocales
  readonly onMissingTranslation?: (missing: MissingTranslation) => void
}

let options: RegistryOptions = {}
let version = 0
const catalogs = new Map<string, Catalog>()
const runtimes = new Map<string, FbteeRuntime>()
const readCatalogs = (): ReadonlyMap<string, Catalog> => catalogs
const readVersion = (): number => version

export function configure(next: RegistryOptions): void {
  options = next
  version++
  runtimes.clear()
}

export const sourceLocale = (): string => options.sourceLocale ?? "en-US"

/** The fallback options the runtime resolves with; preloading follows the same chain. */
export const fallbackOptions = (): FallbackOptions => ({
  sourceLocale: sourceLocale(),
  fallbackLocales: options.fallbackLocales
})

/** The configured catalog source, if any. */
export const configuredCatalogs = (): CatalogSource | undefined => options.catalogs

/** True when `locale` itself (canonically) has a registered catalog. */
export const isRegistered = (locale: string): boolean => catalogs.has(localeIdentity(locale))

const isSource = (locale: string): boolean =>
  localeHierarchy(sourceLocale()).includes(localeIdentity(locale))

/**
 * True when `locale` renders as well as it can without another load: it's
 * the source locale, or every catalog in its fallback chain that the
 * configured source offers is registered (with no source configured: at least
 * one catalog in its chain is registered). Invalid tags are never loaded.
 */
export function hasCatalog(locale: string): boolean {
  if (canonicalLocale(locale) === null) {
    return false
  }
  if (isSource(locale)) {
    return true
  }
  const source = configuredCatalogs()
  if (source === undefined) {
    return availableLocaleChain(locale, catalogs.keys(), fallbackOptions()).length > 0
  }
  const needed = availableLocaleChain(locale, source.available, fallbackOptions()).filter(
    (tag) => !isSource(tag)
  )
  return needed.length > 0 && needed.every(isRegistered)
}

export function registerCatalog(locale: string, catalog: Catalog): void {
  const identity = localeIdentity(locale)
  catalogs.set(identity, { ...catalogs.get(identity), ...catalog })
  version++
}

/** For tests: forget every catalog, runtime and option. */
export function resetRegistry(): void {
  catalogs.clear()
  runtimes.clear()
  options = {}
  version++
}

/**
 * The translator for a shared `LocaleState`. Cached, so calling it on every
 * render is cheap. Annotate the binding so the compiler rewrites the calls:
 *
 * ```ts
 * const { fbs, fbt }: FbteeRuntime<MyMessage> = runtime(h.reads.locale)
 * ```
 *
 * With no state (an optional read and no provider above) it is the source
 * locale, so library components render untranslated rather than fail.
 */
export function runtime<M = never>(
  state?: Pick<LocaleState, "locale"> & Partial<LocaleState>
): FbteeRuntime<M> {
  const locale = canonicalLocale(state?.locale ?? "") ?? sourceLocale()
  const gender = state?.gender ?? "unknown"
  const key = `${locale}\u0000${gender}`
  let cached = runtimes.get(key)
  if (cached === undefined) {
    cached = createRuntime({
      ...options,
      locale,
      gender,
      catalogs: readCatalogs,
      version: readVersion
    })
    if (runtimes.size >= 256) {
      runtimes.clear()
    }
    runtimes.set(key, cached)
  }
  return cached
}
