/**
 * Reusable navigation switcher (used for `versions` and `dropdowns`) built on
 * `effect/ui/kit` `Select`.
 *
 * @since 0.1.0
 */
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Select } from "effect/ui/kit"
import { Schema } from "effect"

const NavSelectProps = Schema.Struct({
  label: Schema.String,
  value: Schema.String,
  items: Schema.Array(
    Schema.Struct({
      value: Schema.String,
      label: Schema.String
    })
  ),
  align: Schema.optional(Schema.Literals(["start", "center", "end"])),
  className: Schema.optional(Schema.String)
})

const NavSelectMessage = UiSchema.TaggedEnum({
  SetOpen: { open: Schema.Boolean },
  Picked: { value: Schema.String }
})

const NavSelectEvents = UiSchema.TaggedEnum({
  Changed: { value: Schema.String }
})

/**
 * Accessible dropdown selector for switching documentation versions or
 * product dropdowns.
 *
 * @since 0.1.0
 * @category components
 */
export const NavSelect = Html.component({
  name: "HolocronNavSelect",
  props: NavSelectProps,
  model: Schema.Struct({ open: Schema.Boolean }),
  message: NavSelectMessage,
  events: NavSelectEvents
}).make({
  init: () => ({ open: false }),
  update: {
    SetOpen: (_, { open }) => ({ open }),
    Picked: ($, { value }) => $.set({ open: false }).emit(NavSelectEvents.Changed({ value }))
  },
  view: (h, model) => {
    const props = h.props
    return Select(h, {
      props: {
        open: model.open,
        value: props.value,
        items: props.items,
        side: "bottom",
        align: props.align ?? "start",
        sideOffset: 6
      },
      onEmit: {
        RequestedOpen: () => NavSelectMessage.SetOpen({ open: true }),
        RequestedClose: () => NavSelectMessage.SetOpen({ open: false }),
        Picked: ({ value }) =>
          typeof value === "string"
            ? NavSelectMessage.Picked({ value })
            : NavSelectMessage.SetOpen({ open: false }),
        Settled: () => undefined
      },
      view: (parts) =>
        h.div.class(props.className ?? "hc-nav-select").children(
          parts
            .trigger(
              h.button
                .attr("type", "button")
                .class("hc-theme-trigger hc-nav-select-trigger")
                .attr("aria-label", props.label)
            )
            .children(
              parts.value(h.span.class("hc-theme-value")),
              h.span.class("hc-theme-chevron").attr("aria-hidden", "true").children("▾")
            ),
          parts.positioner(h.div.class("hc-select-positioner"))?.children(
            parts.popup(h.div.class("hc-select-popup")).children(
              parts.list(h.div.class("hc-select-list")).children(
                props.items.map((item) =>
                  parts
                    .item({
                      element: h.div.key(item.value).class("hc-select-item"),
                      value: item.value
                    })
                    .children(
                      parts.itemText(h.div.children(item.label)),
                      parts
                        .itemIndicator({
                          element: h.span.class("hc-select-check"),
                          value: item.value
                        })
                        ?.children("✓")
                    )
                )
              )
            )
          )
        )
    })
  }
})
