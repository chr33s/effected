/**
 * Static HTML serializer and pure (DOM-free) HTML parser for editor documents.
 * Matches Tiptap's output for built-in nodes and marks while supporting custom
 * extension renderers and `parseHTML` rules.
 */

import type { Result, Schema } from "effect"
import {
  addMark,
  defaultMarkRank,
  element,
  emptyDoc,
  headingLevel,
  horizontalRule,
  isSafeCssValue,
  isSafeHref,
  isSafeTextAlign,
  isText,
  paragraph,
  rendererFor,
  safeLinkRel,
  text
} from "./node.ts"
import type { Attrs, BlockType, ElementNode, Mark, Node } from "./node.ts"
import { decodeDoc, defaultMaxDepth } from "./schema.ts"
import type { DocumentLimits } from "./schema.ts"

export type NodeHTMLRenderer = (
  node: ElementNode,
  helpers: {
    readonly renderChildren: () => string
    readonly renderInline: (breaks?: boolean) => string
    readonly escapeText: (value: string) => string
    readonly escapeAttr: (value: string) => string
  }
) => string

export type MarkHTMLRenderer = (
  mark: Mark,
  innerHTML: string,
  helpers: {
    readonly escapeAttr: (value: string) => string
  }
) => string

export interface ToHTMLOptions {
  readonly nodes?: Readonly<Record<string, NodeHTMLRenderer>>
  readonly marks?: Readonly<Record<string, MarkHTMLRenderer>>
  readonly markRank?: (type: string) => number
}

export interface ParseHTMLRule {
  /** Tag name or simple CSS selector, e.g. `"mark"`, `'ul[data-type="taskList"]'`, `'span[data-id]'`. */
  readonly tag?: string
  /** Matches an inline CSS property in the element's `style` attribute, e.g. `"color"`. */
  readonly style?: string
  /** Higher priority rules match first. Defaults to 50. */
  readonly priority?: number
  readonly getAttrs?: (attrs: ReadonlyMap<string, string>) => Attrs | false
  readonly node?: BlockType
  /** When true, allows a `node` rule to match inside inline content (e.g. `mention`, inline `image`). */
  readonly inline?: boolean
  readonly mark?: string
}

export interface FromHTMLOptions {
  /**
   * How many levels of `content` the document may nest. Tags nested deeper are ignored
   * and their text is kept. Defaults to 200.
   */
  readonly maxDepth?: DocumentLimits["maxDepth"]
  readonly rules?: ReadonlyArray<ParseHTMLRule>
}

export const escapeHTMLText = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

export const escapeHTMLAttr = (value: string): string =>
  escapeHTMLText(value).replaceAll('"', "&quot;")

const wrapMark = (mark: Mark, html: string, options?: ToHTMLOptions): string => {
  const custom = rendererFor(options?.marks, mark.type)
  if (custom !== undefined) {
    return custom(mark, html, { escapeAttr: escapeHTMLAttr })
  }
  switch (mark.type) {
    case "bold":
      return `<strong>${html}</strong>`
    case "italic":
      return `<em>${html}</em>`
    case "strike":
      return `<s>${html}</s>`
    case "underline":
      return `<u>${html}</u>`
    case "code":
      return `<code>${html}</code>`
    case "link": {
      const href = String(mark.attrs.href ?? "")
      if (!isSafeHref(href)) {
        return html
      }
      const extra: Array<string> = [`href="${escapeHTMLAttr(href)}"`]
      if (typeof mark.attrs.target === "string" && mark.attrs.target !== "") {
        extra.push(`target="${escapeHTMLAttr(mark.attrs.target)}"`)
      }
      const rel = safeLinkRel(mark.attrs)
      if (rel !== undefined) {
        extra.push(`rel="${escapeHTMLAttr(rel)}"`)
      }
      if (typeof mark.attrs.class === "string" && mark.attrs.class !== "") {
        extra.push(`class="${escapeHTMLAttr(mark.attrs.class)}"`)
      }
      return `<a ${extra.join(" ")}>${html}</a>`
    }
    case "highlight": {
      const color = typeof mark.attrs.color === "string" ? mark.attrs.color : ""
      return isSafeCssValue(color)
        ? `<mark data-color="${escapeHTMLAttr(color)}" style="background-color: ${escapeHTMLAttr(color)}">${html}</mark>`
        : `<mark>${html}</mark>`
    }
    case "subscript":
      return `<sub>${html}</sub>`
    case "superscript":
      return `<sup>${html}</sup>`
    case "textStyle": {
      const styles: Array<string> = []
      if (typeof mark.attrs.color === "string" && isSafeCssValue(mark.attrs.color)) {
        styles.push(`color: ${mark.attrs.color}`)
      }
      if (
        typeof mark.attrs.backgroundColor === "string" &&
        isSafeCssValue(mark.attrs.backgroundColor)
      ) {
        styles.push(`background-color: ${mark.attrs.backgroundColor}`)
      }
      if (typeof mark.attrs.fontFamily === "string" && isSafeCssValue(mark.attrs.fontFamily)) {
        styles.push(`font-family: ${mark.attrs.fontFamily}`)
      }
      if (typeof mark.attrs.fontSize === "string" && isSafeCssValue(mark.attrs.fontSize)) {
        styles.push(`font-size: ${mark.attrs.fontSize}`)
      }
      return styles.length > 0
        ? `<span style="${escapeHTMLAttr(styles.join("; "))}">${html}</span>`
        : `<span>${html}</span>`
    }
    default:
      return html
  }
}

const renderInline = (
  content: ReadonlyArray<Node>,
  breaks: boolean,
  options?: ToHTMLOptions
): string => {
  const rank = options?.markRank ?? defaultMarkRank
  return content
    .map((node) => {
      if (!isText(node)) {
        return toHTML(node, options)
      }
      const value = breaks
        ? escapeHTMLText(node.text).replaceAll("\n", "<br>")
        : escapeHTMLText(node.text)
      return node.marks
        .toSorted((left, right) => rank(left.type) - rank(right.type))
        .reduce((html, mark) => wrapMark(mark, html, options), value)
    })
    .join("")
}

const blockStyleAttr = (attrs: Attrs): string => {
  const styles: Array<string> = []
  if (typeof attrs.textAlign === "string" && isSafeTextAlign(attrs.textAlign)) {
    styles.push(`text-align: ${attrs.textAlign.trim().toLowerCase()}`)
  }
  const extra: Array<string> = []
  if (typeof attrs.id === "string" && attrs.id !== "") {
    extra.push(`id="${escapeHTMLAttr(attrs.id)}"`)
  }
  if (styles.length > 0) {
    extra.push(`style="${escapeHTMLAttr(styles.join("; "))}"`)
  }
  return extra.length > 0 ? ` ${extra.join(" ")}` : ""
}

export const toHTML = (node: Node, options?: ToHTMLOptions): string => {
  if (isText(node)) {
    return renderInline([node], true, options)
  }
  const renderChildren = () =>
    node.content.map((child) => toHTML(child, options)).join(node.type === "doc" ? "\n" : "")
  const custom = rendererFor(options?.nodes, node.type)
  if (custom !== undefined) {
    return custom(node, {
      renderChildren,
      renderInline: (breaks = true) => renderInline(node.content, breaks, options),
      escapeText: escapeHTMLText,
      escapeAttr: escapeHTMLAttr
    })
  }
  switch (node.type) {
    case "doc":
      return renderChildren()
    case "paragraph":
      return `<p${blockStyleAttr(node.attrs)}>${renderInline(node.content, true, options)}</p>`
    case "heading": {
      const level = headingLevel(node)
      return `<h${level}${blockStyleAttr(node.attrs)}>${renderInline(node.content, true, options)}</h${level}>`
    }
    case "blockquote":
      return `<blockquote>${renderChildren()}</blockquote>`
    case "bulletList":
      return `<ul>${renderChildren()}</ul>`
    case "orderedList": {
      const start =
        typeof node.attrs.start === "number" && node.attrs.start !== 1 ? node.attrs.start : null
      return start !== null
        ? `<ol start="${start}">${renderChildren()}</ol>`
        : `<ol>${renderChildren()}</ol>`
    }
    case "listItem":
      return `<li>${renderChildren()}</li>`
    case "codeBlock": {
      const lang = typeof node.attrs.language === "string" ? node.attrs.language : ""
      const codeOpen = lang !== "" ? `<code class="language-${escapeHTMLAttr(lang)}">` : "<code>"
      return `<pre>${codeOpen}${renderInline(node.content, false, options)}</code></pre>`
    }
    case "horizontalRule":
      return "<hr>"
    default:
      return renderChildren()
  }
}

const namedEntities = new Map<string, string>([
  ["nbsp", " "],
  ["quot", '"'],
  ["apos", "'"],
  ["lt", "<"],
  ["gt", ">"],
  ["amp", "&"],
  ["mdash", "\u2014"],
  ["ndash", "\u2013"],
  ["hellip", "\u2026"],
  ["lsquo", "\u2018"],
  ["rsquo", "\u2019"],
  ["ldquo", "\u201C"],
  ["rdquo", "\u201D"],
  ["copy", "\u00A9"],
  ["reg", "\u00AE"],
  ["trade", "\u2122"],
  ["bull", "\u2022"],
  ["middot", "\u00B7"],
  ["times", "\u00D7"],
  ["divide", "\u00F7"],
  ["plusmn", "\u00B1"],
  ["laquo", "\u00AB"],
  ["raquo", "\u00BB"],
  ["sect", "\u00A7"],
  ["para", "\u00B6"],
  ["deg", "\u00B0"],
  ["euro", "\u20AC"],
  ["pound", "\u00A3"],
  ["yen", "\u00A5"],
  ["cent", "\u00A2"],
  ["larr", "\u2190"],
  ["rarr", "\u2192"],
  ["uarr", "\u2191"],
  ["darr", "\u2193"],
  ["frac12", "\u00BD"],
  ["frac14", "\u00BC"],
  ["frac34", "\u00BE"]
])

const decodeEntities = (value: string): string =>
  value.replaceAll(
    /&(?:#(\d+)|#x([\da-fA-F]+)|([a-zA-Z]+));/g,
    (match, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
      if (name !== undefined) {
        return namedEntities.get(name) ?? match
      }
      const codePoint =
        dec !== undefined
          ? Number.parseInt(dec, 10)
          : hex !== undefined
            ? Number.parseInt(hex, 16)
            : -1
      return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10_ff_ff
        ? String.fromCodePoint(codePoint)
        : match
    }
  )

interface HtmlElement {
  readonly tag: string
  readonly attrs: ReadonlyMap<string, string>
  readonly children: Array<HtmlNode>
}

type HtmlNode =
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "el"; readonly el: HtmlElement }

const voidTags = new Set(["br", "hr", "img", "input", "meta", "link"])
const skipTags = new Set(["script", "style"])

const parseAttributes = (raw: string): Map<string, string> => {
  const attrs = new Map<string, string>()
  const pattern = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  for (const match of raw.matchAll(pattern)) {
    const name = match[1]?.toLowerCase()
    if (name === undefined) {
      continue
    }
    const val = match[2] ?? match[3] ?? match[4] ?? ""
    attrs.set(name, decodeEntities(val))
  }
  return attrs
}

/** An open element, and where its children go. */
type OpenElement = Pick<HtmlElement, "tag" | "children">

/**
 * Builds the element tree, at most `maxDepth` elements deep: a deeper element that can
 * have children is left out, and its children go to the deepest element kept.
 */
const parseHtmlTree = (html: string, maxDepth: number): ReadonlyArray<HtmlNode> => {
  const root: Array<HtmlNode> = []
  const stack: Array<OpenElement> = []
  // Open elements per tag, so a closing tag that matches none doesn't search the stack.
  const openTags = new Map<string, number>()
  const currentChildren = (): Array<HtmlNode> => {
    const top = stack.at(-1)
    return top === undefined ? root : top.children
  }

  let cursor = 0
  let skipping: string | null = null
  let unclosedComment = false
  // The attributes start with a character a tag name can't have, so each character has one
  // way to match and a tag without its `>` fails in linear time.
  const tagPattern = /<!--|<(\/?)([a-zA-Z][\w:-]*)((?:[^\w:<>-][^<>]*)?)>/g

  for (let match = tagPattern.exec(html); match !== null; match = tagPattern.exec(html)) {
    const index = match.index
    const tag = match[2]?.toLowerCase()
    if (tag === undefined) {
      // After one comment without its `-->`, no later one has it either.
      const close = unclosedComment ? -1 : html.indexOf("-->", tagPattern.lastIndex)
      if (close === -1) {
        unclosedComment = true
        continue
      }
      tagPattern.lastIndex = close + 3
    }
    if (index > cursor && skipping === null) {
      const rawText = html.slice(cursor, index)
      if (rawText !== "") {
        currentChildren().push({ kind: "text", value: decodeEntities(rawText) })
      }
    }
    cursor = tagPattern.lastIndex
    if (tag === undefined) {
      continue
    }
    const isClosing = match[1] === "/"
    const rawAttrs = match[3] ?? ""
    const isSelfClosing = rawAttrs.endsWith("/")
    if (skipping !== null) {
      if (isClosing && tag === skipping) {
        skipping = null
      }
      continue
    }
    if (isClosing) {
      let open = openTags.get(tag) ?? 0
      while (open > 0) {
        const closed: string = stack.pop()?.tag ?? tag
        openTags.set(closed, (openTags.get(closed) ?? 1) - 1)
        if (closed === tag) {
          open = 0
        }
      }
      continue
    }
    if (skipTags.has(tag)) {
      if (!isSelfClosing) {
        skipping = tag
      }
      continue
    }
    const hasChildren = !voidTags.has(tag) && !isSelfClosing
    const isTooDeep = hasChildren && stack.length >= maxDepth
    const children: Array<HtmlNode> = isTooDeep ? currentChildren() : []
    if (!isTooDeep) {
      const attrsText = isSelfClosing ? rawAttrs.slice(0, -1) : rawAttrs
      const el: HtmlElement = { tag, attrs: parseAttributes(attrsText), children }
      currentChildren().push({ kind: "el", el })
    }
    if (hasChildren) {
      stack.push({ tag, children })
      openTags.set(tag, (openTags.get(tag) ?? 0) + 1)
    }
  }

  if (cursor < html.length && skipping === null) {
    const tail = html.slice(cursor)
    if (tail !== "") {
      currentChildren().push({ kind: "text", value: decodeEntities(tail) })
    }
  }
  return root
}

/** Parses an inline CSS `style` string into a lowercase property map. */
export const parseStyleAttr = (style: string | undefined): Map<string, string> => {
  const map = new Map<string, string>()
  if (style === undefined || style.trim() === "") {
    return map
  }
  for (const part of style.split(";")) {
    const colon = part.indexOf(":")
    if (colon <= 0) {
      continue
    }
    const prop = part.slice(0, colon).trim().toLowerCase()
    const val = part.slice(colon + 1).trim()
    if (prop !== "" && val !== "") {
      map.set(prop, val)
    }
  }
  return map
}

const matchesRule = (
  rule: ParseHTMLRule,
  tag: string,
  attrs: ReadonlyMap<string, string>
): boolean => {
  if (rule.style !== undefined) {
    const styles = parseStyleAttr(attrs.get("style"))
    if (!styles.has(rule.style.toLowerCase())) {
      return false
    }
    if (rule.tag === undefined) {
      return true
    }
  }
  if (rule.tag === undefined) {
    return false
  }
  const selector = rule.tag.trim()
  const bracket = selector.indexOf("[")
  if (bracket === -1) {
    return selector.toLowerCase() === tag
  }
  const tagPart = selector.slice(0, bracket).trim().toLowerCase()
  if (tagPart !== "" && tagPart !== tag) {
    return false
  }
  const attrPattern = /\[\s*([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\s*\]/g
  for (const match of selector.slice(bracket).matchAll(attrPattern)) {
    const attrName = match[1]?.toLowerCase()
    if (attrName === undefined) {
      continue
    }
    if (!attrs.has(attrName)) {
      return false
    }
    const expected = match[2] ?? match[3] ?? match[4]
    if (expected !== undefined && attrs.get(attrName) !== expected) {
      return false
    }
  }
  return true
}

const findMatchingRule = (
  rules: ReadonlyArray<ParseHTMLRule> | undefined,
  kind: "mark" | "node" | "inlineNode",
  tag: string,
  attrs: ReadonlyMap<string, string>
): { readonly rule: ParseHTMLRule; readonly attrs: Attrs } | undefined => {
  if (rules === undefined || rules.length === 0) {
    return undefined
  }
  for (const rule of rules) {
    if (kind === "mark" && rule.mark === undefined) {
      continue
    }
    if (kind === "node" && (rule.node === undefined || rule.inline === true)) {
      continue
    }
    if (kind === "inlineNode" && (rule.node === undefined || rule.inline !== true)) {
      continue
    }
    if (!matchesRule(rule, tag, attrs)) {
      continue
    }
    const ruleAttrs = rule.getAttrs ? rule.getAttrs(attrs) : {}
    if (ruleAttrs !== false) {
      return { rule, attrs: ruleAttrs }
    }
  }
  return undefined
}

/** Appends to `result`, as spreading a long list into `push` overflows the stack. */
const collectInline = (
  nodes: ReadonlyArray<HtmlNode>,
  marks: ReadonlyArray<Mark>,
  options?: FromHTMLOptions,
  result: Array<Node> = []
): Array<Node> => {
  for (const node of nodes) {
    if (node.kind === "text") {
      if (node.value !== "") {
        result.push(text(node.value, marks))
      }
      continue
    }
    const { tag, attrs, children } = node.el
    if (tag === "br") {
      result.push(text("\n", marks))
      continue
    }
    const inlineNodeMatch = findMatchingRule(options?.rules, "inlineNode", tag, attrs)
    if (inlineNodeMatch !== undefined && inlineNodeMatch.rule.node !== undefined) {
      result.push(element(inlineNodeMatch.rule.node, [], inlineNodeMatch.attrs))
      continue
    }
    const customMarkMatch = findMatchingRule(options?.rules, "mark", tag, attrs)
    if (customMarkMatch !== undefined && customMarkMatch.rule.mark !== undefined) {
      collectInline(
        children,
        addMark(marks, customMarkMatch.rule.mark, customMarkMatch.attrs),
        options,
        result
      )
      continue
    }
    let nextMarks = marks
    if (tag === "strong" || tag === "b") {
      nextMarks = addMark(marks, "bold")
    } else if (tag === "em" || tag === "i") {
      nextMarks = addMark(marks, "italic")
    } else if (tag === "u") {
      nextMarks = addMark(marks, "underline")
    } else if (tag === "s" || tag === "del" || tag === "strike") {
      nextMarks = addMark(marks, "strike")
    } else if (tag === "code") {
      nextMarks = addMark(marks, "code")
    } else if (tag === "a") {
      const href = attrs.get("href") ?? ""
      if (isSafeHref(href)) {
        const linkAttrs: Record<string, string> = {}
        linkAttrs.href = href
        const target = attrs.get("target")
        if (target !== undefined && target !== "") {
          linkAttrs.target = target
        }
        const rel = attrs.get("rel")
        if (rel !== undefined && rel !== "") {
          linkAttrs.rel = rel
        }
        nextMarks = addMark(marks, "link", linkAttrs)
      }
    }
    collectInline(children, nextMarks, options, result)
  }
  return result
}

const plainCodeText = (nodes: ReadonlyArray<HtmlNode>): string =>
  nodes
    .map((node) => {
      if (node.kind === "text") {
        return node.value
      }
      if (node.el.tag === "br") {
        return "\n"
      }
      return plainCodeText(node.el.children)
    })
    .join("")

const inlineBlockTypes: ReadonlySet<string> = new Set(["paragraph", "heading", "codeBlock"])

const convertBlocks = (
  nodes: ReadonlyArray<HtmlNode>,
  options?: FromHTMLOptions,
  blocks: Array<ElementNode> = []
): Array<ElementNode> => {
  let looseInline: Array<HtmlNode> = []

  const flushInline = () => {
    if (looseInline.length === 0) {
      return
    }
    const inlines = collectInline(looseInline, [], options)
    looseInline = []
    const hasContent = inlines.some((n) => !isText(n) || n.text.trim() !== "")
    if (hasContent) {
      blocks.push(element("paragraph", inlines))
    }
  }

  for (const node of nodes) {
    if (node.kind === "text") {
      looseInline.push(node)
      continue
    }
    const { tag, attrs, children } = node.el
    const customMatch = findMatchingRule(options?.rules, "node", tag, attrs)
    if (customMatch !== undefined && customMatch.rule.node !== undefined) {
      flushInline()
      const inner = convertBlocks(children, options)
      // A built-in textblock takes the inline content of its one paragraph, such as `<h5>`
      // read as a paragraph; more blocks stay blocks, and the document Schema refuses them.
      const only = inner.length === 1 ? inner[0] : undefined
      const content: ReadonlyArray<Node> =
        inlineBlockTypes.has(customMatch.rule.node) && only?.type === "paragraph"
          ? only.content
          : inner.length > 0
            ? inner
            : collectInline(children, [], options)
      blocks.push(element(customMatch.rule.node, content, customMatch.attrs))
      continue
    }
    const textAlign = parseStyleAttr(attrs.get("style")).get("text-align")
    const blockAttrs: Record<string, string | number> =
      textAlign !== undefined && isSafeTextAlign(textAlign)
        ? { textAlign: textAlign.trim().toLowerCase() }
        : {}
    if (tag === "p") {
      flushInline()
      blocks.push(element("paragraph", collectInline(children, [], options), blockAttrs))
    } else if (/^h[1-6]$/.test(tag)) {
      flushInline()
      const level = Number(tag.slice(1))
      blocks.push(
        element("heading", collectInline(children, [], options), { ...blockAttrs, level })
      )
    } else if (tag === "blockquote") {
      flushInline()
      const inner = convertBlocks(children, options)
      blocks.push(element("blockquote", inner.length > 0 ? inner : [paragraph()]))
    } else if (tag === "ul" || tag === "ol") {
      flushInline()
      const listType = tag === "ul" ? "bulletList" : "orderedList"
      const listAttrs: Record<string, number> = {}
      if (tag === "ol") {
        const startRaw = attrs.get("start")
        if (startRaw !== undefined) {
          const parsed = Number.parseInt(startRaw, 10)
          if (Number.isInteger(parsed) && parsed !== 1) {
            listAttrs.start = parsed
          }
        }
      }
      const items: Array<ElementNode> = []
      for (const child of children) {
        if (child.kind === "el" && child.el.tag === "li") {
          const itemBlocks = convertBlocks(child.el.children, options)
          items.push(element("listItem", itemBlocks.length > 0 ? itemBlocks : [paragraph()]))
        }
      }
      if (items.length > 0) {
        blocks.push(element(listType, items, listAttrs))
      }
    } else if (tag === "pre") {
      flushInline()
      const code = plainCodeText(children)
      const codeEl = children.find((c) => c.kind === "el" && c.el.tag === "code")
      const cls = codeEl?.kind === "el" ? (codeEl.el.attrs.get("class") ?? "") : ""
      const langMatch = /(?:^|\s)language-([^\s]+)/.exec(cls)
      const codeAttrs: Record<string, string> =
        langMatch?.[1] !== undefined ? { language: langMatch[1] } : {}
      blocks.push(element("codeBlock", code === "" ? [] : [text(code)], codeAttrs))
    } else if (tag === "hr") {
      flushInline()
      blocks.push(horizontalRule())
    } else if (
      tag === "div" ||
      tag === "section" ||
      tag === "article" ||
      tag === "main" ||
      tag === "tbody" ||
      tag === "thead" ||
      tag === "tfoot"
    ) {
      flushInline()
      convertBlocks(children, options, blocks)
    } else {
      looseInline.push(node)
    }
  }
  flushInline()
  return blocks
}

/**
 * Parses an HTML string into a document without requiring a DOM, then
 * decodes it with `DocSchema`. A custom `parseHTML` rule can build a node
 * the Schema refuses, such as a paragraph holding blocks, which fails.
 * Tags nested past `maxDepth` are ignored, and their text is kept.
 */
export const fromHTML = (
  html: string,
  options?: FromHTMLOptions
): Result.Result<ElementNode, Schema.SchemaError> => {
  const sortedOptions: FromHTMLOptions | undefined =
    options?.rules !== undefined && options.rules.length > 1
      ? {
          ...options,
          rules: options.rules.toSorted(
            (left, right) => (right.priority ?? 50) - (left.priority ?? 50)
          )
        }
      : options
  const maxDepth = options?.maxDepth ?? defaultMaxDepth
  // Each element makes at most one level of `content`; the document and a paragraph around
  // loose text add two more.
  const blocks = convertBlocks(parseHtmlTree(html, maxDepth - 2), sortedOptions)
  return decodeDoc(blocks.length === 0 ? emptyDoc() : element("doc", blocks), { maxDepth })
}
