import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { LocaleProvider } from "../../src/index.ts"
import { Inbox } from "./Inbox.ts"

/** A root that owns the locale and renders one reader inside it. */
/** No Layers: the provider loads from `configure({ catalogs })`. */
export const App = Html.component({
  name: "App",
  props: Schema.Struct({ initialLocale: Schema.optional(Schema.String) }),
  model: Schema.Null,
  message: Schema.Never
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    LocaleProvider(h, {
      props: h.props.initialLocale === undefined ? {} : { initialLocale: h.props.initialLocale },
      view: () => Inbox(h, { props: { name: "Ada", unread: 2 } })
    })
})
