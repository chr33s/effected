/**
 * A Tiptap-shaped document model: an immutable tree of element nodes and text leaves.
 * All text offsets count Unicode code points rather than UTF-16 code units.
 */

import { Option } from "effect"
import { decodeJSONNode } from "./schema.ts"
import type { RawJSONNode } from "./schema.ts"

export const builtInBlockTypes = [
  "doc",
  "paragraph",
  "heading",
  "blockquote",
  "bulletList",
  "orderedList",
  "listItem",
  "codeBlock",
  "horizontalRule"
] as const

export type BuiltInBlockType = (typeof builtInBlockTypes)[number]

/** Any built-in block type or a custom extension node type. */
export type BlockType = BuiltInBlockType | (string & {})

export type AttrValue = string | number

export type Attrs = Readonly<Record<string, AttrValue>>

export interface Mark {
  readonly type: string
  readonly attrs: Attrs
}

export interface TextNode {
  readonly type: "text"
  readonly text: string
  readonly marks: ReadonlyArray<Mark>
}

export interface ElementNode {
  readonly type: BlockType
  readonly attrs: Attrs
  readonly content: ReadonlyArray<Node>
}

export type Node = TextNode | ElementNode

export interface Position {
  readonly path: ReadonlyArray<number>
  readonly offset: number
}

export interface Selection {
  readonly anchor: Position
  readonly head: Position
  /** When set, selects the whole element node at this path (e.g. a horizontalRule). */
  readonly nodePath?: ReadonlyArray<number> | undefined
}

/** A successful document edit, before history is recorded. */
export interface Edit {
  readonly doc: ElementNode
  readonly selection: Selection
  readonly storedMarks: ReadonlyArray<Mark> | null
}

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

export const heading = (level: number, ...content: ReadonlyArray<Node>): ElementNode =>
  element("heading", content, { level })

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

export const attrsEqual = (left: Attrs, right: Attrs): boolean => {
  if (left === right) {
    return true
  }
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  return leftKeys.length === rightKeys.length && leftKeys.every((key) => left[key] === right[key])
}

export const marksEqual = (left: ReadonlyArray<Mark>, right: ReadonlyArray<Mark>): boolean => {
  if (left === right) {
    return true
  }
  return (
    left.length === right.length &&
    left.every((item, index) => {
      const other = right[index]
      return other !== undefined && item.type === other.type && attrsEqual(item.attrs, other.attrs)
    })
  )
}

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

/** `expected` is a partial match: every listed attr must agree. */
export const attrsMatch = (actual: Attrs, expected: Attrs): boolean =>
  Object.entries(expected).every(([key, value]) => String(actual[key]) === String(value))

export const hasMark = (marks: ReadonlyArray<Mark>, type: string, attrs?: Attrs): boolean =>
  marks.some((item) => item.type === type && (attrs === undefined || attrsMatch(item.attrs, attrs)))

/** Lower ranks wrap first, so a link ends up outside the other marks. */
export const defaultMarkRank = (type: string): number => {
  switch (type) {
    case "underline":
      return 0
    case "strike":
      return 1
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

/** Marks that typed text inherits: the code point before the caret, or none at the start. */
export const marksBefore = (content: ReadonlyArray<Node>, offset: number): ReadonlyArray<Mark> => {
  if (offset <= 0) {
    return []
  }
  let cursor = 0
  let marks: ReadonlyArray<Mark> = []
  for (const span of spansOf(content)) {
    const next = cursor + charCount(span.text)
    if (offset <= next) {
      return span.marks
    }
    marks = span.marks
    cursor = next
  }
  return marks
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
  const atoms = atomsOf(content).filter((_, index) => index < start || index >= end)
  const inserted = codePoints(insert).map((char) => ({ char, marks }))
  atoms.splice(start, 0, ...inserted)
  return contentFromAtoms(atoms)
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
  return { index, block, offset: Math.max(0, Math.min(position.offset, length)) }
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

export interface JSONMark {
  readonly type: string
  readonly attrs?: Attrs
}

export interface JSONTextNode {
  readonly type: "text"
  readonly text: string
  readonly marks?: ReadonlyArray<JSONMark>
}

export interface JSONElementNode {
  readonly type: BlockType
  readonly attrs?: Attrs
  readonly content?: ReadonlyArray<JSONNode>
}

export type JSONNode = JSONTextNode | JSONElementNode

/** Serializes a node to Tiptap-compatible JSON, omitting empty attrs, marks, and content. */
export const toJSON = (node: Node): JSONNode => {
  if (isText(node)) {
    const marks =
      node.marks.length > 0
        ? node.marks.map((item): JSONMark =>
            Object.keys(item.attrs).length > 0
              ? { type: item.type, attrs: item.attrs }
              : { type: item.type }
          )
        : undefined
    return marks !== undefined
      ? { type: "text", text: node.text, marks }
      : { type: "text", text: node.text }
  }
  const hasAttrs = Object.keys(node.attrs).length > 0
  const hasContent = node.content.length > 0
  if (hasAttrs && hasContent) {
    return { type: node.type, attrs: node.attrs, content: node.content.map(toJSON) }
  }
  if (hasAttrs) {
    return { type: node.type, attrs: node.attrs }
  }
  if (hasContent) {
    return { type: node.type, content: node.content.map(toJSON) }
  }
  return { type: node.type }
}

const isBuiltInBlockType = (value: string): value is BuiltInBlockType =>
  builtInBlockTypes.some((type) => type === value)

export interface FromJSONOptions {
  /** Additional allowed block types beyond the built-in StarterKit types. */
  readonly allowedTypes?: ReadonlySet<string>
}

const childAllowed = (parent: BlockType, child: Node): boolean => {
  if (parent === "horizontalRule") {
    return false
  }
  if (parent === "paragraph" || parent === "heading" || parent === "codeBlock") {
    return isText(child)
  }
  if (parent === "bulletList" || parent === "orderedList") {
    return isElement(child) && child.type === "listItem"
  }
  if (parent === "listItem") {
    return isElement(child) && child.type !== "listItem" && child.type !== "doc"
  }
  if (parent === "doc" || parent === "blockquote") {
    return isElement(child) && child.type !== "doc" && child.type !== "listItem"
  }
  return true
}

const normalizeRawNode = (
  raw: RawJSONNode,
  allowedTypes?: ReadonlySet<string>
): Node | undefined => {
  if (raw.type === "text" && "text" in raw) {
    const marks = (raw.marks ?? []).map((item) => mark(item.type, item.attrs ?? {}))
    return text(raw.text, marks)
  }
  if (!isBuiltInBlockType(raw.type) && !allowedTypes?.has(raw.type)) {
    return undefined
  }
  const content: Array<Node> = []
  for (const child of "content" in raw && raw.content !== undefined ? raw.content : []) {
    const normalized = normalizeRawNode(child, allowedTypes)
    if (normalized === undefined || !childAllowed(raw.type, normalized)) {
      return undefined
    }
    content.push(normalized)
  }
  return element(raw.type, content, "attrs" in raw && raw.attrs !== undefined ? raw.attrs : {})
}

/** Parses and validates Tiptap-compatible JSON into a document `ElementNode` via Effect `Schema`. */
export const fromJSON = (value: unknown, options?: FromJSONOptions): ElementNode | undefined => {
  const decoded = decodeJSONNode(value)
  if (Option.isNone(decoded)) {
    return undefined
  }
  const node = normalizeRawNode(decoded.value, options?.allowedTypes)
  return node !== undefined && isElement(node) && node.type === "doc" ? node : undefined
}
