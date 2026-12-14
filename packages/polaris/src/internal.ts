import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { icons } from "./icons.ts"
import type { IconShape, IconType } from "./icons.ts"

/**
 * The options a kit component takes from its parent, `key`, `onEmit` and
 * `onFailure`, with `props` optional and without the props the view
 * function sets itself.
 */
export type ChildOptions<P, E, M, Omitted extends PropertyKey = never> = Omit<
  View.Child.Options<P, E, M>,
  "props"
> &
  (Record<never, never> extends Omit<P, Omitted>
    ? { readonly props?: Omit<P, Omitted> | undefined }
    : { readonly props: Omit<P, Omitted> })

/** What a view function accepts as content: text, nodes, builders or lists of them. */
export type Content<M> = View.Input<M>

/** A host element's attributes. `undefined` and `false` leave one out. */
export type HostAttributes = Readonly<Record<string, string | number | boolean | undefined>>

const attributeValue = (value: string | number | boolean | undefined): string | undefined =>
  value === undefined || value === false ? undefined : value === true ? "" : String(value)

/**
 * The element that stands in for a Polaris custom element, such as
 * `<s-button>`. `polaris.css` scopes the component's rules to it by
 * `data-p`, and its `:host([...])` rules read the attributes, so they are
 * written lowercase, as the custom element would have them.
 */
export const host = <M>(h: Html.H<M>, name: string, attributes: HostAttributes = {}) => {
  let element = h.span.attr("data-p", name)
  for (const [key, value] of Object.entries(attributes)) {
    element = element.attr(key.toLowerCase(), attributeValue(value))
  }
  return element
}

/** A `<slot>`, where the caller's content goes, as in the shadow root. */
export const slot = <M>(h: Html.H<M>, ...children: ReadonlyArray<Content<M>>) =>
  h.slot.children(...children)

/** Joins class tokens, leaving out empty ones. */
export const cx = (...tokens: ReadonlyArray<string | false | null | undefined>): string =>
  tokens.filter((token) => typeof token === "string" && token !== "").join(" ")

const svg = <M>(h: Html.H<M>, shape: IconShape) =>
  h.svg.attrs({ xmlns: "http://www.w3.org/2000/svg", viewBox: shape.viewBox }).children(
    ...shape.children.map(([tag, attributes]) => {
      switch (tag) {
        case "circle":
          return h.circle.attrs(attributes)
        case "rect":
          return h.rect.attrs(attributes)
        case "line":
          return h.line.attrs(attributes)
        case "polyline":
          return h.polyline.attrs(attributes)
        case "polygon":
          return h.polygon.attrs(attributes)
        case "ellipse":
          return h.ellipse.attrs(attributes)
        case "g":
          return h.g.attrs(attributes)
        case "path":
          return h.path.attrs(attributes)
        default:
          return undefined
      }
    })
  )

export interface IconOptions {
  readonly type: IconType
  readonly size?: "base" | "small" | undefined
  readonly tone?: string | undefined
  readonly color?: "base" | "subdued" | undefined
  /** The host's tag: `icon`, or `internal-icon` where Polaris draws its own. */
  readonly host?: "icon" | "internal-icon" | undefined
  readonly hostAttributes?: HostAttributes | undefined
}

/** The `<s-icon>` or `<s-internal-icon>` Polaris draws: a span around an SVG. */
export const icon = <M>(h: Html.H<M>, options: IconOptions) => {
  const definition: { readonly base: IconShape; readonly small?: IconShape } = icons[options.type]
  const size = options.size ?? "base"
  const shape = size === "small" ? (definition.small ?? definition.base) : definition.base
  return host(h, options.host ?? "icon", {
    type: options.type,
    ...options.hostAttributes
  }).children(
    h.span
      .attr("aria-hidden", "true")
      .class(
        cx(
          "icon",
          `color-${options.color ?? "base"}`,
          `tone-${options.tone ?? "auto"}`,
          `size-${size}`,
          shape.experimental && "experimental"
        )
      )
      .children(svg(h, shape))
  )
}

/** The details or error line under a form control. */
export const fieldDetails = <M>(
  h: Html.H<M>,
  options: {
    readonly id?: string | undefined
    readonly details?: Content<M> | undefined
    readonly error?: Content<M> | undefined
    readonly disabled?: boolean | undefined
    readonly adminNext?: boolean | undefined
    readonly empty?: boolean | undefined
  }
) => {
  const hasError = options.error !== undefined && options.error !== null && options.error !== ""
  const hasDetails =
    options.details !== undefined && options.details !== null && options.details !== ""
  return h.div
    .attr("id", options.id)
    .attr("aria-live", hasError ? "polite" : undefined)
    .class(
      cx(
        "field-details",
        options.adminNext !== false && "admin-next",
        hasError && "field-details-error",
        options.disabled === true && "field-details-disabled",
        !hasError && !hasDetails && "display-none"
      )
    )
    .children(
      ...(hasError
        ? [
            h.span.class("field-details-icon").children(
              icon(h, {
                type: "alert-circle",
                size: "small",
                hostAttributes: { size: "small", tone: "auto" }
              })
            ),
            options.error
          ]
        : [hasDetails ? options.details : null])
    )
}

/** The id of an element inside a component, unique per `key`. */
export const partId = (key: string | undefined, part: string): string => `p-${key ?? "x"}-${part}`

export type ButtonVariant = "auto" | "primary" | "secondary" | "tertiary"
export type ButtonTone = "auto" | "neutral" | "critical"

/** The classes of the `<button>` in an `<s-button>` shadow root. */
export const buttonClass = (options: {
  readonly variant: ButtonVariant
  readonly tone: ButtonTone
  readonly icon: boolean
  readonly text: boolean
  readonly disabled: boolean
  readonly menu?: boolean
}) =>
  cx(
    "button",
    "admin-next",
    (options.variant === "auto" || options.variant === "secondary") && "fill-layer",
    "size-base",
    `tone-${options.tone}`,
    options.disabled && "disabled",
    `variant-${options.variant}`,
    options.icon && (options.text || options.menu === true ? "icon-with-text" : "icon-only"),
    options.menu === true && "menu-activator"
  )

export const buttonContent = <M>(
  h: Html.H<M>,
  options: {
    readonly variant: ButtonVariant
    readonly icon?: IconType | undefined
    readonly children: ReadonlyArray<Content<M>>
    readonly menu?: boolean
  }
): ReadonlyArray<Content<M>> => [
  ...(options.variant === "auto" || options.variant === "secondary"
    ? [
        h.span.class("fill").attr("aria-hidden", "true"),
        h.span.class("decoration").attr("aria-hidden", "true")
      ]
    : []),
  h.span.class("content").children(
    options.icon !== undefined &&
      icon(h, {
        type: options.icon,
        host: "internal-icon",
        hostAttributes: { size: "base", tone: "auto" }
      }),
    h.span.class("text-wrapper").children(slot(h, ...options.children)),
    options.menu === true &&
      h.span.class("disclosure").children(
        icon(h, {
          type: "chevron-down",
          size: "small",
          host: "internal-icon",
          hostAttributes: { size: "small", tone: "auto" }
        })
      )
  )
]

/**
 * Polaris's overlay is one top-layer element, positioned and painted. The
 * kit places a positioner, with the side offset as its padding, around the
 * popup, so the positioner sizes to its content and the popup takes the
 * Polaris class, in the flow of the positioner.
 */
export const overlayPositioner = {
  inlineSize: "max-content",
  maxInlineSize: "calc(100vw - 32px)",
  // A popover's own browser styles; the kit sets `padding-top` for the offset.
  border: "0",
  paddingInline: "0",
  paddingBottom: "0",
  background: "transparent",
  color: "inherit",
  overflow: "visible"
}

/** Undoes the `position: fixed` placement Polaris gives its overlay element. */
export const overlaySurface = { position: "relative", inset: "auto", margin: "0" }
