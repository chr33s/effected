import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Schema } from "effect"
import { CatalogError, LocaleProvider, LocaleTag } from "../../src/index.ts"
import { Inbox } from "./Inbox.ts"

export const AppMessage = UiSchema.TaggedEnum({
  FailedSwitchingLocale: { locale: LocaleTag, error: CatalogError }
})
export const AppEvents = UiSchema.TaggedEnum({
  FailedSwitchingLocale: { locale: LocaleTag, error: CatalogError }
})

const german = Schema.decodeSync(LocaleTag)("de-DE")

/**
 * A root that owns the locale and renders one reader inside it. It requires
 * `Catalogs`, which `LocaleProvider` loads from: each test provides its own.
 * The provider's `Failed` event is reported to the test as an App event.
 */
export const App = Html.component({
  name: "App",
  props: Schema.Struct({
    initialLocale: Schema.optional(LocaleTag),
    switchTo: Schema.optional(LocaleTag)
  }),
  model: Schema.Null,
  message: AppMessage,
  events: AppEvents
}).make({
  init: () => null,
  update: ($, { locale, error }) => $.emit(AppEvents.FailedSwitchingLocale({ locale, error })),
  view: (h) =>
    LocaleProvider(h, {
      props: h.props.initialLocale === undefined ? {} : { initialLocale: h.props.initialLocale },
      onEmit: {
        Switched: () => undefined,
        Failed: ({ locale, error }) => AppMessage.FailedSwitchingLocale({ locale, error })
      },
      view: () =>
        Inbox(h, { props: { name: "Ada", unread: 2, switchTo: h.props.switchTo ?? german } })
    })
})
