import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Schema } from "effect"
import { LocaleKey, LocaleProviderMessage, LocaleTag, runtime } from "../../src/index.ts"
import type { FbteeRuntime } from "../../src/index.ts"

export const InboxMessage = UiSchema.TaggedEnum({
  ClickedLanguage: { locale: LocaleTag }
})
export type InboxMessage = typeof InboxMessage.Type

/**
 * A reader: translated text, a param, a plural, rich content and a language
 * switch to `switchTo`.
 */
export const Inbox = Html.component({
  name: "Inbox",
  props: Schema.Struct({ name: Schema.String, unread: Schema.Finite, switchTo: LocaleTag }),
  model: Schema.Null,
  message: InboxMessage,
  reads: { locale: LocaleKey }
}).make({
  init: () => null,
  update: ($, { locale }) => $.send(LocaleKey, LocaleProviderMessage.RequestedLocale({ locale })),
  view: (h) => {
    const { fbs, fbt }: FbteeRuntime<InboxMessage> = runtime(h.reads.locale)
    return h.section.attr("lang", h.reads.locale.locale).children(
      h.h1(fbs("Inbox", "Inbox page heading")),
      h.p(fbs("Hello " + fbs.param("name", h.props.name) + "!", "Greeting with the viewer name")),
      h.p(
        fbs(
          "You have " +
            fbs.plural("unread message", h.props.unread, {
              many: "unread messages",
              showCount: "yes",
              name: "count"
            }) +
            ".",
          "Unread message count in the inbox"
        )
      ),
      h.p(
        fbt(
          "Read the " +
            fbt.param(
              "link",
              h.a
                .attr("href", "/help")
                .children(fbs("guide", "Link label inside the help sentence"))
            ) +
            " to get started.",
          "Help sentence; the param is a link"
        )
      ),
      h.button
        .attr("aria-label", fbs("Switch to German", "Language switch button label"))
        .on("click", InboxMessage.ClickedLanguage({ locale: h.props.switchTo }))
        .children("DE")
    )
  }
})
