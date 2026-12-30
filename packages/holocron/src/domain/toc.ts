/**
 * Table-of-contents extraction, GitHub-compatible heading slugification,
 * and nested TOC tree building from `effect/ui/html` `Markdown.Document`.
 *
 * @since 0.1.0
 */
import type { Markdown } from "effect/ui/html"
import { Match, Predicate, Schema } from "effect"

/**
 * Heading entry extracted from a Markdown document.
 *
 * @since 0.1.0
 * @category schemas
 */
export const NavHeading = Schema.Struct({
  depth: Schema.Int,
  text: Schema.String,
  slug: Schema.String
})

/**
 * @since 0.1.0
 * @category models
 */
export type NavHeading = typeof NavHeading.Type

/**
 * Node type in the nested table of contents tree.
 *
 * @since 0.1.0
 * @category models
 */
export type TocNodeType = "page" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6"

/**
 * Nested TOC tree node matching the document heading outline.
 *
 * @since 0.1.0
 * @category models
 */
export interface TocTreeNode {
  readonly label: string
  readonly href: string
  readonly type: TocNodeType
  readonly depth: number
  readonly children: ReadonlyArray<TocTreeNode>
}

/**
 * Slugify heading text using GitHub-style rules (lowercase, strip punctuation,
 * collapse whitespace to hyphens).
 *
 * @since 0.1.0
 * @category utilities
 */
export const slugifyHeading = (text: string): string =>
  text
    .trim()
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}\s-]/gu, "")
    .replaceAll(/\s+/g, "-")
    .replaceAll(/-+/g, "-")
    .replaceAll(/^-|-$/g, "")

/**
 * Stateful slugger that appends `-1`, `-2`, ... for duplicate heading slugs
 * within a single document.
 *
 * @since 0.1.0
 * @category utilities
 */
export class HeadingSlugger {
  readonly #counts = new Map<string, number>()

  constructor(initialCounts?: Readonly<Record<string, number>>) {
    if (initialCounts !== undefined) {
      for (const [k, v] of Object.entries(initialCounts)) {
        this.#counts.set(k, v)
      }
    }
  }

  snapshot(): Record<string, number> {
    return Object.fromEntries(this.#counts)
  }

  slug(text: string): string {
    const base = slugifyHeading(text) || "section"
    const seen = this.#counts.get(base)
    if (seen === undefined) {
      this.#counts.set(base, 0)
      return base
    }
    let next = seen + 1
    let candidate = `${base}-${next}`
    while (this.#counts.has(candidate)) {
      next += 1
      candidate = `${base}-${next}`
    }
    this.#counts.set(base, next)
    this.#counts.set(candidate, 0)
    return candidate
  }
}

/**
 * Extract plain text from a sequence of `Markdown.Inline` nodes.
 *
 * @since 0.1.0
 * @category utilities
 */
export const extractInlineText = (inlines: ReadonlyArray<Markdown.Inline>): string => {
  let out = ""
  for (const node of inlines) {
    out += Match.value(node).pipe(
      Match.tag("Text", (n) => n.value),
      Match.tag("InlineCode", (n) => n.value),
      Match.tag("HardBreak", () => " "),
      Match.tag("Emphasis", (n) => extractInlineText(n.content)),
      Match.tag("Strong", (n) => extractInlineText(n.content)),
      Match.tag("Strikethrough", (n) => extractInlineText(n.content)),
      Match.tag("Link", (n) => extractInlineText(n.content)),
      Match.tag("Image", (n) => n.alt),
      Match.tag("InlineIsland", (n) => extractInlineText(n.content)),
      Match.exhaustive
    )
  }
  return out
}

/**
 * Extract plain text from an entire `Markdown.Document` (for search indexing
 * and summaries).
 *
 * @since 0.1.0
 * @category utilities
 */
export const extractDocumentText = (blocks: ReadonlyArray<Markdown.Block>): string => {
  const parts: Array<string> = []
  const visit = (list: ReadonlyArray<Markdown.Block>): void => {
    for (const block of list) {
      Match.value(block).pipe(
        Match.tag("Heading", (b) => {
          const text = extractInlineText(b.content).trim()
          if (text.length > 0) {
            parts.push(text)
          }
        }),
        Match.tag("Paragraph", (b) => {
          const text = extractInlineText(b.content).trim()
          if (text.length > 0) {
            parts.push(text)
          }
        }),
        Match.tag("CodeBlock", (b) => {
          const text = b.value.trim()
          if (text.length > 0) {
            parts.push(text)
          }
        }),
        Match.tag("List", (b) => {
          for (const item of b.items) {
            visit(item.blocks)
          }
        }),
        Match.tag("Blockquote", (b) => {
          visit(b.blocks)
        }),
        Match.tag("ThematicBreak", () => {}),
        Match.tag("Table", (b) => {
          for (const cell of b.headerRow.cells) {
            const text = extractInlineText(cell.content).trim()
            if (text.length > 0) {
              parts.push(text)
            }
          }
          for (const row of b.bodyRows) {
            for (const cell of row.cells) {
              const text = extractInlineText(cell.content).trim()
              if (text.length > 0) {
                parts.push(text)
              }
            }
          }
        }),
        Match.tag("Island", (b) => {
          const titleAttr = b.attributes["title"]
          if (titleAttr !== undefined && titleAttr.trim().length > 0) {
            parts.push(titleAttr.trim())
          }
          visit(b.blocks)
        }),
        Match.exhaustive
      )
    }
  }
  visit(blocks)
  return parts.join("\n")
}

/**
 * Extract all headings (with unique GitHub-style anchor slugs) from a
 * `Markdown.Document`. By default includes depths 2–6 (h1 is the page title).
 *
 * @since 0.1.0
 * @category extraction
 */
export const extractHeadings = (
  document: Markdown.Document,
  options?: {
    readonly minDepth?: number
    readonly maxDepth?: number
    readonly stripLeadingTitle?: string | undefined
  }
): ReadonlyArray<NavHeading> => {
  const minDepth = options?.minDepth ?? 2
  const maxDepth = options?.maxDepth ?? 6
  const stripTitle = options?.stripLeadingTitle?.trim().toLowerCase()
  const first = document.blocks[0]
  const blocks =
    stripTitle !== undefined &&
    first !== undefined &&
    Predicate.isTagged(first, "Heading") &&
    first.level === 1 &&
    extractInlineText(first.content).trim().toLowerCase() === stripTitle
      ? document.blocks.slice(1)
      : document.blocks

  const slugger = new HeadingSlugger()
  const headings: Array<NavHeading> = []

  const walk = (list: ReadonlyArray<Markdown.Block>): void => {
    for (const block of list) {
      Match.value(block).pipe(
        Match.tag("Heading", (h) => {
          const text = extractInlineText(h.content).trim()
          if (text.length === 0) {
            return
          }
          const slug = slugger.slug(text)
          if (h.level >= minDepth && h.level <= maxDepth) {
            headings.push({ depth: h.level, text, slug })
          }
        }),
        Match.tag("Island", (island) => {
          walk(island.blocks)
        }),
        Match.tag("Blockquote", (bq) => {
          walk(bq.blocks)
        }),
        Match.tag("List", (listBlock) => {
          for (const item of listBlock.items) {
            walk(item.blocks)
          }
        }),
        Match.orElse(() => {})
      )
    }
  }

  walk(blocks)
  return headings
}

/**
 * Extract the first H1 heading text from a document, if any.
 *
 * @since 0.1.0
 * @category extraction
 */
export const extractFirstH1 = (document: Markdown.Document): string | undefined => {
  for (const block of document.blocks) {
    const found = Match.value(block).pipe(
      Match.tag("Heading", (h) =>
        h.level === 1 ? extractInlineText(h.content).trim() : undefined
      ),
      Match.orElse(() => undefined)
    )
    if (found !== undefined && found.length > 0) {
      return found
    }
  }
  return undefined
}

const headingType = (depth: number): TocNodeType =>
  Match.value(depth).pipe(
    Match.when(1, () => "h1" as const),
    Match.when(2, () => "h2" as const),
    Match.when(3, () => "h3" as const),
    Match.when(4, () => "h4" as const),
    Match.when(5, () => "h5" as const),
    Match.orElse(() => "h6" as const)
  )

/**
 * Build a nested `TocTreeNode[]` from flat `NavHeading[]`.
 *
 * @since 0.1.0
 * @category constructors
 */
export const buildTocTree = (headings: ReadonlyArray<NavHeading>): ReadonlyArray<TocTreeNode> => {
  interface MutableTocNode {
    readonly label: string
    readonly href: string
    readonly type: TocNodeType
    readonly depth: number
    readonly children: Array<MutableTocNode>
  }

  const roots: Array<MutableTocNode> = []
  const stack: Array<MutableTocNode> = []

  for (const h of headings) {
    const node: MutableTocNode = {
      label: h.text,
      href: `#${h.slug}`,
      type: headingType(h.depth),
      depth: h.depth,
      children: []
    }

    while (stack.length > 0) {
      const top = stack.at(-1)
      if (top !== undefined && top.depth >= h.depth) {
        stack.pop()
      } else {
        break
      }
    }

    const parent = stack.at(-1)
    if (parent === undefined) {
      roots.push(node)
    } else {
      parent.children.push(node)
    }
    stack.push(node)
  }

  return roots
}
