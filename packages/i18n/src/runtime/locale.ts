/**
 * Mirrors fbtee's fallback rules: a locale never switches writing systems
 * (`zh-Hant-TW` does not fall back to `zh-Hans`), while script-explicit and
 * script-implicit spellings (`zh-Hant-TW`, `zh-TW`) match.
 *
 * `LocaleTag`s are valid, so `Intl.Locale` never throws on them; raw strings
 * are decoded only in `canonicalLocale` and `negotiateLocale`.
 */
import { Array as Arr, Option, Order, Schema } from "effect"
import { DefaultSourceLocale, LocaleTag } from "../domain/schema.ts"
import { BoundedCache } from "./cache.ts"

const decodeLocaleTag = Schema.decodeUnknownOption(LocaleTag)

/** The canonical BCP 47 form of a tag (`en_us` → `en-US`), or null if it isn't one. */
export const canonicalLocale = (tag: string): LocaleTag | null =>
  Option.getOrNull(decodeLocaleTag(tag))

const hierarchies = new BoundedCache<LocaleTag, ReadonlyArray<LocaleTag>>(512)

const likelyScript = (tag: string): string | undefined => new Intl.Locale(tag).maximize().script

/**
 * The tag and its parents, most specific first. Spellings of the same locale
 * with and without its likely script are included:
 * `zh-TW` → `["zh-TW", "zh-Hant-TW", "zh-Hant"]`,
 * `de-CH` → `["de-CH", "de-Latn-CH", "de-Latn", "de"]`.
 */
export function localeHierarchy(tag: LocaleTag): ReadonlyArray<LocaleTag> {
  return hierarchies.getOrSet(tag, () => {
    const { language, region } = new Intl.Locale(tag)
    const script = likelyScript(tag)
    const parents: Array<string> = []
    if (region !== undefined) {
      // `zh-Hant-TW` ↔ `zh-TW` only when `zh-TW` implies the same script.
      if (likelyScript(`${language}-${region}`) === script) {
        parents.push(`${language}-${region}`)
      }
      if (script !== undefined) {
        parents.push(`${language}-${script}-${region}`)
      }
    }
    if (script !== undefined) {
      parents.push(`${language}-${script}`)
    }
    if (likelyScript(language) === script) {
      parents.push(language)
    }
    // Built from a valid tag's subtags, so each parent decodes.
    return [
      ...new Set([tag, ...parents.flatMap((parent) => Option.toArray(decodeLocaleTag(parent)))])
    ]
  })
}

/**
 * Extra fallbacks after a locale's parents and before the source locale:
 * a list for every locale, or lists keyed by locale with an optional
 * `default` list.
 */
export type FallbackLocales =
  | ReadonlyArray<LocaleTag>
  | Readonly<Record<string, ReadonlyArray<LocaleTag>>>

export interface FallbackOptions {
  readonly fallbackLocales?: FallbackLocales | undefined
  readonly sourceLocale?: LocaleTag | undefined
}

const isLocaleList = (value: FallbackLocales): value is ReadonlyArray<LocaleTag> =>
  Array.isArray(value)

/** Every locale to try, in order, ending at the source locale. */
export function localeFallbackChain(
  tag: LocaleTag,
  { fallbackLocales, sourceLocale = DefaultSourceLocale }: FallbackOptions = {}
): ReadonlyArray<LocaleTag> {
  const result = new Set<LocaleTag>()
  const mapped = new Map<string, ReadonlyArray<LocaleTag>>(
    fallbackLocales === undefined || isLocaleList(fallbackLocales)
      ? []
      : Object.entries(fallbackLocales).map(([key, locales]) => [
          canonicalLocale(key) ?? key,
          locales
        ])
  )
  const append = (value: LocaleTag): void => {
    const added: Array<LocaleTag> = []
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

/** The fallback chain restricted to the locales that have a catalog. */
export function availableLocaleChain(
  tag: LocaleTag,
  available: Iterable<LocaleTag>,
  options?: FallbackOptions
): ReadonlyArray<LocaleTag> {
  const offered = new Set(available)
  return localeFallbackChain(tag, options).filter((locale) => offered.has(locale))
}

const decodeAll = (tags: Iterable<string | null | undefined>): ReadonlyArray<LocaleTag> =>
  [...tags].flatMap((tag) =>
    tag === null || tag === undefined ? [] : Option.toArray(decodeLocaleTag(tag))
  )

/**
 * Pick the best available locale for the requested ones. Exact match or
 * parent first; then a same-language, same-script sibling, preferring the
 * requested region, then the likely region (`es` → `es-ES`); then
 * `fallback`. Invalid tags are skipped.
 */
export function negotiateLocale<const Fallback>(
  requested: ReadonlyArray<string | null | undefined>,
  available: Iterable<string>,
  fallback: Fallback
): LocaleTag | Fallback {
  const options = decodeAll(available)
  const tags = decodeAll(requested)
  for (const tag of tags) {
    const [best] = availableLocaleChain(tag, options, { sourceLocale: tag })
    if (best !== undefined) {
      return best
    }
  }
  for (const tag of tags) {
    const wanted = new Intl.Locale(tag).maximize()
    const likelyRegion = new Intl.Locale(wanted.language).maximize().region
    const score = (region: string | undefined) =>
      region === wanted.region ? 2 : region === likelyRegion ? 1 : 0
    const [sibling] = Arr.sort(
      options.flatMap((name) => {
        const locale = new Intl.Locale(name).maximize()
        return locale.language === wanted.language && locale.script === wanted.script
          ? [{ name, rank: score(locale.region) }]
          : []
      }),
      bySiblingRank
    )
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
  const weighted = header
    .split(",")
    .slice(0, 32)
    .map((part) => {
      const [tag = "", ...params] = part.trim().split(";")
      const q = params.map((p) => p.trim()).find((p) => p.toLowerCase().startsWith("q="))
      const raw = q === undefined ? 1 : Number(q.slice(2).trim())
      const weight = Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : 0
      return { tag: tag.trim(), q: weight }
    })
    .filter(({ tag, q }) => tag !== "" && tag !== "*" && q > 0)
  return Arr.sort(weighted, byQuality).map(({ tag }) => tag)
}

/** Highest rank first, then by name in code-unit order. */
type Sibling = { readonly name: string; readonly rank: number }
const bySiblingRank: Order.Order<Sibling> = Order.combine(
  Order.flip(Order.mapInput(Order.Number, (x: Sibling) => x.rank)),
  Order.mapInput(Order.String, (x: Sibling) => x.name)
)

/** Highest quality first; equal weights keep header order (the sort is stable). */
const byQuality: Order.Order<{ readonly q: number }> = Order.flip(
  Order.mapInput(Order.Number, (x: { readonly q: number }) => x.q)
)
