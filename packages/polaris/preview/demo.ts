/**
 * The `@chr33s/effected-polaris` side of the preview: one `Demo` instance
 * per catalog entry, drawing the same component as the Polaris markup next
 * to it. A demo keeps its controls' state in a record, so every control on
 * the page works.
 */
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { demos } from "./demos.ts"

export const Value = Schema.Union([
  Schema.Boolean,
  Schema.String,
  Schema.Finite,
  Schema.Null,
  Schema.Array(Schema.String)
])
export type Value = typeof Value.Type

export const DemoModel = Schema.Record(Schema.String, Value)
export type DemoModel = typeof DemoModel.Type

export const DemoMessage = UiSchema.TaggedEnum({
  Set: { key: Schema.String, value: Value }
})
export type DemoMessage = typeof DemoMessage.Type

export const Demo = Html.component({
  name: "Demo",
  props: Schema.Struct({ id: Schema.String }),
  model: DemoModel,
  message: DemoMessage
}).make({
  init: ($) => demos[$.props.id]?.init ?? {},
  update: {
    Set: ($, { key, value }) => ({ ...$.model, [key]: value })
  },
  view: (h, model) => {
    const demo = demos[h.props.id]
    return demo === undefined
      ? h.div("Missing demo")
      : h.div
          .class("demo")
          .children(demo.view(h, model, (key, value) => DemoMessage.Set({ key, value })))
  }
})
