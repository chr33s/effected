/**
 * Layout and structure: `s-box`, `s-stack`, `s-grid`, `s-grid-item`,
 * `s-divider`, `s-section`, `s-ordered-list`, `s-unordered-list` and
 * `s-table`.
 *
 * Polaris writes the layout props of a box, stack or grid into a `<style>`
 * in its shadow root. Here they go in the element's `style`, with the same
 * values.
 */
import type { Html } from "effect/ui/html"
import { cx, host, slot } from "./internal.ts"
import type { Content } from "./internal.ts"

export type Space =
  | "none"
  | "small-500"
  | "small-400"
  | "small-300"
  | "small-200"
  | "small-100"
  | "small"
  | "base"
  | "large"
  | "large-100"
  | "large-200"
  | "large-300"
  | "large-400"
  | "large-500"

const space: Readonly<Record<Space, string>> = {
  none: "0rem",
  "small-500": "0.125rem",
  "small-400": "0.25rem",
  "small-300": "0.375rem",
  "small-200": "0.5rem",
  "small-100": "0.75rem",
  small: "0.75rem",
  base: "1rem",
  large: "1.25rem",
  "large-100": "1.25rem",
  "large-200": "1.5rem",
  "large-300": "2rem",
  "large-400": "2.5rem",
  "large-500": "3rem"
}

/** One or two space keywords, as Polaris takes them: `"base"` or `"base large"`. */
export type SpaceShorthand = Space | `${Space} ${Space}`

const isSpace = (value: string): value is Space => Object.hasOwn(space, value)

const spaces = (value: SpaceShorthand): string =>
  value
    .split(" ")
    .map((part) => (isSpace(part) ? space[part] : undefined))
    .join(" ")

export type BorderRadius =
  | "none"
  | "small-200"
  | "small-100"
  | "small"
  | "base"
  | "large"
  | "large-100"
  | "large-200"

const radius: Readonly<Record<BorderRadius, string>> = {
  none: "0rem",
  "small-200": "0.25rem",
  "small-100": "0.375rem",
  small: "0.375rem",
  base: "0.5rem",
  large: "0.75rem",
  "large-100": "0.75rem",
  "large-200": "1rem"
}

export type Background = "transparent" | "base" | "subdued" | "strong"

const background: Readonly<Record<Background, string>> = {
  transparent: "var(--p-color-bg-surface-transparent, rgba(0, 0, 0, 0))",
  base: "var(--p-color-bg-surface, rgba(255, 255, 255, 1))",
  subdued: "var(--p-color-bg-surface-secondary, rgba(247, 247, 247, 1))",
  strong: "var(--p-color-bg-surface-tertiary, rgba(243, 243, 243, 1))"
}

/** CSS values by Polaris keyword, looked up by any string. */
interface Tokens {
  readonly [keyword: string]: string
}

/** An element's inline style, by camelCase property. */
interface Style {
  [property: string]: string
}

const borderWidth: Tokens = {
  none: "0rem",
  "small-100": "0.04125rem",
  small: "0.04125rem",
  base: "0.0625rem",
  large: "0.125rem",
  "large-100": "0.125rem"
}

const borderColor: Tokens = {
  base: "var(--p-color-border, rgba(227, 227, 227, 1))",
  subdued: "var(--p-color-border-secondary, rgba(235, 235, 235, 1))",
  strong: "var(--p-color-border-tertiary, rgba(204, 204, 204, 1))"
}

/** `size color style`, each optional, such as `"base"` or `"base strong dashed"`. */
export type Border = string

const border = (value: Border | undefined): string => {
  const [size = "none", color = "base", style = "solid"] = (value ?? "none").split(" ")
  return `${borderWidth[size] ?? "0rem"} ${borderColor[color] ?? borderColor.base} ${style}`
}

export interface BoxProps {
  readonly padding?: SpaceShorthand | undefined
  readonly paddingBlock?: SpaceShorthand | undefined
  readonly paddingInline?: SpaceShorthand | undefined
  readonly background?: Background | undefined
  readonly border?: Border | undefined
  readonly borderRadius?: BorderRadius | undefined
  readonly blockSize?: string | undefined
  readonly minBlockSize?: string | undefined
  readonly maxBlockSize?: string | undefined
  readonly inlineSize?: string | undefined
  readonly minInlineSize?: string | undefined
  readonly maxInlineSize?: string | undefined
  readonly overflow?: "visible" | "hidden" | undefined
  readonly display?: "auto" | "none" | undefined
}

const boxStyle = (props: BoxProps, display: string): Style => {
  const padding = spaces(props.padding ?? "none").split(" ")
  const style: Style = {
    blockSize: props.blockSize ?? "auto",
    maxBlockSize: props.maxBlockSize ?? "none",
    minBlockSize: props.minBlockSize ?? "0",
    inlineSize: props.inlineSize ?? "auto",
    maxInlineSize: props.maxInlineSize ?? "none",
    minInlineSize: props.minInlineSize ?? "0",
    overflow: props.overflow ?? "visible",
    background: background[props.background ?? "transparent"],
    border: border(props.border),
    borderRadius: radius[props.borderRadius ?? "none"],
    paddingBlock:
      props.paddingBlock !== undefined ? spaces(props.paddingBlock) : (padding[0] ?? ""),
    paddingInline:
      props.paddingInline !== undefined
        ? spaces(props.paddingInline)
        : (padding[1] ?? padding[0] ?? ""),
    display: props.display === "none" ? "none" : display
  }
  return style
}

/** `<s-box>`. */
export const Box = <M>(h: Html.H<M>, props: BoxProps, ...children: ReadonlyArray<Content<M>>) =>
  host(h, "box").children(
    h.span
      .class("box")
      .style(boxStyle(props, "block"))
      .children(slot(h, ...children))
  )

type Justify =
  | "normal"
  | "start"
  | "end"
  | "center"
  | "space-between"
  | "space-around"
  | "space-evenly"
  | "stretch"
type Align = "normal" | "start" | "end" | "center" | "baseline" | "stretch"

export interface StackProps extends BoxProps {
  readonly direction?: "block" | "inline" | undefined
  readonly gap?: Space | undefined
  readonly rowGap?: Space | undefined
  readonly columnGap?: Space | undefined
  readonly justifyContent?: Justify | undefined
  readonly alignItems?: Align | undefined
  readonly alignContent?: Justify | undefined
}

/** `<s-stack>`: a flex column, or a wrapping row with `direction: "inline"`. */
export const Stack = <M>(
  h: Html.H<M>,
  props: StackProps,
  ...children: ReadonlyArray<Content<M>>
) => {
  const inline = props.direction === "inline"
  const style: Style = {
    ...boxStyle(props, "flex"),
    justifyContent: props.justifyContent ?? "normal",
    alignItems: props.alignItems ?? "normal",
    alignContent: props.alignContent ?? "normal",
    gap: space[props.gap ?? "none"]
  }
  if (props.rowGap !== undefined) {
    style.rowGap = space[props.rowGap]
  }
  if (props.columnGap !== undefined) {
    style.columnGap = space[props.columnGap]
  }
  style.flexDirection = inline ? "row" : "column"
  style.flexWrap = inline ? "wrap" : "nowrap"
  return host(h, "stack", { direction: props.direction }).children(
    h.span
      .class("stack")
      .style(style)
      .children(slot(h, ...children))
  )
}

export interface GridProps extends BoxProps {
  readonly gridTemplateColumns?: string | undefined
  readonly gridTemplateRows?: string | undefined
  readonly gap?: Space | undefined
  readonly rowGap?: Space | undefined
  readonly columnGap?: Space | undefined
  readonly justifyItems?: Align | undefined
  readonly alignItems?: Align | undefined
  readonly justifyContent?: Justify | undefined
  readonly alignContent?: Justify | undefined
}

const gridStyle = (props: GridProps): Style => {
  // Inserted in order: each longhand follows the shorthand it refines.
  const style: Style = { ...boxStyle(props, "grid"), placeItems: "normal normal" }
  if (props.alignItems !== undefined) {
    style.alignItems = props.alignItems
  }
  if (props.justifyItems !== undefined) {
    style.justifyItems = props.justifyItems
  }
  style.placeContent = "normal normal"
  if (props.alignContent !== undefined) {
    style.alignContent = props.alignContent
  }
  if (props.justifyContent !== undefined) {
    style.justifyContent = props.justifyContent
  }
  style.gap = space[props.gap ?? "none"]
  if (props.rowGap !== undefined) {
    style.rowGap = space[props.rowGap]
  }
  if (props.columnGap !== undefined) {
    style.columnGap = space[props.columnGap]
  }
  if (props.gridTemplateRows !== undefined) {
    style.gridTemplateRows = props.gridTemplateRows
  }
  if (props.gridTemplateColumns !== undefined) {
    style.gridTemplateColumns = props.gridTemplateColumns
  }
  return style
}

/** `<s-grid>`. */
export const Grid = <M>(h: Html.H<M>, props: GridProps, ...children: ReadonlyArray<Content<M>>) =>
  host(h, "grid").children(
    h.span
      .class("grid")
      .style(gridStyle(props))
      .children(slot(h, ...children))
  )

/** `<s-grid-item>`. */
export const GridItem = <M>(
  h: Html.H<M>,
  props: BoxProps & {
    readonly gridColumn?: string | undefined
    readonly gridRow?: string | undefined
  },
  ...children: ReadonlyArray<Content<M>>
) =>
  host(h, "grid-item").children(
    h.span
      .class("grid-item")
      .style({
        ...boxStyle(props, "block"),
        gridColumn: props.gridColumn ?? "auto",
        gridRow: props.gridRow ?? "auto"
      })
      .children(slot(h, ...children))
  )

/** `<s-divider>`. */
export const Divider = <M>(
  h: Html.H<M>,
  options: {
    readonly direction?: "inline" | "block" | undefined
    readonly color?: "base" | "strong" | undefined
  } = {}
) =>
  host(h, "divider", { direction: options.direction, color: options.color }).children(
    h.hr.class(cx(`direction-${options.direction ?? "inline"}`, `color-${options.color ?? "base"}`))
  )

/** `<s-section>`: a card, with its heading above it. */
export const Section = <M>(
  h: Html.H<M>,
  options: {
    readonly heading?: Content<M> | undefined
    readonly padding?: "base" | "none" | undefined
  },
  ...children: ReadonlyArray<Content<M>>
) => {
  const hasHeading =
    options.heading !== undefined && options.heading !== null && options.heading !== ""
  return host(h, "section", { padding: options.padding }).children(
    h.section
      .class(cx("section", hasHeading && "heading-outside", "admin-next-light", "top-level"))
      .children(
        hasHeading &&
          h.div
            .class("header-wrapper")
            .children(
              h.div
                .class("header-inline-start")
                .children(
                  h.div
                    .class("section-heading")
                    .children(
                      h.div
                        .class("section-heading-text")
                        .children(
                          host(h, "heading", { fontSize: "large" }).children(
                            h.h2.class("heading size-large").children(slot(h, options.heading))
                          )
                        )
                    )
                )
            ),
        h.div
          .class(cx("card", "admin-next", "level-1", `padding-${options.padding ?? "base"}`))
          .children(slot(h, ...children))
      )
  )
}

const listItem = <M>(h: Html.H<M>, item: Content<M>) =>
  h.li.children(slot(h, host(h, "list-item").children(slot(h, item))))

/** `<s-ordered-list>`: one `<li>` per item. */
export const OrderedList = <M>(h: Html.H<M>, ...items: ReadonlyArray<Content<M>>) =>
  host(h, "ordered-list").children(h.ol.children(...items.map((item) => listItem(h, item))))

/** `<s-unordered-list>`: one `<li>` per item. */
export const UnorderedList = <M>(h: Html.H<M>, ...items: ReadonlyArray<Content<M>>) =>
  host(h, "unordered-list").children(h.ul.children(...items.map((item) => listItem(h, item))))

/**
 * `<s-table>`, from a header row and a body. Build them with
 * `TableHeaderRow`, `TableHeader`, `TableBody`, `TableRow` and `TableCell`.
 */
export const Table = <M>(
  h: Html.H<M>,
  options: { readonly columns: number; readonly header: Content<M>; readonly body: Content<M> }
) =>
  host(h, "table").children(
    h.div
      .class("table-wrapper admin-next")
      .attr("role", "none")
      .children(
        host(h, "internal-scroll-box", { overflow: "auto hidden" }).children(
          host(h, "box", {
            padding: "none",
            background: "transparent",
            border: "none",
            borderRadius: "none"
          }).children(
            h.span
              .class("box")
              .style(boxStyle({}, "block"))
              .children(
                slot(
                  h,
                  h.div
                    .attr("data-p-tree", "internal-scroll-box")
                    .attr("id", "scroll-container")
                    .class("scroll overflow-auto-hidden")
                    .attr("tabindex", "-1")
                    .style({ scrollPadding: "1rem" })
                    .children(
                      slot(
                        h,
                        h.div
                          .attr("data-p-tree", "table")
                          .class("table admin-next")
                          .attr("role", "grid")
                          .style({ "--s-table-column-count": String(options.columns) })
                          .children(
                            h.div
                              .class("table-head")
                              .attr("role", "none")
                              .children(slot(h, options.header)),
                            slot(h, options.body)
                          )
                      )
                    )
                )
              )
          )
        )
      )
  )

/** `<s-table-header-row>`. */
export const TableHeaderRow = <M>(h: Html.H<M>, ...headers: ReadonlyArray<Content<M>>) =>
  host(h, "table-header-row").children(
    h.div
      .class("table-header-row admin-next")
      .attr("role", "row")
      .children(slot(h, ...headers))
  )

/** `<s-table-header>`. */
export const TableHeader = <M>(
  h: Html.H<M>,
  options: { readonly format?: "base" | "numeric" | "currency" | undefined },
  ...children: ReadonlyArray<Content<M>>
) =>
  host(h, "table-header", { format: options.format }).children(
    h.div
      .class(
        cx(
          "table-header",
          "admin-next",
          options.format !== undefined && options.format !== "base" && `format-${options.format}`
        )
      )
      .attr("role", "columnheader")
      .children(h.div.class("table-header-content").children(slot(h, ...children)))
  )

/** `<s-table-body>`. */
export const TableBody = <M>(h: Html.H<M>, ...rows: ReadonlyArray<Content<M>>) =>
  host(h, "table-body").children(
    h.div
      .class("table-body admin-next")
      .attr("role", "rowgroup")
      .children(slot(h, ...rows))
  )

/** `<s-table-row>`. */
export const TableRow = <M>(h: Html.H<M>, ...cells: ReadonlyArray<Content<M>>) =>
  host(h, "table-row").children(
    h.div
      .class("table-row admin-next")
      .attr("role", "row")
      .children(slot(h, ...cells))
  )

/**
 * `<s-table-cell>`. Polaris copies its column header's `format` to the
 * cells; here the cell takes it.
 */
export const TableCell = <M>(
  h: Html.H<M>,
  options: { readonly format?: "base" | "numeric" | "currency" | undefined },
  ...children: ReadonlyArray<Content<M>>
) =>
  host(h, "table-cell").children(
    h.div
      .class(
        cx(
          "table-cell",
          "admin-next",
          options.format !== undefined && options.format !== "base" && `format-${options.format}`
        )
      )
      .attr("role", "gridcell")
      .children(h.div.class("table-cell-content").children(slot(h, ...children)))
  )
