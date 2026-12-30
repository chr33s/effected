/** Tiptap-compatible document transforms built on the core edit primitives. */

import { Number, Result } from "effect"
import {
  deleteBackward,
  deleteForward,
  deleteSelection,
  finishEdit,
  insertText,
  liftList,
  removeBranch,
  setTextblockType,
  splitBlock,
  toggleList,
  toggleWrap,
  unsetWrap
} from "./edit.ts"
import type { EditContext } from "./edit.ts"
import { fromHTML } from "./html.ts"
import type { FromHTMLOptions } from "./html.ts"
import {
  atomsOf,
  caret,
  collectTextblocks,
  contentFromAtoms,
  element,
  emptyDoc,
  findAncestor,
  getNode,
  hasMark,
  isCollapsed,
  isElement,
  isNodeSelection,
  isText,
  lengthOf,
  locate,
  mapAtoms,
  nodeSelection,
  paragraph,
  parentPath,
  pathEqual,
  pathKey,
  replaceAt,
  replaceRange,
  selectedRanges,
  spliceInlineContent
} from "./node.ts"
import type {
  AttrValue,
  Attrs,
  BlockType,
  Edit,
  ElementNode,
  Mark,
  Node,
  Position,
  Selection
} from "./node.ts"
import { decodeAttrs } from "./schema.ts"

const asElement = (node: Node | undefined): ElementNode | undefined =>
  node !== undefined && isElement(node) ? node : undefined

export type InsertableContent = string | Node | ReadonlyArray<Node>

const isNodeArray = (value: InsertableContent): value is ReadonlyArray<Node> => Array.isArray(value)

const looksLikeHTML = (value: string): boolean => /<[a-zA-Z][\w:-]*[\s/>]/.test(value)

/** The nodes `content` stands for, or `null` for HTML the document Schema refuses. */
const normalizeInsertable = (
  content: InsertableContent,
  htmlOptions?: FromHTMLOptions
): ReadonlyArray<Node> | null => {
  if (typeof content === "string") {
    return looksLikeHTML(content)
      ? Result.match(fromHTML(content, htmlOptions), {
          onFailure: () => null,
          onSuccess: (parsed) => parsed.content
        })
      : [
          paragraph(
            ...(content === "" ? [] : [{ type: "text" as const, text: content, marks: [] }])
          )
        ]
  }
  if (isNodeArray(content)) {
    return content
  }
  return isElement(content) && content.type === "doc" ? content.content : [content]
}

const spliceInline = (
  doc: ElementNode,
  block: { readonly path: ReadonlyArray<number>; readonly node: ElementNode },
  offset: number,
  inlineNodes: ReadonlyArray<Node>,
  context: EditContext
): Edit => {
  const insertedLen = lengthOf(inlineNodes)
  const nextDoc = replaceAt(doc, block.path, [
    { ...block.node, content: spliceInlineContent(block.node.content, offset, inlineNodes) }
  ])
  return finishEdit(nextDoc, caret(block.path, offset + insertedLen), null, context)
}

/** Inserts text, HTML, or structured nodes at the current selection. */
export const insertContent = (
  state: Edit,
  content: InsertableContent,
  context: EditContext,
  htmlOptions?: FromHTMLOptions
): Edit | null => {
  if (typeof content === "string" && !looksLikeHTML(content)) {
    return insertText(state, content, context, { rules: false })
  }
  const nodes = normalizeInsertable(content, htmlOptions)
  if (nodes === null) {
    return null
  }
  if (nodes.length === 0) {
    return state
  }
  const cleared = deleteSelection(state, context)
  const blocks = collectTextblocks(cleared.doc, context.isTextblock)
  const here = locate(blocks, cleared.selection.head)
  if (here === undefined) {
    return null
  }
  if (nodes.every(isText)) {
    return spliceInline(cleared.doc, here.block, here.offset, nodes, context)
  }
  const firstNode = nodes[0]
  if (
    nodes.length === 1 &&
    firstNode !== undefined &&
    isElement(firstNode) &&
    firstNode.type === "paragraph"
  ) {
    return spliceInline(cleared.doc, here.block, here.offset, firstNode.content, context)
  }
  const containerPath = parentPath(here.block.path)
  const blockIndex = here.block.path.at(-1)
  if (blockIndex === undefined) {
    return null
  }
  const container =
    containerPath.length === 0 ? cleared.doc : asElement(getNode(cleared.doc, containerPath))
  if (container === undefined) {
    return null
  }
  const blockLength = lengthOf(here.block.node.content)
  const isEmptyBlock = blockLength === 0
  const hasLeading = !isEmptyBlock && here.offset > 0
  const hasTrailing = !isEmptyBlock && here.offset < blockLength
  // Spread into a literal, not into `push`, which overflows the stack for a long list.
  const replacement: Array<Node> = [
    ...(hasLeading
      ? [
          {
            ...here.block.node,
            content: replaceRange(here.block.node.content, here.offset, blockLength, "", [])
          }
        ]
      : []),
    ...nodes
  ]
  if (hasTrailing) {
    replacement.push(
      element(
        here.block.node.type === "heading" ? "paragraph" : here.block.node.type,
        replaceRange(here.block.node.content, 0, here.offset, "", []),
        here.block.node.type === "heading" ? {} : here.block.node.attrs
      )
    )
  }
  const nextContainer = element(
    container.type,
    [
      ...container.content.slice(0, blockIndex),
      ...replacement,
      ...container.content.slice(blockIndex + 1)
    ],
    container.attrs
  )
  const nextDocRaw =
    containerPath.length === 0
      ? nextContainer
      : replaceAt(cleared.doc, containerPath, [nextContainer])
  const nextDoc =
    collectTextblocks(nextDocRaw, context.isTextblock).length > 0
      ? nextDocRaw
      : element(nextDocRaw.type, [...nextDocRaw.content, paragraph()], nextDocRaw.attrs)
  const nextBlocks = collectTextblocks(nextDoc, context.isTextblock)
  const insertedTextblocks = nodes.reduce(
    (count, node) => count + collectTextblocks(node, context.isTextblock).length,
    0
  )
  const targetIndex = Math.max(
    0,
    Math.min(
      here.index + (hasLeading ? 1 : 0) + Math.max(insertedTextblocks - 1, 0),
      nextBlocks.length - 1
    )
  )
  const targetBlock = nextBlocks[targetIndex]
  const targetSelection =
    targetBlock === undefined
      ? caret([0], 0)
      : caret(targetBlock.path, lengthOf(targetBlock.node.content))
  return finishEdit(nextDoc, targetSelection, null, context)
}

export const insertContentAt = (
  state: Edit,
  position: Position | { readonly from: Position; readonly to: Position },
  content: InsertableContent,
  context: EditContext,
  htmlOptions?: FromHTMLOptions
): Edit | null => {
  const selection: Selection =
    "from" in position
      ? { anchor: position.from, head: position.to }
      : { anchor: position, head: position }
  return insertContent({ ...state, selection }, content, context, htmlOptions)
}

export const deleteRange = (
  state: Edit,
  range: { readonly from: Position; readonly to: Position },
  context: EditContext
): Edit | null =>
  deleteSelection({ ...state, selection: { anchor: range.from, head: range.to } }, context)

/** Deletes the selected node (for node selections) or the nearest block/ancestor matching `type`. */
export const deleteNode = (state: Edit, type: BlockType, context: EditContext): Edit | null => {
  if (isNodeSelection(state.selection) && state.selection.nodePath !== undefined) {
    const selected = getNode(state.doc, state.selection.nodePath)
    if (selected !== undefined && isElement(selected) && selected.type === type) {
      const nextDoc = removeBranch(state.doc, state.selection.nodePath, context)
      const first = collectTextblocks(nextDoc, context.isTextblock)[0]
      return finishEdit(
        nextDoc,
        first === undefined ? caret([0], 0) : caret(first.path, 0),
        null,
        context
      )
    }
  }
  const blocks = collectTextblocks(state.doc, context.isTextblock)
  const here = locate(blocks, state.selection.head)
  if (here === undefined) {
    return null
  }
  const targetPath =
    here.block.node.type === type ? here.block.path : findAncestor(state.doc, here.block.path, type)
  if (targetPath === undefined) {
    return null
  }
  const nextDoc = removeBranch(state.doc, targetPath, context)
  const nextBlocks = collectTextblocks(nextDoc, context.isTextblock)
  const fallback =
    nextBlocks[Number.clamp(here.index, { minimum: 0, maximum: nextBlocks.length - 1 })]
  return finishEdit(
    nextDoc,
    fallback === undefined ? caret([0], 0) : caret(fallback.path, 0),
    null,
    context
  )
}

/** Cuts a range and inserts its nodes at `targetPos`. */
export const cutRange = (
  state: Edit,
  range: { readonly from: Position; readonly to: Position },
  targetPos: Position,
  context: EditContext
): Edit | null => {
  const slice = selectedRanges(
    state.doc,
    { anchor: range.from, head: range.to },
    context.isTextblock
  )
  if (slice.length === 0) {
    return null
  }
  const cutNodes: Array<Node> = slice.map(({ block, from, to }) =>
    element(
      block.node.type,
      contentFromAtoms(atomsOf(block.node.content).slice(from, to)),
      block.node.attrs
    )
  )
  const removed = deleteRange(state, range, context)
  return removed === null ? null : insertContentAt(removed, targetPos, cutNodes, context)
}

/** Resets the document to a single empty paragraph. */
export const clearContent = (_state: Edit, context: EditContext): Edit =>
  finishEdit(emptyDoc(), caret([0], 0), null, context)

/** Sets the text selection to a position or `{ anchor, head }` range. */
export const setTextSelection = (
  state: Edit,
  target: Position | { readonly anchor: Position; readonly head: Position },
  context: EditContext
): Edit | null => {
  const blocks = collectTextblocks(state.doc, context.isTextblock)
  const anchor = locate(blocks, "anchor" in target ? target.anchor : target)
  const head = locate(blocks, "head" in target ? target.head : target)
  if (anchor === undefined || head === undefined) {
    return null
  }
  return {
    ...state,
    selection: {
      anchor: { path: anchor.block.path, offset: anchor.offset },
      head: { path: head.block.path, offset: head.offset }
    },
    storedMarks: null
  }
}

/** Selects the element node at `path` (e.g. a `horizontalRule`). */
export const setNodeSelection = (
  state: Edit,
  path: ReadonlyArray<number>,
  context: EditContext
): Edit | null => {
  const node = getNode(state.doc, path)
  if (node === undefined || !isElement(node) || node.type === "doc") {
    return null
  }
  return finishEdit(state.doc, nodeSelection(path, state.selection.head), null, context)
}

/**
 * Applies `transform` to the attrs of the active nodes or marks of `type`. A
 * node's new attrs decode with its attrs Schema, and the edit does not apply
 * when they don't.
 */
const mapAttributes = (
  state: Edit,
  type: string,
  transform: (attrs: Attrs) => Attrs,
  context: EditContext
): Edit | null => {
  const ranges = selectedRanges(state.doc, state.selection, context.isTextblock)
  if (ranges.length === 0) {
    return null
  }
  let doc = state.doc
  let changed = false
  const seenPaths = new Set<string>()
  for (const { block } of ranges) {
    const path = block.node.type === type ? block.path : findAncestor(doc, block.path, type)
    if (path === undefined) {
      continue
    }
    const key = pathKey(path)
    if (seenPaths.has(key)) {
      continue
    }
    seenPaths.add(key)
    const node = asElement(getNode(doc, path))
    if (node === undefined) {
      continue
    }
    const attrs = decodeAttrs(node.type, transform(node.attrs))
    if (Result.isFailure(attrs)) {
      return null
    }
    doc = replaceAt(doc, path, [element(node.type, node.content, attrs.success)])
    changed = true
  }
  if (changed) {
    return finishEdit(doc, state.selection, state.storedMarks, context)
  }
  const updateMarks = (marks: ReadonlyArray<Mark>): ReadonlyArray<Mark> =>
    marks.map((item) =>
      item.type === type ? { type: item.type, attrs: transform(item.attrs) } : item
    )

  if (isCollapsed(state.selection)) {
    return state.storedMarks !== null && hasMark(state.storedMarks, type)
      ? { ...state, storedMarks: updateMarks(state.storedMarks) }
      : null
  }
  for (const { block, from, to } of ranges) {
    let blockChanged = false
    const content = mapAtoms(block.node.content, (atoms) =>
      atoms.map((atom, index) => {
        if (index < from || index >= to || !hasMark(atom.marks, type)) {
          return atom
        }
        blockChanged = true
        changed = true
        return { char: atom.char, marks: updateMarks(atom.marks) }
      })
    )
    if (blockChanged) {
      doc = replaceAt(doc, block.path, [{ ...block.node, content }])
    }
  }
  return changed ? finishEdit(doc, state.selection, state.storedMarks, context) : null
}

/** Merges `attrs` into the active node or mark matching `type`. */
export const updateAttributes = (
  state: Edit,
  type: string,
  attrs: Attrs,
  context: EditContext
): Edit | null => mapAttributes(state, type, (current) => ({ ...current, ...attrs }), context)

/** Removes the listed attribute keys from the active node or mark matching `type`. */
export const resetAttributes = (
  state: Edit,
  type: string,
  keys: ReadonlyArray<string>,
  context: EditContext
): Edit | null => {
  const drop = new Set(keys)
  return mapAttributes(
    state,
    type,
    (current) => {
      const next: Record<string, AttrValue> = {}
      for (const [key, value] of Object.entries(current)) {
        if (!drop.has(key)) {
          next[key] = value
        }
      }
      return next
    },
    context
  )
}

/** Expands the selection to cover the full contiguous span of mark `type` around the caret. */
export const extendMarkRange = (
  state: Edit,
  type: string,
  attrs: Attrs | undefined,
  context: EditContext
): Edit | null => {
  const here = locate(collectTextblocks(state.doc, context.isTextblock), state.selection.head)
  if (here === undefined) {
    return null
  }
  const atoms = atomsOf(here.block.node.content)
  const matches = (index: number): boolean => {
    const atom = atoms[index]
    return atom !== undefined && hasMark(atom.marks, type, attrs)
  }
  let pivot = here.offset
  if (!matches(pivot) && pivot > 0 && matches(pivot - 1)) {
    pivot -= 1
  }
  if (!matches(pivot)) {
    return null
  }
  let from = pivot
  let to = pivot + 1
  while (from > 0 && matches(from - 1)) {
    from -= 1
  }
  while (to < atoms.length && matches(to)) {
    to += 1
  }
  return {
    ...state,
    selection: {
      anchor: { path: here.block.path, offset: from },
      head: { path: here.block.path, offset: to }
    },
    storedMarks: null
  }
}

/** Exits a `codeBlock` by inserting a new paragraph immediately after it. */
export const exitCode = (state: Edit, context: EditContext): Edit | null => {
  const here = locate(collectTextblocks(state.doc, context.isTextblock), state.selection.head)
  if (here === undefined || here.block.node.type !== "codeBlock") {
    return null
  }
  const containerPath = parentPath(here.block.path)
  const index = here.block.path.at(-1)
  if (index === undefined) {
    return null
  }
  const container =
    containerPath.length === 0 ? state.doc : asElement(getNode(state.doc, containerPath))
  if (container === undefined) {
    return null
  }
  const nextContainer = element(
    container.type,
    [...container.content.slice(0, index + 1), paragraph(), ...container.content.slice(index + 1)],
    container.attrs
  )
  const nextDoc =
    containerPath.length === 0
      ? nextContainer
      : replaceAt(state.doc, containerPath, [nextContainer])
  return finishEdit(nextDoc, caret([...containerPath, index + 1], 0), null, context)
}

export const joinBackward = (state: Edit, context: EditContext): Edit | null => {
  const here = locate(collectTextblocks(state.doc, context.isTextblock), state.selection.head)
  return here === undefined || here.index === 0
    ? null
    : deleteBackward({ ...state, selection: caret(here.block.path, 0) }, context)
}

export const joinForward = (state: Edit, context: EditContext): Edit | null => {
  const blocks = collectTextblocks(state.doc, context.isTextblock)
  const here = locate(blocks, state.selection.head)
  return here === undefined || here.index >= blocks.length - 1
    ? null
    : deleteForward(
        { ...state, selection: caret(here.block.path, lengthOf(here.block.node.content)) },
        context
      )
}

/** Lifts the current block out of its nearest list item or blockquote wrapper. */
export const lift = (state: Edit, context: EditContext): Edit | null => {
  const lifted = liftList(state, context)
  if (lifted !== null) {
    return lifted
  }
  const unwrapped = unsetWrap(state, "blockquote", context)
  return unwrapped === state ? null : unwrapped
}

/** Wraps selected blocks in a container node (e.g. `blockquote` or custom block). */
export const wrapIn = (
  state: Edit,
  type: BlockType,
  attrs: Attrs,
  context: EditContext
): Edit | null => {
  if (type === "blockquote" && Object.keys(attrs).length === 0) {
    return toggleWrap(state, "blockquote", context)
  }
  const ranges = selectedRanges(state.doc, state.selection, context.isTextblock)
  const first = ranges[0]?.block
  const last = ranges.at(-1)?.block
  if (first === undefined || last === undefined) {
    return null
  }
  const parent = parentPath(first.path)
  const start = first.path.at(-1)
  const end = last.path.at(-1)
  if (start === undefined || end === undefined) {
    return null
  }
  const contiguous = ranges.every(
    ({ block }, index) =>
      pathEqual(parentPath(block.path), parent) && block.path.at(-1) === start + index
  )
  if (!contiguous) {
    return null
  }
  const container = parent.length === 0 ? state.doc : asElement(getNode(state.doc, parent))
  if (container === undefined) {
    return null
  }
  const wrapped = element(
    type,
    ranges.map(({ block }) => block.node),
    attrs
  )
  const nextContainer = element(
    container.type,
    [...container.content.slice(0, start), wrapped, ...container.content.slice(end + 1)],
    container.attrs
  )
  const nextDoc =
    parent.length === 0 ? nextContainer : replaceAt(state.doc, parent, [nextContainer])
  return finishEdit(
    nextDoc,
    caret([...parent, start, 0], state.selection.head.offset),
    state.storedMarks,
    context
  )
}

/** Toggles the selected textblock(s) between `type` and `fallbackType` (default `"paragraph"`). */
export const toggleNode = (
  state: Edit,
  type: BlockType,
  fallbackType: BlockType,
  attrs: Attrs,
  context: EditContext
): Edit | null => {
  const ranges = selectedRanges(state.doc, state.selection, context.isTextblock)
  if (ranges.length === 0) {
    return null
  }
  const allMatch = ranges.every(
    ({ block }) =>
      block.node.type === type &&
      Object.entries(attrs).every(([k, v]) => String(block.node.attrs[k]) === String(v))
  )
  return setTextblockType(state, allMatch ? fallbackType : type, allMatch ? {} : attrs, context)
}

export const splitListItem = (state: Edit, context: EditContext): Edit | null => {
  const here = locate(collectTextblocks(state.doc, context.isTextblock), state.selection.head)
  return here === undefined || findAncestor(state.doc, here.block.path, "listItem") === undefined
    ? null
    : splitBlock(state, context)
}

/** Wraps selected blocks in a bullet or ordered list. */
export const wrapInList = (
  state: Edit,
  type: "bulletList" | "orderedList",
  context: EditContext
): Edit | null => {
  const ranges = selectedRanges(state.doc, state.selection, context.isTextblock)
  if (ranges.length === 0) {
    return null
  }
  return ranges.every(({ block }) => findAncestor(state.doc, block.path, type) !== undefined)
    ? state
    : toggleList(state, type, context)
}
