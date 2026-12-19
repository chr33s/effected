# @chr33s/effected-i18n

Native i18n for [Effect](https://effect.website) and `effect/ui`, with no React. Keeps [fbtee](https://github.com/nkzw-tech/fbtee)'s authoring model and toolchain (`@nkzw/fbtee-compiler`, `fbtee translate`) and replaces its React runtime with an Effect runtime, headless `LocaleProvider`, `Catalogs`, `I18nConfig`, and `I18n` services.

## Install

```sh
npm install @chr33s/effected-i18n effect
npm install -D @nkzw/fbtee-compiler @nkzw/vite-plugin-fbtee
```

## Writing strings

Annotate the destructured binding as `FbteeRuntime<Message>` so `@nkzw/fbtee-compiler` traces it:

```ts
import { Html } from "effect/ui/html"
import { type FbteeRuntime, LocaleKey, runtime } from "@chr33s/effected-i18n"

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
      h.p(fbs("Hello " + fbs.param("name", h.props.name) + "!", "Greeting")),
      h.p(
        fbt(
          "Read the " +
            fbt.param("link", h.a.attr("href", "/help").children(fbs("guide", "Link label"))) +
            ".",
          "Help sentence"
        )
      )
    )
  }
})
```

- `fbs` returns `string`; `fbt` allows `effect/ui` element params typed to `Message`.
- Supports `param`, `plural`, `enum`, `name`, `pronoun`, `list`, `sameParam`, and phonological rewrite rules (ar, bg, ca, da, de, en, es, nb, sk, sv, tr).
- Locales are validated BCP 47 `LocaleTag`s (`Schema.decodeSync(LocaleTag)("de-DE")`, or from `negotiateLocale`).
- Optional readers (`{ owner: LocaleKey, optional: true }`) receive `en-US` source strings via `runtime(undefined)`.

## Providing locale

```ts
import { Catalogs, I18nConfig, LocaleProvider } from "@chr33s/effected-i18n"
import { Component } from "effect/ui"

const locales = ["en-US", "de-DE", "ja-JP"]

export const App = Html.component({ name: "App", props: AppProps, model: Schema.Null, message: AppMessage })
  .make({
    init: () => null,
    update: ...,
    view: (h) =>
      LocaleProvider(h, {
        props: { initialLocale: h.props.locale },
        onEmit: {
          Switched: ({ locale }) => AppMessage.SwitchedLocale({ locale }),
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

Switch locale from any reader:

```ts
update: ($, { locale }) => $.send(LocaleKey, LocaleProviderMessage.RequestedLocale({ locale }))
```

`LocaleProvider` loads the locale plus parents/fallbacks, keeps rendering the previous locale while loading (`pending`), and emits `Switched` or `Failed` (`CatalogError`).

## Server, Effect code & hydration

```ts
const { fbs }: FbteeRuntime = yield * I18n
// Provide per request:
I18n.layer({ locale: negotiateLocale(parseAcceptLanguage(header), locales, "en-US") }).pipe(
  Layer.provide(Catalogs.fromLoader(locales, load)) // or Catalogs.fromRecord(...) in tests
)
```

Use `I18n.layerSource` for untranslated source strings. Before SSR or hydration, run `preload(locale)` with `Catalogs` provided so the first render is translated synchronously (check with `isPreloaded(locale)`).

## Toolchain

- **Vite**: `@nkzw/vite-plugin-fbtee` (before other transforms).
- **Custom/tests**: `transformSync` from `@nkzw/fbtee-compiler` (see `test/fbtee-hooks.ts`).
- **Catalogs**:

```sh
npx fbtee collect --src src
npx fbtee prepare-translations --source-strings source_strings.json --output-dir translations --locales de-DE ja-JP
npx fbtee translate --source-strings source_strings.json --translations 'translations/*.json' --output-dir src/translations
```

## API

| Export                                                                                    | Purpose                                                |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `LocaleProvider`, `LocaleKey`, `LocaleProviderMessage`, `LocaleProviderEvents`            | Headless locale/gender owner and shared-state key      |
| `runtime<M>(state?)`                                                                      | Cached `FbteeRuntime<M>` for a `LocaleState`           |
| `Catalogs.fromRecord` / `Catalogs.fromLoader`                                             | Catalog loader Layers (deduped, schema-validated)      |
| `preload(locale)`, `isPreloaded(locale)`                                                  | Eagerly cache a locale for SSR/hydration/tests         |
| `I18nConfig`, `I18nConfig.layer({ sourceLocale, fallbackLocales, onMissingTranslation })` | Source locale, fallbacks, missing hook                 |
| `I18n`, `I18n.layer({ locale })`, `I18n.layerSource`                                      | Translator service outside views                       |
| `CatalogError`                                                                            | `NotFound`, `InvalidLocale`, `LoadFailed`, `Malformed` |
| `negotiateLocale`, `parseAcceptLanguage`, `localeFallbackChain`                           | `Intl.Locale` negotiation                              |
| `LocaleTag`, `canonicalLocale`, `localeHierarchy`                                         | Tag validation and hierarchy                           |
| `createRuntime`                                                                           | Low-level runtime over a custom store                  |
| `Catalog`, `CatalogsByLocale`, `FbtTable`, `LocaleState`, `Gender`                        | Schemas                                                |

Notes: no `<fbt>` JSX (use `fbs(...)`/`fbt(...)`); use BCP 47 tags (legacy `xx_XX` is unsupported); the preloaded catalog cache is process-wide with no reset (use distinct locales or `Catalogs.fromRecord` in tests).
