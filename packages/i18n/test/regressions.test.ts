import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { HtmlPlay, HtmlScene } from "effect/ui/html/testing"
import { Locator, TestHost } from "effect/ui/testing"
import { Effect, Exit, Layer, Predicate, Schema } from "effect"
import {
  Catalogs,
  GenderConst,
  I18n,
  I18nConfig,
  LocaleKey,
  LocaleProviderProps,
  LocaleState,
  LocaleTag,
  availableLocaleChain,
  canonicalLocale,
  isPreloaded,
  localeFallbackChain,
  localeHierarchy,
  negotiateLocale,
  parseAcceptLanguage,
  preload,
  restoreLocaleState,
  runtime
} from "../src/index.ts"
import type { FbteeRuntime, MissingTranslation } from "../src/index.ts"
import { BoundedCache } from "../src/runtime/cache.ts"
import { App } from "./fixtures/App.ts"
import compiled from "./fixtures/compiled/de-DE.json" with { type: "json" }

// Preloaded catalogs are process-wide, so each test preloads its own locales.
const tag = Schema.decodeSync(LocaleTag)
const de = compiled["de-DE"]
const heading = (locale: string) => {
  const { fbs }: FbteeRuntime = runtime({ locale: tag(locale) })
  return fbs("Inbox", "Inbox page heading")
}
// Hand-written compiled calls under a name the compiler ignores.
const compiledFbs = (locale = "en-US") => runtime({ locale: tag(locale) }).fbs

const withRecord = <A, E>(
  effect: Effect.Effect<A, E, Catalogs>,
  record: Readonly<Record<string, Schema.Json>>,
  config: Layer.Layer<never> = Layer.empty
) =>
  Effect.runPromise(effect.pipe(Effect.provide(Layer.merge(Catalogs.fromRecord(record), config))))

const preloadError = (locale: string, catalogs: Layer.Layer<Catalogs>) =>
  Effect.runPromise(preload(locale).pipe(Effect.flip, Effect.provide(catalogs)))

const loadCatalog = (locale: string) =>
  Effect.gen(function* () {
    const catalogs = yield* Catalogs
    return yield* catalogs.load(tag(locale))
  })

const translateWithHook = (onMissingTranslation: (missing: MissingTranslation) => void) =>
  Effect.gen(function* () {
    const { fbs }: FbteeRuntime = yield* I18n
    return fbs("Inbox", "Inbox page heading")
  }).pipe(
    Effect.provide(
      I18n.layer({ locale: "nb-NO" }).pipe(
        Layer.provide(
          Layer.merge(
            Catalogs.fromRecord({ "nb-NO": {} }),
            I18nConfig.layer({ onMissingTranslation })
          )
        )
      )
    )
  )

const chain = (locale: string, available: ReadonlyArray<string>) =>
  availableLocaleChain(
    tag(locale),
    available.map((candidate) => tag(candidate))
  )

const BreakMessage = UiSchema.TaggedEnum({ Clicked: {} })
const Break = Html.component({
  name: "Break",
  model: Schema.Null,
  message: BreakMessage,
  reads: { locale: LocaleKey }
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { fbt }: FbteeRuntime<typeof BreakMessage.Type> = runtime(h.reads.locale)
    return h.p(fbt("Line" + fbt.param("br", h.br) + "next", "Two lines"))
  }
})

describe("catalog errors say why a load failed", () => {
  it("reports a string that isn't a tag as InvalidLocale", async () => {
    const error = await preloadError("__proto__", Catalogs.fromRecord({ "de-DE": de }))
    assert.ok(Predicate.isTagged(error.reason, "InvalidLocale"))
    assert.equal(error.locale, "__proto__")
  })

  it("reports a locale nothing is available for as NotFound", async () => {
    const error = await preloadError("ja-JP", Catalogs.fromRecord({ "de-DE": de }))
    assert.ok(Predicate.isTagged(error.reason, "NotFound"))
    assert.equal(error.locale, "ja-JP")
  })

  it("keeps a loader's rejection as LoadFailed with its cause", async () => {
    const offline = new TypeError("Failed to fetch")
    const error = await preloadError(
      "ko-KR",
      Catalogs.fromLoader(["ko-KR"], () => Promise.reject(offline))
    )
    assert.ok(Predicate.isTagged(error.reason, "LoadFailed"))
    assert.equal(error.reason.cause, offline)
    assert.equal(isPreloaded(tag("ko-KR")), false)
  })

  it("reports a value that isn't a catalog as Malformed, with the schema issue", async () => {
    const error = await preloadError("it-IT", Catalogs.fromRecord({ "it-IT": { "4y0Mvp": 42 } }))
    assert.ok(Predicate.isTagged(error.reason, "Malformed"))
    assert.ok(error.reason.cause instanceof Error)
    assert.match(error.reason.cause.message, /4y0Mvp/)
  })

  it("fails I18n.layer with the same reasons", async () => {
    const error = await Effect.runPromise(
      Effect.flip(
        Layer.build(
          I18n.layer({ locale: "not a tag" }).pipe(Layer.provide(Catalogs.fromRecord({})))
        )
      ).pipe(Effect.scoped)
    )
    assert.ok(Predicate.isTagged(error.reason, "InvalidLocale"))
  })
})

describe("untrusted catalogs are decoded", () => {
  it("reports null, and a null entry, as Malformed instead of throwing or NotFound", async () => {
    const fromNull = await preloadError(
      "pl-PL",
      Catalogs.fromLoader(["pl-PL"], () => Promise.resolve(null))
    )
    assert.ok(Predicate.isTagged(fromNull.reason, "Malformed"))
    const nullEntry = await preloadError(
      "cs-CZ",
      Catalogs.fromRecord({ "cs-CZ": { "cs-CZ": null } })
    )
    assert.ok(Predicate.isTagged(nullEntry.reason, "Malformed"))
  })

  it("doesn't read a bare catalog whose hash looks like a tag as a per-locale file", async () => {
    await withRecord(preload("sv-SE"), {
      "sv-SE": { abcde: { "*": "{n} saker", _1: "1 sak" } }
    })
    const t = compiledFbs("sv-SE")
    assert.equal(t._({ "*": "{n} things" }, [t._plural(2, "n")], { hk: "abcde" }), "2 saker")
  })

  it("unwraps a single-locale file served under another name, and picks from multi-locale files", async () => {
    await withRecord(preload("de"), { de: compiled })
    assert.equal(heading("de"), "Posteingang")

    const both = { "de-DE": de, "fr-FR": { "4y0Mvp": "Boîte de réception" } }
    assert.deepEqual(await withRecord(loadCatalog("fr-FR"), { "fr-FR": both, ja: both }), {
      "4y0Mvp": "Boîte de réception"
    })
    const missing = await withRecord(Effect.flip(loadCatalog("ja")), { "fr-FR": both, ja: both })
    assert.ok(Predicate.isTagged(missing.reason, "NotFound"))
  })
})

describe("config comes from I18nConfig, not a global", () => {
  it("preloads configured fallback locales", async () => {
    await withRecord(
      preload("pt-BR"),
      { "de-DE": compiled },
      I18nConfig.layer({ fallbackLocales: { pt_BR: ["de-DE"] } })
    )
    assert.equal(isPreloaded(tag("pt-BR")), true)
    assert.equal(heading("pt-BR"), "Posteingang")
  })

  it("gives each I18n layer the I18nConfig in its own context", async () => {
    const first: Array<string> = []
    const second: Array<string> = []
    await Effect.runPromise(
      Effect.all(
        [
          translateWithHook((missing) => first.push(missing.hashKey)),
          translateWithHook((missing) => second.push(missing.hashKey))
        ],
        {
          concurrency: "unbounded"
        }
      )
    )
    assert.deepEqual(first, ["4y0Mvp"])
    assert.deepEqual(second, ["4y0Mvp"])
  })

  it("keeps a preloaded locale's catalogs as first loaded, never merged", async () => {
    await withRecord(preload("da-DK"), { "da-DK": { "4y0Mvp": "Indbakke" } })
    await withRecord(preload("da-DK"), { "da-DK": { "4y0Mvp": "wrong", extra: "merged" } })
    assert.equal(heading("da-DK"), "Indbakke")
    assert.equal(compiledFbs("da-DK")._("source", null, { hk: "extra" }), "source")
  })

  it("bounds locale-keyed caches, forgetting the least recently used", () => {
    const cache = new BoundedCache<string, number>(2)
    cache.set("a", 1)
    cache.set("b", 2)
    cache.get("a")
    cache.set("c", 3)
    assert.equal(cache.size, 2)
    assert.equal(cache.has("a"), true)
    assert.equal(cache.has("b"), false)
    // Per-locale memos use this cache, so thousands of locales stay bounded.
    for (let i = 0; i < 2000; i++) {
      const t = compiledFbs(`en-x-${i.toString(36)}`)
      assert.equal(t._("{n} items", [t._plural(1200, "n")], { hk: "n" }), "1,200 items")
    }
  })
})

describe("locale tags", () => {
  it("are canonicalised wherever they're decoded", () => {
    assert.deepEqual(
      Schema.decodeSync(LocaleState)({ locale: "de_de", gender: "unknown", pending: "EN-us" }),
      { locale: "de-DE", gender: "unknown", pending: "en-US" }
    )
    assert.deepEqual(Schema.decodeSync(LocaleProviderProps)({ initialLocale: "zh_hant_tw" }), {
      initialLocale: "zh-Hant-TW"
    })
  })

  it("reject what isn't a tag, prototype names included", () => {
    for (const bad of ["__proto__", "constructor", "", "bogus tag"]) {
      assert.equal(canonicalLocale(bad), null)
      assert.ok(Exit.isFailure(Schema.decodeExit(LocaleProviderProps)({ initialLocale: bad })))
    }
    // well-formed but never loaded
    assert.equal(isPreloaded(tag("toString")), false)
    assert.equal(heading("toString"), "Inbox")
  })
})

describe("review regressions", () => {
  it("keeps callable builders (h.br) as elements in rich fbt", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Break, {})
      s.shared(LocaleKey, { locale: tag("en-US"), gender: "unknown", pending: null })
        .expect(Locator.tag("br"))
        .toExist()
        .expect(Locator.tag("p"))
        .toHaveText("Linenext")
    }).pipe(Effect.scoped, Effect.runSync))

  it("counts a locale loaded through its parent or another spelling", async () => {
    await withRecord(preload("de-CH"), { de: compiled })
    assert.equal(isPreloaded(tag("de-CH")), true)
    assert.equal(heading("de-CH"), "Posteingang")
    await withRecord(preload("fr_ca"), { fr_CA: { "4y0Mvp": "Boîte de réception" } })
    assert.equal(isPreloaded(tag("fr-CA")), true)
    assert.equal(heading("fr-CA"), "Boîte de réception")
  })

  it("renders a preloaded parent-served locale on the first render, with no load", () =>
    Effect.gen(function* () {
      yield* preload("de-AT").pipe(Effect.provide(Catalogs.fromRecord({ de: compiled })))
      const play = yield* HtmlPlay.make(App, { initialLocale: tag("de-AT") })
      yield* play.expect(Locator.tag("h1")).toHaveText("Posteingang")
      yield* play.expect(Locator.tag("section")).toHaveAttribute("lang", "de-AT")
    }).pipe(
      Effect.scoped,
      // Nothing to load from: the provider shows what `preload` loaded.
      Effect.provide(Catalogs.fromRecord({}).pipe(Layer.provideMerge(TestHost.layer()))),
      Effect.runPromise
    ))

  it("matches script-explicit and script-implicit spellings without crossing scripts", async () => {
    assert.deepEqual(chain("zh-Hant-TW", ["zh-HK", "zh-TW"]), ["zh-TW"])
    assert.equal(negotiateLocale(["zh-Hant-TW"], ["zh-HK", "zh-TW"], "en-US"), "zh-TW")
    assert.deepEqual(chain("zh-Hans-CN", ["zh-CN"]), ["zh-CN"])
    assert.deepEqual(chain("zh-TW", ["zh-Hant-TW"]), ["zh-Hant-TW"])
    assert.deepEqual(chain("zh-Hans-TW", ["zh-TW"]), [])
    await withRecord(preload("zh-Hant-TW"), { "zh-TW": { "4y0Mvp": "收件匣" } })
    assert.equal(heading("zh-Hant-TW"), "收件匣")
  })

  it("saves history so a restore resumes loading instead of dropping it", () => {
    const [en, german] = [tag("en-US"), tag("de-DE")]
    const base = { gender: "unknown", sourceLocale: en } as const
    assert.deepEqual(restoreLocaleState({ ...base, locale: en, pending: german }), {
      ...base,
      locale: en,
      pending: german
    })
    assert.deepEqual(
      restoreLocaleState({ ...base, gender: "female", locale: german, pending: null }),
      { ...base, gender: "female", locale: en, pending: german }
    )
    assert.deepEqual(restoreLocaleState({ ...base, locale: en, pending: null }), {
      ...base,
      locale: en,
      pending: null
    })
    // A non-default source locale is what a restore shows while loading.
    const fr = tag("fr-FR")
    assert.deepEqual(
      restoreLocaleState({ ...base, sourceLocale: fr, locale: german, pending: null }),
      { ...base, sourceLocale: fr, locale: fr, pending: german }
    )
  })

  it("prefers the requested region, then the language's likely region, for siblings", () => {
    assert.equal(negotiateLocale(["en"], ["en-GB", "en-US"], "x"), "en-US")
    assert.equal(negotiateLocale(["es"], ["es-419", "es-ES"], "x"), "es-ES")
    assert.equal(negotiateLocale(["en-AU"], ["en-GB", "en-US"], "x"), "en-US")
    assert.equal(negotiateLocale(["es-MX"], ["es-419", "es-MX"], "x"), "es-MX")
  })

  it("bounds client-controlled input", () => {
    const header = Array.from({ length: 100 }, (_, i) => `x-${i}`).join(",")
    assert.equal(parseAcceptLanguage(header).length, 32)
    for (let i = 0; i < 2000; i++) {
      negotiateLocale(
        [`en-${i.toString(36).padStart(2, "0")}`, `bogus tag ${i}`],
        ["en-US"],
        "en-US"
      )
    }
  })

  it("strips internal delimiters from values so content stays in place", () => {
    const t = compiledFbs()
    assert.equal(
      t._("{a}|{b}", [t._param("a", "x\u0017y"), t._param("b", "z\u0001")], { hk: "d" }),
      "xy|z"
    )
  })

  it("dedupes Myanmar and fullwidth full stops after a token", () => {
    const t = compiledFbs()
    assert.equal(t._("{name}။", [t._param("name", "x။")], { hk: "m" }), "x။")
    assert.equal(t._("{name}．", [t._param("name", "x．")], { hk: "f" }), "x．")
  })

  it("rejects NOT_A_PERSON with human, as the compiler emits it", () => {
    const t = compiledFbs()
    assert.throws(() => t._pronoun(1, GenderConst.NOT_A_PERSON, { human: 1 }), /cannot be human/)
  })

  it("rejects a number param with no numeric value or count", () => {
    const t = compiledFbs()
    assert.throws(() => t._param("n", "1", [0]), /needs a numeric value/)
    assert.doesNotThrow(() => t._param("n", "one", [0, 1]))
  })

  it("resolves lookups through a long fallback chain quickly", async () => {
    const fallbacks = ["fr-FR", "es-ES", "it-IT", "ja-JP", "ko-KR", "nl-NL", "pt-PT", "sv-SE"]
    await withRecord(
      preload("de-BE"),
      Object.fromEntries(fallbacks.map((locale) => [locale, { other: "x" }])),
      I18nConfig.layer({ fallbackLocales: fallbacks })
    )
    const t = compiledFbs("de-BE")
    const start = performance.now()
    for (let i = 0; i < 20_000; i++) {
      t._("Inbox", null, { hk: "4y0Mvp" })
    }
    assert.ok(performance.now() - start < 250, "20k lookups should take well under 250ms")
  })
})

describe("code review regressions", () => {
  it("builds I18n.layerSource from I18nConfig, never from a preloaded catalog", () =>
    Effect.gen(function* () {
      yield* preload("nl-NL")
      const { fbs, locale }: FbteeRuntime = yield* I18n
      assert.equal(locale, "nl-NL")
      assert.equal(fbs("Inbox", "Inbox page heading"), "Inbox")
      assert.equal(fbs._("{n} items", [fbs._plural(1200, "n")], { hk: "n" }), "1.200 items")
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          I18n.layerSource,
          Catalogs.fromRecord({ "nl-NL": { "4y0Mvp": "Postvak IN" } })
        ).pipe(Layer.provideMerge(I18nConfig.layer({ sourceLocale: "nl-NL" })))
      ),
      Effect.runPromise
    ))

  it("keeps a preloaded locale when clients preload many tags served by the same catalogs", async () => {
    const loads: Array<string> = []
    const catalogs = Catalogs.fromLoader(["eu"], (locale) => {
      loads.push(locale)
      return Promise.resolve({ "4y0Mvp": "Sarrera-ontzia" })
    })
    const letters = Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i))
    const flood = [
      ...Array.from({ length: 2000 }, (_, i) => `eu-x-a${i}`),
      ...letters.flatMap((a) => letters.map((b) => `eu-${a}${b}`))
    ]
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* preload("eu-ES")
        yield* Effect.forEach(flood, (locale) => preload(locale), { discard: true })
      }).pipe(Effect.provide(catalogs))
    )
    assert.deepEqual(loads, ["eu"])
    assert.equal(isPreloaded(tag("eu-ES")), true)
    assert.equal(heading("eu-ES"), "Sarrera-ontzia")
    assert.equal(heading("eu-x-a1999"), "Sarrera-ontzia")
  })

  it("shares one Catalogs load between concurrent callers, and retries a failed one", async () => {
    let calls = 0
    const catalogs = Catalogs.fromLoader(["lt-LT"], () => {
      calls++
      return calls === 1
        ? Promise.reject(new Error("offline"))
        : new Promise((resolve) => {
            setTimeout(() => resolve({ "4y0Mvp": "Gauta" }), 5)
          })
    })
    const loadAll = Effect.all([loadCatalog("lt-LT"), loadCatalog("lt-LT"), loadCatalog("lt-LT")], {
      concurrency: "unbounded"
    })
    const [failed, loaded] = await Effect.runPromise(
      Effect.all([Effect.flip(loadAll), loadAll]).pipe(Effect.provide(catalogs))
    )
    assert.ok(Predicate.isTagged(failed.reason, "LoadFailed"))
    assert.deepEqual(loaded, [{ "4y0Mvp": "Gauta" }, { "4y0Mvp": "Gauta" }, { "4y0Mvp": "Gauta" }])
    assert.equal(calls, 2)
  })

  it("falls back to source when an outdated catalog lacks an enum branch or hash matches Object.prototype", async () => {
    await withRecord(preload("es-ES"), {
      "es-ES": { media: { photo: "una foto" } }
    })
    const t = compiledFbs("es-ES")
    const source = { photo: "a photo", audio: "an audio" }
    assert.equal(t._(source, [t._enum("photo")], { hk: "media" }), "una foto")
    assert.equal(t._(source, [t._enum("audio")], { hk: "media" }), "an audio")
    // Prototype keys on catalogs or tables never resolve to Object.prototype members.
    assert.equal(t._("Fallback", null, { hk: "toString" }), "Fallback")
    assert.equal(
      t._({ photo: "a photo" }, [[["__proto__", "photo"], null]], { hk: "other" }),
      "a photo"
    )
  })

  it("deduplicates English possessives across multiple tokens in the same message", () => {
    const t = compiledFbs("en-US")
    assert.equal(
      t._("{a}'s and {b}'s", [t._param("a", "James's"), t._param("b", "Chris's")], {
        hk: "possessives"
      }),
      "James's and Chris's"
    )
  })

  it("handles case-insensitive q params, rejects out-of-range q values, and canonicalizes fallback keys", () => {
    assert.deepEqual(
      parseAcceptLanguage("fr;Q=0.5, de;q=0.9, evil;q=Infinity, big;q=2, neg;q=-0.1, en;q=1"),
      ["en", "de", "fr"]
    )
    assert.deepEqual(
      localeFallbackChain(tag("de-DE"), {
        fallbackLocales: { de_de: [tag("fr-FR")] }
      }).slice(0, 5),
      [tag("de-DE"), tag("de-Latn-DE"), tag("de-Latn"), tag("de"), tag("fr-FR")]
    )
    assert.equal(localeHierarchy(tag("en-US-u-ca-gregory"))[1], tag("en-US"))
    const zero = new BoundedCache<string, number>(0)
    assert.equal(zero.set("a", 1), 1)
    assert.equal(zero.size, 0)
  })

  it("switches LocaleProvider to a non-default sourceLocale even when en-US is preloaded", () =>
    Effect.gen(function* () {
      yield* preload("en-US").pipe(
        Effect.provide(Catalogs.fromRecord({ "en-US": { "4y0Mvp": "Inbox" } }))
      )
      const FrenchSourceApp = App.pipe(
        Component.provide(I18nConfig.layer({ sourceLocale: "fr-FR" }))
      )
      const play = yield* HtmlPlay.make(FrenchSourceApp, {})
      yield* play.expect(Locator.tag("section")).toHaveAttribute("lang", "fr-FR")
    }).pipe(
      Effect.scoped,
      Effect.provide(Catalogs.fromRecord({}).pipe(Layer.provideMerge(TestHost.layer()))),
      Effect.runPromise
    ))
})

describe("list", () => {
  it("joins every length in order, with each delimiter and conjunction", () => {
    const { list } = runtime({ locale: tag("en-US") })
    const names = ["a", "b", "c", "d", "e", "f", "g"]
    for (let n = 2; n <= names.length; n++) {
      const items = names.slice(0, n)
      const head = items.slice(0, -1)
      const last = items.at(-1)
      assert.equal(list(items), `${head.join(", ")} and ${last}`)
      assert.equal(list(items, "or", "semicolon"), `${head.join("; ")} or ${last}`)
      assert.equal(list(items, "none", "bullet"), items.join(" • "))
    }
    assert.equal(list(["a", null, "", 2, undefined, "c"]), "a, 2 and c")
    assert.equal(list([]), "")
    assert.equal(list(["a"]), "a")
  })

  it("joins a long list without rescanning it for every item", () => {
    const items = Array.from({ length: 40_000 }, () => "ab")
    const expected = `${items.slice(1).join(", ")} and ab`
    for (const locale of ["en-US", "tr-TR"]) {
      const started = performance.now()
      assert.ok(runtime({ locale: tag(locale) }).list(items) === expected)
      assert.ok(performance.now() - started < 3000, locale)
    }
  })
})
