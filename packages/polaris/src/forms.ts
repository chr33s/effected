/**
 * Forms: the text fields, `s-number-field`, `s-select`, `s-checkbox`,
 * `s-choice-list`, `s-switch`, `s-drop-zone`, `s-date-picker` and
 * `s-date-field`, each drawn from the matching `effect/ui/kit` component.
 *
 * Polaris draws native controls. Where the kit draws an ARIA control in
 * their place, such as a `<button role="checkbox">`, `polaris.css` gives it
 * the native control's rules.
 */
import { DateTime } from "effect"
import type { Html } from "effect/ui/html"
import {
  Button as KitButton,
  Calendar as KitCalendar,
  Checkbox as KitCheckbox,
  CheckboxGroup as KitCheckboxGroup,
  DatePicker as KitDatePicker,
  Field as KitField,
  FileDrop as KitFileDrop,
  Input as KitInput,
  NumberField as KitNumberField,
  RadioGroup as KitRadioGroup,
  Select as KitSelect,
  Switch as KitSwitch
} from "effect/ui/kit"
import type {
  CalendarEvents as KitCalendarEvents,
  CalendarProps as KitCalendarProps,
  CheckboxEvents as KitCheckboxEvents,
  CheckboxProps as KitCheckboxProps,
  DatePickerEvents as KitDatePickerEvents,
  DatePickerProps as KitDatePickerProps,
  FileDropEvents as KitFileDropEvents,
  FileDropProps as KitFileDropProps,
  NumberFieldEvents as KitNumberFieldEvents,
  NumberFieldProps as KitNumberFieldProps,
  SelectEvents as KitSelectEvents,
  SelectProps as KitSelectProps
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
import type { ChildOptions, Content } from "./internal.ts"

interface FieldText<M> {
  readonly label: Content<M>
  /** `"exclusive"` keeps the label for screen readers only. */
  readonly labelAccessibilityVisibility?: "visible" | "exclusive" | undefined
  readonly details?: Content<M> | undefined
  readonly error?: Content<M> | undefined
}

const present = (value: unknown): boolean =>
  value !== undefined && value !== null && value !== false && value !== ""

const visuallyHidden = {
  position: "absolute",
  width: "1px",
  height: "1px",
  overflow: "hidden",
  clip: "rect(0 0 0 0)",
  whiteSpace: "nowrap"
}

// ---------------------------------------------------------------------------
// Text fields
// ---------------------------------------------------------------------------

export interface TextFieldOptions<M> extends FieldText<M> {
  readonly key?: string | undefined
  readonly value: string
  readonly onInput?: ((value: string) => M) | undefined
  readonly name?: string | undefined
  readonly placeholder?: string | undefined
  readonly prefix?: string | undefined
  readonly suffix?: string | undefined
  readonly icon?: IconType | undefined
  readonly disabled?: boolean | undefined
  readonly readOnly?: boolean | undefined
  readonly required?: boolean | undefined
  readonly autocomplete?: string | undefined
}

type InputType = "text" | "email" | "url" | "password" | "search" | "number"

const textField = <M>(
  h: Html.H<M>,
  tag: string,
  type: InputType,
  options: TextFieldOptions<M> & {
    readonly multiline?: number | undefined
    readonly connectedRight?: Content<M> | undefined
    readonly inputClass?: string | undefined
    readonly inputMode?: string | undefined
  }
) => {
  const disabled = options.disabled === true
  const invalid = present(options.error)
  const hiddenLabel = options.labelAccessibilityVisibility === "exclusive"
  const prefix =
    options.icon !== undefined
      ? h.div
          .class("prefix-wrapper")
          .children(h.span.class("icon-wrapper").children(icon(h, { type: options.icon })))
      : options.prefix !== undefined
        ? h.div.class("prefix-wrapper").children(h.span.children(options.prefix))
        : null
  return host(h, tag, {
    label: typeof options.label === "string" ? options.label : undefined,
    disabled,
    readOnly: options.readOnly,
    error: typeof options.error === "string" ? options.error : undefined
  }).children(
    KitField(h, {
      key: options.key,
      props: {
        disabled,
        invalid,
        described: present(options.details) || invalid,
        filled: options.value !== ""
      },
      view: (field) => {
        const label = field
          .label(h.label.class("label outside"))
          .children(h.span.class("label-content").children(options.label))
        const control =
          options.multiline !== undefined
            ? field
                .control(
                  h.textarea
                    .class("scroll")
                    .attrs({
                      rows: String(options.multiline),
                      placeholder: options.placeholder,
                      name: options.name
                    })
                    .attr("readonly", options.readOnly === true ? "" : undefined)
                )
                .value(options.value)
                .on("input", ({ value }) => options.onInput?.(value))
            : KitInput(h, {
                element: field.control(
                  h.input
                    .class(options.inputClass)
                    .attrs({
                      type,
                      placeholder: options.placeholder,
                      name: options.name,
                      autocomplete: options.autocomplete ?? "on",
                      size: "1",
                      inputmode: options.inputMode
                    })
                    .attr("readonly", options.readOnly === true ? "" : undefined)
                ),
                props: { value: options.value, disabled },
                onUpdate: ({ value }) => options.onInput?.(value)
              })
        return field
          .root(
            h.div
              .class(
                cx(
                  "input-field",
                  "admin-next",
                  invalid && "transform-label",
                  disabled && "disabled",
                  hiddenLabel && "no-label"
                )
              )
              .attr("aria-disabled", disabled ? "true" : "false")
          )
          .children(
            hiddenLabel ? h.span.class("visually-hidden").children(label) : label,
            h.div
              .class(
                cx(
                  invalid && "error",
                  disabled && "disabled",
                  "input-wrapper",
                  options.multiline !== undefined && "textarea",
                  hiddenLabel && "no-label"
                )
              )
              .children(
                h.div
                  .class("content")
                  .children(
                    h.div
                      .class(cx("prefix-suffix-wrapper", prefix !== null && "has-prefix"))
                      .children(prefix, control)
                  ),
                options.suffix !== undefined &&
                  h.div.class("connected-right").children(h.span.children(options.suffix)),
                options.connectedRight
              ),
            present(options.details) || invalid
              ? field.description(
                  fieldDetails(h, { details: options.details, error: options.error, disabled })
                )
              : fieldDetails(h, { details: options.details, error: options.error, disabled })
          )
      }
    })
  )
}

/** `<s-text-field>`: a kit `Field` around a kit `Input`. */
export const TextField = <M>(h: Html.H<M>, options: TextFieldOptions<M>) =>
  textField(h, "text-field", "text", options)

/** `<s-email-field>`. */
export const EmailField = <M>(h: Html.H<M>, options: TextFieldOptions<M>) =>
  textField(h, "email-field", "email", options)

/** `<s-url-field>`. */
export const URLField = <M>(h: Html.H<M>, options: TextFieldOptions<M>) =>
  textField(h, "url-field", "url", options)

/** `<s-search-field>`: a text field with a search icon. */
export const SearchField = <M>(h: Html.H<M>, options: TextFieldOptions<M>) =>
  textField(h, "search-field", "search", { icon: "search", ...options })

/** `<s-money-field>`: a decimal text field. */
export const MoneyField = <M>(h: Html.H<M>, options: TextFieldOptions<M>) =>
  textField(h, "money-field", "text", {
    ...options,
    inputClass: "money-field",
    inputMode: "decimal"
  })

/** `<s-text-area>`. */
export const TextArea = <M>(
  h: Html.H<M>,
  options: TextFieldOptions<M> & { readonly rows?: number | undefined }
) => textField(h, "text-area", "text", { ...options, multiline: options.rows ?? 2 })

/**
 * `<s-password-field>`, with Polaris's button that shows the password. The
 * caller owns `revealed` and flips it on `onToggleReveal`.
 */
export const PasswordField = <M>(
  h: Html.H<M>,
  options: TextFieldOptions<M> & {
    readonly revealed?: boolean | undefined
    readonly onToggleReveal?: M | undefined
  }
) =>
  textField(h, "password-field", options.revealed === true ? "text" : "password", {
    ...options,
    connectedRight: h.div.class("connected-right").children(
      KitButton(h, {
        element: h.button
          .class("reveal-toggle")
          .attr("aria-label", options.revealed === true ? "Hide password" : "Show password"),
        onPress: options.onToggleReveal
      }).children(icon(h, { type: options.revealed === true ? "hide" : "view" }))
    )
  })

// ---------------------------------------------------------------------------
// Number field
// ---------------------------------------------------------------------------

/** `<s-number-field>`: the kit's `NumberField` in a Polaris text field. */
export const NumberField = <M>(
  h: Html.H<M>,
  options: ChildOptions<KitNumberFieldProps, KitNumberFieldEvents, M> &
    FieldText<M> & {
      readonly placeholder?: string | undefined
    }
) => {
  const {
    details,
    error,
    label,
    labelAccessibilityVisibility: _visibility,
    placeholder,
    ...child
  } = options
  const disabled = child.props?.disabled === true
  const invalid = present(error)
  const stepper = <B extends Content<M>>(button: B, type: IconType) =>
    h.div
      .class("inner-bg")
      .children(icon(h, { type, size: "small", hostAttributes: { size: "small" } }))
  return host(h, "number-field", {
    label: typeof label === "string" ? label : undefined,
    disabled
  }).children(
    KitField(h, {
      key: child.key,
      props: { disabled, invalid, described: present(details) || invalid },
      view: (field) =>
        KitNumberField(h, {
          ...child,
          view: (numberField) =>
            numberField
              .root(
                field.root(
                  h.div
                    .class(
                      cx(
                        "input-field",
                        "admin-next",
                        invalid && "transform-label",
                        disabled && "disabled"
                      )
                    )
                    .attr("aria-disabled", disabled ? "true" : "false")
                )
              )
              .children(
                field
                  .label(h.label.class("label outside"))
                  .children(h.span.class("label-content").children(label)),
                numberField
                  .group(
                    h.div.class(cx(invalid && "error", disabled && "disabled", "input-wrapper"))
                  )
                  .children(
                    h.div
                      .class("content")
                      .children(
                        h.div
                          .class("prefix-suffix-wrapper")
                          .children(
                            numberField.input(
                              field.control(
                                h.input.attrs({ inputmode: "decimal", size: "1", placeholder })
                              )
                            )
                          )
                      ),
                    h.div.class("connected-right").children(
                      h.div.children(
                        h.div.class("chevrons").children(
                          numberField
                            .increment({
                              element: h.button.class("increment").attr("tabindex", "-1")
                            })
                            .attr("aria-hidden", "true")
                            .children(stepper(null, "chevron-up")),
                          numberField
                            .decrement({
                              element: h.button.class("decrement").attr("tabindex", "-1")
                            })
                            .attr("aria-hidden", "true")
                            .children(stepper(null, "chevron-down"))
                        ),
                        h.div.class("plus-minus").children(
                          numberField
                            .decrement({
                              element: h.button.class("decrement").attr("tabindex", "-1")
                            })
                            .attr("aria-hidden", "true")
                            .children(stepper(null, "minus")),
                          numberField
                            .increment({
                              element: h.button.class("increment").attr("tabindex", "-1")
                            })
                            .attr("aria-hidden", "true")
                            .children(stepper(null, "plus"))
                        )
                      )
                    )
                  ),
                present(details) || invalid
                  ? field.description(fieldDetails(h, { details, error, disabled }))
                  : fieldDetails(h, { details, error, disabled })
              )
        })
    })
  )
}

// ---------------------------------------------------------------------------
// Select
// ---------------------------------------------------------------------------

export interface SelectOption {
  readonly value: string
  readonly label: string
  readonly disabled?: boolean | undefined
}

const stackStyle = (inlineSize: string) => ({
  blockSize: "auto",
  maxBlockSize: "none",
  minBlockSize: "0",
  inlineSize,
  maxInlineSize: "none",
  minInlineSize: "0",
  overflow: "visible",
  background: "var(--p-color-bg-surface-transparent, rgba(0, 0, 0, 0))",
  border: "0rem var(--p-color-border, rgba(227, 227, 227, 1)) solid",
  borderRadius: "0rem",
  paddingBlock: "0rem",
  paddingInline: "0rem",
  justifyContent: "normal",
  alignItems: "normal",
  alignContent: "normal",
  gap: "0rem",
  flexDirection: "column",
  flexWrap: "nowrap",
  display: "flex"
})

/** An element's inline style, by camelCase property. */
interface Style {
  [property: string]: string
}

const gridStyle = (columns: string | undefined, gap?: string) => {
  const style: Style = {
    blockSize: "auto",
    maxBlockSize: "none",
    minBlockSize: "0",
    inlineSize: "auto",
    maxInlineSize: "none",
    minInlineSize: "0",
    overflow: "visible",
    background: "var(--p-color-bg-surface-transparent, rgba(0, 0, 0, 0))",
    border: "0rem var(--p-color-border, rgba(227, 227, 227, 1)) solid",
    borderRadius: "0rem",
    paddingBlock: "0rem",
    paddingInline: "0rem",
    placeItems: "normal normal",
    placeContent: "normal normal",
    gap: "0rem"
  }
  if (gap !== undefined) {
    style.columnGap = gap
  }
  if (columns !== undefined) {
    style.gridTemplateColumns = columns
  }
  style.display = "grid"
  return style
}

/**
 * `<s-select>`: the kit's `Select`. Its trigger sits where Polaris has the
 * native `<select>`, and its popup is drawn as an `<s-menu>`.
 */
export const Select = <M>(
  h: Html.H<M>,
  options: ChildOptions<KitSelectProps, KitSelectEvents, M, "items"> &
    FieldText<M> & {
      readonly options: ReadonlyArray<SelectOption>
      readonly placeholder?: string | undefined
    }
) => {
  const {
    details,
    error,
    label,
    labelAccessibilityVisibility: _visibility,
    options: choices,
    placeholder: _placeholder,
    ...child
  } = options
  const disabled = child.props?.disabled === true
  return host(h, "select", {
    label: typeof label === "string" ? label : undefined,
    disabled
  }).children(
    KitSelect(h, {
      ...child,
      props: {
        align: "start",
        sideOffset: 4,
        ...child.props,
        items: choices.map(({ disabled, label, value }) => ({ value, label, disabled }))
      },
      view: (select) =>
        host(h, "stack", { direction: "block", inlineSize: "100%" })
          .attr("aria-disabled", disabled ? "true" : "false")
          .children(
            h.span
              .class("stack")
              .style(stackStyle("100%"))
              .children(
                slot(
                  h,
                  select
                    .label(h.div.class("label outside admin-next").attr("data-p-tree", "select"))
                    .children(label),
                  h.div
                    .attr("data-p-tree", "select")
                    .class(
                      cx("select", "admin-next", present(error) && "error", disabled && "disabled")
                    )
                    .children(
                      host(h, "stack", { direction: "block" }).children(
                        h.span
                          .class("stack")
                          .style(stackStyle("auto"))
                          .children(
                            slot(
                              h,
                              host(h, "grid", {
                                gridTemplateColumns: " 1fr",
                                columnGap: "small-400"
                              })
                                .attr("data-p-tree", "select")
                                .children(
                                  h.span
                                    .class("grid")
                                    .style(gridStyle(" 1fr", "0.25rem"))
                                    .children(
                                      slot(
                                        h,
                                        select.value(
                                          h.span
                                            .class(
                                              cx(
                                                "value",
                                                select.value === undefined && "placeholder"
                                              )
                                            )
                                            .attr("data-p-tree", "select")
                                        )
                                      )
                                    )
                                )
                            )
                          )
                      ),
                      h.span.class("select-arrow").children(icon(h, { type: "select" })),
                      select.trigger(
                        h.button.attr("aria-label", typeof label === "string" ? label : undefined)
                      ),
                      host(h, "menu").children(
                        select.positioner(h.div.style(overlayPositioner)).children(
                          select
                            .popup(h.div.class("dialog popover").style(overlaySurface))
                            .children(
                              h.div.class("menu admin-next").children(
                                choices.map((choice) =>
                                  select
                                    .item({
                                      element: h.div.key(choice.value).class("menu-item"),
                                      value: choice.value
                                    })
                                    .children(
                                      h.span
                                        .class("icon-layout")
                                        .children(
                                          host(h, "text").children(
                                            select
                                              .itemText(
                                                h.div
                                                  .class(
                                                    "text tone-auto color-base font-variant-numeric-auto"
                                                  )
                                                  .style({ display: "inline" })
                                              )
                                              .children(slot(h, choice.label))
                                          )
                                        )
                                    )
                                )
                              )
                            )
                        )
                      )
                    ),
                  h.div
                    .attr("data-p-tree", "select")
                    .style({ display: "contents" })
                    .children(fieldDetails(h, { details, error, disabled }))
                )
              )
          )
    })
  )
}

// ---------------------------------------------------------------------------
// Checkbox, choice list and switch
// ---------------------------------------------------------------------------

const checkPath =
  "M2.625 6.5L4.31197 8.74929C4.40826 8.87769 4.59887 8.88338 4.70266 8.76097L9.375 3.25"

const checkboxBox = <M>(
  h: Html.H<M>,
  state: { readonly checked: boolean; readonly indeterminate: boolean; readonly error: boolean }
) =>
  h.div.class(cx("checkbox", "admin-next", state.error && "error")).children(
    state.indeterminate
      ? icon(h, {
          type: "minus",
          size: "small",
          hostAttributes: { size: "small", "aria-hidden": "true" }
        })
      : h.svg
          .class("icon-checked")
          .attrs({ fill: "none", viewBox: "0 0 16 16", role: "presentation" })
          .children(h.path.attr("d", checkPath).class(state.checked ? "path-checked" : ""))
  )

/** `<s-checkbox>`: the kit's `Checkbox`. */
export const Checkbox = <M>(
  h: Html.H<M>,
  options: ChildOptions<KitCheckboxProps, KitCheckboxEvents, M> & FieldText<M>
) => {
  const { details, error, label, labelAccessibilityVisibility, ...child } = options
  const props = child.props ?? {}
  const checked = props.checked === true && props.indeterminate !== true
  const indeterminate = props.indeterminate === true
  const disabled = props.disabled === true
  const state = cx(checked && "checked", indeterminate && "indeterminate", disabled && "disabled")
  return host(h, "checkbox", {
    label: typeof label === "string" ? label : undefined,
    checked,
    indeterminate,
    disabled
  }).children(
    KitCheckbox(h, {
      ...child,
      view: (checkbox) =>
        h.div
          .class("root")
          .attr("aria-disabled", disabled ? "true" : "false")
          .children(
            h.label
              .class(
                cx(
                  "label-with-text",
                  labelAccessibilityVisibility !== "exclusive" && "label-with-visible-text",
                  state,
                  present(details) && "with-description"
                )
              )
              .children(
                h.span
                  .class("control")
                  .children(
                    checkbox.root(h.button.class(state)),
                    checkboxBox(h, { checked, indeterminate, error: present(error) })
                  ),
                h.span.class("label-text").children(label)
              ),
            fieldDetails(h, { details, error, disabled, adminNext: false })
          )
    })
  )
}

export interface Choice {
  readonly value: string
  readonly label: Content<never> | string
  readonly details?: string | undefined
  readonly disabled?: boolean | undefined
}

/**
 * `<s-choice-list>`: the kit's `RadioGroup`, or a `CheckboxGroup` of kit
 * `Checkbox`es with `multiple`.
 */
export const ChoiceList = <M>(
  h: Html.H<M>,
  options: FieldText<M> & {
    readonly key?: string | undefined
    readonly name?: string | undefined
    readonly choices: ReadonlyArray<{
      readonly value: string
      readonly label: string
      readonly disabled?: boolean | undefined
    }>
    readonly disabled?: boolean | undefined
  } & (
      | {
          readonly multiple?: false | undefined
          readonly value: string | null
          readonly onChange: (value: string) => M
        }
      | {
          readonly multiple: true
          readonly values: ReadonlyArray<string>
          readonly onChange: (values: ReadonlyArray<string>) => M
        }
    )
) => {
  const labelId = `${options.key ?? options.name ?? "choice-list"}-label`
  const legend = h.div
    .class("choice-list-label")
    .attr("id", labelId)
    .attr("aria-hidden", "true")
    .children(options.label)
  const choiceDetails = (index: number) =>
    h.div.attr("id", `choice-${index}-describedby`).class("field-details display-none")
  const fieldset = (...children: ReadonlyArray<Content<M>>) =>
    h.fieldset
      .class("choice-list")
      .attr("aria-labelledby", labelId)
      .children(
        legend,
        ...children,
        fieldDetails(h, {
          details: options.details,
          error: options.error,
          disabled: options.disabled,
          adminNext: false
        })
      )
  if (options.multiple === true) {
    const { onChange, values } = options
    return host(h, "choice-list", { name: options.name, multiple: true }).children(
      KitCheckboxGroup(h, {
        key: options.key,
        props: {
          value: values,
          allValues: options.choices.map((choice) => choice.value),
          name: options.name,
          disabled: options.disabled
        },
        onEmit: { Updated: ({ value }) => onChange(value) },
        view: (group) =>
          group.root(h.div.style({ display: "contents" })).children(
            fieldset(
              ...options.choices.flatMap((choice, index) => {
                const checked = values.includes(choice.value)
                const disabled = options.disabled === true || choice.disabled === true
                const state = cx(checked && "checked", disabled && "disabled")
                return [
                  h.label
                    .class("choice")
                    .attr("aria-disabled", disabled ? "true" : "false")
                    .children(
                      h.span.class("control").children(
                        KitCheckbox(h, {
                          key: choice.value,
                          props: { value: choice.value, disabled },
                          view: (checkbox) => checkbox.root(h.button.class(state))
                        }),
                        checkboxBox(h, {
                          checked,
                          indeterminate: false,
                          error: present(options.error)
                        })
                      ),
                      choice.label
                    ),
                  choiceDetails(index),
                  slot(h)
                ]
              })
            )
          )
      })
    )
  }
  const { onChange, value } = options
  return host(h, "choice-list", { name: options.name }).children(
    KitRadioGroup(h, {
      key: options.key,
      props: {
        value,
        items: options.choices.map(({ disabled, label, value }) => ({ value, label, disabled })),
        name: options.name,
        disabled: options.disabled
      },
      onEmit: { Picked: ({ value }) => onChange(value) },
      view: (group) =>
        group.root(h.div.style({ display: "contents" })).children(
          fieldset(
            ...options.choices.flatMap((choice, index) => {
              const disabled = options.disabled === true || choice.disabled === true
              return [
                h.label
                  .class("choice")
                  .attr("aria-disabled", disabled ? "true" : "false")
                  .children(
                    h.span.class("control").children(
                      group.radio({
                        element: h.button.class(cx("radio", error(options) && "error")),
                        value: choice.value
                      })
                    ),
                    choice.label
                  ),
                choiceDetails(index),
                slot(h)
              ]
            })
          )
        )
    })
  )
}

const error = (options: { readonly error?: unknown }) => present(options.error)

/** `<s-switch>`: the kit's `Switch`, drawn as Polaris's toggle. */
export const Switch = <M>(
  h: Html.H<M>,
  options: FieldText<M> & {
    readonly checked: boolean
    readonly onToggle?: ((checked: boolean) => M) | undefined
    readonly disabled?: boolean | undefined
    readonly name?: string | undefined
  }
) => {
  const disabled = options.disabled === true
  return host(h, "switch", {
    label: typeof options.label === "string" ? options.label : undefined,
    checked: options.checked,
    disabled
  }).children(
    KitSwitch(h, {
      props: { checked: options.checked, disabled, name: options.name },
      onToggle: ({ checked }) => options.onToggle?.(checked),
      view: (parts) =>
        h.span.style({ display: "contents" }).children(
          host(h, "grid").children(
            h.span
              .class("grid")
              .style(gridStyle(undefined))
              .children(
                slot(
                  h,
                  h.label
                    .attr("data-p-tree", "switch")
                    .class(
                      cx(
                        disabled && "disabled",
                        present(options.error) && "error",
                        present(options.details) && "has-details"
                      )
                    )
                    .children(
                      parts.root(h.button.class(cx(present(options.error) && "error"))),
                      options.labelAccessibilityVisibility === "exclusive"
                        ? h.span.style(visuallyHidden).children(options.label)
                        : options.label
                    )
                )
              )
          ),
          fieldDetails(h, {
            details: options.details,
            error: options.error,
            disabled,
            adminNext: false
          })
        )
    })
  )
}

// ---------------------------------------------------------------------------
// Drop zone
// ---------------------------------------------------------------------------

/** `<s-drop-zone>`: the kit's `FileDrop`. */
export const DropZone = <M>(
  h: Html.H<M>,
  options: ChildOptions<KitFileDropProps, KitFileDropEvents, M> &
    FieldText<M> & {
      readonly actionLabel?: string | undefined
      readonly acceptedLabel?: string | undefined
      readonly dragging?: boolean | undefined
    }
) => {
  const {
    acceptedLabel,
    actionLabel,
    details,
    dragging: _dragging,
    error,
    label,
    labelAccessibilityVisibility: _v,
    ...child
  } = options
  const accept = child.props?.accept
  const accepted =
    acceptedLabel ??
    (accept !== undefined && accept.length > 0 && accept.every((type) => type.startsWith("image/"))
      ? "Accepts image files"
      : undefined)
  return host(h, "drop-zone", { label: typeof label === "string" ? label : undefined }).children(
    KitFileDrop(h, {
      ...child,
      view: (fileDrop) =>
        h.div.class("drop-zone").children(
          h.label.class("label ").children(h.span.class("label-content").children(label)),
          fileDrop.root(h.div.class("container base")).children(
            h.div
              .class("overlay")
              .attr("aria-live", "polite")
              .attr("aria-atomic", "true")
              .children(
                host(h, "paragraph", { tone: "neutral" }).children(
                  h.p.class("paragraph color-base tone-neutral font-variant-numeric-auto").children(
                    slot(
                      h,
                      h.div
                        .class("overlay-text")
                        .attr("data-p-tree", "drop-zone")
                        .children("Drop files to upload"),
                      h.div
                        .class("icon-action")
                        .attr("data-p-tree", "drop-zone")
                        .children(icon(h, { type: "upload" }))
                    )
                  )
                )
              ),
            h.div.class("icon-action").children(icon(h, { type: "upload" })),
            h.div.class("button-action").children(
              host(h, "button").children(
                fileDrop
                  .trigger(
                    h.button.class(
                      buttonClass({
                        variant: "auto",
                        tone: "auto",
                        icon: false,
                        text: true,
                        disabled: false
                      })
                    )
                  )
                  .children(
                    ...buttonContent(h, {
                      variant: "auto",
                      children: [actionLabel ?? "Add files"]
                    })
                  )
              ),
              accepted !== undefined &&
                host(h, "paragraph", { color: "subdued" }).children(
                  h.p
                    .class("paragraph color-subdued tone-auto font-variant-numeric-auto")
                    .children(
                      slot(
                        h,
                        h.div
                          .class("accepted-file-types")
                          .attr("data-p-tree", "drop-zone")
                          .children(accepted)
                      )
                    )
                )
            )
          ),
          fieldDetails(h, { details, error, adminNext: false })
        )
    })
  )
}

// ---------------------------------------------------------------------------
// Date picker and date field
// ---------------------------------------------------------------------------

type Builder<M, T extends keyof HTMLElementTagNameMap> = Html.Element<
  M,
  never,
  Html.EventsOf<T>,
  HTMLElementTagNameMap[T],
  T
>

/** The `Calendar` parts a month view draws, from a `Calendar` or a `DatePicker`. */
interface CalendarDraw<M> {
  readonly month: {
    readonly month: DateTime.Utc
    readonly title: string
    readonly weeks: ReadonlyArray<ReadonlyArray<DateTime.Utc>>
  }
  readonly weekdays: ReadonlyArray<{ readonly short: string; readonly long: string }>
  readonly previous: Builder<M, "button">
  readonly next: Builder<M, "button">
  readonly grid: (element: Builder<M, "table">) => Builder<M, "table">
  readonly cell: (date: DateTime.Utc, element: Builder<M, "td">) => Builder<M, "td">
  readonly day: (date: DateTime.Utc, element: Builder<M, "button">) => Builder<M, "button">
}

const utc = (value: DateTime.DateTime | null | undefined): DateTime.Utc | null =>
  value === null || value === undefined ? null : DateTime.toUtc(value)

const sameDay = (a: DateTime.Utc | null | undefined, b: DateTime.Utc) =>
  a !== null && a !== undefined && DateTime.formatIsoDateUtc(a) === DateTime.formatIsoDateUtc(b)

const monthButton = <M>(
  h: Html.H<M>,
  element: Builder<M, "button">,
  type: IconType,
  label: string
) =>
  host(h, "button", { icon: type, variant: "tertiary" }).children(
    element
      .class(
        buttonClass({ variant: "tertiary", tone: "auto", icon: true, text: false, disabled: false })
      )
      .attr("aria-label", label)
      .children(...buttonContent(h, { variant: "tertiary", icon: type, children: [] }))
  )

const calendarView = <M>(
  h: Html.H<M>,
  calendar: CalendarDraw<M>,
  selected: DateTime.Utc | null | undefined,
  today: DateTime.Utc
) => {
  const month = calendar.month
  const [monthName = "", year = ""] = month.title.split(" ")
  const labelId = `table-grid-label-${monthName}-${year}`
  const shownMonth = DateTime.getPartUtc(month.month, "month")
  return host(h, "date-picker").children(
    h.div.class("date-picker admin-next-light").children(
      h.div
        .class("month-controls-container overlay is-not-wrapping")
        .children(
          h.div
            .class("month-button-wrapper")
            .children(monthButton(h, calendar.previous, "chevron-left", "Previous month")),
          h.div,
          h.div
            .class("month-button-wrapper")
            .children(monthButton(h, calendar.next, "chevron-right", "Next month"))
        ),
      h.div.class("table-container is-not-wrapping").children(
        h.div.class("table-wrapper").children(
          h.div.class("month-controls-container").children(
            h.div
              .class("hidden-icon")
              .attr("aria-hidden", "true")
              .children(monthButton(h, h.button.attr("tabindex", "-1"), "chevron-left", " ")),
            h.div
              .attr("aria-live", "polite")
              .children(
                h.div
                  .attr("id", labelId)
                  .class("monthyear-text")
                  .children(h.span.children(monthName), h.span.children(year))
              ),
            h.div
              .class("hidden-icon")
              .attr("aria-hidden", "true")
              .children(monthButton(h, h.button.attr("tabindex", "-1"), "chevron-right", " "))
          ),
          h.table
            .attr("role", "grid")
            .attr("aria-labelledby", labelId)
            .class("table-with-headers")
            .children(
              h.thead.children(
                h.tr.children(
                  ...calendar.weekdays.map((day) =>
                    h.th
                      .attrs({ abbr: day.long, "aria-label": day.long })
                      .class("weekday-header")
                      .children(day.short)
                  )
                )
              ),
              h.tbody
                .class("table-with-headers-content")
                .children(
                  h.tr
                    .class("table-with-headers-cell-container")
                    .children(...calendar.weekdays.map(() => h.td.class("table-with-headers-cell")))
                )
            ),
          h.div.class("table-content").children(
            calendar.grid(h.table.class("table").attr("aria-labelledby", labelId)).children(
              h.tbody.children(
                ...month.weeks.map((week) =>
                  h.tr.children(
                    ...week.map((date) => {
                      const inMonth = DateTime.getPartUtc(date, "month") === shownMonth
                      const key = DateTime.formatIsoDateUtc(date)
                      const isSelected = sameDay(selected, date)
                      const cell = calendar.cell(
                        date,
                        h.td
                          .key(key)
                          .class("day-cell is-enabled")
                          .attr("aria-selected", isSelected ? "true" : "false")
                      )
                      return inMonth
                        ? cell.children(
                            calendar
                              .day(
                                date,
                                h.button
                                  .key(key)
                                  .class(
                                    cx(
                                      "day-button",
                                      sameDay(today, date) && "is-today",
                                      isSelected && "selected single-selected"
                                    )
                                  )
                                  .attrs({
                                    "data-button-day-of-month": String(
                                      DateTime.getPartUtc(date, "day")
                                    ),
                                    "data-button-date": key
                                  })
                              )
                              .children(String(DateTime.getPartUtc(date, "day")))
                          )
                        : cell
                    })
                  )
                )
              )
            )
          )
        )
      )
    )
  )
}

/** `<s-date-picker>`: the kit's `Calendar`, one month at a time. */
export const DatePicker = <M>(
  h: Html.H<M>,
  options: ChildOptions<KitCalendarProps, KitCalendarEvents, M>
) =>
  KitCalendar(h, {
    ...options,
    props: { locale: "en-US", ...options.props, months: 1 },
    view: (calendar) =>
      calendar.root(h.div.style({ display: "contents" })).children(
        calendarView(
          h,
          {
            month: calendar.months[0],
            weekdays: calendar.weekdays,
            previous: calendar.previous(h.button),
            next: calendar.next(h.button),
            grid: (element) => calendar.months[0].grid(element),
            cell: (date, element) => calendar.months[0].cell({ element, date }),
            day: (date, element) => calendar.months[0].day({ element, date })
          },
          utc(options.props.value),
          DateTime.toUtc(options.props.today)
        )
      )
  })

/**
 * `<s-date-field>`: the kit's `DatePicker`, a typed date with a calendar
 * popup.
 */
export const DateField = <M>(
  h: Html.H<M>,
  options: ChildOptions<KitDatePickerProps, KitDatePickerEvents, M> &
    FieldText<M> & {
      readonly placeholder?: string | undefined
    }
) => {
  const { details, error, label, labelAccessibilityVisibility: _v, placeholder, ...child } = options
  const disabled = child.props?.disabled === true
  const invalid = present(error)
  // The popup's anchor, by id. Give each date field on a page its own `key`.
  const anchor = `p-date-field-${child.key ?? "default"}`
  return host(h, "date-field", {
    label: typeof label === "string" ? label : undefined,
    disabled
  }).children(
    KitField(h, {
      key: child.key,
      props: { disabled, invalid, described: present(details) || invalid },
      view: (field) =>
        KitDatePicker(h, {
          ...child,
          // Polaris places the calendar under the whole field, not the input.
          props: { locale: "en-CA", anchor, sideOffset: 6, ...child.props },
          view: (picker) =>
            h.div.class("date-field-container").children(
              field
                .root(
                  h.div
                    .class(
                      cx(
                        "input-field",
                        "admin-next",
                        invalid && "transform-label",
                        disabled && "disabled"
                      )
                    )
                    .attr("aria-disabled", disabled ? "true" : "false")
                )
                .children(
                  field
                    .label(h.label.class("label outside"))
                    .children(h.span.class("label-content").children(label)),
                  h.div
                    .class(cx(invalid && "error", disabled && "disabled", "input-wrapper"))
                    .attr("id", anchor)
                    .children(
                      h.div.class("content").children(
                        h.div.class("prefix-suffix-wrapper has-prefix").children(
                          h.div.class("prefix-wrapper").children(
                            h.span.class("icon-wrapper").children(
                              picker
                                .trigger(
                                  h.button.style({
                                    all: "unset",
                                    display: "contents",
                                    cursor: "pointer"
                                  })
                                )
                                .attr("aria-label", "Choose date")
                                .children(icon(h, { type: "calendar" }))
                            )
                          ),
                          picker.input(
                            field.member(
                              h.input.attrs({
                                placeholder: placeholder ?? "YYYY-MM-DD",
                                size: "1",
                                autocomplete: "off"
                              })
                            )
                          )
                        )
                      )
                    ),
                  present(details) || invalid
                    ? field.description(fieldDetails(h, { details, error, disabled }))
                    : fieldDetails(h, { details, error, disabled })
                ),
              picker.positioner(h.div.style(overlayPositioner)).children(
                picker
                  .popup(
                    h.div
                      .class("date-picker-container")
                      .attr("aria-label", "Date picker")
                      .style(overlaySurface)
                  )
                  .children(
                    picker.root(h.div.style({ display: "contents" })).children(
                      calendarView(
                        h,
                        {
                          month: picker.months[0],
                          weekdays: picker.weekdays,
                          previous: picker.previous(h.button),
                          next: picker.next(h.button),
                          grid: (element) => picker.months[0].grid(element),
                          cell: (date, element) => picker.months[0].cell({ element, date }),
                          day: (date, element) => picker.months[0].day({ element, date })
                        },
                        utc(child.props.value),
                        DateTime.toUtc(child.props.today)
                      )
                    )
                  )
              )
            )
        })
    })
  )
}
