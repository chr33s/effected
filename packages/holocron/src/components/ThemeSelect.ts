/**
 * Theme switcher (`system` | `light` | `dark`) built on `NavSelect` (`effect/ui/kit` `Select`).
 *
 * @since 0.1.0
 */
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Schema } from "effect"
import { NavSelect } from "./NavSelect.ts"

/**
 * Supported theme preferences.
 *
 * @since 0.1.0
 * @category schemas
 */
export const ThemePreference = Schema.Literals(["system", "light", "dark"])

/**
 * @since 0.1.0
 * @category models
 */
export type ThemePreference = typeof ThemePreference.Type

const ThemeSelectProps = Schema.Struct({
  value: ThemePreference
})

const ThemeSelectMessage = UiSchema.TaggedEnum({
  Picked: { value: ThemePreference }
})

const ThemeSelectEvents = UiSchema.TaggedEnum({
  Changed: { theme: ThemePreference }
})

const THEME_ITEMS = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" }
] as const

const isThemePreference = (value: string): value is ThemePreference =>
  value === "system" || value === "light" || value === "dark"

/**
 * Accessible theme selector backed by `effect/ui/kit` `Select`.
 *
 * @since 0.1.0
 * @category components
 */
export const ThemeSelect = Html.component({
  name: "HolocronThemeSelect",
  props: ThemeSelectProps,
  model: Schema.Struct({}),
  message: ThemeSelectMessage,
  events: ThemeSelectEvents
}).make({
  init: () => ({}),
  update: {
    Picked: ($, { value }) => $.set($.model).emit(ThemeSelectEvents.Changed({ theme: value }))
  },
  view: (h) =>
    NavSelect(h, {
      props: {
        label: "Color theme",
        value: h.props.value,
        items: [...THEME_ITEMS],
        align: "end",
        className: "hc-theme-select"
      },
      onEmit: {
        Changed: ({ value }) =>
          isThemePreference(value) ? ThemeSelectMessage.Picked({ value }) : undefined
      }
    })
})
