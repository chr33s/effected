import assert from "node:assert/strict"
import { afterEach, describe, it } from "node:test"
import { Effect, Layer } from "effect"
import {
  Catalogs,
  I18n,
  configure,
  hasCatalog,
  negotiateLocale,
  parseAcceptLanguage,
  preload,
  registerCatalog,
  resetRegistry,
  runtime
} from "../src/index.ts"
import type { FbteeRuntime } from "../src/index.ts"
import compiled from "./fixtures/compiled/de-DE.json" with { type: "json" }

const de = compiled["de-DE"]

const strings = (locale: string, n: number) => {
  const { fbs }: FbteeRuntime = runtime({ locale })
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

afterEach(resetRegistry)

describe("runtime", () => {
  it("renders source strings with no catalog", () => {
    assert.deepEqual(strings("en-US", 1), {
      heading: "Inbox",
      hello: "Hello Ada!",
      count: "You have 1 unread message."
    })
    assert.equal(strings("en-US", 1200).count, "You have 1,200 unread messages.")
  })

  it("translates from a registered catalog, with plurals and locale number formats", () => {
    registerCatalog("de-DE", de)
    assert.deepEqual(strings("de-DE", 1), {
      heading: "Posteingang",
      hello: "Hallo Ada!",
      count: "Du hast 1 ungelesene Nachricht."
    })
    assert.equal(strings("de-DE", 1200).count, "Du hast 1.200 ungelesene Nachrichten.")
  })

  it("falls back through parents (de-CH → de-DE is not a parent, de is)", () => {
    registerCatalog("de", de)
    assert.equal(strings("de-CH", 2).heading, "Posteingang")
  })

  it("reports each missing message once and falls back to the source", () => {
    const missing: Array<string> = []
    configure({ onMissingTranslation: ({ locale }) => missing.push(locale) })
    assert.equal(strings("fr-FR", 2).heading, "Inbox")
    strings("fr-FR", 2)
    // three messages, rendered twice: reported once each
    assert.deepEqual(missing, ["fr-FR", "fr-FR", "fr-FR"])
  })

  it("throws for uncompiled calls", () => {
    // A binding not named fbs/fbt is invisible to the compiler.
    const translate = runtime({ locale: "en-US" }).fbs
    assert.throws(() => translate("x", "y"), /must be compiled/)
  })
})

// Hand-written compiled calls (bound to a name the compiler ignores), so the
// test controls the hash and the catalog.
const saw = (locale: string, name: string) => {
  const t = runtime({ locale }).fbs
  return t._("I saw {name}.", [t._param("name", name)], { hk: "saw" })
}

describe("phonological rewrites", () => {
  it("resolves Turkish suffix shorthand against the substituted value", () => {
    registerCatalog("tr-TR", { saw: "{name}'(y)i gördüm." })
    assert.equal(saw("tr-TR", "Ahmet"), "Ahmet'i gördüm.")
    assert.equal(saw("tr-TR", "Ayşe"), "Ayşe'yi gördüm.")
    assert.equal(saw("tr-TR", "Ali"), "Ali'yi gördüm.")
    assert.equal(saw("tr-TR", "Oğuz"), "Oğuz'u gördüm.")
    // the language alone finds the regional rules
    registerCatalog("tr", { saw: "{name}'(y)i gördüm." })
    assert.equal(saw("tr", "Ahmet"), "Ahmet'i gördüm.")
  })

  it("leaves locales without rules untouched and strips token markers", () => {
    registerCatalog("fr-FR", { saw: "J'ai vu {name}." })
    assert.equal(saw("fr-FR", "Ahmet"), "J'ai vu Ahmet.")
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
})

describe("I18n service", () => {
  it("preloads catalogs and provides a translator to Effect code", () => {
    const catalogs = Catalogs.fromRecord({ "de-DE": compiled })
    const heading = Effect.gen(function* () {
      const { fbs }: FbteeRuntime = yield* I18n
      return fbs("Inbox", "Inbox page heading")
    }).pipe(Effect.provide(I18n.layer({ locale: "de-DE" }).pipe(Layer.provide(catalogs))))
    return Effect.runPromise(heading).then((text) => assert.equal(text, "Posteingang"))
  })

  it("fails preload for an unknown locale", async () => {
    const exit = await Effect.runPromiseExit(
      preload("ja-JP").pipe(Effect.provide(Catalogs.fromRecord({ "de-DE": de })))
    )
    assert.equal(exit._tag, "Failure")
    assert.equal(hasCatalog("ja-JP"), false)
  })
})
