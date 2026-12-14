/**
 * The toast demo's button: a component under `Toasts` that posts to the
 * kit's `ToastProvider` from its `update`.
 */
import { Data, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { ToastProvider } from "effect/ui/kit"
import type { ToastData } from "effect/ui/kit"
import { Button, Stack } from "../src/index.ts"

// The provider's request to show a toast, as `$.send` posts it.
const ToastRequest =
  Data.taggedEnum<Data.TaggedEnum<{ RequestedAdd: { readonly toast: ToastData } }>>()

const ToastButtonsMessage = UiSchema.TaggedEnum({
  ClickedSaved: {},
  ClickedFailed: {}
})

export const ToastButtons = Html.component({
  name: "ToastButtons",
  model: Schema.Struct({ count: Schema.Finite }),
  message: ToastButtonsMessage
}).make({
  init: () => ({ count: 0 }),
  update: {
    ClickedSaved: ($) =>
      $.evolve({ count: $.model.count + 1 }).send(
        ToastProvider,
        ToastRequest.RequestedAdd({
          toast: { id: `saved-${$.model.count}`, title: "Product saved", type: "success" }
        })
      ),
    ClickedFailed: ($) =>
      $.evolve({ count: $.model.count + 1 }).send(
        ToastProvider,
        ToastRequest.RequestedAdd({
          toast: {
            id: `failed-${$.model.count}`,
            title: "Couldn't save product",
            description: "Check your connection and try again.",
            type: "error"
          }
        })
      )
  },
  view: (h) =>
    Stack(
      h,
      { direction: "inline", gap: "base" },
      Button(h, { variant: "primary", onPress: ToastButtonsMessage.ClickedSaved() }, "Show toast"),
      Button(
        h,
        { tone: "critical", onPress: ToastButtonsMessage.ClickedFailed() },
        "Show error toast"
      )
    )
})
