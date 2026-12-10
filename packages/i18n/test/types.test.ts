import { describe, it } from "node:test"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { HtmlPlay } from "effect/ui/html/testing"
import { Effect, Schema } from "effect"
import { I18n, LocaleKey, LocaleProviderMessage, runtime } from "../src/index.ts"
import type { Catalogs, FbteeRuntime } from "../src/index.ts"
import { App } from "./fixtures/App.ts"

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

// @ts-expect-error a plain string isn't a LocaleTag: decode it first
export const undecoded = () => LocaleProviderMessage.RequestedLocale({ locale: "de-DE" })

// LocaleProvider loads from `Catalogs`, so a tree that renders it requires one.
const playApp = () => HtmlPlay.make(App, {})
export const requiresCatalogs: Catalogs extends Effect.Services<ReturnType<typeof playApp>>
  ? true
  : never = true

describe("types", () => {
  it("compiles", () => {})
})

// I18n has no default, so it shows up in the requirements.
// @ts-expect-error I18n is required
// @effect-diagnostics-next-line missingEffectContext:off
const _needsI18n: Effect.Effect<FbteeRuntime> = Effect.gen(function* () {
  return yield* I18n
})
void _needsI18n
