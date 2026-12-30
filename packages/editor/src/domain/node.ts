/**
 * A Tiptap-shaped document model: an immutable tree of element nodes and text leaves.
 * All text offsets count Unicode code points rather than UTF-16 code units.
 */

import { Number, Option, Predicate, Schema } from "effect"
import { HeadingLevelInputSchema, attrsEqual, marksEqual } from "./schema.ts"
import type {
  AttrValue,
  Attrs,
  BlockType,
  ElementNode,
  HeadingLevel,
  Mark,
  Node,
  Position,
  Selection,
  Snapshot,
  TextNode
} from "./schema.ts"

export { builtInBlockTypes } from "./schema.ts"
export type {
  AttrValue,
  Attrs,
  BlockType,
  BuiltInBlockType,
  ElementNode,
  HeadingLevel,
  JSONElementNode,
  JSONHardBreakNode,
  JSONMark,
  JSONNode,
  JSONTextNode,
  Mark,
  Node,
  Position,
  Selection,
  TextNode
} from "./schema.ts"

/** A successful document edit, before history is recorded. */
export type Edit = Snapshot

export interface Span {
  readonly text: string
  readonly marks: ReadonlyArray<Mark>
}

export interface Atom {
  readonly char: string
  readonly marks: ReadonlyArray<Mark>
}

export interface Textblock {
  readonly path: ReadonlyArray<number>
  readonly node: ElementNode
}

export interface Located {
  readonly index: number
  readonly block: Textblock
  readonly offset: number
}

/** Validates that a link URL uses a safe scheme (http, https, mailto, tel, relative, or hash). */
export const isSafeHref = (href: string): boolean =>
  /^(https?:\/\/|mailto:|tel:|\/(?!\/)|#)/i.test(href.trim())

/** Link targets that stay in the tab or frame tree of the page, so no page gets a `window.opener`. */
const sameTabTargets: ReadonlySet<string> = new Set(["", "_self", "_parent", "_top"])

/**
 * The `rel` to render for a link, from attrs the document's author chose. It never has
 * `opener`, and has `noopener` when `target` can open a tab, so the linked page can't
 * redirect this one. Returns `undefined` when there is nothing to render.
 */
export const safeLinkRel = (attrs: Attrs): string | undefined => {
  const target = typeof attrs.target === "string" ? attrs.target.toLowerCase() : ""
  const tokens = (typeof attrs.rel === "string" ? attrs.rel : "")
    .split(/\s+/)
    .filter((token) => token !== "" && token.toLowerCase() !== "opener")
  if (
    !sameTabTargets.has(target) &&
    !tokens.some((token) => /^(?:noopener|noreferrer)$/i.test(token))
  ) {
    tokens.push("noopener")
  }
  return tokens.length > 0 ? tokens.join(" ") : undefined
}

/**
 * The renderer registered for a node or mark `type`. A document can name any type, so
 * `valueOf` or `constructor` must not find what the record inherits.
 */
export const rendererFor = <T>(
  renderers: Readonly<Record<string, T>> | undefined,
  type: string
): T | undefined =>
  renderers !== undefined && Object.hasOwn(renderers, type) ? renderers[type] : undefined

/** Validates that an image URL uses a safe scheme or base64 image data URI. */
export const isSafeMediaSrc = (src: string): boolean =>
  isSafeHref(src) || /^data:image\/(png|jpe?g|gif|webp|avif);base64,/i.test(src.trim())

const youtubeHosts: ReadonlySet<string> = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com"
])

const youtubeIdPattern = /^[a-zA-Z0-9_-]{11}$/

/** Extracts a safe YouTube embed URL from standard watch, short, embed, or shorts URLs. */
export const extractYoutubeEmbedUrl = (raw: string): string | null => {
  const trimmed = raw.trim()
  if (!URL.canParse(trimmed)) {
    return null
  }
  const url = new URL(trimmed)
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return null
  }
  const host = url.hostname.toLowerCase()
  let id: string | null = null
  if (host === "youtu.be") {
    const [segment, extra] = url.pathname.slice(1).split("/")
    if (segment !== undefined && extra === undefined) {
      id = segment
    }
  } else if (youtubeHosts.has(host)) {
    const segments = url.pathname.split("/").filter((part) => part !== "")
    if (segments[0] === "watch" && segments.length === 1) {
      id = url.searchParams.get("v")
    } else if (
      (segments[0] === "embed" || segments[0] === "shorts") &&
      segments.length === 2 &&
      segments[1] !== undefined
    ) {
      id = segments[1]
    }
  }
  return id !== null && youtubeIdPattern.test(id) ? `https://www.youtube.com/embed/${id}` : null
}

/** Validates a CSS property value, rejecting injection vectors (`;`, `{`, `}`, `url(`, `expression(`, `\`). */
export const isSafeCssValue = (value: string): boolean => {
  const trimmed = value.trim()
  return trimmed !== "" && !/[;{}<>\\]|url\s*\(|expression\s*\(|@import/i.test(trimmed)
}

const allowedAlignments: ReadonlySet<string> = new Set([
  "left",
  "center",
  "right",
  "justify",
  "start",
  "end"
])

/** Validates a CSS `text-align` value against the allowed alignment keywords. */
export const isSafeTextAlign = (value: string): boolean =>
  allowedAlignments.has(value.trim().toLowerCase())

export const isText = (node: Node): node is TextNode => node.type === "text"

export const isElement = (node: Node): node is ElementNode => node.type !== "text"

export const codePoints = (value: string): ReadonlyArray<string> => Array.from(value)

export const charCount = (value: string): number => Array.from(value).length

export const sliceChars = (value: string, from: number, to = charCount(value)): string =>
  Array.from(value).slice(from, to).join("")

/** Converts a UTF-16 code unit index (e.g. from `RegExpMatchArray.index`) to a code point offset. */
export const utf16ToCodePointOffset = (value: string, utf16Index: number): number =>
  charCount(value.slice(0, utf16Index))

export const mark = (type: string, attrs: Attrs = {}): Mark => ({ type, attrs })

export const text = (value: string, marks: ReadonlyArray<Mark> = []): TextNode => ({
  type: "text",
  text: value,
  marks
})

export const element = (
  type: BlockType,
  content: ReadonlyArray<Node> = [],
  attrs: Attrs = {}
): ElementNode => ({ type, attrs, content })

export const doc = (...content: ReadonlyArray<Node>): ElementNode => element("doc", content)

export const emptyDoc = (): ElementNode => doc(paragraph())

export const paragraph = (...content: ReadonlyArray<Node>): ElementNode =>
  element("paragraph", content)

export const heading = (level: HeadingLevel, ...content: ReadonlyArray<Node>): ElementNode =>
  element("heading", content, { level })

const decodeHeadingLevel = Schema.decodeUnknownOption(HeadingLevelInputSchema)

/**
 * The level of a heading, read through its attrs Schema, so a view and the
 * HTML serializer agree: `2` and `"2"` are both 2, and anything else is 1.
 */
export const headingLevel = (node: ElementNode): HeadingLevel =>
  Option.getOrElse(decodeHeadingLevel(node.attrs.level), (): HeadingLevel => 1)

export const blockquote = (...content: ReadonlyArray<Node>): ElementNode =>
  element("blockquote", content)

export const bulletList = (...content: ReadonlyArray<Node>): ElementNode =>
  element("bulletList", content)

export const orderedList = (...content: ReadonlyArray<Node>): ElementNode =>
  element("orderedList", content)

export const listItem = (...content: ReadonlyArray<Node>): ElementNode =>
  element("listItem", content)

export const codeBlock = (...content: ReadonlyArray<Node>): ElementNode =>
  element("codeBlock", content)

export const horizontalRule = (): ElementNode => element("horizontalRule")

export const storedMarksEqual = (
  left: ReadonlyArray<Mark> | null,
  right: ReadonlyArray<Mark> | null
): boolean => {
  if (left === right) {
    return true
  }
  if (left === null || right === null) {
    return false
  }
  return marksEqual(left, right)
}

export const nodesEqual = (left: Node, right: Node): boolean => {
  if (left === right) {
    return true
  }
  if (left.type !== right.type) {
    return false
  }
  if (isText(left) && isText(right)) {
    return left.text === right.text && marksEqual(left.marks, right.marks)
  }
  if (isElement(left) && isElement(right)) {
    return (
      attrsEqual(left.attrs, right.attrs) &&
      left.content.length === right.content.length &&
      left.content.every((child, index) => {
        const other = right.content[index]
        return other !== undefined && nodesEqual(child, other)
      })
    )
  }
  return false
}

export const pathEqual = (left: ReadonlyArray<number>, right: ReadonlyArray<number>): boolean => {
  if (left === right) {
    return true
  }
  return left.length === right.length && left.every((value, index) => value === right[index])
}

export const positionsEqual = (left: Position, right: Position): boolean =>
  left === right || (left.offset === right.offset && pathEqual(left.path, right.path))

export const selectionsEqual = (left: Selection, right: Selection): boolean => {
  if (left === right) {
    return true
  }
  const sameNode =
    left.nodePath === right.nodePath ||
    (left.nodePath !== undefined &&
      right.nodePath !== undefined &&
      pathEqual(left.nodePath, right.nodePath))
  return (
    sameNode && positionsEqual(left.anchor, right.anchor) && positionsEqual(left.head, right.head)
  )
}

/** Attribute query pattern: exact `AttrValue` or `RegExp` match per key. */
export type AttrQuery = Readonly<Record<string, AttrValue | RegExp | undefined>>

/** `expected` is a partial match: every listed attr must agree (supports RegExp values). */
export const attrsMatch = (actual: Attrs, expected: AttrQuery): boolean =>
  Object.entries(expected).every(([key, value]) => {
    const current = actual[key]
    if (Predicate.isRegExp(value)) {
      return typeof current === "string" && value.test(current)
    }
    if (value === null || value === undefined) {
      return current === value
    }
    if (typeof value === "boolean") {
      return current === value
    }
    return current !== undefined && current !== null && String(current) === String(value)
  })

/** Merges multiple HTML attribute records, concatenating `class` and `style` values. */
export const mergeAttributes = (
  ...sources: ReadonlyArray<Readonly<Record<string, string | undefined>> | undefined>
) => {
  const entries = new Map<string, string>()
  for (const source of sources) {
    if (source === undefined) {
      continue
    }
    for (const [key, value] of Object.entries(source)) {
      if (value === undefined || value === "") {
        continue
      }
      const existing = entries.get(key)
      if (key === "class" && existing !== undefined) {
        entries.set(key, `${existing} ${value}`)
      } else if (key === "style" && existing !== undefined) {
        const prefix = existing.endsWith(";") ? existing : `${existing};`
        entries.set(key, `${prefix} ${value}`)
      } else {
        entries.set(key, value)
      }
    }
  }
  return Object.fromEntries(entries)
}

export const hasMark = (marks: ReadonlyArray<Mark>, type: string, attrs?: AttrQuery): boolean =>
  marks.some((item) => item.type === type && (attrs === undefined || attrsMatch(item.attrs, attrs)))

/** Lower ranks wrap first, so a link wraps the other marks. */
export const defaultMarkRank = (type: string): number => {
  switch (type) {
    case "subscript":
    case "superscript":
      return -2
    case "textStyle":
      return -1
    case "underline":
      return 0
    case "strike":
      return 1
    case "highlight":
      return 1.5
    case "italic":
      return 2
    case "bold":
      return 3
    case "code":
      return 4
    case "link":
      return 5
    default:
      return 6
  }
}

export const addMark = (
  marks: ReadonlyArray<Mark>,
  type: string,
  attrs: Attrs = {}
): ReadonlyArray<Mark> => [...marks.filter((item) => item.type !== type), mark(type, attrs)]

export const removeMark = (marks: ReadonlyArray<Mark>, type: string): ReadonlyArray<Mark> =>
  marks.filter((item) => item.type !== type)

export const spansOf = (content: ReadonlyArray<Node>): ReadonlyArray<Span> => {
  const spans: Array<Span> = []
  for (const node of content) {
    if (!isText(node) || node.text === "") {
      continue
    }
    const last = spans.at(-1)
    if (last !== undefined && marksEqual(last.marks, node.marks)) {
      spans[spans.length - 1] = { text: last.text + node.text, marks: last.marks }
    } else {
      spans.push({ text: node.text, marks: node.marks })
    }
  }
  return spans
}

export const textOf = (content: ReadonlyArray<Node>): string =>
  spansOf(content)
    .map((span) => span.text)
    .join("")

export const lengthOf = (content: ReadonlyArray<Node>): number => charCount(textOf(content))

export const atomsOf = (content: ReadonlyArray<Node>): ReadonlyArray<Atom> => {
  const atoms: Array<Atom> = []
  for (const span of spansOf(content)) {
    for (const char of codePoints(span.text)) {
      atoms.push({ char, marks: span.marks })
    }
  }
  return atoms
}

export const contentFromAtoms = (atoms: ReadonlyArray<Atom>): ReadonlyArray<Node> => {
  const spans: Array<Span> = []
  for (const atom of atoms) {
    const last = spans.at(-1)
    if (last !== undefined && marksEqual(last.marks, atom.marks)) {
      spans[spans.length - 1] = { text: last.text + atom.char, marks: last.marks }
    } else {
      spans.push({ text: atom.char, marks: atom.marks })
    }
  }
  return spans.map((span) => text(span.text, span.marks))
}

/**
 * Marks that typed text inherits: the code point before the caret, or none at the start.
 * When `markInclusive` is supplied, marks with `inclusive === false` (like `link`) are
 * dropped when the caret sits at the end of their span (i.e. not followed by the same mark).
 */
export const marksBefore = (
  content: ReadonlyArray<Node>,
  offset: number,
  markInclusive?: (type: string) => boolean
): ReadonlyArray<Mark> => {
  if (offset <= 0) {
    return []
  }
  const spans = spansOf(content)
  let cursor = 0
  let beforeMarks: ReadonlyArray<Mark> = []
  let atSpanEnd = false
  let afterMarks: ReadonlyArray<Mark> = []
  for (let index = 0; index < spans.length; index++) {
    const span = spans[index]
    if (span === undefined) {
      continue
    }
    const next = cursor + charCount(span.text)
    if (offset <= next) {
      beforeMarks = span.marks
      atSpanEnd = offset === next
      afterMarks = spans[index + 1]?.marks ?? []
      break
    }
    beforeMarks = span.marks
    cursor = next
  }
  if (markInclusive === undefined || !atSpanEnd) {
    return beforeMarks
  }
  return beforeMarks.filter(
    (item) => markInclusive(item.type) || hasMark(afterMarks, item.type, item.attrs)
  )
}

const buildWithInlines = (
  atoms: ReadonlyArray<Atom>,
  inlines: ReadonlyArray<{ readonly offset: number; readonly node: ElementNode }>
): ReadonlyArray<Node> => {
  if (inlines.length === 0) {
    return contentFromAtoms(atoms)
  }
  const out: Array<Node> = []
  let cursor = 0
  for (const item of inlines) {
    const pos = Math.max(cursor, Math.min(item.offset, atoms.length))
    if (pos > cursor) {
      out.push(...contentFromAtoms(atoms.slice(cursor, pos)))
    }
    out.push(item.node)
    cursor = pos
  }
  if (cursor < atoms.length) {
    out.push(...contentFromAtoms(atoms.slice(cursor)))
  }
  return out
}

const inlineNodesOf = (
  content: ReadonlyArray<Node>
): ReadonlyArray<{ readonly offset: number; readonly node: ElementNode }> => {
  const inlines: Array<{ readonly offset: number; readonly node: ElementNode }> = []
  let cursor = 0
  for (const node of content) {
    if (isText(node)) {
      cursor += charCount(node.text)
    } else {
      inlines.push({ offset: cursor, node })
    }
  }
  return inlines
}

/** Transforms the text atoms of `content` in place while preserving inline element nodes. */
export const mapAtoms = (
  content: ReadonlyArray<Node>,
  transform: (atoms: ReadonlyArray<Atom>) => ReadonlyArray<Atom>
): ReadonlyArray<Node> => {
  const nextAtoms = transform(atomsOf(content))
  if (content.every(isText)) {
    return contentFromAtoms(nextAtoms)
  }
  return buildWithInlines(nextAtoms, inlineNodesOf(content))
}

/** Concatenates inline content arrays, preserving both text marks and inline element nodes. */
export const joinInlineContent = (
  ...parts: ReadonlyArray<ReadonlyArray<Node>>
): ReadonlyArray<Node> => {
  const flat = parts.flat()
  if (flat.every(isText)) {
    return contentFromAtoms(atomsOf(flat))
  }
  const atoms: Array<Atom> = []
  const inlines: Array<{ readonly offset: number; readonly node: ElementNode }> = []
  for (const node of flat) {
    if (isText(node)) {
      for (const char of codePoints(node.text)) {
        atoms.push({ char, marks: node.marks })
      }
    } else {
      inlines.push({ offset: atoms.length, node })
    }
  }
  return buildWithInlines(atoms, inlines)
}

/** Splices `inserted` inline nodes (text and inline elements) into `content` at code-point `offset`. */
export const spliceInlineContent = (
  content: ReadonlyArray<Node>,
  offset: number,
  inserted: ReadonlyArray<Node>
): ReadonlyArray<Node> => {
  const baseAtoms = atomsOf(content)
  const pos = Number.clamp(offset, { minimum: 0, maximum: baseAtoms.length })
  const insertedAtoms = atomsOf(inserted)
  const nextAtoms = [...baseAtoms.slice(0, pos), ...insertedAtoms, ...baseAtoms.slice(pos)]
  if (content.every(isText) && inserted.every(isText)) {
    return contentFromAtoms(nextAtoms)
  }
  const inlines: Array<{ readonly offset: number; readonly node: ElementNode }> = []
  let cursor = 0
  let placed = false
  const pushInserted = () => {
    for (const item of inlineNodesOf(inserted)) {
      inlines.push({ offset: pos + item.offset, node: item.node })
    }
    placed = true
  }
  for (const node of content) {
    if (isText(node)) {
      cursor += charCount(node.text)
    } else if (cursor <= pos) {
      inlines.push({ offset: cursor, node })
    } else {
      if (!placed) {
        pushInserted()
      }
      inlines.push({ offset: cursor + insertedAtoms.length, node })
    }
  }
  if (!placed) {
    pushInserted()
  }
  return buildWithInlines(nextAtoms, inlines)
}

export const replaceRange = (
  content: ReadonlyArray<Node>,
  from: number,
  to: number,
  insert: string,
  marks: ReadonlyArray<Mark>
): ReadonlyArray<Node> => {
  const start = Math.max(0, Math.min(from, to))
  const end = Math.max(from, to)
  const inserted = codePoints(insert).map((char) => ({ char, marks }))
  const atoms = atomsOf(content).filter((_, index) => index < start || index >= end)
  atoms.splice(start, 0, ...inserted)
  if (content.every(isText)) {
    return contentFromAtoms(atoms)
  }
  const delta = inserted.length - (end - start)
  const keptInlines: Array<{ readonly offset: number; readonly node: ElementNode }> = []
  let cursor = 0
  for (const node of content) {
    if (isText(node)) {
      cursor += charCount(node.text)
    } else if (cursor <= start) {
      keptInlines.push({ offset: cursor, node })
    } else if (cursor >= end) {
      keptInlines.push({ offset: cursor + delta, node })
    }
  }
  return buildWithInlines(atoms, keptInlines)
}

/** Inserts an inline element node (e.g. `mention`) at code-point `offset`, preserving surrounding text and marks. */
export const insertInlineNode = (
  content: ReadonlyArray<Node>,
  offset: number,
  inlineNode: ElementNode
): ReadonlyArray<Node> => {
  const atoms = atomsOf(content)
  const pos = Number.clamp(offset, { minimum: 0, maximum: atoms.length })
  const inlines: Array<{ readonly offset: number; readonly node: ElementNode }> = []
  let cursor = 0
  let placed = false
  for (const node of content) {
    if (isText(node)) {
      cursor += charCount(node.text)
    } else {
      if (!placed && cursor >= pos) {
        inlines.push({ offset: pos, node: inlineNode })
        placed = true
      }
      inlines.push({ offset: cursor, node })
    }
  }
  if (!placed) {
    inlines.push({ offset: pos, node: inlineNode })
  }
  return buildWithInlines(atoms, inlines)
}

export const pathKey = (path: ReadonlyArray<number>): string => path.join(".")

export const caret = (path: ReadonlyArray<number>, offset: number): Selection => ({
  anchor: { path, offset },
  head: { path, offset }
})

export const nodeSelection = (
  nodePath: ReadonlyArray<number>,
  fallback: Position = { path: [0], offset: 0 }
): Selection => ({
  anchor: fallback,
  head: fallback,
  nodePath
})

export const isNodeSelection = (selection: Selection): boolean => selection.nodePath !== undefined

export const isCollapsed = (selection: Selection): boolean =>
  selection.nodePath === undefined &&
  pathEqual(selection.anchor.path, selection.head.path) &&
  selection.anchor.offset === selection.head.offset

export const getNode = (root: Node, path: ReadonlyArray<number>): Node | undefined => {
  let current = root
  for (const index of path) {
    if (isText(current)) {
      return undefined
    }
    const next = current.content[index]
    if (next === undefined) {
      return undefined
    }
    current = next
  }
  return current
}

export const parentPath = (path: ReadonlyArray<number>): ReadonlyArray<number> => path.slice(0, -1)

export const replaceAt = (
  root: ElementNode,
  path: ReadonlyArray<number>,
  nodes: ReadonlyArray<Node>
): ElementNode => {
  if (path.length === 0) {
    const only = nodes[0]
    if (nodes.length === 1 && only !== undefined && isElement(only)) {
      return only
    }
    return root
  }
  const index = path[0]
  if (index === undefined) {
    return root
  }
  const child = root.content[index]
  if (child === undefined) {
    return root
  }
  const replacement =
    path.length === 1
      ? nodes
      : isElement(child)
        ? [replaceAt(child, path.slice(1), nodes)]
        : [child]
  return {
    ...root,
    content: [...root.content.slice(0, index), ...replacement, ...root.content.slice(index + 1)]
  }
}

export const collectTextblocks = (
  node: Node,
  isTextblock: (type: BlockType) => boolean,
  path: ReadonlyArray<number> = []
): ReadonlyArray<Textblock> => {
  if (isText(node)) {
    return []
  }
  if (isTextblock(node.type)) {
    return [{ path, node }]
  }
  return node.content.flatMap((child, index) =>
    collectTextblocks(child, isTextblock, [...path, index])
  )
}

export const findAncestor = (
  root: ElementNode,
  path: ReadonlyArray<number>,
  type: BlockType
): ReadonlyArray<number> | undefined => {
  let cursor = parentPath(path)
  while (cursor.length > 0) {
    const node = getNode(root, cursor)
    if (node !== undefined && isElement(node) && node.type === type) {
      return cursor
    }
    cursor = parentPath(cursor)
  }
  return undefined
}

export const locate = (
  blocks: ReadonlyArray<Textblock>,
  position: Position
): Located | undefined => {
  const index = blocks.findIndex((block) => pathEqual(block.path, position.path))
  const block = blocks[index]
  if (block === undefined) {
    return undefined
  }
  const length = lengthOf(block.node.content)
  return { index, block, offset: Number.clamp(position.offset, { minimum: 0, maximum: length }) }
}

export const selectionBounds = (
  blocks: ReadonlyArray<Textblock>,
  selection: Selection
): { readonly start: Located; readonly end: Located } | undefined => {
  const anchor = locate(blocks, selection.anchor)
  const head = locate(blocks, selection.head)
  if (anchor === undefined || head === undefined) {
    return undefined
  }
  const flipped =
    anchor.index > head.index || (anchor.index === head.index && anchor.offset > head.offset)
  return flipped ? { start: head, end: anchor } : { start: anchor, end: head }
}

export interface SelectedRange {
  readonly block: Textblock
  readonly from: number
  readonly to: number
}

/** Returns each textblock intersected by `selection` with its `[from, to]` code-point bounds. */
export const selectedRanges = (
  root: ElementNode,
  selection: Selection,
  isTextblock: (type: BlockType) => boolean
): ReadonlyArray<SelectedRange> => {
  const blocks = collectTextblocks(root, isTextblock)
  const bounds = selectionBounds(blocks, selection)
  if (bounds === undefined) {
    return []
  }
  return blocks.slice(bounds.start.index, bounds.end.index + 1).map((block) => ({
    block,
    from: pathEqual(block.path, bounds.start.block.path) ? bounds.start.offset : 0,
    to: pathEqual(block.path, bounds.end.block.path)
      ? bounds.end.offset
      : lengthOf(block.node.content)
  }))
}

/** Returns true if the document contains only a single empty paragraph (or no blocks). */
export const isEmptyDoc = (root: ElementNode): boolean => {
  if (root.content.length === 0) {
    return true
  }
  if (root.content.length !== 1) {
    return false
  }
  const only = root.content[0]
  return (
    only !== undefined &&
    isElement(only) &&
    only.type === "paragraph" &&
    lengthOf(only.content) === 0
  )
}

/** Creates a document from plain text, splitting lines into paragraphs. */
export const fromText = (value: string): ElementNode => {
  if (value === "") {
    return emptyDoc()
  }
  const lines = value.split(/\r?\n/)
  return doc(...lines.map((line) => (line === "" ? paragraph() : paragraph(text(line)))))
}
