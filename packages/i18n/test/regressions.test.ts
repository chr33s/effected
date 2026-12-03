import assert from "node:assert/strict"
import { afterEach, describe, it } from "node:test"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { HtmlPlay, HtmlScene } from "@effect/ui/html/testing"
import { Locator, TestHost } from "@effect/ui/testing"
import { Effect, Layer, Schema } from "effect"
import {
  Catalogs,
  GenderConst,
  I18n,
  LocaleKey,
  availableLocaleChain,
  configure,
  hasCatalog,
  negotiateLocale,
  parseAcceptLanguage,
  preloadConfigured,
  registerCatalog,
  resetRegistry,
  restoreLocaleState,
  runtime
} from "../src/index.ts"
import type { FbteeRuntime } from "../src/index.ts"
import { App } from "./fixtures/App.ts"
import compiled from "./fixtures/compiled/de-DE.json" with { type: "json" }

afterEach(resetRegistry)

const de = compiled["de-DE"]
const heading = (locale: string) => {
  const { fbs }: FbteeRuntime = runtime({ locale })
  return fbs("Inbox", "Inbox page heading")
}
// Hand-written compiled calls under a name the compiler ignores.
const compiledFbs = (locale = "en-US") => runtime({ locale }).fbs
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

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

describe("review regressions", () => {
  it("keeps callable builders (h.br) as elements in rich fbt", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Break, {})
      s.shared(LocaleKey, { locale: "en-US", gender: "unknown", pending: null })
        .expect(Locator.tag("br"))
        .toExist()
        .expect(Locator.tag("p"))
        .toHaveText("Linenext")
    }).pipe(Effect.scoped, Effect.runSync))

  it("treats prototype names and invalid tags as unloaded, and never throws on them", () => {
    assert.equal(hasCatalog("constructor"), false)
    assert.equal(hasCatalog("__proto__"), false)
    assert.equal(hasCatalog("toString"), false)
    const t = compiledFbs("constructor")
    assert.equal(
      t._({ "*": "{n} items", _1: "1 item" }, [t._plural(2, "n")], { hk: "x" }),
      "2 items"
    )
  })

  it("refuses an invalid requested locale", () =>
    Effect.gen(function* () {
      configure({ catalogs: Catalogs.record({ "de-DE": compiled }) })
      const play = yield* HtmlPlay.make(App, { initialLocale: "__proto__" })
      yield* play.expect(Locator.tag("section")).toHaveAttribute("lang", "en-US")
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise))

  it("counts a locale loaded through its parent or another spelling", async () => {
    configure({ catalogs: Catalogs.record({ de: compiled }) })
    await run(preloadConfigured("de-CH"))
    assert.equal(hasCatalog("de-CH"), true)
    assert.equal(heading("de-CH"), "Posteingang")
    resetRegistry()
    registerCatalog("de_DE", de)
    assert.equal(hasCatalog("de-DE"), true)
    assert.equal(heading("de-DE"), "Posteingang")
  })

  it("renders a preloaded parent-served locale on the first render", () =>
    Effect.gen(function* () {
      configure({ catalogs: Catalogs.record({ de: compiled }) })
      yield* preloadConfigured("de-CH")
      const play = yield* HtmlPlay.make(App, { initialLocale: "de-CH" })
      yield* play.expect(Locator.tag("h1")).toHaveText("Posteingang")
      yield* play.expect(Locator.tag("section")).toHaveAttribute("lang", "de-CH")
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise))

  it("preloads configured fallback locales", async () => {
    configure({
      fallbackLocales: { "pt-BR": ["de-DE"] },
      catalogs: Catalogs.record({ "de-DE": compiled })
    })
    await run(preloadConfigured("pt-BR"))
    assert.equal(hasCatalog("pt-BR"), true)
    assert.equal(heading("pt-BR"), "Posteingang")
  })

  it("unwraps a single-locale file served under another name, and picks from multi-locale files", async () => {
    configure({ catalogs: Catalogs.record({ de: compiled }) })
    await run(preloadConfigured("de"))
    assert.equal(heading("de"), "Posteingang")

    const both = { "de-DE": de, "fr-FR": { "4y0Mvp": "Boîte de réception" } }
    const source = Catalogs.record({ "fr-FR": both, ja: both })
    assert.deepEqual(await run(source.load("fr-FR")), { "4y0Mvp": "Boîte de réception" })
    const missing = await Effect.runPromiseExit(source.load("ja"))
    assert.equal(missing._tag, "Failure")
  })

  it("resolves I18n.layer's translator when the layer builds", async () => {
    const layer = I18n.layer({ locale: "fr-FR" })
    const missing: Array<string> = []
    configure({
      catalogs: Catalogs.record({ "fr-FR": { other: "x" } }),
      onMissingTranslation: ({ locale }) => missing.push(locale)
    })
    await run(
      Effect.gen(function* () {
        const { fbs }: FbteeRuntime = yield* I18n
        fbs("Inbox", "Inbox page heading")
      }).pipe(Effect.provide(layer.pipe(Layer.provide(Catalogs.layerConfigured))))
    )
    assert.deepEqual(missing, ["fr-FR"])
  })

  it("matches script-explicit and script-implicit spellings without crossing scripts", () => {
    assert.deepEqual(availableLocaleChain("zh-Hant-TW", ["zh-HK", "zh-TW"]), ["zh-TW"])
    assert.equal(negotiateLocale(["zh-Hant-TW"], ["zh-HK", "zh-TW"], "en-US"), "zh-TW")
    assert.deepEqual(availableLocaleChain("zh-Hans-CN", ["zh-CN"]), ["zh-CN"])
    assert.deepEqual(availableLocaleChain("zh-TW", ["zh-Hant-TW"]), ["zh-Hant-TW"])
    assert.deepEqual(availableLocaleChain("zh-Hans-TW", ["zh-TW"]), [])
    registerCatalog("zh-TW", { "4y0Mvp": "收件匣" })
    assert.equal(heading("zh-Hant-TW"), "收件匣")
  })

  it("saves history so a restore resumes loading instead of dropping it", () => {
    configure({ sourceLocale: "en-US" })
    assert.deepEqual(restoreLocaleState({ locale: "en-US", gender: "unknown", pending: "de-DE" }), {
      locale: "en-US",
      gender: "unknown",
      pending: "de-DE"
    })
    assert.deepEqual(restoreLocaleState({ locale: "de-DE", gender: "female", pending: null }), {
      locale: "en-US",
      gender: "female",
      pending: "de-DE"
    })
    assert.deepEqual(restoreLocaleState({ locale: "en-US", gender: "unknown", pending: null }), {
      locale: "en-US",
      gender: "unknown",
      pending: null
    })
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

  it("resolves lookups without renegotiating locales each time", () => {
    for (const tag of [
      "de-DE",
      "fr-FR",
      "es-ES",
      "it-IT",
      "ja-JP",
      "ko-KR",
      "nl-NL",
      "pt-PT",
      "sv-SE",
      "da-DK"
    ]) {
      registerCatalog(tag, { other: "x" })
    }
    const t = compiledFbs("de-AT")
    const start = performance.now()
    for (let i = 0; i < 20_000; i++) {
      t._("Inbox", null, { hk: "4y0Mvp" })
    }
    assert.ok(performance.now() - start < 250, "20k lookups should take well under 250ms")
  })
})
