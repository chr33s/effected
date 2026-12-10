import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Effect, Layer, Predicate, Schema } from "effect"
import {
  Catalogs,
  I18n,
  I18nConfig,
  LocaleTag,
  isPreloaded,
  negotiateLocale,
  parseAcceptLanguage,
  preload,
  runtime
} from "../src/index.ts"
import type { FbteeRuntime } from "../src/index.ts"
import compiled from "./fixtures/compiled/de-DE.json" with { type: "json" }

// Preloaded catalogs are process-wide, so each test preloads its own locales.
const tag = Schema.decodeSync(LocaleTag)
const de = compiled["de-DE"]

/** Preload `locale` from `record`, as a server entry or a test does before rendering. */
const preloadFrom = (
  locale: string,
  record: Readonly<Record<string, Schema.Json>>,
  config: Layer.Layer<never> = Layer.empty
) =>
  Effect.runPromise(
    preload(locale).pipe(Effect.provide(Layer.merge(Catalogs.fromRecord(record), config)))
  )

const strings = (locale: string, n: number) => {
  const { fbs }: FbteeRuntime = runtime({ locale: tag(locale) })
  return {
    heading: fbs("Inbox", "Inbox page heading"),
    hello: fbs("Hello " + fbs.param("name", "Ada") + "!", "Greeting with the viewer name"),
    count: fbs(
      "You have " +
        fbs.plural("unread message", n, {
          many: "unread messages",
          showCount: "yes",
          name: "count"
        }) +
        ".",
      "Unread message count in the inbox"
    )
  }
}

describe("runtime", () => {
  it("renders source strings with no catalog", () => {
    assert.deepEqual(strings("en-US", 1), {
      heading: "Inbox",
      hello: "Hello Ada!",
      count: "You have 1 unread message."
    })
    assert.equal(strings("en-US", 1200).count, "You have 1,200 unread messages.")
  })

  it("translates from a preloaded catalog, with plurals and locale number formats", async () => {
    await preloadFrom("de-DE", { "de-DE": de })
    assert.deepEqual(strings("de-DE", 1), {
      heading: "Posteingang",
      hello: "Hallo Ada!",
      count: "Du hast 1 ungelesene Nachricht."
    })
    assert.equal(strings("de-DE", 1200).count, "Du hast 1.200 ungelesene Nachrichten.")
  })

  it("falls back through parents (de-CH → de-DE is not a parent, de is)", async () => {
    await preloadFrom("de-CH", { de, "de-DE": { "4y0Mvp": "wrong" } })
    assert.equal(strings("de-CH", 2).heading, "Posteingang")
  })

  it("reports each missing message once to the I18nConfig hook and falls back to the source", async () => {
    const missing: Array<string> = []
    await preloadFrom(
      "fr-FR",
      { "fr-FR": {} },
      I18nConfig.layer({ onMissingTranslation: ({ locale }) => missing.push(locale) })
    )
    assert.equal(strings("fr-FR", 2).heading, "Inbox")
    strings("fr-FR", 2)
    // three messages, rendered twice: reported once each
    assert.deepEqual(missing, ["fr-FR", "fr-FR", "fr-FR"])
  })

  it("throws for uncompiled calls", () => {
    // A binding not named fbs/fbt is invisible to the compiler.
    const translate = runtime({ locale: tag("en-US") }).fbs
    assert.throws(() => translate("x", "y"), /must be compiled/)
  })
})

// Hand-written compiled calls, under a name the compiler ignores.
const saw = (locale: string, name: string) => {
  const t = runtime({ locale: tag(locale) }).fbs
  return t._("I saw {name}.", [t._param("name", name)], { hk: "saw" })
}

describe("phonological rewrites", () => {
  it("resolves Turkish suffix shorthand against the substituted value", async () => {
    await preloadFrom("tr-TR", { "tr-TR": { saw: "{name}'(y)i gördüm." } })
    assert.equal(saw("tr-TR", "Ahmet"), "Ahmet'i gördüm.")
    assert.equal(saw("tr-TR", "Ayşe"), "Ayşe'yi gördüm.")
    assert.equal(saw("tr-TR", "Ali"), "Ali'yi gördüm.")
    assert.equal(saw("tr-TR", "Oğuz"), "Oğuz'u gördüm.")
    // the language alone finds the regional rules
    await preloadFrom("tr", { tr: { saw: "{name}'(y)i gördüm." } })
    assert.equal(saw("tr", "Ahmet"), "Ahmet'i gördüm.")
  })

  it("leaves locales without rules untouched and strips token markers", async () => {
    await preloadFrom("fr-BE", { "fr-BE": { saw: "J'ai vu {name}." } })
    assert.equal(saw("fr-BE", "Ahmet"), "J'ai vu Ahmet.")
    assert.equal(saw("en-US", "Ada"), "I saw Ada.")
  })
})

describe("locale negotiation", () => {
  it("parses Accept-Language and picks the best available", () => {
    const requested = parseAcceptLanguage("fr-CH, de;q=0.9, en;q=0.8")
    assert.deepEqual(requested, ["fr-CH", "de", "en"])
    assert.equal(negotiateLocale(requested, ["en-US", "de-DE"], "en-US"), "de-DE")
    assert.equal(negotiateLocale(["pt-BR"], ["en-US", "de-DE"], "en-US"), "en-US")
  })

  it("returns matches in canonical form", () => {
    assert.equal(negotiateLocale(["de-de"], ["de_DE"], null), "de-DE")
  })
})

describe("I18n service", () => {
  it("loads catalogs and provides a translator to Effect code", () => {
    const heading = Effect.gen(function* () {
      const { fbs }: FbteeRuntime = yield* I18n
      return fbs("Inbox", "Inbox page heading")
    }).pipe(
      Effect.provide(
        I18n.layer({ locale: "nl-NL" }).pipe(
          Layer.provide(Catalogs.fromRecord({ "nl-NL": { "4y0Mvp": "Postvak IN" } }))
        )
      )
    )
    return Effect.runPromise(heading).then((text) => assert.equal(text, "Postvak IN"))
  })

  it("layerSource provides the source-locale translator", () =>
    Effect.gen(function* () {
      const { fbs, locale }: FbteeRuntime = yield* I18n
      assert.equal(locale, "en-US")
      assert.equal(fbs("Inbox", "Inbox page heading"), "Inbox")
    }).pipe(Effect.provide(I18n.layerSource), Effect.runPromise))

  it("fails preload for an unknown locale with NotFound", async () => {
    const error = await Effect.runPromise(
      preload("ja-JP").pipe(Effect.flip, Effect.provide(Catalogs.fromRecord({ "de-DE": de })))
    )
    assert.ok(Predicate.isTagged(error.reason, "NotFound"))
    assert.equal(isPreloaded(tag("ja-JP")), false)
  })
})
