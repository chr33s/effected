/**
 * Overlays: `s-tooltip`, `s-popover` and `s-modal`, each with the button that
 * opens it, drawn from the kit's `Tooltip`, `Popover` and `Dialog`.
 *
 * Polaris opens these from a separate `<s-button commandFor>`. The kit keeps
 * the trigger and the popup in one component, so each view function draws
 * both: the trigger as an `<s-button>`, the popup as the Polaris overlay.
 */
import type { Html } from "effect/ui/html"
import { Dialog as KitDialog, Popover as KitPopover, Tooltip as KitTooltip } from "effect/ui/kit"
import type {
  AlertDialogParts as KitAlertDialogParts,
  ButtonElement as KitButtonElement,
  DialogEvents as KitDialogEvents,
  DialogProps as KitDialogProps,
  PopoverEvents as KitPopoverEvents,
  PopoverProps as KitPopoverProps,
  TooltipEvents as KitTooltipEvents,
  TooltipProps as KitTooltipProps
} from "effect/ui/kit"
import type { IconType } from "./icons.ts"
import {
  buttonClass,
  buttonContent,
  cx,
  host,
  overlayPositioner,
  overlaySurface,
  slot
} from "./internal.ts"
import type { ButtonTone, ButtonVariant, ChildOptions, Content } from "./internal.ts"
import { Grid } from "./layout.ts"

export interface TriggerOptions<M> {
  /** The trigger button's label. */
  readonly label: Content<M>
  readonly variant?: ButtonVariant | undefined
  readonly tone?: ButtonTone | undefined
  readonly icon?: IconType | undefined
  readonly accessibilityLabel?: string | undefined
}

const triggerButton = <M>(
  h: Html.H<M>,
  element: KitButtonElement<M>,
  trigger: TriggerOptions<M>
) => {
  const variant = trigger.variant ?? "auto"
  return host(h, "button", {
    variant: trigger.variant,
    tone: trigger.tone,
    icon: trigger.icon
  }).children(
    element
      .class(
        buttonClass({
          variant,
          tone: trigger.tone ?? "auto",
          icon: trigger.icon !== undefined,
          text: trigger.label !== undefined && trigger.label !== "",
          disabled: false
        })
      )
      .attr("aria-label", trigger.accessibilityLabel)
      .attr("type", "button")
      .children(...buttonContent(h, { variant, icon: trigger.icon, children: [trigger.label] }))
  )
}

/** `<s-tooltip>` on a button: the kit's `Tooltip`. */
export const Tooltip = <M>(
  h: Html.H<M>,
  options: ChildOptions<KitTooltipProps, KitTooltipEvents, M> & {
    readonly trigger: TriggerOptions<M>
    readonly content: Content<M>
  }
) => {
  const { content, trigger, ...child } = options
  return KitTooltip(h, {
    ...child,
    props: { sideOffset: 4, ...child.props },
    view: (tooltip) =>
      h.span
        .style({ display: "contents" })
        .children(
          triggerButton(h, tooltip.trigger(h.button), trigger),
          host(h, "tooltip").children(
            tooltip
              .positioner(h.div.style(overlayPositioner))
              .children(
                tooltip
                  .popup(h.div.class("tooltip").style(overlaySurface))
                  .attr("role", "tooltip")
                  .children(slot(h, content))
              )
          )
        )
  })
}

/** `<s-popover>` and its button: the kit's `Popover`. */
export const Popover = <M>(
  h: Html.H<M>,
  options: ChildOptions<KitPopoverProps, KitPopoverEvents, M> & {
    readonly trigger: TriggerOptions<M>
  },
  ...children: ReadonlyArray<Content<M>>
) => {
  const { trigger, ...child } = options
  return KitPopover(h, {
    ...child,
    props: { sideOffset: 4, align: "start", keepMounted: true, ...child.props },
    view: (popover) =>
      h.span
        .style({ display: "contents" })
        .children(
          triggerButton(h, popover.trigger({ element: h.button }), trigger),
          popover
            .portal(h.div)
            ?.children(
              host(h, "popover").children(
                popover
                  .positioner(h.div.style(overlayPositioner))
                  .children(
                    popover
                      .popup(h.div.class("popover").style(overlaySurface))
                      .children(slot(h, ...children))
                  )
              )
            )
        )
  })
}

export interface ModalContent<M> {
  readonly trigger?: TriggerOptions<M> | undefined
  readonly heading: Content<M>
  readonly primaryAction?: Content<M> | undefined
  readonly secondaryActions?: Content<M> | undefined
  readonly size?: "small" | "base" | "large" | "large-100" | undefined
}

/** Polaris's modal, from the parts of a kit `Dialog` or `AlertDialog`. */
export const drawModal = <M>(
  h: Html.H<M>,
  dialog: KitAlertDialogParts,
  options: ModalContent<M> & { readonly open: boolean },
  ...children: ReadonlyArray<Content<M>>
) => {
  const { heading, primaryAction, secondaryActions, size, trigger } = options
  const label = typeof heading === "string" ? heading : undefined
  return h.span.style({ display: "contents" }).children(
    trigger !== undefined && triggerButton(h, dialog.trigger(h.button), trigger),
    host(h, "modal", { heading: label, size }).children(
      dialog.portal(h.div)?.children(
        // Polaris shades the page with the dialog's `::backdrop`.
        dialog.backdrop(
          h.div.style({ position: "fixed", inset: "0", backgroundColor: "rgba(0, 0, 0, 0.5)" })
        ),
        dialog
          .popup(
            h.div
              .class(cx("modal", `size-${size ?? "base"}`, "has-backdrop", "admin-next"))
              .attr("open", options.open ? "" : undefined)
              // A `<dialog>`'s own centering, which Polaris relies on.
              .style({ margin: "auto", blockSize: "fit-content", overflow: "auto" })
          )
          .children(
            h.div.class("layout").children(
              h.div.class("header").children(
                h.div.class("toolbar").children(
                  Grid(
                    h,
                    {
                      minInlineSize: "100%",
                      inlineSize: "100%",
                      justifyContent: "center",
                      gridTemplateColumns: "100%"
                    },
                    h.div
                      .class("header-content")
                      .attr("data-p-tree", "modal")
                      .children(
                        h.div.class("heading-and-accessory").children(
                          h.div.class("breadcrumbs-and-heading").children(
                            Grid(
                              h,
                              { alignItems: "center", gridTemplateColumns: " 1fr" },
                              h.div
                                .class("heading-wrapper")
                                .attr("data-p-tree", "modal")
                                .children(
                                  Grid(
                                    h,
                                    {
                                      alignItems: "center",
                                      gridTemplateColumns: "1fr",
                                      gap: "small-200"
                                    },
                                    dialog
                                      .title(h.h2.class("heading").attr("data-p-tree", "modal"))
                                      .children(heading)
                                  )
                                )
                            )
                          )
                        ),
                        h.div.class("actions").children(
                          host(h, "button", { variant: "secondary", icon: "x" }).children(
                            dialog
                              .close(
                                h.button.class(
                                  buttonClass({
                                    variant: "secondary",
                                    tone: "auto",
                                    icon: true,
                                    text: false,
                                    disabled: false
                                  })
                                )
                              )
                              .attr("aria-label", "Close")
                              .children(
                                ...buttonContent(h, {
                                  variant: "secondary",
                                  icon: "x",
                                  children: []
                                })
                              )
                          )
                        )
                      )
                  )
                )
              ),
              host(h, "internal-scroll-box", { overflow: "hidden auto" }).children(
                host(h, "box").children(
                  h.span
                    .class("box")
                    .style({ display: "block" })
                    .children(
                      slot(
                        h,
                        h.div
                          .attr("data-p-tree", "internal-scroll-box")
                          .attr("id", "scroll-container")
                          .class("scroll overflow-hidden-auto")
                          .attr("tabindex", "0")
                          .attr("aria-label", label)
                          .style({ scrollPadding: "1rem" })
                          .children(
                            slot(
                              h,
                              h.div
                                .attr("data-p-tree", "modal")
                                .class("scroll-fade scroll-fade-start")
                                .attr("aria-hidden", "true"),
                              h.div
                                .attr("data-p-tree", "modal")
                                .class("content padding-base")
                                .children(slot(h, ...children)),
                              h.div
                                .attr("data-p-tree", "modal")
                                .class("scroll-fade scroll-fade-end")
                                .attr("aria-hidden", "true")
                            )
                          )
                      )
                    )
                )
              ),
              (primaryAction !== undefined || secondaryActions !== undefined) &&
                h.div
                  .class("footer")
                  .children(
                    h.div
                      .class("footer-actions")
                      .children(
                        host(h, "button-context", { variant: "secondary" }).children(
                          slot(h, slot(h, secondaryActions).attr("name", "secondaryActions"))
                        ),
                        host(h, "button-context", { variant: "primary" }).children(
                          slot(h, slot(h, primaryAction).attr("name", "primaryAction"))
                        )
                      )
                  )
            )
          )
      )
    )
  )
}

/**
 * `<s-modal>` and its button: the kit's `Dialog`, drawn as Polaris's modal
 * with a header, a scrolling body and a footer of actions.
 */
export const Modal = <M>(
  h: Html.H<M>,
  options: ChildOptions<KitDialogProps, KitDialogEvents, M> & {
    readonly trigger?: TriggerOptions<M> | undefined
    readonly heading: Content<M>
    readonly primaryAction?: Content<M> | undefined
    readonly secondaryActions?: Content<M> | undefined
    readonly size?: "small" | "base" | "large" | "large-100" | undefined
  },
  ...children: ReadonlyArray<Content<M>>
) => {
  const { heading, primaryAction, secondaryActions, size, trigger, ...child } = options
  return KitDialog(h, {
    ...child,
    props: { keepMounted: true, ...child.props },
    view: (dialog) =>
      drawModal(
        h,
        dialog,
        { heading, primaryAction, secondaryActions, size, trigger, open: child.props.open },
        ...children
      )
  })
}
