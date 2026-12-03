# @chr33s/effected-i18n

Native i18n for [Effect](https://effect.website) and [`@effect/ui`](https://github.com/Effect-TS/ui), with no React. It keeps [fbtee](https://github.com/nkzw-tech/fbtee)'s authoring model and toolchain: you write strings inline with descriptions, `@nkzw/fbtee-compiler` collects and compiles them, and `fbtee translate` builds the catalogs. This package replaces fbtee's React runtime with:

- a small runtime that executes the compiler's output (`fbs._(…)`),
- a headless `LocaleProvider` that shares the locale through `@effect/ui` shared state,
- an Effect `Catalogs` service for loading catalogs, and an `I18n` service for code outside views.

```sh
npm install @chr33s/effected-i18n effect @effect/ui
npm install -D @nkzw/fbtee-compiler @nkzw/vite-plugin-fbtee
```

## Writing strings

A component reads the nearest provider with `LocaleKey`, then resolves a translator for that locale. Annotate the destructured binding as `FbteeRuntime<Message>`, where `Message` is the component's message type. The compiler only rewrites bindings it can trace to `fbs`/`fbt`, and that type annotation is how it traces them.

```ts
import { Html } from "@effect/ui/html"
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
      // fbt keeps @effect/ui content as params, so translators can move the link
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
- Library components (a kit's "Close" label, for example) can read `{ owner: LocaleKey, optional: true }`. `runtime(undefined)` returns the source locale, so the component renders untranslated instead of failing.

## Owning the locale

`LocaleProvider` is a headless owner with no Layer requirements. Configure where catalogs come from once at startup, then render the provider near the root and put the app inside its `view` closure:

```ts
import { Catalogs, LocaleProvider, configure } from "@chr33s/effected-i18n"

const locales = ["en-US", "de-DE", "ja-JP"]

configure({
  catalogs: Catalogs.loader(locales, (locale) => import(`./translations/${locale}.json`).then((m) => m.default))
})

export const App = Html.component({ name: "App", props: AppProps, model: Schema.Null, message: AppMessage }).make({
  init: () => null,
  update: …,
  view: (h) =>
    LocaleProvider(h, {
      props: { initialLocale: h.props.locale },
      onEmit: { Switched: ({ locale }) => AppMessage.SwitchedLocale({ locale }) }, // persist it
      view: () => Shell(h, {})
    })
})
```

Any reader can request a switch:

```ts
update: ($, { locale }) => $.send(LocaleKey, LocaleProviderMessage.RequestedLocale({ locale }))
```

The provider loads the locale's catalog plus its parents and configured fallbacks (`de-CH` also loads `de`). It keeps rendering the old locale until the load finishes, then switches every reader in a single render and emits `Switched`. If the load fails, or the tag isn't valid BCP 47, it emits `Failed` and stays on the current locale. Locales are stored canonically (`de_de` → `de-DE`). The shared value is `{ locale, gender, pending }`, so a language picker can show a pending state.

Loading runs as a Subscription keyed on `pending`, so it follows the Model: a newer request replaces an older load, and a Model restored from history (even into a fresh document) loads its locale again.

## Effect code, server and hydration

```ts
// A Command body, an email, an HTTP handler
const { fbs }: FbteeRuntime = yield * I18n
// Provide it per request: preloads the catalogs, then serves the translator
Effect.provide(
  I18n.layer({ locale: negotiateLocale(parseAcceptLanguage(header), locales, "en-US") }).pipe(
    Layer.provide(Catalogs.layerConfigured) // or Catalogs.layer(source) to swap it in tests
  )
)
```

Before a server render, and before hydrating, run `preloadConfigured(locale)` (or `preload` with a `Catalogs` Layer) so the first render is already translated and matches the server's output. Catalogs are immutable and keyed by locale, so one process-wide registry is safe across concurrent requests; each request's locale lives in its component tree.

## Toolchain

- **Vite:** `@nkzw/vite-plugin-fbtee` (place it before other transforms).
- **Custom builds and tests:** `transformSync` from `@nkzw/fbtee-compiler`. See `test/fbtee-hooks.ts` for a Node loader hook.
- **Catalogs:**

  ```sh
  npx fbtee collect --src src
  npx fbtee prepare-translations --source-strings source_strings.json --output-dir translations --locales de-DE ja-JP
  npx fbtee translate --source-strings source_strings.json --translations 'translations/*.json' --output-dir src/translations
  ```

`Catalogs` parses every catalog it loads with the `Catalog` schema. It accepts the bare form or the `{ [locale]: catalog }` form that `fbtee translate` writes, including a file holding several locales (the requested one is picked) and a single-locale file served under a parent's name (`de` from a `de-DE` file).

## API

| Export                                                                         | Purpose                                               |
| ------------------------------------------------------------------------------ | ----------------------------------------------------- |
| `LocaleProvider`, `LocaleKey`, `LocaleProviderMessage`, `LocaleProviderEvents` | Owner of locale and gender, plus the key readers name |
| `runtime<M>(state?)`                                                           | Cached `FbteeRuntime<M>` for a shared `LocaleState`   |
| `Catalogs.record` / `Catalogs.loader`                                          | Build a `CatalogSource`                               |
| `Catalogs.layer` / `layerConfigured`, `preload`, `preloadConfigured`           | Catalogs for Effect code and eager loading            |
| `I18n`, `I18n.layer({ locale })`                                               | Translator for Effect code outside views              |
| `negotiateLocale`, `parseAcceptLanguage`, `localeFallbackChain`                | Locale negotiation on `Intl.Locale`                   |
| `canonicalLocale`, `localeIdentity`, `localeHierarchy`                         | Validate and canonicalize tags; parents and spellings |
| `configure({ catalogs, sourceLocale, fallbackLocales, onMissingTranslation })` | Catalog source and registry options                   |
| `createRuntime`                                                                | Low-level runtime over your own catalog store         |
| `Catalog`, `FbtTable`, `LocaleState`, `Gender`                                 | Schemas                                               |

## Notes

- There is no `<fbt>` JSX: `@effect/ui` builds views with `h.*` calls, so strings use `fbs(...)` / `fbt(...)`.
- Legacy Facebook `xx_XX` locale codes aren't supported; use BCP 47 tags (`tr_TR` is still read as `tr-TR`).
- fbtee's Turkish rule table applies its generic fallbacks before the vowel-harmony rules, and fbtee 6 no longer marks substituted values, so most rules never match there. This port marks values as fbt did and orders the Turkish rules specific-first.
- The catalog source is process-wide, like the catalog registry, so `LocaleProvider` needs no Layer. Tests swap it with `configure({ catalogs: Catalogs.record(...) })` and reset with `resetRegistry()`.
- Locale matching treats script-explicit and script-implicit spellings of one locale as equal (`zh-Hant-TW` and `zh-TW`, `zh-Hans-CN` and `zh-CN`), but never crosses scripts (`zh-Hans-TW` doesn't match `zh-TW`). Negotiating a bare language prefers its likely region (`en` → `en-US`, `es` → `es-ES`).
- Caches fed by client input (locale hierarchy, runtimes) are bounded, and `parseAcceptLanguage` reads at most 32 tags.
- `Story.make` doesn't accept headless components, so the provider is tested end to end with `HtmlPlay` (see `test/components.test.ts`).
