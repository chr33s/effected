/**
 * Documentation UI components built with `effect/ui`, `effect/ui/html`, and
 * `effect/ui/kit` (`Collapsible`, `Tooltip`).
 *
 * `DocTabs` and `DocAccordionGroup` live in `./render.ts` so their panels can
 * recursively render all Holocron Markdown islands and SPA links.
 *
 * @since 0.1.0
 */
import { Command, UiSchema } from "effect/ui"
import type { View } from "effect/ui"
import { Html } from "effect/ui/html"
import { Collapsible, Tooltip } from "effect/ui/kit"
import { Effect, Match, Schema } from "effect"
import { docLink } from "../internal/helpers.ts"
import { HighlightLines, plainHighlightLines } from "./tokens.ts"

/* ── Code block meta parser ──────────────────────────────────────────── */

/**
 * Parsed metadata from a fenced code block's info string.
 * Supports `title="..."`, `filename="..."`, `{1,3-5}` highlight lines,
 * `showLineNumbers` / `lines`, and plain filename as first token.
 *
 * @since 0.1.0
 * @category models
 */
export interface ParsedCodeMeta {
  readonly title?: string | undefined
  readonly highlightLines: ReadonlySet<number>
  readonly showLineNumbers: boolean
}

const MAX_HIGHLIGHT_RANGE = 10_000
const MAX_HIGHLIGHT_LINE = 1_000_000

/**
 * Parse a fenced code block's `meta` string (e.g. `title="app.ts" {1,3-5} showLineNumbers`).
 *
 * @since 0.1.0
 * @category utilities
 */
export const parseCodeMeta = (meta: string | undefined): ParsedCodeMeta => {
  const highlightLines = new Set<number>()
  if (meta === undefined || meta.trim().length === 0) {
    return { highlightLines, showLineNumbers: false }
  }

  let title: string | undefined
  const titleMatch = /(?:^|\s)(?:title|filename)=(["'])((?:(?!\1).)+)\1/.exec(meta)
  if (titleMatch?.[2] !== undefined) {
    title = titleMatch[2]
  }

  const rangeMatch = /\{([0-9,\s-]+)\}/.exec(meta)
  if (rangeMatch?.[1] !== undefined) {
    for (const part of rangeMatch[1].split(",")) {
      const trimmed = part.trim()
      if (trimmed.includes("-")) {
        const bounds = trimmed.split("-")
        if (bounds.length !== 2) {
          continue
        }
        const [startRaw, endRaw] = bounds
        const start = Number(startRaw)
        const end = Number(endRaw)
        if (
          Number.isInteger(start) &&
          Number.isInteger(end) &&
          start > 0 &&
          end >= start &&
          end <= MAX_HIGHLIGHT_LINE &&
          end - start <= MAX_HIGHLIGHT_RANGE &&
          highlightLines.size + (end - start + 1) <= MAX_HIGHLIGHT_RANGE
        ) {
          for (let n = start; n <= end; n++) {
            highlightLines.add(n)
          }
        }
      } else {
        const n = Number(trimmed)
        if (
          Number.isInteger(n) &&
          n > 0 &&
          n <= MAX_HIGHLIGHT_LINE &&
          highlightLines.size < MAX_HIGHLIGHT_RANGE
        ) {
          highlightLines.add(n)
        }
      }
    }
  }

  const showLineNumbers = /\b(showLineNumbers|lines|lineNumbers)\b/.test(meta)

  if (title === undefined) {
    const stripped = meta
      .replaceAll(/(?:^|\s)(?:title|filename)=(["'])(?:(?!\1).)+\1/g, " ")
      .replaceAll(/\{[0-9,\s-]+\}/g, "")
      .replaceAll(/\b(showLineNumbers|lines|lineNumbers|expandable|wrap)\b/g, "")
      .trim()
    if (stripped.length > 0 && !stripped.includes("=")) {
      title = stripped.replaceAll(/^["']|["']$/g, "")
    }
  }

  return {
    ...(title !== undefined ? { title } : null),
    highlightLines,
    showLineNumbers
  }
}

/* ── Copyable CodeBlock (effect/ui stateful component) ───────────────── */

const CodeBlockProps = Schema.Struct({
  code: Schema.String,
  language: Schema.optional(Schema.String),
  meta: Schema.optional(Schema.String),
  tokens: Schema.optional(HighlightLines)
})

const CodeBlockMessage = UiSchema.TaggedEnum({
  ClickedCopy: {},
  Copied: { seq: Schema.Int },
  CopyFailed: { seq: Schema.Int },
  ResetCopied: { seq: Schema.Int }
})

const CopyCodeCommand = Command.make(
  "Holocron.CopyCode",
  { args: { text: Schema.String, seq: Schema.Int } },
  ({ text, seq }) =>
    Effect.tryPromise(async () => {
      if (typeof navigator === "undefined" || navigator.clipboard === undefined) {
        return CodeBlockMessage.CopyFailed({ seq })
      }
      await navigator.clipboard.writeText(text)
      return CodeBlockMessage.Copied({ seq })
    }).pipe(Effect.orElseSucceed(() => CodeBlockMessage.CopyFailed({ seq })))
)

const ResetCopiedCommand = Command.make(
  "Holocron.ResetCopied",
  { args: { seq: Schema.Int } },
  ({ seq }) => Effect.sleep("1800 millis").pipe(Effect.as(CodeBlockMessage.ResetCopied({ seq })))
)

/**
 * Interactive documentation code block with optional filename/title header,
 * line highlighting, line numbers, and copy-to-clipboard button.
 *
 * @since 0.1.0
 * @category components
 */
export const DocCodeBlock = Html.component({
  name: "HolocronCodeBlock",
  props: CodeBlockProps,
  model: Schema.Struct({ copied: Schema.Boolean, copySeq: Schema.Int }),
  message: CodeBlockMessage
}).make({
  init: () => ({ copied: false, copySeq: 0 }),
  update: {
    ClickedCopy: ($) => {
      const nextSeq = $.model.copySeq + 1
      return $.evolve({ copySeq: nextSeq }).run(
        CopyCodeCommand.make({ text: $.props.code, seq: nextSeq })
      )
    },
    Copied: ($, { seq }) =>
      seq === $.model.copySeq
        ? $.evolve({ copied: true }).run(ResetCopiedCommand.make({ seq }))
        : $.model,
    CopyFailed: ($, { seq }) => (seq === $.model.copySeq ? $.evolve({ copied: false }) : $.model),
    ResetCopied: ($, { seq }) => (seq === $.model.copySeq ? $.evolve({ copied: false }) : $.model)
  },
  view: (h, model) => {
    const props = h.props
    const parsed = parseCodeMeta(props.meta)
    const tokenLines = props.tokens ?? plainHighlightLines(props.code)
    const hasHeader =
      parsed.title !== undefined || (props.language !== undefined && props.language.length > 0)

    return h.div
      .class("hc-code-block")
      .attr("data-language", props.language ?? "text")
      .children(
        hasHeader
          ? h.div.class("hc-code-header").children(
              h.span.class("hc-code-title").children(parsed.title ?? props.language ?? ""),
              h.button
                .attr("type", "button")
                .class("hc-code-copy")
                .attr("aria-label", model.copied ? "Copied" : "Copy code")
                .attr("data-copied", model.copied ? "" : undefined)
                .on("click", CodeBlockMessage.ClickedCopy())
                .children(model.copied ? "Copied" : "Copy")
            )
          : h.button
              .attr("type", "button")
              .class("hc-code-copy hc-code-copy-floating")
              .attr("aria-label", model.copied ? "Copied" : "Copy code")
              .attr("data-copied", model.copied ? "" : undefined)
              .on("click", CodeBlockMessage.ClickedCopy())
              .children(model.copied ? "Copied" : "Copy"),
        h.pre.class("hc-code-pre").children(
          h.code
            .class(
              props.language !== undefined && props.language.length > 0
                ? `hc-code language-${props.language}`
                : "hc-code"
            )
            .attr("data-line-numbers", parsed.showLineNumbers ? "" : undefined)
            .children(
              tokenLines.map((tokens, index) => {
                const lineNum = index + 1
                const highlighted = parsed.highlightLines.has(lineNum)
                const isEmptyLine =
                  tokens.length === 0 || tokens.every((t) => t.content.length === 0)
                return h.span
                  .key(String(lineNum))
                  .class(highlighted ? "hc-code-line hc-code-line-highlight" : "hc-code-line")
                  .children(
                    parsed.showLineNumbers
                      ? h.span
                          .class("hc-code-line-number")
                          .attr("aria-hidden", "true")
                          .children(String(lineNum))
                      : undefined,
                    isEmptyLine
                      ? " "
                      : tokens.map((tok, tIdx) => {
                          const hasStyle =
                            tok.lightColor !== undefined ||
                            tok.darkColor !== undefined ||
                            tok.fontStyle !== undefined ||
                            tok.fontWeight !== undefined
                          if (!hasStyle) {
                            return tok.content
                          }
                          return h.span
                            .key(String(tIdx))
                            .class("hc-code-token")
                            .style({
                              ...(tok.lightColor !== undefined ? { color: tok.lightColor } : null),
                              ...(tok.darkColor !== undefined
                                ? { "--hc-tok-dark": tok.darkColor }
                                : null),
                              ...(tok.fontStyle !== undefined
                                ? { fontStyle: tok.fontStyle }
                                : null),
                              ...(tok.fontWeight !== undefined
                                ? { fontWeight: tok.fontWeight }
                                : null)
                            })
                            .children(tok.content)
                        }),
                    index + 1 < tokenLines.length ? "\n" : ""
                  )
              })
            )
        )
      )
  }
})

/* ── Single Accordion (effect/ui/kit Collapsible) ────────────────────── */

const DocAccordionProps = Schema.Struct({
  title: Schema.String,
  description: Schema.optional(Schema.String),
  defaultOpen: Schema.optional(Schema.Boolean)
})

const ToggleMessage = UiSchema.TaggedEnum({
  Toggled: { open: Schema.Boolean }
})

/**
 * Interactive standalone Accordion backed by `effect/ui/kit` `Collapsible`.
 *
 * @since 0.1.0
 * @category components
 */
export const DocAccordion = Html.component({
  name: "HolocronAccordion",
  props: DocAccordionProps,
  model: Schema.Struct({ open: Schema.Boolean }),
  message: ToggleMessage,
  slots: ["content"]
}).make({
  init: ({ props }) => ({ open: props.defaultOpen === true }),
  update: {
    Toggled: (_, { open }) => ({ open })
  },
  view: (h, model) => {
    const props = h.props
    return Collapsible(h, {
      props: { open: model.open, hiddenUntilFound: true },
      onEmit: {
        Toggled: ({ open }) => ToggleMessage.Toggled({ open }),
        Settled: () => undefined
      },
      view: (c) =>
        c
          .root(h.div.class("hc-accordion"))
          .children(
            c
              .trigger(h.button.class("hc-accordion-trigger"))
              .children(
                h.span.class("hc-accordion-chevron").attr("aria-hidden", "true").children("▸"),
                h.span
                  .class("hc-accordion-heading")
                  .children(
                    h.span.class("hc-accordion-title").children(props.title),
                    props.description !== undefined
                      ? h.span.class("hc-accordion-description").children(props.description)
                      : undefined
                  )
              ),
            c
              .panel(h.div.class("hc-accordion-panel"))
              ?.children(h.div.class("hc-accordion-content").children(h.slots.content))
          )
    })
  }
})

/* ── Expandable (effect/ui/kit Collapsible) ──────────────────────────── */

const ExpandableProps = Schema.Struct({
  title: Schema.String,
  defaultOpen: Schema.optional(Schema.Boolean)
})

/**
 * Expandable properties / details disclosure backed by `effect/ui/kit` `Collapsible`.
 *
 * @since 0.1.0
 * @category components
 */
export const DocExpandable = Html.component({
  name: "HolocronExpandable",
  props: ExpandableProps,
  model: Schema.Struct({ open: Schema.Boolean }),
  message: ToggleMessage,
  slots: ["content"]
}).make({
  init: ({ props }) => ({ open: props.defaultOpen === true }),
  update: {
    Toggled: (_, { open }) => ({ open })
  },
  view: (h, model) => {
    const props = h.props
    return Collapsible(h, {
      props: { open: model.open },
      onEmit: {
        Toggled: ({ open }) => ToggleMessage.Toggled({ open }),
        Settled: () => undefined
      },
      view: (c) =>
        c
          .root(h.div.class("hc-expandable"))
          .children(
            c
              .trigger(h.button.class("hc-expandable-trigger"))
              .children(
                h.span.class("hc-expandable-chevron").attr("aria-hidden", "true").children("▸"),
                h.span.children(model.open ? `Hide ${props.title}` : `Show ${props.title}`)
              ),
            c
              .panel(h.div.class("hc-expandable-panel"))
              ?.children(h.div.class("hc-expandable-content").children(h.slots.content))
          )
    })
  }
})

/* ── TreeFolder (effect/ui/kit Collapsible) ──────────────────────────── */

const TreeFolderProps = Schema.Struct({
  name: Schema.String,
  defaultOpen: Schema.optional(Schema.Boolean)
})

/**
 * Interactive file-tree folder node backed by `effect/ui/kit` `Collapsible`.
 *
 * @since 0.1.0
 * @category components
 */
export const DocTreeFolder = Html.component({
  name: "HolocronTreeFolder",
  props: TreeFolderProps,
  model: Schema.Struct({ open: Schema.Boolean }),
  message: ToggleMessage,
  slots: ["content"]
}).make({
  init: ({ props }) => ({ open: props.defaultOpen !== false }),
  update: {
    Toggled: (_, { open }) => ({ open })
  },
  view: (h, model) => {
    const props = h.props
    return Collapsible(h, {
      props: { open: model.open },
      onEmit: {
        Toggled: ({ open }) => ToggleMessage.Toggled({ open }),
        Settled: () => undefined
      },
      view: (c) =>
        c
          .root(h.div.class("hc-tree-folder"))
          .children(
            c
              .trigger(h.button.class("hc-tree-folder-trigger"))
              .children(
                h.span.class("hc-tree-chevron").attr("aria-hidden", "true").children("▸"),
                h.span.class("hc-tree-folder-name").children(props.name)
              ),
            c.panel(h.div.class("hc-tree-folder-children"))?.children(h.slots.content)
          )
    })
  }
})

/* ── Inline Tooltip (effect/ui/kit Tooltip) ──────────────────────────── */

const DocTooltipProps = Schema.Struct({
  tip: Schema.String,
  cta: Schema.optional(Schema.String),
  href: Schema.optional(Schema.String)
})

const DocTooltipMessage = UiSchema.TaggedEnum({
  Opened: {},
  Closed: {}
})

/**
 * Interactive inline glossary tooltip backed by `effect/ui/kit` `Tooltip`.
 *
 * @since 0.1.0
 * @category components
 */
export const DocTooltip = Html.component({
  name: "HolocronTooltip",
  props: DocTooltipProps,
  model: Schema.Struct({ open: Schema.Boolean }),
  message: DocTooltipMessage,
  slots: ["content"]
}).make({
  init: () => ({ open: false }),
  update: {
    Opened: () => ({ open: true }),
    Closed: () => ({ open: false })
  },
  view: (h, model) => {
    const props = h.props
    return Tooltip(h, {
      props: {
        open: model.open,
        delay: 150,
        closeDelay: 100,
        describesTrigger: true,
        sideOffset: 6
      },
      onEmit: {
        RequestedOpen: () => DocTooltipMessage.Opened(),
        RequestedClose: () => DocTooltipMessage.Closed()
      },
      view: (parts) =>
        h.span.class("hc-tooltip-root").children(
          parts
            .trigger(h.button.attr("type", "button").class("hc-tooltip-trigger"))
            .children(h.slots.content),
          parts.positioner(h.div.class("hc-tooltip-positioner")).children(
            parts.popup(h.div.class("hc-tooltip-popup")).children(
              h.span.class("hc-tooltip-text").children(props.tip),
              props.cta !== undefined && props.href !== undefined
                ? docLink(h, {
                    href: props.href,
                    className: "hc-tooltip-cta"
                  }).children(props.cta)
                : undefined
            )
          )
        )
    })
  }
})

/* ── Stateless editorial view helpers ────────────────────────────────── */

/**
 * Supported Mintlify/Holocron callout variants.
 *
 * @since 0.1.0
 * @category models
 */
export type CalloutType = "note" | "info" | "warning" | "tip" | "check" | "danger"

const calloutIconLabel = (type: CalloutType): string =>
  Match.value(type).pipe(
    Match.when("note", () => "i"),
    Match.when("info", () => "i"),
    Match.when("tip", () => "★"),
    Match.when("check", () => "✓"),
    Match.when("warning", () => "!"),
    Match.when("danger", () => "×"),
    Match.exhaustive
  )

/**
 * Normalize a raw callout type string to `CalloutType`.
 *
 * @since 0.1.0
 * @category utilities
 */
export const normalizeCalloutType = (raw: string | undefined): CalloutType => {
  const lower = raw?.trim().toLowerCase()
  return Match.value(lower).pipe(
    Match.when("info", () => "info" as const),
    Match.when("warning", () => "warning" as const),
    Match.when("caution", () => "warning" as const),
    Match.when("tip", () => "tip" as const),
    Match.when("check", () => "check" as const),
    Match.when("success", () => "check" as const),
    Match.when("danger", () => "danger" as const),
    Match.when("error", () => "danger" as const),
    Match.orElse(() => "note" as const)
  )
}

/**
 * Callout box (`Note`, `Info`, `Warning`, `Tip`, `Check`, `Danger`).
 *
 * @since 0.1.0
 * @category views
 */
export const calloutView = <Msg, R = never>(
  h: Html.H<Msg>,
  props: {
    readonly type: CalloutType
    readonly title?: string | undefined
  },
  content: ReadonlyArray<View.Content<Msg, R> | string>
) =>
  h.aside
    .class(`hc-callout hc-callout-${props.type}`)
    .attr("data-callout", props.type)
    .children(
      h.span
        .class("hc-callout-icon")
        .attr("aria-hidden", "true")
        .children(calloutIconLabel(props.type)),
      h.div
        .class("hc-callout-body")
        .children(
          props.title !== undefined && props.title.length > 0
            ? h.div.class("hc-callout-title").children(props.title)
            : undefined,
          h.div.class("hc-callout-content").children(content)
        )
    )

/**
 * Card link or static feature card.
 *
 * @since 0.1.0
 * @category views
 */
export const cardView = <Msg, R = never>(
  h: Html.H<Msg>,
  props: {
    readonly title: string
    readonly href?: string | undefined
    readonly icon?: string | undefined
    readonly horizontal?: boolean | undefined
    readonly cta?: string | undefined
    readonly basePath?: string | undefined
    readonly currentPathname?: string | undefined
    readonly onNavigate?: ((href: string) => Msg) | undefined
  },
  content: ReadonlyArray<View.Content<Msg, R> | string>
) => {
  const cls = props.horizontal === true ? "hc-card hc-card-horizontal" : "hc-card"
  const inner = [
    props.icon !== undefined
      ? h.span.class("hc-card-icon").attr("aria-hidden", "true").children(props.icon)
      : undefined,
    h.div
      .class("hc-card-body")
      .children(
        h.div.class("hc-card-title").children(props.title),
        content.length > 0 ? h.div.class("hc-card-content").children(content) : undefined,
        props.cta !== undefined ? h.span.class("hc-card-cta").children(`${props.cta} →`) : undefined
      )
  ]

  if (props.href !== undefined && props.href.length > 0) {
    return docLink(h, {
      href: props.href,
      className: `${cls} hc-card-link`,
      basePath: props.basePath,
      currentPathname: props.currentPathname,
      onNavigate: props.onNavigate
    }).children(inner)
  }
  return h.div.class(cls).children(inner)
}

/**
 * Responsive multi-column grid for `CardGroup` / `Columns`.
 *
 * @since 0.1.0
 * @category views
 */
export const cardGroupView = <Msg, R = never>(
  h: Html.H<Msg>,
  cols: number,
  content: ReadonlyArray<View.Content<Msg, R> | string>
) => {
  const clamped = Math.max(1, Math.min(4, Math.floor(cols)))
  return h.div
    .class("hc-card-group")
    .attr("data-cols", String(clamped))
    .style({ gridTemplateColumns: `repeat(${clamped}, minmax(0, 1fr))` })
    .children(content)
}

/**
 * Numbered step container.
 *
 * @since 0.1.0
 * @category views
 */
export const stepsView = <Msg, R = never>(
  h: Html.H<Msg>,
  content: ReadonlyArray<View.Content<Msg, R> | string>
) => h.div.class("hc-steps").children(content)

/**
 * Single step item inside `Steps`.
 *
 * @since 0.1.0
 * @category views
 */
export const stepView = <Msg, R = never>(
  h: Html.H<Msg>,
  props: { readonly title: string; readonly stepNumber?: string | undefined },
  content: ReadonlyArray<View.Content<Msg, R> | string>
) =>
  h.div.class("hc-step").children(
    h.div
      .class("hc-step-indicator")
      .attr("aria-hidden", "true")
      .children(props.stepNumber ?? ""),
    h.div
      .class("hc-step-body")
      .children(
        h.div.class("hc-step-title").children(props.title),
        h.div.class("hc-step-content").children(content)
      )
  )

/**
 * API parameter or response field documentation block.
 *
 * @since 0.1.0
 * @category views
 */
export const fieldView = <Msg, R = never>(
  h: Html.H<Msg>,
  props: {
    readonly name: string
    readonly location?: string | undefined
    readonly type?: string | undefined
    readonly required?: boolean | undefined
    readonly deprecated?: boolean | undefined
    readonly defaultValue?: string | undefined
  },
  content: ReadonlyArray<View.Content<Msg, R> | string>
) =>
  h.div
    .class("hc-field")
    .children(
      h.div
        .class("hc-field-header")
        .children(
          h.code.class("hc-field-name").children(props.name),
          props.location !== undefined
            ? h.span.class("hc-field-location").children(props.location)
            : undefined,
          props.type !== undefined ? h.span.class("hc-field-type").children(props.type) : undefined,
          props.required === true
            ? h.span.class("hc-badge hc-badge-red").children("required")
            : undefined,
          props.deprecated === true
            ? h.span.class("hc-badge hc-badge-yellow").children("deprecated")
            : undefined,
          props.defaultValue !== undefined
            ? h.span.class("hc-field-default").children(`default: ${props.defaultValue}`)
            : undefined
        ),
      content.length > 0 ? h.div.class("hc-field-body").children(content) : undefined
    )

/**
 * Colored pill badge.
 *
 * @since 0.1.0
 * @category views
 */
export const badgeView = <Msg, R = never>(
  h: Html.H<Msg>,
  props: { readonly color?: string | undefined; readonly size?: string | undefined },
  content: ReadonlyArray<View.Content<Msg, R> | string>
) => {
  const color = props.color ?? "gray"
  const size = props.size ?? "sm"
  return h.span.class(`hc-badge hc-badge-${color} hc-badge-${size}`).children(content)
}

/**
 * Framed media figure with optional caption.
 *
 * @since 0.1.0
 * @category views
 */
export const frameView = <Msg, R = never>(
  h: Html.H<Msg>,
  caption: string | undefined,
  content: ReadonlyArray<View.Content<Msg, R> | string>
) =>
  h.figure
    .class("hc-frame")
    .children(
      h.div.class("hc-frame-content").children(content),
      caption !== undefined && caption.length > 0
        ? h.figcaption.class("hc-frame-caption").children(caption)
        : undefined
    )

/**
 * Changelog / release update entry.
 *
 * @since 0.1.0
 * @category views
 */
export const updateView = <Msg, R = never>(
  h: Html.H<Msg>,
  props: {
    readonly label: string
    readonly description?: string | undefined
    readonly tags?: ReadonlyArray<string> | undefined
  },
  content: ReadonlyArray<View.Content<Msg, R> | string>
) =>
  h.section
    .class("hc-update")
    .children(
      h.div
        .class("hc-update-meta")
        .children(
          h.span.class("hc-update-label").children(props.label),
          props.description !== undefined
            ? h.span.class("hc-update-description").children(props.description)
            : undefined,
          props.tags !== undefined && props.tags.length > 0
            ? h.div
                .class("hc-update-tags")
                .children(
                  props.tags.map((tag, idx) =>
                    h.span.key(`${tag}-${idx}`).class("hc-badge hc-badge-gray").children(tag)
                  )
                )
            : undefined
        ),
      h.div.class("hc-update-body").children(content)
    )
