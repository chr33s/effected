import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { HtmlLocator, HtmlPlay, HtmlScene } from "effect/ui/html/testing"
import { Component } from "effect/ui"
import { Locator, TestHost } from "effect/ui/testing"
import { Effect, Layer, Predicate, Schema } from "effect"
import {
  Catalogs,
  I18nConfig,
  LocaleKey,
  LocaleProviderMessage,
  LocaleTag,
  preload
} from "../src/index.ts"
import compiled from "./fixtures/compiled/de-DE.json" with { type: "json" }
import { App } from "./fixtures/App.ts"
import { Inbox } from "./fixtures/Inbox.ts"

// Preloaded catalogs are process-wide, so each test loads its own locale.
const tag = Schema.decodeSync(LocaleTag)
const german = tag("de-DE")
const en = { locale: tag("en-US"), gender: "unknown", pending: null } as const
const de = { locale: german, gender: "unknown", pending: null } as const

describe("reader", () => {
  it("re-renders in the shared locale", () =>
    Effect.gen(function* () {
      yield* preload("de-DE")
      const s = yield* HtmlScene.make(Inbox, { name: "Ada", unread: 3, switchTo: german })
      s.shared(LocaleKey, en)
        .expect(Locator.tag("h1"))
        .toHaveText("Inbox")
        .expect(Locator.text("You have 3 unread messages."))
        .toExist()
      s.shared(LocaleKey, de)
        .expect(Locator.tag("h1"))
        .toHaveText("Posteingang")
        .expect(Locator.text("Hallo Ada!"))
        .toExist()
        // rich fbt: the translated link stays a live element inside the sentence
        .expect(Locator.text("Anleitung"))
        .toHaveAttribute("href", "/help")
        .expect(Locator.tag("p"))
        .toHaveCount(3)
        .expect(Locator.tag("section"))
        .toHaveAttribute("lang", "de-DE")
    }).pipe(
      Effect.scoped,
      Effect.provide(Catalogs.fromRecord({ "de-DE": compiled })),
      Effect.runPromise
    ))

  it("asks the provider to switch", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Inbox, { name: "Ada", unread: 1, switchTo: german })
      s.shared(LocaleKey, en)
      s.click(HtmlLocator.role("button", { name: "Switch to German" })).sent(
        LocaleKey,
        LocaleProviderMessage.RequestedLocale({ locale: german })
      )
    }).pipe(Effect.scoped, Effect.runSync)
  })
})

const heading = Locator.tag("h1")
const section = Locator.tag("section")
const switchButton = HtmlLocator.role("button", { name: "Switch to German" })

/** The host beneath the test's `Catalogs`, so loads run on the host's scheduler. */
const withCatalogs = (catalogs: Layer.Layer<Catalogs>) =>
  Effect.provide(catalogs.pipe(Layer.provideMerge(TestHost.layer())))

describe("LocaleProvider", () => {
  it("loads the requested locale from Catalogs and switches every reader", () => {
    const loads: Array<string> = []
    const catalogs = Catalogs.fromLoader(["de-AT"], (locale) => {
      loads.push(locale)
      return Promise.resolve(compiled)
    })
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(App, { switchTo: tag("de-AT") })
      yield* play.expect(heading).toHaveText("Inbox")
      yield* play.click(switchButton)
      yield* play.expect(heading).toHaveText("Posteingang")
      yield* play.expect(Locator.text("Du hast 2 ungelesene Nachrichten.")).toExist()
      yield* play.expect(section).toHaveAttribute("lang", "de-AT")
      assert.deepEqual(loads, ["de-AT"])
    }).pipe(Effect.scoped, withCatalogs(catalogs), Effect.runPromise)
  })

  it("stays put when a catalog is missing, and says so", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(App, { switchTo: tag("de-CH") })
      yield* play.click(switchButton)
      yield* play.expect(heading).toHaveText("Inbox")
      yield* play.expect(section).toHaveAttribute("lang", "en-US")
      const [failed] = play.root.emitted
      assert.equal(failed?.locale, "de-CH")
      assert.ok(Predicate.isTagged(failed?.error.reason, "NotFound"))
    }).pipe(Effect.scoped, withCatalogs(Catalogs.fromRecord({})), Effect.runPromise))

  it("reports a loader failure with its cause instead of as a missing catalog", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(App, { switchTo: tag("de-LI") })
      yield* play.click(switchButton)
      yield* play.expect(heading).toHaveText("Inbox")
      const [failed] = play.root.emitted
      const reason = failed?.error.reason
      assert.ok(Predicate.isTagged(reason, "LoadFailed"))
      assert.ok(reason.cause instanceof Error)
      assert.equal(reason.cause.message, "offline")
    }).pipe(
      Effect.scoped,
      withCatalogs(Catalogs.fromLoader(["de-LI"], () => Promise.reject(new Error("offline")))),
      Effect.runPromise
    ))

  it("loads under the I18nConfig provided to the component", () =>
    Effect.gen(function* () {
      const RomanshApp = App.pipe(
        Component.provide(I18nConfig.layer({ fallbackLocales: { "rm-CH": ["de-DE"] } }))
      )
      const play = yield* HtmlPlay.make(RomanshApp, { switchTo: tag("rm-CH") })
      yield* play.click(switchButton)
      yield* play.expect(heading).toHaveText("Posteingang")
      yield* play.expect(section).toHaveAttribute("lang", "rm-CH")
    }).pipe(
      Effect.scoped,
      withCatalogs(Catalogs.fromRecord({ "de-DE": compiled })),
      Effect.runPromise
    ))

  it("starts in a seeded locale, loading it first", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(App, { initialLocale: tag("de-LU") })
      yield* play.expect(heading).toHaveText("Posteingang")
      yield* play.expect(section).toHaveAttribute("lang", "de-LU")
    }).pipe(Effect.scoped, withCatalogs(Catalogs.fromRecord({ de: compiled })), Effect.runPromise))

  it("shows the source locale I18nConfig sets, with no prop to keep in sync", () =>
    Effect.gen(function* () {
      const FrenchSourceApp = App.pipe(
        Component.provide(I18nConfig.layer({ sourceLocale: "fr-FR" }))
      )
      const play = yield* HtmlPlay.make(FrenchSourceApp, {})
      yield* play.expect(section).toHaveAttribute("lang", "fr-FR")
      const seeded = yield* HtmlPlay.make(FrenchSourceApp, { initialLocale: tag("fr-FR") })
      yield* seeded.expect(section).toHaveAttribute("lang", "fr-FR")
      assert.deepEqual([...play.root.emitted, ...seeded.root.emitted], [])
    }).pipe(Effect.scoped, withCatalogs(Catalogs.fromRecord({})), Effect.runPromise))
})
