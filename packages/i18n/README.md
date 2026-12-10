# @chr33s/effected-i18n

Native i18n for [Effect](https://effect.website) and its built-in UI framework, `effect/ui`, with no React. It keeps [fbtee](https://github.com/nkzw-tech/fbtee)'s authoring model and toolchain: you write strings inline with descriptions, `@nkzw/fbtee-compiler` collects and compiles them, and `fbtee translate` builds the catalogs. This package replaces fbtee's React runtime with:

- a small runtime that executes the compiler's output (`fbs._(…)`),
- a headless `LocaleProvider` that shares the locale through `effect/ui` shared state,
- an Effect `Catalogs` service for loading catalogs, an `I18nConfig` reference for the source locale and fallbacks, and an `I18n` service for code outside views.

```sh
npm install @chr33s/effected-i18n effect
npm install -D @nkzw/fbtee-compiler @nkzw/vite-plugin-fbtee
```

## Writing strings

A component reads the nearest provider with `LocaleKey`, then resolves a translator for that locale. Annotate the destructured binding as `FbteeRuntime<Message>`, where `Message` is the component's message type. The compiler only rewrites bindings it can trace to `fbs`/`fbt`, and that type annotation is how it traces them.

```ts
import { Html } from "effect/ui/html"
import { type FbteeRuntime, LocaleKey, runtime } from "@chr33s/effected-i18n"

const InboxMessage = UiSchema.TaggedEnum({ ClickedHelp: {} })
type InboxMessage = typeof InboxMessage.Type

export const Inbox = Html.component({
  name: "Inbox",
  props: Schema.Struct({ name: Schema.String, unread: Schema.Finite }),
  model: Schema.Null,
  message: InboxMessage,
  reads: { locale: LocaleKey }
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { fbs, fbt }: FbteeRuntime<InboxMessage> = runtime(h.reads.locale)
    return h.section(
      h.h1(fbs("Inbox", "Inbox page heading")),
      h.p(fbs("Hello " + fbs.param("name", h.props.name) + "!", "Greeting with the viewer name")),
      h.p(
        fbs(
          "You have " +
            fbs.plural("unread message", h.props.unread, {
              many: "unread messages",
              showCount: "yes"
            }) +
            ".",
          "Unread message count"
        )
      ),
      // fbt keeps effect/ui content as params, so translators can move the link
      h.p(
        fbt(
          "Read the " +
            fbt.param("link", h.a.attr("href", "/help").children(fbs("guide", "Link label"))) +
            ".",
          "Help sentence; the param is a link"
        )
      )
    )
  }
})
```

- `fbs` returns a `string`. Use it for text, attributes, `aria-*` and titles.
- `fbt` returns a `string`, or an array of strings and view content when a param is an element. Elements passed to `fbt.param` must send the `Message` named in `FbteeRuntime<Message>`; content sending another component's messages fails to compile. A component that only uses `fbs` can write `FbteeRuntime` with no type argument.
- Substituted values go through the message locale's phonological rewrites, so translator shorthand resolves against the value: Turkish `{name}'(y)i` gives "Ahmet'i" and "Ayşe'yi". Rules are included for ar, bg, ca, da, de, en, es, nb, sk, sv and tr.
- `param`, `plural`, `enum`, `name`, `pronoun`, `list` and `sameParam` work as they do in fbtee.
- Library components (a kit's "Close" label, for example) can read `{ owner: LocaleKey, optional: true }`. `runtime(undefined)` returns the `en-US` source translator, so the component renders untranslated instead of failing.
- Locales are `LocaleTag`s: a branded string the `LocaleTag` schema decodes, canonicalising through `Intl` (`de_de` → `de-DE`) and rejecting anything that isn't BCP 47. `LocaleState`, the provider's props, messages and events all use it, so build one with `Schema.decodeSync(LocaleTag)("de-DE")`, or take it from `negotiateLocale`.

## Owning the locale

`LocaleProvider` is a headless owner. It loads catalogs from the `Catalogs` service, so it requires `Catalogs`: provide it on the component that renders the provider, along with `I18nConfig` if the defaults (`en-US` source strings, no extra fallbacks) don't fit. Put the app inside the provider's `view` closure:

```ts
import { Catalogs, I18nConfig, LocaleProvider } from "@chr33s/effected-i18n"
import { Component } from "effect/ui"

const locales = ["en-US", "de-DE", "ja-JP"]

export const App = Html.component({ name: "App", props: AppProps, model: Schema.Null, message: AppMessage })
  .make({
    init: () => null,
    update: …,
    view: (h) =>
      LocaleProvider(h, {
        props: { initialLocale: h.props.locale },
        onEmit: {
          Switched: ({ locale }) => AppMessage.SwitchedLocale({ locale }), // persist it
          Failed: ({ error }) => AppMessage.FailedSwitchingLocale({ reason: error.reason._tag })
        },
        view: () => Shell(h, {})
      })
  })
  .pipe(
    Component.provide([
      Catalogs.fromLoader(locales, (locale) => import(`./translations/${locale}.json`).then((m) => m.default)),
      I18nConfig.layer({ fallbackLocales: { "pt-BR": ["pt-PT"] } })
    ])
  )
```

Any reader can request a switch:

```ts
update: ($, { locale }) => $.send(LocaleKey, LocaleProviderMessage.RequestedLocale({ locale }))
```

The provider loads the locale's catalog plus its parents and configured fallbacks (`de-CH` also loads `de`). It keeps rendering the old locale until the load finishes, then switches every reader in a single render and emits `Switched`. If the load fails it emits `Failed` with a `CatalogError` and stays on the current locale; `error.reason` says why: `NotFound`, `LoadFailed` (with the loader's `cause`) or `Malformed` (with the schema issue). The shared value is `{ locale, gender, pending }`, so a language picker can show a pending state.

Loading runs as a Subscription keyed on `pending`, so it follows the Model: a newer request replaces an older load, and a Model restored from history (even into a fresh document) loads its locale again. Its source is the `Catalogs` service, so a test provides `Catalogs.fromRecord(...)` instead of a real loader.

The source locale comes only from `I18nConfig`. `init` is synchronous and can't read it, so a Subscription does and sends it in as a message; until then, a locale that isn't preloaded shows as `en-US`. Subscriptions don't run on the server, so preload the initial locale (the source locale included) before a server render.

## Effect code, server and hydration

```ts
// A Command body, an email, an HTTP handler
const { fbs }: FbteeRuntime = yield * I18n
// Provide it per request: loads the catalogs, then serves the translator
Effect.provide(
  I18n.layer({ locale: negotiateLocale(parseAcceptLanguage(header), locales, "en-US") }).pipe(
    Layer.provide(Catalogs.fromLoader(locales, load)) // Catalogs.fromRecord(...) in tests
  )
)
```

`I18n` is a required service: provide `I18n.layer`, or `I18n.layerSource` for the untranslated source strings in `I18nConfig.sourceLocale`. `I18n.layer` reads `I18nConfig` from its own context, so two requests with different configs never see each other's.

Before a server render, and before hydrating, run `preload(locale)` with `Catalogs` provided, so the first render is already translated and matches the server's output. Views are pure and synchronous, so the catalogs they translate from are kept in one module-level cache, written once and never changed. Entries are keyed by `I18nConfig` and resolved catalog chain, not by the requested tag, so tags served by the same catalogs (`de-AT`, `de-x-foo`, both from `de`) share one, their number is bounded by your catalogs and configs, and none is ever evicted. Extension and private-use subtags are dropped (`de-DE-u-nu-arab` translates and formats as `de-DE`). Concurrent requests share it safely; each request's locale lives in its component tree. `isPreloaded(locale)` tells you whether a locale is in it.

## Toolchain

- **Vite:** `@nkzw/vite-plugin-fbtee` (place it before other transforms).
- **Custom builds and tests:** `transformSync` from `@nkzw/fbtee-compiler`. See `test/fbtee-hooks.ts` for a Node loader hook.
- **Catalogs:**

  ```sh
  npx fbtee collect --src src
  npx fbtee prepare-translations --source-strings source_strings.json --output-dir translations --locales de-DE ja-JP
  npx fbtee translate --source-strings source_strings.json --translations 'translations/*.json' --output-dir src/translations
  ```

`Catalogs` takes catalogs as untrusted JSON and decodes them with the `Catalog` and `CatalogsByLocale` schemas, loading each locale at most once per Layer (concurrent loads share one fetch; a failed one is retried on the next load). It accepts the bare form or the `{ [locale]: catalog }` form that `fbtee translate` writes, including a file holding several locales (the requested one is picked) and a single-locale file served under a parent's name (`de` from a `de-DE` file). Locale keys are matched canonically, and `load` gets each locale spelled as you listed it, so file names like `de_DE.json` work.

## API

| Export                                                                                    | Purpose                                                     |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `LocaleProvider`, `LocaleKey`, `LocaleProviderMessage`, `LocaleProviderEvents`            | Owner of locale and gender, plus the key readers name       |
| `runtime<M>(state?)`                                                                      | Cached `FbteeRuntime<M>` for a shared `LocaleState`         |
| `Catalogs.fromRecord` / `Catalogs.fromLoader`                                             | `Catalogs` Layers over a record or a loader                 |
| `preload(locale)`, `isPreloaded(locale)`                                                  | Load a locale for views, eagerly (server, hydration, tests) |
| `I18nConfig`, `I18nConfig.layer({ sourceLocale, fallbackLocales, onMissingTranslation })` | Source locale, fallbacks and missing-translation hook       |
| `I18n`, `I18n.layer({ locale })`, `I18n.layerSource`                                      | Translator for Effect code outside views                    |
| `CatalogError` with `NotFound`, `InvalidLocale`, `LoadFailed`, `Malformed`                | Why a catalog didn't load                                   |
| `negotiateLocale`, `parseAcceptLanguage`, `localeFallbackChain`                           | Locale negotiation on `Intl.Locale`                         |
| `LocaleTag`, `canonicalLocale`, `localeHierarchy`                                         | Validate and canonicalize tags; parents and spellings       |
| `createRuntime`                                                                           | Low-level runtime over your own catalog store               |
| `Catalog`, `CatalogsByLocale`, `FbtTable`, `LocaleState`, `Gender`                        | Schemas                                                     |

## Notes

- There is no `<fbt>` JSX: `effect/ui` builds views with `h.*` calls, so strings use `fbs(...)` / `fbt(...)`.
- Legacy Facebook `xx_XX` locale codes aren't supported; use BCP 47 tags (`tr_TR` is still read as `tr-TR`).
- fbtee's Turkish rule table applies its generic fallbacks before the vowel-harmony rules, and fbtee 6 no longer marks substituted values, so most rules never match there. This port marks values as fbt did and orders the Turkish rules specific-first.
- The preloaded-catalog cache is process-wide and written once per locale, and there is no reset. Tests provide their own `Catalogs` and use a locale per test where they need a fresh load (`node --test` runs each file in its own process).
- Locale matching treats script-explicit and script-implicit spellings of one locale as equal (`zh-Hant-TW` and `zh-TW`, `zh-Hans-CN` and `zh-CN`), but never crosses scripts (`zh-Hans-TW` doesn't match `zh-TW`). Negotiating a bare language prefers its likely region (`en` → `en-US`, `es` → `es-ES`).
- Caches fed by client input (locale hierarchy, per-tag translators, plural rules, number formats, rewrite rules) are bounded and forget the least recently used entry, which is rebuilt on the next use, and `parseAcceptLanguage` reads at most 32 tags.
- `Story.make` doesn't accept headless components, so the provider is tested end to end with `HtmlPlay` (see `test/components.test.ts`).
