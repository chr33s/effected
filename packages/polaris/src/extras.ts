/**
 * `effect/ui/kit` components with no Polaris web component, drawn as Polaris
 * would draw them: Polaris buttons, fields, menus and surfaces where those
 * fit, and `extras.css` for the rest, built from the Polaris tokens.
 *
 * Elements here carry `p-x-` classes. Where an extra reuses a Polaris part,
 * such as a button or a text field's frame, it draws that part's markup, so
 * `polaris.css` styles it.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import {
  Accordion as KitAccordion,
  AccordionItem as KitAccordionItem,
  AlertDialog as KitAlertDialog,
  Collapsible as KitCollapsible,
  Combobox as KitCombobox,
  ContextMenu as KitContextMenu,
  Drawer as KitDrawer,
  Field as KitField,
  Meter as KitMeter,
  OTPField as KitOTPField,
  PreviewCard as KitPreviewCard,
  ScrollArea as KitScrollArea,
  Slider as KitSlider,
  Tabs as KitTabs,
  TimeField as KitTimeField,
  ToastProvider as KitToastProvider,
  Toggle as KitToggle,
  ToggleGroup as KitToggleGroup,
  Toolbar as KitToolbar,
  Button as KitButton
} from "effect/ui/kit"
import type {
  AccordionEvents as KitAccordionEvents,
  AccordionProps as KitAccordionProps,
  AlertDialogProps as KitAlertDialogProps,
  CollapsibleEvents as KitCollapsibleEvents,
  CollapsibleProps as KitCollapsibleProps,
  ComboboxEvents as KitComboboxEvents,
  ComboboxProps as KitComboboxProps,
  ContextMenuEvents as KitContextMenuEvents,
  ContextMenuProps as KitContextMenuProps,
  DialogEvents as KitDialogEvents,
  DrawerEvents as KitDrawerEvents,
  DrawerProps as KitDrawerProps,
  OTPFieldEvents as KitOTPFieldEvents,
  OTPFieldProps as KitOTPFieldProps,
  PreviewCardEvents as KitPreviewCardEvents,
  PreviewCardProps as KitPreviewCardProps,
  SliderEvents as KitSliderEvents,
  SliderProps as KitSliderProps,
  TabsEvents as KitTabsEvents,
  TabsProps as KitTabsProps,
  TimeFieldEvents as KitTimeFieldEvents,
  TimeFieldProps as KitTimeFieldProps,
  ToastProviderProps as KitToastProviderProps
} from "effect/ui/kit"
import type { IconType } from "./icons.ts"
import {
  buttonClass,
  buttonContent,
  cx,
  fieldDetails,
  host,
  icon,
  overlayPositioner,
  overlaySurface,
  slot
} from "./internal.ts"
import type { ButtonVariant, ChildOptions, Content } from "./internal.ts"
import { drawModal } from "./overlays.ts"
import type { ModalContent } from "./overlays.ts"

const present = (value: unknown): boolean =>
  value !== undefined && value !== null && value !== false && value !== ""

/** A Polaris button's classes and children, for a kit part drawn as one. */
const polarisButton = (
  variant: ButtonVariant,
  options: {
    readonly icon?: IconType | undefined
    readonly text?: boolean
    readonly menu?: boolean
  } = {}
) =>
  buttonClass({
    variant,
    tone: "auto",
    icon: options.icon !== undefined,
    text: options.text !== false,
    disabled: false,
    menu: options.menu === true
  })

// ---------------------------------------------------------------------------
// Tabs, accordion and collapsible
// ---------------------------------------------------------------------------

export interface TabOption<M> {
  readonly value: string
  readonly label: Content<M>
  readonly disabled?: boolean | undefined
  readonly panel?: Content<M> | undefined
}

/**
 * The kit's `Tabs`, drawn as Polaris's tab bar: tertiary buttons, the
 * selected one filled.
 */
export const Tabs = <M>(
  h: Html.H<M>,
  options: ChildOptions<KitTabsProps, KitTabsEvents, M, "tabs"> & {
    readonly tabs: ReadonlyArray<TabOption<M>>
  }
) => {
  const { tabs, ...child } = options
  return KitTabs(h, {
    ...child,
    props: {
      ...child.props,
      tabs: tabs.map(({ disabled, value }) => ({ value, disabled }))
    },
    view: (parts) =>
      parts.root(h.div.class("p-x p-x-tabs")).children(
        parts.list(h.div.class("p-x-tabs-list")).children(
          tabs.map((tab) =>
            host(h, "button", { variant: "tertiary" }).children(
              parts
                .tab({
                  element: h.button.key(tab.value).class(polarisButton("tertiary"), "p-x-tab"),
                  value: tab.value
                })
                .children(...buttonContent(h, { variant: "tertiary", children: [tab.label] }))
            )
          )
        ),
        tabs.map((tab) =>
          parts
            .panel({ element: h.div.key(tab.value).class("p-x-tabs-panel"), value: tab.value })
            ?.children(tab.panel)
        )
      )
  })
}

export interface AccordionSection<M> {
  readonly value: string
  readonly heading: Content<M>
  readonly content: Content<M>
}

/** The kit's `Accordion` as a Polaris card of disclosure rows. */
export const Accordion = <M>(
  h: Html.H<M>,
  options: ChildOptions<KitAccordionProps, KitAccordionEvents, M> & {
    readonly sections: ReadonlyArray<AccordionSection<M>>
  }
) => {
  const { sections, ...child } = options
  return KitAccordion(h, {
    ...child,
    view: (accordion) =>
      accordion.root(h.div.class("p-x p-x-accordion")).children(
        sections.map((section, index) =>
          KitAccordionItem(h, {
            key: section.value,
            props: { value: section.value, index },
            view: (item) =>
              item.root(h.div.class("p-x-accordion-item")).children(
                item.header(h.h3.class("p-x-accordion-header")).children(
                  item.trigger(h.button.class("p-x-accordion-trigger")).children(
                    h.span.children(section.heading),
                    icon(h, {
                      type: "chevron-down",
                      hostAttributes: { class: "p-x-chevron" }
                    })
                  )
                ),
                item.panel(h.div.class("p-x-accordion-panel"))?.children(section.content)
              )
          })
        )
      )
  })
}

/** The kit's `Collapsible`: a tertiary disclosure button and its panel. */
export const Collapsible = <M>(
  h: Html.H<M>,
  options: ChildOptions<KitCollapsibleProps, KitCollapsibleEvents, M> & {
    readonly label: Content<M>
  },
  ...children: ReadonlyArray<Content<M>>
) => {
  const { label, ...child } = options
  return KitCollapsible(h, {
    ...child,
    view: (collapsible) =>
      collapsible
        .root(h.div.class("p-x p-x-collapsible"))
        .children(
          host(h, "button", { variant: "tertiary" }).children(
            collapsible
              .trigger(
                h.button.class(polarisButton("tertiary", { menu: true }), "p-x-collapsible-trigger")
              )
              .children(...buttonContent(h, { variant: "tertiary", children: [label], menu: true }))
          ),
          collapsible.panel(h.div.class("p-x-collapsible-panel"))?.children(...children)
        )
  })
}

// ---------------------------------------------------------------------------
// Toggle, toggle group and toolbar
// ---------------------------------------------------------------------------

/** The kit's `Toggle`: a Polaris button that stays pressed. */
export const Toggle = <M>(
  h: Html.H<M>,
  options: {
    readonly pressed: boolean
    readonly onToggle?: ((pressed: boolean) => M) | undefined
    readonly icon?: IconType | undefined
    readonly accessibilityLabel?: string | undefined
    readonly disabled?: boolean | undefined
  },
  ...children: ReadonlyArray<Content<M>>
) => {
  const text = children.some(present)
  return host(h, "button", { variant: "secondary" }).children(
    KitToggle(h, {
      element: h.button
        .class(polarisButton("secondary", { icon: options.icon, text }), "p-x-toggle")
        .attr("aria-label", options.accessibilityLabel),
      props: { pressed: options.pressed, disabled: options.disabled },
      onToggle: ({ pressed }) => options.onToggle?.(pressed)
    }).children(...buttonContent(h, { variant: "secondary", icon: options.icon, children }))
  )
}

export interface SegmentOption<M> {
  readonly value: string
  readonly label?: Content<M> | undefined
  readonly icon?: IconType | undefined
  readonly accessibilityLabel?: string | undefined
}

/** The kit's `ToggleGroup`, as a segmented control of tertiary buttons. */
export const ToggleGroup = <M>(
  h: Html.H<M>,
  options: {
    readonly key?: string | undefined
    readonly value: ReadonlyArray<string>
    readonly items: ReadonlyArray<SegmentOption<M>>
    readonly multiple?: boolean | undefined
    readonly accessibilityLabel?: string | undefined
    readonly onChange: (value: ReadonlyArray<string>) => M
  }
) =>
  KitToggleGroup(h, {
    key: options.key,
    props: {
      value: options.value,
      items: options.items.map(({ value }) => ({ value })),
      multiple: options.multiple
    },
    onEmit: ({ value }) => options.onChange(value),
    view: (group) =>
      group
        .root(h.div.class("p-x p-x-segmented").attr("aria-label", options.accessibilityLabel))
        .children(
          options.items.map((item) =>
            host(h, "button", { variant: "tertiary" }).children(
              group
                .item({
                  element: h.button
                    .key(item.value)
                    .class(
                      polarisButton("tertiary", { icon: item.icon, text: present(item.label) }),
                      "p-x-segment"
                    )
                    .attr("aria-label", item.accessibilityLabel),
                  value: item.value
                })
                .children(
                  ...buttonContent(h, {
                    variant: "tertiary",
                    icon: item.icon,
                    children: [item.label]
                  })
                )
            )
          )
        )
  })

export interface ToolbarAction<M> {
  readonly value: string
  readonly icon: IconType
  readonly accessibilityLabel: string
  readonly onPress?: M | undefined
  /** Draws a divider before the action. */
  readonly separated?: boolean | undefined
}

/** The kit's `Toolbar`: a raised strip of tertiary icon buttons. */
export const Toolbar = <M>(
  h: Html.H<M>,
  options: {
    readonly actions: ReadonlyArray<ToolbarAction<M>>
    readonly accessibilityLabel?: string | undefined
  }
) =>
  KitToolbar(h, {
    props: { items: options.actions.map(({ value }) => ({ value })) },
    view: (toolbar) =>
      toolbar
        .root(h.div.class("p-x p-x-toolbar").attr("aria-label", options.accessibilityLabel))
        .children(
          options.actions.flatMap((action) => [
            action.separated === true
              ? toolbar.separator(h.div.key(`${action.value}-sep`).class("p-x-toolbar-separator"))
              : null,
            host(h, "button", { variant: "tertiary", icon: action.icon })
              .key(action.value)
              .children(
                KitButton(h, {
                  element: toolbar.button({
                    element: h.button
                      .class(polarisButton("tertiary", { icon: action.icon, text: false }))
                      .attr("aria-label", action.accessibilityLabel),
                    value: action.value
                  }),
                  onPress: action.onPress
                }).children(
                  ...buttonContent(h, { variant: "tertiary", icon: action.icon, children: [] })
                )
              )
          ])
        )
  })

// ---------------------------------------------------------------------------
// Fields: slider, meter, one-time code, time and combobox
// ---------------------------------------------------------------------------

/** A Polaris field label, as `<s-text-field>` draws it. */
const fieldLabel = <M>(h: Html.H<M>, label: Content<M>) =>
  h.span.class("label-content").children(label)

/** The kit's `Slider`, with Polaris's field label and details. */
export const Slider = <M>(
  h: Html.H<M>,
  options: ChildOptions<KitSliderProps, KitSliderEvents, M> & {
    readonly label: Content<M>
    readonly details?: Content<M> | undefined
    readonly output?: ((value: number) => string) | undefined
  }
) => {
  const { details, label, output, ...child } = options
  return host(h, "text-field").children(
    KitField(h, {
      key: child.key,
      props: { disabled: child.props.disabled === true, described: present(details) },
      view: (field) =>
        field.root(h.div.class("input-field admin-next p-x-slider-field")).children(
          h.div
            .class("p-x-slider-header")
            .children(
              field.label(h.label.class("label outside")).children(fieldLabel(h, label)),
              output !== undefined && typeof child.props.value === "number"
                ? h.output.class("p-x-slider-output").children(output(child.props.value))
                : null
            ),
          KitSlider(h, {
            ...child,
            view: (slider) =>
              slider.root(h.div.class("p-x p-x-slider")).children(
                slider.control(h.div.class("p-x-slider-control")).children(
                  slider.track(h.div.class("p-x-slider-track")).children(
                    slider.indicator(h.div.class("p-x-slider-indicator")),
                    slider.thumb({
                      element: h.div.class("p-x-slider-thumb"),
                      input: field.control(h.input)
                    })
                  )
                )
              )
          }),
          present(details)
            ? field.description(fieldDetails(h, { details }))
            : fieldDetails(h, { details })
        )
    })
  )
}

/** The kit's `Meter`, drawn as Polaris's progress bar with a label. */
export const Meter = <M>(
  h: Html.H<M>,
  options: {
    readonly key?: string | undefined
    readonly label: Content<M>
    readonly value: number
    readonly min?: number | undefined
    readonly max?: number | undefined
    readonly valueText?: string | undefined
    readonly tone?: "auto" | "critical" | undefined
  }
) => {
  const min = options.min ?? 0
  const max = options.max ?? 100
  const ratio = max === min ? 0 : Math.min(1, Math.max(0, (options.value - min) / (max - min)))
  return KitMeter(h, {
    key: options.key,
    props: { value: options.value, min, max, valueText: options.valueText },
    view: (meter) =>
      meter
        .root(h.div.class("p-x p-x-meter"))
        .children(
          h.div
            .class("p-x-meter-header")
            .children(
              meter.label(h.span.class("p-x-meter-label")).children(options.label),
              meter.value(h.span.class("p-x-meter-value"))
            ),
          host(h, "progress", { tone: options.tone }).children(
            meter
              .track(
                h.div.class(cx("progress", `tone-${options.tone ?? "auto"}`, "admin-next-light"))
              )
              .children(
                h.div
                  .class("indicator")
                  .style({ "--s-progress-indicator-inline-size": `${ratio * 100}%` })
              )
          )
        )
  })
}

/** The kit's `OTPField`: one Polaris input box per character. */
export const OTPField = <M>(
  h: Html.H<M>,
  options: ChildOptions<KitOTPFieldProps, KitOTPFieldEvents, M> & {
    readonly label: Content<M>
    readonly details?: Content<M> | undefined
  }
) => {
  const { details, label, ...child } = options
  return host(h, "text-field").children(
    h.div.class("input-field admin-next").children(
      h.div.class("label outside").children(fieldLabel(h, label)),
      KitOTPField(h, {
        ...child,
        view: (otp) =>
          otp
            .root(
              h.div
                .class("p-x p-x-otp")
                .attr("aria-label", typeof label === "string" ? label : undefined)
            )
            .children(
              Array.from({ length: otp.length }, (_, index) =>
                otp.input({ element: h.input.key(String(index)).class("p-x-otp-slot"), index })
              )
            )
      }),
      fieldDetails(h, { details })
    )
  )
}

/** A Polaris text field's frame around a control the kit draws. */
const fieldFrame = <M>(
  h: Html.H<M>,
  options: {
    readonly prefixIcon?: IconType | undefined
    readonly connectedRight?: Content<M> | undefined
    readonly invalid?: boolean | undefined
    readonly disabled?: boolean | undefined
  },
  control: Content<M>
) =>
  h.div
    .class(
      cx(
        options.invalid === true && "error",
        options.disabled === true && "disabled",
        "input-wrapper"
      )
    )
    .children(
      h.div
        .class("content")
        .children(
          h.div
            .class(cx("prefix-suffix-wrapper", options.prefixIcon !== undefined && "has-prefix"))
            .children(
              options.prefixIcon !== undefined &&
                h.div
                  .class("prefix-wrapper")
                  .children(
                    h.span.class("icon-wrapper").children(icon(h, { type: options.prefixIcon }))
                  ),
              control
            )
        ),
      options.connectedRight
    )

/** The kit's `TimeField` in a Polaris text field, with a clock icon. */
export const TimeField = <M>(
  h: Html.H<M>,
  options: ChildOptions<KitTimeFieldProps, KitTimeFieldEvents, M> & {
    readonly label: Content<M>
    readonly details?: Content<M> | undefined
    readonly error?: Content<M> | undefined
  }
) => {
  const { details, error, label, ...child } = options
  const disabled = child.props?.disabled === true
  const invalid = present(error)
  return host(h, "text-field").children(
    KitField(h, {
      key: child.key,
      props: { disabled, invalid, described: present(details) || invalid },
      view: (field) =>
        KitTimeField(h, {
          ...child,
          view: (time) =>
            field
              .root(h.div.class(cx("input-field", "admin-next", disabled && "disabled")))
              .children(
                field.label(h.label.class("label outside")).children(fieldLabel(h, label)),
                fieldFrame(
                  h,
                  { prefixIcon: "clock", invalid, disabled },
                  time
                    .input(field.control(h.input.attr("size", "1")))
                    .attr("placeholder", time.pattern)
                ),
                present(details) || invalid
                  ? field.description(fieldDetails(h, { details, error, disabled }))
                  : fieldDetails(h, { details, error, disabled })
              )
        })
    })
  )
}

export interface ComboboxOption {
  readonly value: string
  readonly label: string
}

/**
 * The kit's `Combobox`: a Polaris text field that filters a list drawn as
 * `<s-menu>`.
 */
export const Combobox = <M>(
  h: Html.H<M>,
  options: ChildOptions<KitComboboxProps, KitComboboxEvents, M, "items"> & {
    readonly label: Content<M>
    readonly options: ReadonlyArray<ComboboxOption>
    readonly placeholder?: string | undefined
    readonly emptyLabel?: Content<M> | undefined
  }
) => {
  const { emptyLabel, label, options: choices, placeholder, ...child } = options
  return host(h, "text-field").children(
    KitField(h, {
      key: child.key,
      props: { filled: child.props.value !== null },
      view: (field) =>
        KitCombobox(h, {
          ...child,
          props: { align: "start", sideOffset: 4, ...child.props, items: choices },
          view: (combobox) =>
            field.root(h.div.class("input-field admin-next")).children(
              field.label(h.label.class("label outside")).children(fieldLabel(h, label)),
              combobox.inputGroup(h.div.class("p-x-combobox-group")).children(
                fieldFrame(
                  h,
                  {
                    prefixIcon: "search",
                    connectedRight: h.div
                      .class("connected-right p-x-combobox-trigger")
                      .children(
                        combobox
                          .trigger(
                            h.button.class("p-x-icon-button").attr("aria-label", "Show options")
                          )
                          .children(
                            combobox
                              .icon(h.span.style({ display: "contents" }))
                              .children(icon(h, { type: "chevron-down" }))
                          )
                      )
                  },
                  combobox.input(field.control(h.input.attrs({ size: "1", placeholder })))
                )
              ),
              host(h, "menu").children(
                combobox.positioner(h.div.style(overlayPositioner)).children(
                  combobox
                    .popup(h.div.class("dialog popover p-x-combobox-popup").style(overlaySurface))
                    .children(
                      h.div.class("menu admin-next").children(
                        combobox
                          .empty(h.div.class("p-x-combobox-empty"))
                          .children(emptyLabel ?? "No results"),
                        combobox.list(h.div).children(
                          combobox.items.map((item) =>
                            combobox
                              .item({
                                element: h.div.key(item.value).class("menu-item"),
                                value: item.value
                              })
                              .children(
                                h.span
                                  .class("icon-layout")
                                  .children(
                                    host(h, "text").children(
                                      h.span
                                        .class(
                                          "text tone-auto color-base font-variant-numeric-auto"
                                        )
                                        .children(slot(h, item.label))
                                    )
                                  ),
                                combobox
                                  .itemIndicator({
                                    element: h.span.class("p-x-combobox-check"),
                                    value: item.value
                                  })
                                  ?.children(icon(h, { type: "check" }))
                              )
                          )
                        )
                      )
                    )
                )
              )
            )
        })
    })
  )
}

// ---------------------------------------------------------------------------
// Overlays: alert dialog, drawer, context menu and preview card
// ---------------------------------------------------------------------------

/** The kit's `AlertDialog`, drawn as a Polaris modal that only its buttons close. */
export const AlertDialog = <M>(
  h: Html.H<M>,
  options: ChildOptions<KitAlertDialogProps, KitDialogEvents, M> & ModalContent<M>,
  ...children: ReadonlyArray<Content<M>>
) => {
  const { heading, primaryAction, secondaryActions, size, trigger, ...child } = options
  return KitAlertDialog(h, {
    ...child,
    view: (dialog) =>
      drawModal(
        h,
        dialog,
        {
          heading,
          primaryAction,
          secondaryActions,
          size: size ?? "small",
          trigger,
          open: child.props.open
        },
        ...children
      )
  })
}

/** The kit's `Drawer`, as a Polaris surface that slides in from the side. */
export const Drawer = <M>(
  h: Html.H<M>,
  options: ChildOptions<KitDrawerProps, KitDrawerEvents, M> & {
    readonly trigger: { readonly label: Content<M>; readonly variant?: ButtonVariant | undefined }
    readonly heading: Content<M>
    readonly footer?: Content<M> | undefined
  },
  ...children: ReadonlyArray<Content<M>>
) => {
  const { footer, heading, trigger, ...child } = options
  const variant = trigger.variant ?? "auto"
  return KitDrawer(h, {
    ...child,
    props: { swipeDirection: "right", ...child.props },
    view: (drawer) =>
      h.span.style({ display: "contents" }).children(
        host(h, "button", { variant: trigger.variant }).children(
          drawer
            .trigger(h.button.class(polarisButton(variant)))
            .children(...buttonContent(h, { variant, children: [trigger.label] }))
        ),
        drawer.portal(h.div)?.children(
          drawer.backdrop(h.div.class("p-x-drawer-backdrop")),
          drawer.viewport(h.div.class("p-x-drawer-viewport")).children(
            drawer.popup(h.div.class("p-x p-x-drawer")).children(
              h.div.class("p-x-drawer-header").children(
                drawer.title(h.h2.class("p-x-drawer-title")).children(heading),
                host(h, "button", { variant: "tertiary", icon: "x" }).children(
                  drawer
                    .close(h.button.class(polarisButton("tertiary", { icon: "x", text: false })))
                    .attr("aria-label", "Close")
                    .children(...buttonContent(h, { variant: "tertiary", icon: "x", children: [] }))
                )
              ),
              drawer.content(h.div.class("p-x-drawer-content")).children(...children),
              present(footer) && h.div.class("p-x-drawer-footer").children(footer)
            )
          )
        )
      )
  })
}

export interface ContextMenuAction {
  readonly value: string
  readonly label: string
  readonly icon?: IconType | undefined
  readonly tone?: "auto" | "critical" | undefined
}

/** The kit's `ContextMenu`: a right-click area that opens an `<s-menu>`. */
export const ContextMenu = <M>(
  h: Html.H<M>,
  options: ChildOptions<KitContextMenuProps, KitContextMenuEvents, M, "items"> & {
    readonly actions: ReadonlyArray<ContextMenuAction>
  },
  ...children: ReadonlyArray<Content<M>>
) => {
  const { actions, ...child } = options
  return KitContextMenu(h, {
    ...child,
    props: { ...child.props, items: actions.map(({ label, value }) => ({ value, label })) },
    view: (menu) =>
      h.span.style({ display: "contents" }).children(
        menu.trigger(h.div.class("p-x p-x-context-area")).children(...children),
        host(h, "menu").children(
          menu.positioner(h.div.style(overlayPositioner)).children(
            menu.popup(h.div.class("dialog popover").style(overlaySurface)).children(
              h.div.class("menu admin-next").children(
                actions.map((action) =>
                  menu
                    .item({
                      element: h.div
                        .key(action.value)
                        .class(
                          cx(
                            "menu-item",
                            action.icon !== undefined && "has-icon",
                            action.tone === "critical" && "critical"
                          )
                        ),
                      value: action.value
                    })
                    .children(
                      h.span
                        .class("icon-layout")
                        .children(
                          action.icon !== undefined &&
                            icon(h, { type: action.icon, host: "internal-icon" }),
                          host(h, "text").children(
                            h.span
                              .class("text tone-auto color-base font-variant-numeric-auto")
                              .children(slot(h, action.label))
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

/** The kit's `PreviewCard`: a Polaris link that shows a popover on hover. */
export const PreviewCard = <M>(
  h: Html.H<M>,
  options: ChildOptions<KitPreviewCardProps, KitPreviewCardEvents, M> & {
    readonly href: string
    readonly label: Content<M>
  },
  ...children: ReadonlyArray<Content<M>>
) => {
  const { href, label, ...child } = options
  return KitPreviewCard(h, {
    ...child,
    props: { sideOffset: 4, align: "start", ...child.props },
    view: (card) =>
      h.span
        .style({ display: "contents" })
        .children(
          host(h, "link", { href }).children(
            card
              .trigger({ element: h.a.attr("href", href).class("link tone-auto") })
              .children(slot(h, label))
          ),
          card
            .portal(h.div)
            ?.children(
              host(h, "popover").children(
                card
                  .positioner(h.div.style(overlayPositioner))
                  .children(
                    card
                      .popup(h.div.class("popover p-x-preview-card").style(overlaySurface))
                      .children(h.div.class("p-x p-x-preview-card-content").children(...children))
                  )
              )
            )
        )
  })
}

// ---------------------------------------------------------------------------
// Scroll area and toasts
// ---------------------------------------------------------------------------

/** The kit's `ScrollArea`, with Polaris's scrollbar colors. */
export const ScrollArea = <M>(
  h: Html.H<M>,
  options: { readonly maxBlockSize: string },
  ...children: ReadonlyArray<Content<M>>
) =>
  KitScrollArea(h, {
    view: (area) =>
      area
        .root(
          h.div.class("p-x p-x-scroll-area").style({ "--p-x-scroll-max": options.maxBlockSize })
        )
        .children(
          area
            .viewport(h.div.class("p-x-scroll-viewport"))
            .children(area.content(h.div.class("p-x-scroll-content")).children(...children)),
          area.scrollbar({
            element: h.div.class("p-x-scrollbar"),
            thumb: h.div.class("p-x-scrollbar-thumb"),
            keepMounted: true
          })
        )
  })

/**
 * The kit's `ToastProvider`, drawn as the admin's toasts: dark, at the
 * bottom of the page. Post toasts to the provider from any component below
 * it, with `$.send(ToastProvider, { _tag: "RequestedAdd", toast })`. A toast
 * with `type: "error"` is drawn critical.
 */
export const Toasts = <M, R = never>(
  h: Html.H<M>,
  options: {
    readonly key?: string | undefined
    readonly props?: KitToastProviderProps | undefined
  },
  // The children may post to the provider, so they may need it.
  ...children: ReadonlyArray<View.Input<M, R>>
) =>
  KitToastProvider(h, {
    key: options.key,
    props: options.props,
    view: (provider) =>
      h.span.style({ display: "contents" }).children(
        ...children,
        provider.viewport(h.div.class("p-x p-x-toasts")).children(
          provider.toasts.map((toast) =>
            provider.root({ element: h.div.key(toast.id).class("p-x-toast"), toast }).children(
              h.div
                .class("p-x-toast-text")
                .children(
                  provider
                    .title({ element: h.span.class("p-x-toast-title"), toast })
                    .children(toast.title),
                  toast.description !== undefined &&
                    provider
                      .description({ element: h.span.class("p-x-toast-description"), toast })
                      .children(toast.description)
                ),
              provider
                .close({
                  element: h.button.class("p-x-toast-close").attr("aria-label", "Dismiss"),
                  toast
                })
                .children(icon(h, { type: "x" }))
            )
          )
        )
      )
  })
