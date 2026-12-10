/**
 * Static HTML serializer and pure (DOM-free) HTML parser for editor documents.
 * Matches Tiptap's output for built-in nodes and marks while supporting custom
 * extension renderers and `parseHTML` rules.
 */

import type { Result, Schema } from "effect"
import {
  addMark,
  defaultMarkRank,
  doc,
  element,
  emptyDoc,
  headingLevel,
  horizontalRule,
  isSafeHref,
  isText,
  paragraph,
  text
} from "./node.ts"
import type { Attrs, BlockType, ElementNode, Mark, Node } from "./node.ts"
import { decodeDoc } from "./schema.ts"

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
  readonly tag: string
  readonly getAttrs?: (attrs: ReadonlyMap<string, string>) => Attrs | false
  readonly node?: BlockType
  readonly mark?: string
}

export interface FromHTMLOptions {
  readonly rules?: ReadonlyArray<ParseHTMLRule>
}

export const escapeHTMLText = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

export const escapeHTMLAttr = (value: string): string =>
  escapeHTMLText(value).replaceAll('"', "&quot;")

const wrapMark = (mark: Mark, html: string, options?: ToHTMLOptions): string => {
  const custom = options?.marks?.[mark.type]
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
      return `<a href="${escapeHTMLAttr(href)}">${html}</a>`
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
        return ""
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

export const toHTML = (node: Node, options?: ToHTMLOptions): string => {
  if (isText(node)) {
    return renderInline([node], true, options)
  }
  const renderChildren = () =>
    node.content.map((child) => toHTML(child, options)).join(node.type === "doc" ? "\n" : "")
  const custom = options?.nodes?.[node.type]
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
      return `<p>${renderInline(node.content, true, options)}</p>`
    case "heading": {
      const level = headingLevel(node)
      return `<h${level}>${renderInline(node.content, true, options)}</h${level}>`
    }
    case "blockquote":
      return `<blockquote>${renderChildren()}</blockquote>`
    case "bulletList":
      return `<ul>${renderChildren()}</ul>`
    case "orderedList":
      return `<ol>${renderChildren()}</ol>`
    case "listItem":
      return `<li>${renderChildren()}</li>`
    case "codeBlock":
      return `<pre><code>${renderInline(node.content, false, options)}</code></pre>`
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
  ["amp", "&"]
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

const parseHtmlTree = (html: string): ReadonlyArray<HtmlNode> => {
  const root: Array<HtmlNode> = []
  const stack: Array<HtmlElement> = []
  const currentChildren = (): Array<HtmlNode> => {
    const top = stack.at(-1)
    return top === undefined ? root : top.children
  }

  let cursor = 0
  let skipping: string | null = null
  const tagPattern = /<!--[\s\S]*?-->|<\/?([a-zA-Z][\w:-]*)([^<>]*?)(\/?)>/g

  for (const match of html.matchAll(tagPattern)) {
    const index = match.index
    if (index > cursor && skipping === null) {
      const rawText = html.slice(cursor, index)
      if (rawText !== "") {
        currentChildren().push({ kind: "text", value: decodeEntities(rawText) })
      }
    }
    cursor = index + match[0].length
    if (match[0].startsWith("<!--")) {
      continue
    }
    const tag = match[1]?.toLowerCase()
    if (tag === undefined) {
      continue
    }
    const isClosing = match[0].startsWith("</")
    if (skipping !== null) {
      if (isClosing && tag === skipping) {
        skipping = null
      }
      continue
    }
    if (isClosing) {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i]?.tag === tag) {
          stack.length = i
          break
        }
      }
      continue
    }
    if (skipTags.has(tag)) {
      if (match[3] !== "/") {
        skipping = tag
      }
      continue
    }
    const el: HtmlElement = {
      tag,
      attrs: parseAttributes(match[2] ?? ""),
      children: []
    }
    currentChildren().push({ kind: "el", el })
    if (!voidTags.has(tag) && match[3] !== "/") {
      stack.push(el)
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

const collectInline = (
  nodes: ReadonlyArray<HtmlNode>,
  marks: ReadonlyArray<Mark>,
  options?: FromHTMLOptions
): Array<Node> => {
  const result: Array<Node> = []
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
    const customRule = options?.rules?.find((rule) => rule.mark !== undefined && rule.tag === tag)
    if (customRule !== undefined && customRule.mark !== undefined) {
      const ruleAttrs = customRule.getAttrs ? customRule.getAttrs(attrs) : {}
      if (ruleAttrs !== false) {
        result.push(...collectInline(children, addMark(marks, customRule.mark, ruleAttrs), options))
        continue
      }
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
        nextMarks = addMark(marks, "link", { href })
      }
    }
    result.push(...collectInline(children, nextMarks, options))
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

const convertBlocks = (
  nodes: ReadonlyArray<HtmlNode>,
  options?: FromHTMLOptions
): Array<ElementNode> => {
  const blocks: Array<ElementNode> = []
  let looseInline: Array<HtmlNode> = []

  const flushInline = () => {
    if (looseInline.length === 0) {
      return
    }
    const inlines = collectInline(looseInline, [], options)
    looseInline = []
    const hasNonWhitespace = inlines.some((n) => isText(n) && n.text.trim() !== "")
    if (hasNonWhitespace) {
      blocks.push(paragraph(...inlines))
    }
  }

  for (const node of nodes) {
    if (node.kind === "text") {
      looseInline.push(node)
      continue
    }
    const { tag, attrs, children } = node.el
    const customRule = options?.rules?.find((rule) => rule.node !== undefined && rule.tag === tag)
    if (customRule !== undefined && customRule.node !== undefined) {
      const ruleAttrs = customRule.getAttrs ? customRule.getAttrs(attrs) : {}
      if (ruleAttrs !== false) {
        flushInline()
        const inner = convertBlocks(children, options)
        const content: ReadonlyArray<Node> =
          inner.length > 0 ? inner : collectInline(children, [], options)
        blocks.push(element(customRule.node, content, ruleAttrs))
        continue
      }
    }
    if (tag === "p") {
      flushInline()
      blocks.push(paragraph(...collectInline(children, [], options)))
    } else if (/^h[1-6]$/.test(tag)) {
      flushInline()
      const level = Number(tag.slice(1))
      blocks.push(element("heading", collectInline(children, [], options), { level }))
    } else if (tag === "blockquote") {
      flushInline()
      const inner = convertBlocks(children, options)
      blocks.push(element("blockquote", inner.length > 0 ? inner : [paragraph()]))
    } else if (tag === "ul" || tag === "ol") {
      flushInline()
      const listType = tag === "ul" ? "bulletList" : "orderedList"
      const items: Array<ElementNode> = []
      for (const child of children) {
        if (child.kind === "el" && child.el.tag === "li") {
          const itemBlocks = convertBlocks(child.el.children, options)
          items.push(element("listItem", itemBlocks.length > 0 ? itemBlocks : [paragraph()]))
        }
      }
      if (items.length > 0) {
        blocks.push(element(listType, items))
      }
    } else if (tag === "pre") {
      flushInline()
      const code = plainCodeText(children)
      blocks.push(element("codeBlock", code === "" ? [] : [text(code)]))
    } else if (tag === "hr") {
      flushInline()
      blocks.push(horizontalRule())
    } else if (tag === "div" || tag === "section" || tag === "article" || tag === "main") {
      flushInline()
      blocks.push(...convertBlocks(children, options))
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
 */
export const fromHTML = (
  html: string,
  options?: FromHTMLOptions
): Result.Result<ElementNode, Schema.SchemaError> => {
  const blocks = convertBlocks(parseHtmlTree(html), options)
  return decodeDoc(blocks.length === 0 ? emptyDoc() : doc(...blocks))
}
