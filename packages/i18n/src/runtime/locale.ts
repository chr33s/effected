/**
 * Locale hierarchy and negotiation on `Intl.Locale`. Mirrors fbtee's
 * fallback rules: a locale never silently switches writing systems
 * (`zh-Hant-TW` does not fall back to `zh-Hans`), while script-explicit and
 * script-implicit spellings of one locale (`zh-Hant-TW`, `zh-TW`) match.
 */

/** A Map that forgets its oldest entries past `max`, for caches fed by client input. */
class BoundedCache<V> {
  readonly #entries = new Map<string, V>()
  readonly #max: number
  constructor(max: number) {
    this.#max = max
  }
  get(key: string): V | undefined {
    return this.#entries.get(key)
  }
  set(key: string, value: V): V {
    if (this.#entries.size >= this.#max) {
      const oldest = this.#entries.keys().next()
      if (oldest.done !== true) {
        this.#entries.delete(oldest.value)
      }
    }
    this.#entries.set(key, value)
    return value
  }
}

const parse = (tag: string): Intl.Locale | null => {
  try {
    return new Intl.Locale(tag)
  } catch {
    return null
  }
}

/** The canonical BCP 47 form of a tag (`en_us` → `en-US`), or null if it isn't one. */
export function canonicalLocale(tag: string): string | null {
  const trimmed = tag.trim().replaceAll("_", "-")
  if (trimmed === "") {
    return null
  }
  try {
    return Intl.getCanonicalLocales(trimmed)[0] ?? null
  } catch {
    return null
  }
}

/** Canonical identity of a tag, e.g. `en_us` → `en-US`; an invalid tag is returned trimmed. */
export const localeIdentity = (tag: string): string => canonicalLocale(tag) ?? tag.trim()

const hierarchies = new BoundedCache<ReadonlyArray<string>>(512)

/**
 * The tag and its parents, most specific first. Spellings of the same locale
 * with and without its likely script are included:
 * `zh-TW` → `["zh-TW", "zh-Hant-TW", "zh-Hant"]`,
 * `de-CH` → `["de-CH", "de-Latn-CH", "de-Latn", "de"]`.
 */
export function localeHierarchy(tag: string): ReadonlyArray<string> {
  const identity = canonicalLocale(tag)
  if (identity === null) {
    return [tag.trim()]
  }
  const cached = hierarchies.get(identity)
  if (cached !== undefined) {
    return cached
  }
  const result = new Set([identity])
  const parsed = parse(identity)
  if (parsed) {
    const { language, region } = parsed
    const script = parsed.maximize().script
    const scriptOf = (candidate: string) => parse(candidate)?.maximize().script
    if (region !== undefined) {
      if (script !== undefined) {
        result.add(`${language}-${script}-${region}`)
      }
      // `zh-Hant-TW` ↔ `zh-TW` only when `zh-TW` implies the same script.
      if (scriptOf(`${language}-${region}`) === script) {
        result.add(`${language}-${region}`)
      }
    }
    if (script !== undefined) {
      result.add(`${language}-${script}`)
    }
    if (scriptOf(language) === script) {
      result.add(language)
    }
  }
  return hierarchies.set(identity, [...result])
}

export type FallbackLocales =
  | ReadonlyArray<string>
  | Readonly<Record<string, ReadonlyArray<string>>>

export interface FallbackOptions {
  /** Extra fallbacks after a locale's parents and before the source locale. */
  readonly fallbackLocales?: FallbackLocales | undefined
  /** Language of the inline source strings. Defaults to `en-US`. */
  readonly sourceLocale?: string | undefined
}

const isLocaleList = (value: FallbackLocales): value is ReadonlyArray<string> =>
  Array.isArray(value)

/** Every locale to try, in order, ending at the source locale. */
export function localeFallbackChain(
  tag: string,
  { fallbackLocales, sourceLocale = "en-US" }: FallbackOptions = {}
): ReadonlyArray<string> {
  const result = new Set<string>()
  const mapped = new Map<string, ReadonlyArray<string>>()
  if (fallbackLocales !== undefined && !isLocaleList(fallbackLocales)) {
    for (const [key, values] of Object.entries(fallbackLocales)) {
      mapped.set(key === "default" ? key : localeIdentity(key), values)
    }
  }
  const append = (value: string): void => {
    const added: Array<string> = []
    for (const parent of localeHierarchy(value)) {
      if (!result.has(parent)) {
        result.add(parent)
        added.push(parent)
      }
    }
    for (const parent of added) {
      mapped.get(parent)?.forEach(append)
    }
  }
  append(tag)
  ;(fallbackLocales !== undefined && isLocaleList(fallbackLocales)
    ? fallbackLocales
    : mapped.get("default")
  )?.forEach(append)
  append(sourceLocale)
  return [...result]
}

export const sameLocale = (a: string, b: string): boolean => localeIdentity(a) === localeIdentity(b)

/**
 * The fallback chain restricted to the locales that have a catalog, as the
 * spellings `available` uses.
 */
export function availableLocaleChain(
  tag: string,
  available: Iterable<string>,
  options?: FallbackOptions
): ReadonlyArray<string> {
  const byIdentity = new Map<string, Array<string>>()
  for (const candidate of available) {
    const identity = localeIdentity(candidate)
    byIdentity.set(identity, [...(byIdentity.get(identity) ?? []), candidate])
  }
  return [
    ...new Set(
      localeFallbackChain(tag, options).flatMap((identity) => byIdentity.get(identity) ?? [])
    )
  ]
}

/**
 * Pick the best available locale for the requested ones (`navigator.languages`,
 * a parsed `Accept-Language`, a cookie). Exact match or parent first; then a
 * same-language, same-script sibling, preferring the requested region, then
 * the language's likely region (`en` → `en-US`, `es` → `es-ES`); then
 * `fallback`.
 */
export function negotiateLocale(
  requested: ReadonlyArray<string | null | undefined>,
  available: Iterable<string>,
  fallback: string
): string {
  const options = [...available]
  const tags = requested.flatMap((tag) => {
    const identity = tag === null || tag === undefined ? null : canonicalLocale(tag)
    return identity === null ? [] : [identity]
  })
  for (const tag of tags) {
    const [best] = availableLocaleChain(tag, options, { sourceLocale: tag })
    if (best !== undefined) {
      return best
    }
  }
  for (const tag of tags) {
    const wanted = parse(tag)?.maximize()
    if (wanted === undefined) {
      continue
    }
    const likelyRegion = parse(wanted.language)?.maximize().region
    const score = (region: string | undefined) =>
      region === wanted.region ? 2 : region === likelyRegion ? 1 : 0
    const [sibling] = options
      .flatMap((name) => {
        const locale = parse(localeIdentity(name))?.maximize()
        return locale?.language === wanted.language && locale.script === wanted.script
          ? [{ name, rank: score(locale.region) }]
          : []
      })
      .sort((a, b) => b.rank - a.rank || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    if (sibling !== undefined) {
      return sibling.name
    }
  }
  return fallback
}

/** Parse an `Accept-Language` header into tags ordered by quality. */
export function parseAcceptLanguage(header: string | null | undefined): ReadonlyArray<string> {
  if (!header) {
    return []
  }
  return header
    .split(",")
    .slice(0, 32)
    .map((part) => {
      const [tag = "", ...params] = part.trim().split(";")
      const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="))
      return { tag: tag.trim(), q: q === undefined ? 1 : Number(q.slice(2)) || 0 }
    })
    .filter(({ tag, q }) => tag !== "" && tag !== "*" && q > 0)
    .sort((a, b) => b.q - a.q)
    .map(({ tag }) => tag)
}
