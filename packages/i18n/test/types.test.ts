import { describe, it } from "node:test"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { LocaleKey, runtime } from "../src/index.ts"
import type { FbteeRuntime } from "../src/index.ts"

// Compile-time checks: `tsc` fails if a `@ts-expect-error` stops erroring.

const OwnMessage = UiSchema.TaggedEnum({ ClickedHelp: {} })
const OtherMessage = UiSchema.TaggedEnum({ Elsewhere: {} })

export const Typed = Html.component({
  name: "Typed",
  model: Schema.Null,
  message: OwnMessage,
  reads: { locale: LocaleKey }
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { fbt }: FbteeRuntime<typeof OwnMessage.Type> = runtime(h.reads.locale)
    const own = h.a.on("click", OwnMessage.ClickedHelp()).children("help")
    return h.div(
      // content sending the component's own message is accepted
      h.p(fbt("See " + fbt.param("link", own) + ".", "Help link")),
      // a number or string param is fine too
      h.p(fbt("Total " + fbt.param("total", 3) + ".", "Total"))
    )
  }
})

export const wrongMessage = (
  h: Html.H<typeof OwnMessage.Type>,
  other: Html.H<typeof OtherMessage.Type>
) => {
  const { fbt }: FbteeRuntime<typeof OwnMessage.Type> = runtime()
  const foreign = other.a.on("click", OtherMessage.Elsewhere())
  // @ts-expect-error content sending another component's message is rejected
  return h.p(fbt("See " + fbt.param("link", foreign) + ".", "Help link"))
}

describe("types", () => {
  it("compiles", () => {})
})
