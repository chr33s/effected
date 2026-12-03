import { afterEach, describe, it } from "node:test"
import { HtmlLocator, HtmlPlay, HtmlScene } from "@effect/ui/html/testing"
import { Locator, TestHost } from "@effect/ui/testing"
import { Effect } from "effect"
import {
  Catalogs,
  LocaleKey,
  LocaleProviderMessage,
  configure,
  registerCatalog,
  resetRegistry
} from "../src/index.ts"
import compiled from "./fixtures/compiled/de-DE.json" with { type: "json" }
import { App } from "./fixtures/App.ts"
import { Inbox } from "./fixtures/Inbox.ts"

afterEach(resetRegistry)

const en = { locale: "en-US", gender: "unknown", pending: null } as const
const de = { locale: "de-DE", gender: "unknown", pending: null } as const

describe("reader", () => {
  it("re-renders in the shared locale", () => {
    registerCatalog("de-DE", compiled["de-DE"])
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Inbox, { name: "Ada", unread: 3 })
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
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("asks the provider to switch", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Inbox, { name: "Ada", unread: 1 })
      s.shared(LocaleKey, en)
      s.click(HtmlLocator.role("button", { name: "Switch to German" })).sent(
        LocaleKey,
        LocaleProviderMessage.RequestedLocale({ locale: "de-DE" })
      )
    }).pipe(Effect.scoped, Effect.runSync)
  })
})

const withCatalogs = () => configure({ catalogs: Catalogs.record({ "de-DE": compiled }) })
const heading = Locator.tag("h1")
const switchButton = HtmlLocator.role("button", { name: "Switch to German" })

describe("LocaleProvider", () => {
  it("loads the catalog on request and switches every reader", () =>
    Effect.gen(function* () {
      withCatalogs()
      const play = yield* HtmlPlay.make(App, {})
      yield* play.expect(heading).toHaveText("Inbox")
      yield* play.click(switchButton)
      yield* play.expect(heading).toHaveText("Posteingang")
      yield* play.expect(Locator.text("Du hast 2 ungelesene Nachrichten.")).toExist()
      yield* play.expect(Locator.tag("section")).toHaveAttribute("lang", "de-DE")
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise))

  it("stays put when a catalog is missing", () =>
    Effect.gen(function* () {
      configure({ catalogs: Catalogs.record({}) })
      const play = yield* HtmlPlay.make(App, {})
      yield* play.click(switchButton)
      yield* play.expect(heading).toHaveText("Inbox")
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise))

  it("starts in a seeded locale, loading it first", () =>
    Effect.gen(function* () {
      withCatalogs()
      const play = yield* HtmlPlay.make(App, { initialLocale: "de-DE" })
      yield* play.expect(heading).toHaveText("Posteingang")
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise))
})
