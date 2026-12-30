/**
 * Recursive Holocron Markdown renderer built on `effect/ui/html` `Markdown` +
 * `effect/ui/kit` (`Tabs`, `Accordion`, `Collapsible`, `Tooltip`).
 *
 * All container islands (`:::Tabs`, `:::CodeGroup`, `:::AccordionGroup`,
 * `:::Steps`, `:::Callout`, `:::CardGroup`, `:::Expandable`, etc.) recurse
 * through the same renderer so arbitrarily nested islands, code blocks,
 * heading anchors, and SPA links work everywhere.
 *
 * @since 0.1.0
 */
import { UiSchema } from "effect/ui"
import type { View } from "effect/ui"
import { Html, Markdown } from "effect/ui/html"
import { Accordion, AccordionItem, Tabs } from "effect/ui/kit"
import { Match, Option, Predicate, Schema } from "effect"
import { HeadingSlugger, extractInlineText } from "../domain/toc.ts"
import { docLink, isExternalHref, parseBool } from "../internal/helpers.ts"
import {
  DocAccordion,
  DocCodeBlock,
  DocExpandable,
  DocTooltip,
  DocTreeFolder,
  badgeView,
  calloutView,
  cardGroupView,
  cardView,
  fieldView,
  frameView,
  normalizeCalloutType,
  parseCodeMeta,
  stepView,
  stepsView,
  updateView
} from "./components.ts"
import type { CalloutType } from "./components.ts"
import { HolocronInlineIslandSchemas } from "./schema.ts"
import { HighlightLines, codeBlockKey } from "./tokens.ts"

/**
 * Options for rendering a compiled Holocron Markdown document.
 *
 * @since 0.1.0
 * @category models
 */
export interface RenderDocumentOptions<Msg> {
  /** Optional handler invoked when an internal link is clicked (for SPA navigation). */
  readonly onNavigate?: ((href: string) => Msg) | undefined
  /** Optional docs basePath (links outside `basePath` perform normal full-page navigation). */
  readonly basePath?: string | undefined
  /** Optional current page pathname for resolving relative Markdown links (`./foo`, `../bar`). */
  readonly currentPathname?: string | undefined
  /** Whether to demote H1 headings in the body to H2 (when page title is already rendered as H1). */
  readonly demoteH1?: boolean | undefined
  /** Optional page title; if the first block is an H1 matching this title, it is stripped to avoid duplicate H1s. */
  readonly stripLeadingTitle?: string | undefined
  /** Optional map of pre-tokenized code blocks (from `CompiledPage.highlightedCode`). */
  readonly highlightedCode?: Readonly<Record<string, HighlightLines>> | undefined
  /** Optional initial heading slug counts inherited from an enclosing document renderer. */
  readonly initialSlugCounts?: Readonly<Record<string, number>> | undefined
}

const parseBoolAttr = (value: string | undefined): boolean | undefined =>
  parseBool(value, { allowEmptyAsTrue: true })

const CALLOUT_TAG_TYPES: Readonly<Record<string, CalloutType>> = {
  Note: "note",
  Info: "info",
  Warning: "warning",
  Tip: "tip",
  Check: "check",
  Danger: "danger"
}

const renderHeadingElement = <Msg, R>(
  h: Html.H<Msg>,
  level: 1 | 2 | 3 | 4 | 5 | 6,
  id: string,
  content: Markdown.InlineContent<Msg, R>
) => {
  const anchor = h.a
    .attr("href", `#${id}`)
    .class("hc-heading-anchor")
    .attr("aria-label", "Link to section")
    .children("#")

  return Match.value(level).pipe(
    Match.when(1, () => h.h1.attr("id", id).class("hc-h1").children(content, anchor)),
    Match.when(2, () => h.h2.attr("id", id).class("hc-h2").children(content, anchor)),
    Match.when(3, () => h.h3.attr("id", id).class("hc-h3").children(content, anchor)),
    Match.when(4, () => h.h4.attr("id", id).class("hc-h4").children(content, anchor)),
    Match.when(5, () => h.h5.attr("id", id).class("hc-h5").children(content, anchor)),
    Match.orElse(() => h.h6.attr("id", id).class("hc-h6").children(content, anchor))
  )
}

/* ── Shared events for interactive Markdown containers ──────────────── */

const MarkdownNavEvents = UiSchema.TaggedEnum({
  Navigated: { href: Schema.String }
})

/* ── DocTabs (effect/ui/kit Tabs) ────────────────────────────────────── */

const DocTabsProps = Schema.Struct({
  tabs: Schema.Array(
    Schema.Struct({
      value: Schema.String,
      label: Schema.String,
      blocks: Schema.Array(Markdown.Block),
      slugCounts: Schema.optional(Schema.Record(Schema.String, Schema.Int))
    })
  ),
  defaultValue: Schema.optional(Schema.String),
  variant: Schema.optional(Schema.Literals(["default", "code"])),
  basePath: Schema.optional(Schema.String),
  currentPathname: Schema.optional(Schema.String),
  demoteH1: Schema.optional(Schema.Boolean),
  highlightedCode: Schema.optional(Schema.Record(Schema.String, HighlightLines))
})

const DocTabsMessage = UiSchema.TaggedEnum({
  Selected: { value: Schema.String },
  Navigated: { href: Schema.String }
})

/**
 * Interactive Tabs / CodeGroup backed by `effect/ui/kit` `Tabs`.
 * Renders each tab panel through the full recursive Holocron Markdown renderer.
 *
 * @since 0.1.0
 * @category components
 */
export const DocTabs = Html.component({
  name: "HolocronTabs",
  props: DocTabsProps,
  model: Schema.Struct({ active: Schema.NullOr(Schema.String) }),
  message: DocTabsMessage,
  events: MarkdownNavEvents
}).make({
  init: ({ props }) => ({
    active: props.defaultValue ?? props.tabs[0]?.value ?? null
  }),
  update: {
    Selected: (_, { value }) => ({ active: value }),
    Navigated: ($, { href }) => $.evolve({}).emit(MarkdownNavEvents.Navigated({ href }))
  },
  view: (h, model) => {
    const props = h.props
    const activeValue =
      model.active !== null && props.tabs.some((t) => t.value === model.active)
        ? model.active
        : (props.tabs[0]?.value ?? null)
    const isCode = props.variant === "code"

    return Tabs(h, {
      props: {
        value: activeValue,
        tabs: props.tabs.map((t) => ({ value: t.value }))
      },
      onEmit: { Selected: ({ value }) => DocTabsMessage.Selected({ value }) },
      view: (parts) =>
        parts.root(h.div.class(isCode ? "hc-tabs hc-code-group" : "hc-tabs")).children(
          parts.list(h.div.class("hc-tabs-list")).children(
            props.tabs.map((tab) =>
              parts
                .tab({
                  element: h.button.key(tab.value).class("hc-tabs-trigger"),
                  value: tab.value
                })
                .children(tab.label)
            )
          ),
          props.tabs.map((tab) =>
            parts
              .panel({
                element: h.div.key(`panel-${tab.value}`).class("hc-tabs-panel"),
                value: tab.value
              })
              ?.children(
                renderHolocronBlocks(h, tab.blocks, {
                  onNavigate: (href) => DocTabsMessage.Navigated({ href }),
                  basePath: props.basePath,
                  currentPathname: props.currentPathname,
                  demoteH1: props.demoteH1,
                  highlightedCode: props.highlightedCode,
                  initialSlugCounts: tab.slugCounts
                })
              )
          )
        )
    })
  }
})

/* ── DocAccordionGroup (effect/ui/kit Accordion + AccordionItem) ─────── */

const AccordionGroupProps = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      description: Schema.optional(Schema.String),
      defaultOpen: Schema.optional(Schema.Boolean),
      blocks: Schema.Array(Markdown.Block),
      slugCounts: Schema.optional(Schema.Record(Schema.String, Schema.Int))
    })
  ),
  multiple: Schema.optional(Schema.Boolean),
  basePath: Schema.optional(Schema.String),
  currentPathname: Schema.optional(Schema.String),
  demoteH1: Schema.optional(Schema.Boolean),
  highlightedCode: Schema.optional(Schema.Record(Schema.String, HighlightLines))
})

const AccordionGroupMessage = UiSchema.TaggedEnum({
  Toggled: { open: Schema.Array(Schema.String) },
  Navigated: { href: Schema.String }
})

/**
 * Grouped accordions backed by `effect/ui/kit` `Accordion` + `AccordionItem`.
 * Renders each panel through the full recursive Holocron Markdown renderer.
 *
 * @since 0.1.0
 * @category components
 */
export const DocAccordionGroup = Html.component({
  name: "HolocronAccordionGroup",
  props: AccordionGroupProps,
  model: Schema.Struct({ open: Schema.Array(Schema.String) }),
  message: AccordionGroupMessage,
  events: MarkdownNavEvents
}).make({
  init: ({ props }) => ({
    open: props.items.filter((item) => item.defaultOpen === true).map((item) => item.id)
  }),
  update: {
    Toggled: (_, { open }) => ({ open }),
    Navigated: ($, { href }) => $.evolve({}).emit(MarkdownNavEvents.Navigated({ href }))
  },
  view: (h, model) => {
    const props = h.props
    return Accordion(h, {
      props: {
        value: model.open,
        multiple: props.multiple === true,
        hiddenUntilFound: true
      },
      onEmit: { Toggled: ({ value }) => AccordionGroupMessage.Toggled({ open: value }) },
      view: (accordion) =>
        accordion.root(h.div.class("hc-accordion-group")).children(
          props.items.map((item, index) =>
            AccordionItem(h, {
              key: item.id,
              props: { value: item.id, index },
              view: (parts) =>
                parts.root(h.div.class("hc-accordion-item")).children(
                  parts
                    .header(h.h3.class("hc-accordion-header"))
                    .children(
                      parts
                        .trigger(h.button.class("hc-accordion-trigger"))
                        .children(
                          h.span
                            .class("hc-accordion-chevron")
                            .attr("aria-hidden", "true")
                            .children("▸"),
                          h.span
                            .class("hc-accordion-heading")
                            .children(
                              h.span.class("hc-accordion-title").children(item.title),
                              item.description !== undefined
                                ? h.span
                                    .class("hc-accordion-description")
                                    .children(item.description)
                                : undefined
                            )
                        )
                    ),
                  parts.panel(h.div.class("hc-accordion-panel"))?.children(
                    h.div.class("hc-accordion-content").children(
                      renderHolocronBlocks(h, item.blocks, {
                        onNavigate: (href) => AccordionGroupMessage.Navigated({ href }),
                        basePath: props.basePath,
                        currentPathname: props.currentPathname,
                        demoteH1: props.demoteH1,
                        highlightedCode: props.highlightedCode,
                        initialSlugCounts: item.slugCounts
                      })
                    )
                  )
                )
            })
          )
        )
    })
  }
})

/* ── Core Markdown ViewConfig & recursive block renderer ────────────── */

/**
 * Create a `Markdown.ViewConfig` wired with Holocron's prose views, heading
 * anchor slugger, code blocks, and inline islands.
 *
 * @since 0.1.0
 * @category rendering
 */
export const createMarkdownConfig = <Msg>(
  options?: RenderDocumentOptions<Msg> & {
    readonly slugger?: HeadingSlugger | undefined
    readonly nextTooltipKey?: (() => string) | undefined
  }
): Markdown.ViewConfig<Msg, never, never> => {
  const slugger = options?.slugger ?? new HeadingSlugger(options?.initialSlugCounts)
  const onNavigate = options?.onNavigate
  const basePath = options?.basePath
  const currentPathname = options?.currentPathname
  const demoteH1 = options?.demoteH1 ?? false
  const nextTooltipKey = options?.nextTooltipKey

  const inlineIslands: Markdown.Islands<Msg, never> = Markdown.islandsFor(
    HolocronInlineIslandSchemas,
    {
      Badge: (h: Html.H<Msg>, attrs, content) =>
        badgeView(h, { color: attrs.color, size: attrs.size }, content),
      Tooltip: (h: Html.H<Msg>, attrs, content, idx) =>
        DocTooltip(h, {
          key: nextTooltipKey !== undefined ? nextTooltipKey() : `tooltip-${idx}`,
          props: {
            tip: attrs.tip,
            ...(attrs.cta !== undefined ? { cta: attrs.cta } : null),
            ...(attrs.href !== undefined ? { href: attrs.href } : null)
          },
          slots: { content }
        }),
      Icon: (h: Html.H<Msg>, attrs) =>
        h.span.class("hc-inline-icon").attr("data-icon", attrs.name).attr("aria-hidden", "true"),
      Kbd: (h: Html.H<Msg>, _attrs, content) => h.kbd.class("hc-kbd").children(content)
    }
  )

  return {
    views: {
      Heading: (h, heading, content) => {
        const text = extractInlineText(heading.content).trim()
        const id = slugger.slug(text)
        const level = demoteH1 && heading.level === 1 ? (2 as const) : heading.level
        return renderHeadingElement(h, level, id, content)
      },
      Link: (h, link, content) =>
        docLink(h, {
          href: link.url,
          title: Option.getOrUndefined(link.title),
          className: isExternalHref(link.url) ? "hc-link hc-link-external" : "hc-link",
          basePath,
          currentPathname,
          onNavigate
        }).children(content),
      Table: (h, _table, headerRow, bodyRows) =>
        h.div
          .class("hc-table-wrap")
          .children(
            h.table
              .class("hc-table")
              .children(h.thead.children(headerRow), h.tbody.children(bodyRows))
          ),
      Blockquote: (h, _bq, blocks) => h.blockquote.class("hc-blockquote").children(blocks),
      ThematicBreak: (h) => h.hr.class("hc-divider"),
      Image: (h, img) =>
        h.img
          .class("hc-image")
          .attr("src", img.url)
          .attr("alt", img.alt)
          .attr("title", Option.getOrUndefined(img.title))
          .attr("loading", "lazy")
    },
    inlineIslands
  }
}

const advanceSlugger = (blocks: ReadonlyArray<Markdown.Block>, slugger: HeadingSlugger): void => {
  for (const block of blocks) {
    if (Predicate.isTagged(block, "Heading")) {
      const text = extractInlineText(block.content).trim()
      if (text.length > 0) {
        slugger.slug(text)
      }
    } else if (Predicate.isTagged(block, "Island") || Predicate.isTagged(block, "Blockquote")) {
      advanceSlugger(block.blocks, slugger)
    } else if (Predicate.isTagged(block, "List")) {
      for (const item of block.items) {
        advanceSlugger(item.blocks, slugger)
      }
    }
  }
}

/**
 * Recursively render an array of `Markdown.Block` nodes with full support for
 * all Holocron islands at any nesting depth.
 *
 * @since 0.1.0
 * @category rendering
 */
export const renderHolocronBlocks = <Msg>(
  h: Html.H<Msg>,
  blocks: ReadonlyArray<Markdown.Block>,
  options?: RenderDocumentOptions<Msg>
): Array<View.Content<Msg>> => {
  const slugger = new HeadingSlugger(options?.initialSlugCounts)
  let counter = 0
  const config = createMarkdownConfig({
    ...options,
    slugger,
    nextTooltipKey: () => `tooltip-${counter++}`
  })
  const onNavigate = options?.onNavigate
  const basePath = options?.basePath
  const currentPathname = options?.currentPathname
  const demoteH1 = options?.demoteH1
  const highlightedCode = options?.highlightedCode

  const renderIsland = (island: Markdown.Island): View.Content<Msg> | undefined => {
    const attrs = island.attributes
    const idx = counter++

    if (island.name === "Tabs") {
      const tabIslands = island.blocks.filter(
        (child): child is Markdown.Island =>
          Predicate.isTagged(child, "Island") && child.name === "Tab"
      )
      if (tabIslands.length > 0) {
        const tabItems = tabIslands.map((t, tIdx) => {
          const title = t.attributes["title"] ?? `Tab ${tIdx + 1}`
          const slugCounts = slugger.snapshot()
          advanceSlugger(t.blocks, slugger)
          return { value: `${tIdx}-${title}`, label: title, blocks: t.blocks, slugCounts }
        })
        const defaultVal =
          attrs["defaultValue"] !== undefined
            ? tabItems.find((t) => t.label === attrs["defaultValue"])?.value
            : undefined
        return DocTabs(h, {
          key: `tabs-${idx}`,
          props: {
            tabs: tabItems,
            ...(defaultVal !== undefined ? { defaultValue: defaultVal } : null),
            ...(basePath !== undefined ? { basePath } : null),
            ...(currentPathname !== undefined ? { currentPathname } : null),
            ...(demoteH1 !== undefined ? { demoteH1 } : null),
            ...(highlightedCode !== undefined ? { highlightedCode } : null)
          },
          ...(onNavigate !== undefined
            ? { onEmit: { Navigated: ({ href }) => onNavigate(href) } }
            : null)
        })
      }
    }

    if (island.name === "CodeGroup") {
      const codeBlocks = island.blocks.filter((child): child is Markdown.CodeBlock =>
        Predicate.isTagged(child, "CodeBlock")
      )
      if (codeBlocks.length > 0) {
        const tabItems = codeBlocks.map((cb, cIdx) => {
          const meta = parseCodeMeta(Option.getOrUndefined(cb.meta))
          const label = meta.title ?? Option.getOrUndefined(cb.language) ?? `Snippet ${cIdx + 1}`
          return { value: `${cIdx}-${label}`, label, blocks: [cb] }
        })
        return DocTabs(h, {
          key: `codegroup-${idx}`,
          props: {
            tabs: tabItems,
            variant: "code",
            ...(highlightedCode !== undefined ? { highlightedCode } : null)
          }
        })
      }
    }

    if (island.name === "AccordionGroup") {
      const accIslands = island.blocks.filter(
        (child): child is Markdown.Island =>
          Predicate.isTagged(child, "Island") && child.name === "Accordion"
      )
      if (accIslands.length > 0) {
        const multiple = parseBoolAttr(attrs["multiple"]) === true
        const items = accIslands.map((a, aIdx) => {
          const slugCounts = slugger.snapshot()
          advanceSlugger(a.blocks, slugger)
          return {
            id: `${aIdx}-${a.attributes["title"] ?? "item"}`,
            title: a.attributes["title"] ?? `Item ${aIdx + 1}`,
            blocks: a.blocks,
            slugCounts,
            ...(a.attributes["description"] !== undefined
              ? { description: a.attributes["description"] }
              : null),
            ...(parseBoolAttr(a.attributes["defaultOpen"]) !== undefined
              ? { defaultOpen: parseBoolAttr(a.attributes["defaultOpen"]) }
              : null)
          }
        })
        return DocAccordionGroup(h, {
          key: `accgroup-${idx}`,
          props: {
            items,
            multiple,
            ...(basePath !== undefined ? { basePath } : null),
            ...(currentPathname !== undefined ? { currentPathname } : null),
            ...(demoteH1 !== undefined ? { demoteH1 } : null),
            ...(highlightedCode !== undefined ? { highlightedCode } : null)
          },
          ...(onNavigate !== undefined
            ? { onEmit: { Navigated: ({ href }) => onNavigate(href) } }
            : null)
        })
      }
    }

    const content = walk(island.blocks)

    if (island.name === "Callout") {
      return calloutView(
        h,
        { type: normalizeCalloutType(attrs["type"]), title: attrs["title"] },
        content
      )
    }
    const calloutType = Object.hasOwn(CALLOUT_TAG_TYPES, island.name)
      ? CALLOUT_TAG_TYPES[island.name]
      : undefined
    if (calloutType !== undefined) {
      return calloutView(h, { type: calloutType, title: attrs["title"] }, content)
    }

    return Match.value(island.name).pipe(
      Match.when("Accordion", () =>
        DocAccordion(h, {
          key: `accordion-${idx}-${attrs["title"] ?? ""}`,
          props: {
            title: attrs["title"] ?? "Details",
            ...(attrs["description"] !== undefined ? { description: attrs["description"] } : null),
            ...(parseBoolAttr(attrs["defaultOpen"]) !== undefined
              ? { defaultOpen: parseBoolAttr(attrs["defaultOpen"]) }
              : null)
          },
          slots: { content }
        })
      ),
      Match.when("Steps", () => stepsView(h, content)),
      Match.when("Step", () =>
        stepView(h, { title: attrs["title"] ?? "Step", stepNumber: attrs["stepNumber"] }, content)
      ),
      Match.whenOr("CardGroup", "Columns", () => {
        const parsedCols = attrs["cols"] !== undefined ? Number(attrs["cols"]) : 2
        return cardGroupView(h, Number.isFinite(parsedCols) ? parsedCols : 2, content)
      }),
      Match.when("Card", () =>
        cardView(
          h,
          {
            title: attrs["title"] ?? "",
            href: attrs["href"],
            icon: attrs["icon"],
            horizontal: parseBoolAttr(attrs["horizontal"]),
            cta: attrs["cta"],
            basePath,
            currentPathname,
            onNavigate
          },
          content
        )
      ),
      Match.when("Expandable", () =>
        DocExpandable(h, {
          key: `expandable-${idx}-${attrs["title"] ?? ""}`,
          props: {
            title: attrs["title"] ?? "properties",
            ...(parseBoolAttr(attrs["defaultOpen"]) !== undefined
              ? { defaultOpen: parseBoolAttr(attrs["defaultOpen"]) }
              : null)
          },
          slots: { content }
        })
      ),
      Match.when("ParamField", () => {
        const location =
          attrs["path"] !== undefined
            ? "path"
            : attrs["query"] !== undefined
              ? "query"
              : attrs["header"] !== undefined
                ? "header"
                : attrs["body"] !== undefined
                  ? "body"
                  : undefined
        const name =
          attrs["name"] ??
          attrs["path"] ??
          attrs["query"] ??
          attrs["header"] ??
          attrs["body"] ??
          "param"
        return fieldView(
          h,
          {
            name,
            location,
            type: attrs["type"],
            required: parseBoolAttr(attrs["required"]),
            deprecated: parseBoolAttr(attrs["deprecated"]),
            defaultValue: attrs["default"]
          },
          content
        )
      }),
      Match.when("ResponseField", () =>
        fieldView(
          h,
          {
            name: attrs["name"] ?? "field",
            type: attrs["type"],
            required: parseBoolAttr(attrs["required"]),
            deprecated: parseBoolAttr(attrs["deprecated"]),
            defaultValue: attrs["default"]
          },
          content
        )
      ),
      Match.when("Frame", () => frameView(h, attrs["caption"], content)),
      Match.when("Tree", () => h.div.class("hc-tree").children(content)),
      Match.when("TreeFolder", () =>
        DocTreeFolder(h, {
          key: `tree-folder-${idx}-${attrs["name"] ?? ""}`,
          props: {
            name: attrs["name"] ?? "folder",
            ...(parseBoolAttr(attrs["defaultOpen"]) !== undefined
              ? { defaultOpen: parseBoolAttr(attrs["defaultOpen"]) }
              : null)
          },
          slots: { content }
        })
      ),
      Match.when("TreeFile", () =>
        h.div
          .class("hc-tree-file")
          .children(
            h.span.class("hc-tree-file-dot").attr("aria-hidden", "true").children("·"),
            h.span.class("hc-tree-file-name").children(attrs["name"] ?? "")
          )
      ),
      Match.when("Update", () =>
        updateView(
          h,
          {
            label: attrs["label"] ?? "",
            description: attrs["description"],
            tags:
              attrs["tags"] !== undefined
                ? attrs["tags"]
                    .split(",")
                    .map((t) => t.trim())
                    .filter((t) => t.length > 0)
                : undefined
          },
          content
        )
      ),
      Match.when("Panel", () =>
        h.aside
          .class("hc-panel")
          .children(
            attrs["title"] !== undefined
              ? h.div.class("hc-panel-title").children(attrs["title"])
              : undefined,
            h.div.class("hc-panel-content").children(content)
          )
      ),
      Match.when("Aside", () =>
        h.aside
          .class("hc-aside")
          .children(
            attrs["title"] !== undefined
              ? h.div.class("hc-aside-title").children(attrs["title"])
              : undefined,
            h.div.class("hc-aside-content").children(content)
          )
      ),
      Match.when("Hero", () =>
        h.section
          .class("hc-hero")
          .children(
            attrs["title"] !== undefined
              ? h.h1.class("hc-hero-title").children(attrs["title"])
              : undefined,
            attrs["description"] !== undefined
              ? h.p.class("hc-hero-description").children(attrs["description"])
              : undefined,
            content
          )
      ),
      Match.when("Divider", () => h.hr.class("hc-divider")),
      Match.when("Badge", () =>
        badgeView(h, { color: attrs["color"], size: attrs["size"] }, content)
      ),
      Match.when("Prompt", () =>
        h.div
          .class("hc-prompt")
          .children(
            attrs["description"] !== undefined
              ? h.div.class("hc-prompt-header").children(attrs["description"])
              : undefined,
            h.div.class("hc-prompt-body").children(content)
          )
      ),
      Match.orElse(() => h.div.class("hc-island").children(content))
    )
  }

  const walk = (list: ReadonlyArray<Markdown.Block>): Array<View.Content<Msg>> => {
    const out: Array<View.Content<Msg>> = []
    for (const block of list) {
      if (Predicate.isTagged(block, "Island")) {
        const rendered = renderIsland(block)
        if (rendered !== undefined) {
          out.push(rendered)
        }
      } else if (Predicate.isTagged(block, "CodeBlock")) {
        const lang = Option.getOrUndefined(block.language)
        const meta = Option.getOrUndefined(block.meta)
        const tokens = highlightedCode?.[codeBlockKey(block.value, lang)]
        out.push(
          DocCodeBlock(h, {
            key: `code-${counter++}`,
            props: {
              code: block.value,
              ...(lang !== undefined ? { language: lang } : null),
              ...(meta !== undefined ? { meta } : null),
              ...(tokens !== undefined ? { tokens } : null)
            }
          })
        )
      } else if (Predicate.isTagged(block, "Blockquote")) {
        out.push(h.blockquote.class("hc-blockquote").children(walk(block.blocks)))
      } else if (Predicate.isTagged(block, "List")) {
        const items = block.items.map((item) => {
          const children = walk(item.blocks)
          return h.li.children(
            Option.isSome(item.checked)
              ? [
                  h.input.attr("type", "checkbox").disabled(true).checked(item.checked.value),
                  ...children
                ]
              : children
          )
        })
        out.push(
          block.isOrdered
            ? h.ol
                .attr("start", Option.getOrUndefined(Option.map(block.startNumber, String)))
                .children(items)
            : h.ul.children(items)
        )
      } else {
        out.push(...Markdown.viewBlocks(h, { blocks: [block] }, config))
      }
    }
    return out
  }

  return walk(blocks)
}

/**
 * Render a `Markdown.Document` as `.hc-prose`, optionally stripping a leading
 * H1 that duplicates the page header's `<h1>` title.
 *
 * @since 0.1.0
 * @category rendering
 */
export const renderHolocronDocument = <Msg>(
  h: Html.H<Msg>,
  document: Markdown.Document,
  options?: RenderDocumentOptions<Msg>
) => {
  let blocks = document.blocks
  const stripTitle = options?.stripLeadingTitle?.trim().toLowerCase()
  const first = blocks[0]
  if (
    stripTitle !== undefined &&
    first !== undefined &&
    Predicate.isTagged(first, "Heading") &&
    first.level === 1 &&
    extractInlineText(first.content).trim().toLowerCase() === stripTitle
  ) {
    blocks = blocks.slice(1)
  }
  return h.div.class("hc-prose").children(renderHolocronBlocks(h, blocks, options))
}
