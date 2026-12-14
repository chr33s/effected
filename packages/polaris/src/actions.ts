/**
 * Actions: `s-button`, `s-button-group`, `s-link`, `s-clickable-chip` and
 * `s-menu`, drawn from `effect/ui/kit` parts.
 */
import type { Html } from "effect/ui/html"
import { Button as KitButton, Menu as KitMenu } from "effect/ui/kit"
import type { MenuEvents as KitMenuEvents, MenuProps as KitMenuProps } from "effect/ui/kit"
import type { IconType } from "./icons.ts"
import {
  buttonClass,
  buttonContent,
  cx,
  host,
  icon,
  overlayPositioner,
  overlaySurface,
  slot
} from "./internal.ts"
import type { ChildOptions, Content } from "./internal.ts"

import type { ButtonTone, ButtonVariant } from "./internal.ts"

export type { ButtonTone, ButtonVariant }

export interface ButtonOptions<M> {
  readonly variant?: ButtonVariant | undefined
  readonly tone?: ButtonTone | undefined
  readonly icon?: IconType | undefined
  /** Names an icon-only button. */
  readonly accessibilityLabel?: string | undefined
  readonly disabled?: boolean | undefined
  readonly type?: "button" | "submit" | "reset" | undefined
  readonly onPress?: M | undefined
  /** A link styled as a button. `onPress` is ignored. */
  readonly href?: string | undefined
  readonly target?: string | undefined
}

const hasContent = (children: ReadonlyArray<unknown>) =>
  children.some((child) => child !== undefined && child !== null && child !== false && child !== "")

/**
 * `<s-button>`: the kit's `Button`, or a link when `href` is set.
 *
 * ```ts
 * Button(h, { variant: "primary", onPress: Message.Saved() }, "Save")
 * ```
 */
export const Button = <M>(
  h: Html.H<M>,
  options: ButtonOptions<M>,
  ...children: ReadonlyArray<Content<M>>
) => {
  const variant = options.variant ?? "auto"
  const tone = options.tone ?? "auto"
  const disabled = options.disabled === true
  const className = buttonClass({
    variant,
    tone,
    icon: options.icon !== undefined,
    text: hasContent(children),
    disabled
  })
  const content = buttonContent(h, { variant, icon: options.icon, children })
  const attributes = {
    variant: options.variant,
    tone: options.tone,
    icon: options.icon,
    disabled
  }
  if (options.href !== undefined) {
    return host(h, "button", attributes).children(
      h.a
        .class(className)
        .attr("href", disabled ? undefined : options.href)
        .attr("target", options.target)
        .attr("aria-label", options.accessibilityLabel)
        .attr("aria-disabled", disabled ? "true" : undefined)
        .children(...content)
    )
  }
  return host(h, "button", attributes).children(
    KitButton(h, {
      element: h.button.class(className).attr("aria-label", options.accessibilityLabel),
      props: { disabled, type: options.type },
      onPress: options.onPress
    }).children(...content)
  )
}

/**
 * `<s-button-group>`: the secondary actions, then the primary one. Give the
 * buttons in `secondaryActions` `variant: "secondary"`, as the group would.
 */
export const ButtonGroup = <M>(
  h: Html.H<M>,
  options: {
    readonly primaryAction?: Content<M> | undefined
    readonly secondaryActions?: Content<M> | undefined
    readonly gap?: "base" | "none" | undefined
  },
  ...children: ReadonlyArray<Content<M>>
) =>
  host(h, "button-group", { gap: options.gap }).children(
    h.div
      .class(cx("button-group", "admin-next", `gap-${options.gap ?? "base"}`))
      .attr("role", "group")
      .children(
        host(h, "button-context", { variant: "secondary" }).children(
          slot(h, slot(h, options.secondaryActions).attr("name", "secondary-actions"))
        ),
        host(h, "button-context", { variant: "primary" }).children(
          slot(h, slot(h, options.primaryAction).attr("name", "primary-action"))
        ),
        hasContent(children) && slot(h, ...children)
      )
  )

/** `<s-link>`: an anchor, or a kit `Button` drawn as a link without `href`. */
export const Link = <M>(
  h: Html.H<M>,
  options: {
    readonly href?: string | undefined
    readonly target?: "_self" | "_blank" | "_parent" | "_top" | undefined
    readonly tone?: "auto" | "neutral" | "critical" | undefined
    readonly onPress?: M | undefined
    readonly accessibilityLabel?: string | undefined
  },
  ...children: ReadonlyArray<Content<M>>
) => {
  const className = cx("link", `tone-${options.tone ?? "auto"}`)
  return host(h, "link", { tone: options.tone, href: options.href }).children(
    options.href === undefined
      ? KitButton(h, { element: h.button.class(className), onPress: options.onPress })
          .attr("aria-label", options.accessibilityLabel)
          .children(slot(h, ...children))
      : h.a
          .attr("role", "link")
          .class(className)
          .attr("target", options.target ?? "_self")
          .attr("href", options.href)
          .attr("aria-label", options.accessibilityLabel)
          .children(slot(h, ...children))
  )
}

/** `<s-clickable-chip>`: a chip that sends `onPress`. */
export const ClickableChip = <M>(
  h: Html.H<M>,
  options: {
    readonly color?: "base" | "strong" | undefined
    readonly onPress?: M | undefined
    readonly disabled?: boolean | undefined
    readonly accessibilityLabel?: string | undefined
  },
  ...children: ReadonlyArray<Content<M>>
) =>
  host(h, "clickable-chip", { color: options.color, disabled: options.disabled }).children(
    h.div
      .class(
        cx("clickable-chip", `color-${options.color ?? "base"}`, "admin-next", "admin-next-light")
      )
      .attr("role", "group")
      .attr("aria-label", options.accessibilityLabel ?? "")
      .children(
        KitButton(h, {
          element: h.button
            .class("content-button")
            .attr("aria-label", options.accessibilityLabel ?? ""),
          props: { disabled: options.disabled },
          onPress: options.onPress
        }).children(h.span.class("content").children(slot(h, ...children)))
      )
  )

export interface MenuItem {
  readonly value: string
  readonly label: string
  readonly icon?: IconType | undefined
  readonly tone?: "auto" | "critical" | undefined
  readonly disabled?: boolean | undefined
}

/**
 * `<s-menu>` and the button that opens it: the kit's `Menu`. The caller owns
 * `open` and handles `RequestedOpen`, `RequestedClose` and `Picked`.
 *
 * ```ts
 * Menu(h, {
 *   key: "actions",
 *   label: "More actions",
 *   items: [{ value: "archive", label: "Archive", icon: "archive" }],
 *   props: { open: model.menuOpen },
 *   onEmit: { RequestedOpen: ..., RequestedClose: ..., Picked: ({ value }) => ... }
 * })
 * ```
 */
export const Menu = <M>(
  h: Html.H<M>,
  options: ChildOptions<KitMenuProps, KitMenuEvents, M, "items"> & {
    readonly label: Content<M>
    readonly accessibilityLabel?: string | undefined
    readonly items: ReadonlyArray<MenuItem>
    readonly variant?: ButtonVariant | undefined
  }
) => {
  const { accessibilityLabel, items, label, variant = "auto", ...child } = options
  return KitMenu(h, {
    ...child,
    props: {
      align: "start",
      sideOffset: 4,
      ...child.props,
      items: items.map(({ disabled, label, value }) => ({ value, label, disabled }))
    },
    view: (menu) =>
      h.span.style({ display: "contents" }).children(
        host(h, "button", { variant: options.variant }).children(
          menu
            .trigger({
              element: h.button.class(
                buttonClass({
                  variant,
                  tone: "auto",
                  icon: true,
                  text: true,
                  disabled: false,
                  menu: true
                })
              )
            })
            .attr("type", "button")
            .children(...buttonContent(h, { variant, children: [label], menu: true }))
        ),
        host(h, "menu", { accessibilityLabel }).children(
          menu.positioner(h.div.style(overlayPositioner)).children(
            menu
              .popup(h.div.class("dialog popover").style(overlaySurface))
              .attr("aria-label", accessibilityLabel)
              .children(
                h.div.class("menu admin-next").children(
                  items.map((item) =>
                    h.div
                      .attr("role", "none")
                      .key(item.value)
                      .children(
                        menu
                          .item({
                            element: h.div
                              .key(item.value)
                              .class(
                                cx(
                                  "menu-item",
                                  item.icon !== undefined && "has-icon",
                                  item.tone === "critical" && "critical"
                                )
                              ),
                            value: item.value
                          })
                          .children(
                            h.span
                              .class("icon-layout")
                              .children(
                                item.icon !== undefined &&
                                  icon(h, { type: item.icon, host: "internal-icon" }),
                                host(h, "text").children(
                                  h.span
                                    .class("text tone-auto color-base font-variant-numeric-auto")
                                    .children(slot(h, item.label))
                                )
                              )
                          )
                      )
                  )
                )
              )
          )
        )
      )
  })
}
