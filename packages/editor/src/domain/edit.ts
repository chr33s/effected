/**
 * Pure document transforms and input rules. Each transform returns the next
 * document and selection, or `null` when the command does not apply.
 */

import { Match, Number as Num, Result, Schema } from "effect"
import {
  addMark,
  atomsOf,
  blockquote,
  caret,
  charCount,
  codePoints,
  collectTextblocks,
  element,
  findAncestor,
  getNode,
  hasMark,
  isCollapsed,
  isElement,
  isNodeSelection,
  joinInlineContent,
  lengthOf,
  listItem,
  locate,
  mapAtoms,
  marksBefore,
  nodeSelection,
  paragraph,
  parentPath,
  pathEqual,
  removeMark,
  replaceAt,
  replaceRange,
  selectedRanges,
  selectionBounds,
  sliceChars,
  textOf,
  utf16ToCodePointOffset
} from "./node.ts"
import type {
  Attrs,
  BlockType,
  Edit,
  ElementNode,
  Located,
  Mark,
  Node,
  Selection,
  Textblock
} from "./node.ts"
import { decodeAttrs } from "./schema.ts"

export interface EditContext {
  readonly isTextblock: (type: BlockType) => boolean
  readonly inputRules: ReadonlyArray<InputRule>
  readonly pasteRules?: ReadonlyArray<InputRule>
  readonly markExcludes?: (type: string) => ReadonlySet<string>
  readonly markInclusive?: (type: string) => boolean
}

export interface InputRule {
  readonly find: RegExp
  readonly apply: (input: InputRuleInput) => Edit | null
}

export interface InputRuleInput {
  readonly edit: Edit
  readonly match: RegExpMatchArray
  readonly before: string
  readonly block: Textblock
  readonly context: EditContext
}

export const DirectionSchema = Schema.Literals([
  "left",
  "right",
  "up",
  "down",
  "home",
  "end",
  "wordLeft",
  "wordRight",
  "docStart",
  "docEnd",
  "pageUp",
  "pageDown"
])

export type Direction = typeof DirectionSchema.Type

const isWordChar = (char: string | undefined): boolean =>
  char !== undefined && /[\p{L}\p{N}_]/u.test(char)

/** Returns the `[start, end]` code point offsets of the word at `offset`. */
export const wordBounds = (value: string, offset: number): readonly [number, number] => {
  const chars = codePoints(value)
  const index = Num.clamp(offset, { minimum: 0, maximum: Math.max(0, chars.length - 1) })
  if (!isWordChar(chars[index])) {
    return [offset, offset]
  }
  let from = index
  let to = index + 1
  while (isWordChar(chars[from - 1])) {
    from -= 1
  }
  while (isWordChar(chars[to])) {
    to += 1
  }
  return [from, to]
}

const prevWordOffset = (value: string, offset: number): number => {
  const chars = codePoints(value)
  let index = Num.clamp(offset, { minimum: 0, maximum: chars.length })
  while (index > 0 && !isWordChar(chars[index - 1])) {
    index -= 1
  }
  while (index > 0 && isWordChar(chars[index - 1])) {
    index -= 1
  }
  return index
}

const nextWordOffset = (value: string, offset: number): number => {
  const chars = codePoints(value)
  let index = Num.clamp(offset, { minimum: 0, maximum: chars.length })
  while (index < chars.length && !isWordChar(chars[index])) {
    index += 1
  }
  while (index < chars.length && isWordChar(chars[index])) {
    index += 1
  }
  return index
}

const blocksOf = (doc: ElementNode, context: EditContext) =>
  collectTextblocks(doc, context.isTextblock)

const joinContent = joinInlineContent

const asElement = (node: Node | undefined): ElementNode | undefined =>
  node !== undefined && isElement(node) ? node : undefined

const setBlock = (doc: ElementNode, block: Textblock, next: ElementNode): ElementNode =>
  replaceAt(doc, block.path, [next])

const removeChild = (doc: ElementNode, path: ReadonlyArray<number>): ElementNode => {
  if (path.length === 0) {
    return doc
  }
  const index = path.at(-1)
  const parent = path.length === 1 ? doc : asElement(getNode(doc, parentPath(path)))
  if (index === undefined || parent === undefined) {
    return doc
  }
  const next = element(
    parent.type,
    [...parent.content.slice(0, index), ...parent.content.slice(index + 1)],
    parent.attrs
  )
  return path.length === 1 ? next : replaceAt(doc, parentPath(path), [next])
}

export const removeBranch = (
  doc: ElementNode,
  path: ReadonlyArray<number>,
  context: EditContext
): ElementNode => {
  let current = removeChild(doc, path)
  let cursor = parentPath(path)
  while (cursor.length > 0) {
    const node = asElement(getNode(current, cursor))
    if (node === undefined || node.content.length > 0 || node.type === "doc") {
      break
    }
    current = removeChild(current, cursor)
    cursor = parentPath(cursor)
  }
  return ensureDoc(current, context)
}

export const ensureDoc = (doc: ElementNode, context: EditContext): ElementNode =>
  blocksOf(doc, context).length > 0 ? doc : element("doc", [paragraph()])

const selectionOf = (doc: ElementNode, selection: Selection, context: EditContext): Selection => {
  const blocks = blocksOf(doc, context)
  if (selection.nodePath !== undefined && getNode(doc, selection.nodePath) !== undefined) {
    const first = blocks[0]
    const anchor = locate(blocks, selection.anchor)
    const fallback =
      anchor !== undefined
        ? { path: anchor.block.path, offset: anchor.offset }
        : first === undefined
          ? { path: [0], offset: 0 }
          : { path: first.path, offset: 0 }
    return nodeSelection(selection.nodePath, fallback)
  }
  const anchor = locate(blocks, selection.anchor)
  const head = locate(blocks, selection.head)
  if (anchor !== undefined && head !== undefined) {
    return {
      anchor: { path: anchor.block.path, offset: anchor.offset },
      head: { path: head.block.path, offset: head.offset }
    }
  }
  const first = blocks[0]
  return first === undefined ? caret([0], 0) : caret(first.path, 0)
}

export const finishEdit = (
  doc: ElementNode,
  selection: Selection,
  storedMarks: ReadonlyArray<Mark> | null,
  context: EditContext
): Edit => {
  const next = ensureDoc(doc, context)
  return { doc: next, selection: selectionOf(next, selection, context), storedMarks }
}

const finish = finishEdit

/** Deletes the selected range (or selected leaf node). A collapsed selection is unchanged. */
export const deleteSelection = (edit: Edit, context: EditContext): Edit => {
  if (isNodeSelection(edit.selection) && edit.selection.nodePath !== undefined) {
    const removed = removeBranch(edit.doc, edit.selection.nodePath, context)
    const blocks = blocksOf(removed, context)
    const first = blocks[0]
    return finish(
      removed,
      first === undefined ? caret([0], 0) : caret(first.path, 0),
      null,
      context
    )
  }
  if (isCollapsed(edit.selection)) {
    return edit
  }
  const blocks = blocksOf(edit.doc, context)
  const bounds = selectionBounds(blocks, edit.selection)
  if (bounds === undefined) {
    return edit
  }
  const { start, end } = bounds
  if (start.index === end.index) {
    const content = replaceRange(start.block.node.content, start.offset, end.offset, "", [])
    const doc = setBlock(edit.doc, start.block, { ...start.block.node, content })
    return finish(doc, caret(start.block.path, start.offset), null, context)
  }
  const head = replaceRange(
    start.block.node.content,
    start.offset,
    lengthOf(start.block.node.content),
    "",
    []
  )
  const tail = replaceRange(end.block.node.content, 0, end.offset, "", [])
  let doc = setBlock(edit.doc, start.block, {
    ...start.block.node,
    content: joinContent(head, tail)
  })
  const fresh = blocksOf(doc, context)
  const removable = fresh.slice(start.index + 1, end.index + 1).toReversed()
  for (const block of removable) {
    doc = removeBranch(doc, block.path, context)
  }
  const kept = blocksOf(doc, context)[start.index] ?? blocksOf(doc, context)[0]
  const path = kept?.path ?? [0]
  return finish(doc, caret(path, start.offset), null, context)
}

const applyRuleList = (edit: Edit, rules: ReadonlyArray<InputRule>, context: EditContext): Edit => {
  if (!isCollapsed(edit.selection) || rules.length === 0) {
    return edit
  }
  const blocks = blocksOf(edit.doc, context)
  const here = locate(blocks, edit.selection.head)
  if (here === undefined || here.block.node.type === "codeBlock") {
    return edit
  }
  const before = sliceChars(textOf(here.block.node.content), 0, here.offset)
  for (const rule of rules) {
    const match = before.match(rule.find)
    if (match === null || match.index === undefined) {
      continue
    }
    if (match.index + match[0].length !== before.length) {
      continue
    }
    const next = rule.apply({ edit, match, before, block: here.block, context })
    if (next !== null) {
      return next
    }
  }
  return edit
}

export const insertText = (
  state: Edit,
  value: string,
  context: EditContext,
  options: { readonly rules?: boolean; readonly breaks?: boolean; readonly paste?: boolean } = {}
): Edit | null => {
  const rules = options.rules !== false
  const breaks = options.breaks !== false
  const normalized = value.replaceAll(/\r\n?/g, "\n")
  const blocks = blocksOf(state.doc, context)
  const here = locate(blocks, state.selection.head)
  if (here === undefined && blocks.length === 0) {
    return null
  }
  const typingMarks =
    state.storedMarks ??
    (here === undefined
      ? []
      : marksBefore(here.block.node.content, here.offset, context.markInclusive))
  let edit = deleteSelection(state, context)
  const lines = breaks ? normalized.split("\n") : [normalized]
  for (let index = 0; index < lines.length; index++) {
    if (index > 0) {
      const split = splitBlock(edit, context)
      edit = split ?? edit
    }
    const line = lines[index] ?? ""
    if (line === "") {
      continue
    }
    const currentBlocks = blocksOf(edit.doc, context)
    const at = locate(currentBlocks, edit.selection.head)
    if (at === undefined) {
      return null
    }
    const content = replaceRange(at.block.node.content, at.offset, at.offset, line, typingMarks)
    const doc = setBlock(edit.doc, at.block, { ...at.block.node, content })
    edit = finish(
      doc,
      caret(at.block.path, at.offset + charCount(line)),
      state.storedMarks,
      context
    )
    if (rules && lines.length === 1) {
      const ruleList =
        options.paste === true ? (context.pasteRules ?? context.inputRules) : context.inputRules
      edit = applyRuleList(edit, ruleList, context)
    }
  }
  return edit
}

/** A Shift-Enter break: a newline inside the block, which the view draws as a line break. */
export const insertHardBreak = (state: Edit, context: EditContext): Edit | null =>
  insertText(state, "\n", context, { rules: false, breaks: false })

export const deleteBackward = (state: Edit, context: EditContext): Edit | null => {
  if (!isCollapsed(state.selection)) {
    return deleteSelection(state, context)
  }
  const blocks = blocksOf(state.doc, context)
  const here = locate(blocks, state.selection.head)
  if (here === undefined) {
    return null
  }
  if (here.offset > 0) {
    const content = replaceRange(here.block.node.content, here.offset - 1, here.offset, "", [])
    const doc = setBlock(state.doc, here.block, { ...here.block.node, content })
    return finish(doc, caret(here.block.path, here.offset - 1), null, context)
  }
  // At offset 0 of a heading or empty codeBlock, convert to paragraph first.
  if (
    here.block.node.type === "heading" ||
    (here.block.node.type === "codeBlock" && lengthOf(here.block.node.content) === 0)
  ) {
    const doc = setBlock(state.doc, here.block, element("paragraph", here.block.node.content, {}))
    return finish(doc, caret(here.block.path, 0), null, context)
  }
  // At offset 0 of the first block in a list item, lift the item out of the list.
  const itemPath = findAncestor(state.doc, here.block.path, "listItem")
  if (
    itemPath !== undefined &&
    pathEqual(parentPath(here.block.path), itemPath) &&
    here.block.path[itemPath.length] === 0
  ) {
    return liftListItem(state, itemPath, context)
  }
  // At offset 0 of the first block in a blockquote, unwrap the blockquote.
  const quotePath = findAncestor(state.doc, here.block.path, "blockquote")
  if (
    quotePath !== undefined &&
    pathEqual(parentPath(here.block.path), quotePath) &&
    here.block.path[quotePath.length] === 0
  ) {
    return unwrapAncestor(state, quotePath, context)
  }
  const previous = blocks[here.index - 1]
  if (previous === undefined) {
    return null
  }
  const joined = lengthOf(previous.node.content)
  const doc = setBlock(state.doc, previous, {
    ...previous.node,
    content: joinContent(previous.node.content, here.block.node.content)
  })
  const removed = removeBranch(doc, here.block.path, context)
  const target = locate(blocksOf(removed, context), { path: previous.path, offset: joined })
  const path = target?.block.path ?? previous.path
  return finish(removed, caret(path, joined), null, context)
}

export const deleteForward = (state: Edit, context: EditContext): Edit | null => {
  if (!isCollapsed(state.selection)) {
    return deleteSelection(state, context)
  }
  const blocks = blocksOf(state.doc, context)
  const here = locate(blocks, state.selection.head)
  if (here === undefined) {
    return null
  }
  if (here.offset < lengthOf(here.block.node.content)) {
    const content = replaceRange(here.block.node.content, here.offset, here.offset + 1, "", [])
    const doc = setBlock(state.doc, here.block, { ...here.block.node, content })
    return finish(doc, caret(here.block.path, here.offset), null, context)
  }
  const next = blocks[here.index + 1]
  if (next === undefined) {
    return null
  }
  const doc = setBlock(state.doc, here.block, {
    ...here.block.node,
    content: joinContent(here.block.node.content, next.node.content)
  })
  const removed = removeBranch(doc, next.path, context)
  return finish(removed, caret(here.block.path, here.offset), null, context)
}

export const deleteWordBackward = (state: Edit, context: EditContext): Edit | null => {
  if (!isCollapsed(state.selection)) {
    return deleteSelection(state, context)
  }
  const blocks = blocksOf(state.doc, context)
  const here = locate(blocks, state.selection.head)
  if (here === undefined) {
    return null
  }
  if (here.offset === 0) {
    return deleteBackward(state, context)
  }
  const target = prevWordOffset(textOf(here.block.node.content), here.offset)
  const content = replaceRange(here.block.node.content, target, here.offset, "", [])
  const doc = setBlock(state.doc, here.block, { ...here.block.node, content })
  return finish(doc, caret(here.block.path, target), null, context)
}

export const deleteWordForward = (state: Edit, context: EditContext): Edit | null => {
  if (!isCollapsed(state.selection)) {
    return deleteSelection(state, context)
  }
  const blocks = blocksOf(state.doc, context)
  const here = locate(blocks, state.selection.head)
  if (here === undefined) {
    return null
  }
  const length = lengthOf(here.block.node.content)
  if (here.offset >= length) {
    return deleteForward(state, context)
  }
  const target = nextWordOffset(textOf(here.block.node.content), here.offset)
  const content = replaceRange(here.block.node.content, here.offset, target, "", [])
  const doc = setBlock(state.doc, here.block, { ...here.block.node, content })
  return finish(doc, caret(here.block.path, here.offset), null, context)
}

const blockIsEmpty = (block: Textblock): boolean => lengthOf(block.node.content) === 0

/** Replaces a list item at `itemPath` by splitting its parent list around `replacement`. */
const spliceListItem = (
  doc: ElementNode,
  itemPath: ReadonlyArray<number>,
  replacement: ReadonlyArray<Node>
): {
  readonly doc: ElementNode
  readonly basePath: ReadonlyArray<number>
  readonly insertIndex: number
} | null => {
  const listPath = parentPath(itemPath)
  const list = asElement(getNode(doc, listPath))
  const itemIndex = itemPath.at(-1)
  const listIndex = listPath.at(-1)
  if (list === undefined || itemIndex === undefined || listIndex === undefined) {
    return null
  }
  const left = list.content.slice(0, itemIndex)
  const right = list.content.slice(itemIndex + 1)
  const pieces: Array<Node> = []
  if (left.length > 0) {
    pieces.push(element(list.type, left, list.attrs))
  }
  const offset = pieces.length
  pieces.push(...replacement)
  if (right.length > 0) {
    pieces.push(element(list.type, right, list.attrs))
  }
  return {
    doc: replaceAt(doc, listPath, pieces),
    basePath: parentPath(listPath),
    insertIndex: listIndex + offset
  }
}

const exitListItem = (
  state: Edit,
  itemPath: ReadonlyArray<number>,
  context: EditContext
): Edit | null => {
  const spliced = spliceListItem(state.doc, itemPath, [paragraph()])
  if (spliced === null) {
    return null
  }
  return finish(spliced.doc, caret([...spliced.basePath, spliced.insertIndex], 0), null, context)
}

export const splitBlock = (state: Edit, context: EditContext): Edit | null => {
  if (isNodeSelection(state.selection)) {
    return createParagraphNear(state, context)
  }
  const cleared = deleteSelection(state, context)
  const blocks = blocksOf(cleared.doc, context)
  const here = locate(blocks, cleared.selection.head)
  if (here === undefined) {
    return null
  }
  if (here.block.node.type === "codeBlock") {
    const content = replaceRange(here.block.node.content, here.offset, here.offset, "\n", [])
    const doc = setBlock(cleared.doc, here.block, { ...here.block.node, content })
    return finish(doc, caret(here.block.path, here.offset + 1), null, context)
  }
  const itemPath = findAncestor(cleared.doc, here.block.path, "listItem")
  if (itemPath !== undefined && pathEqual(parentPath(here.block.path), itemPath)) {
    return enterListItem(cleared, here, itemPath, context)
  }
  const leftContent = replaceRange(
    here.block.node.content,
    here.offset,
    lengthOf(here.block.node.content),
    "",
    []
  )
  const rightContent = replaceRange(here.block.node.content, 0, here.offset, "", [])
  const rightType: BlockType =
    here.block.node.type === "heading" ? "paragraph" : here.block.node.type
  const rightAttrs = rightType === here.block.node.type ? here.block.node.attrs : {}
  const right = element(rightType, rightContent, rightAttrs)
  const index = here.block.path.at(-1)
  const containerPath = parentPath(here.block.path)
  if (index === undefined) {
    return null
  }
  let doc = setBlock(cleared.doc, here.block, { ...here.block.node, content: leftContent })
  const container = containerPath.length === 0 ? doc : asElement(getNode(doc, containerPath))
  doc =
    containerPath.length === 0
      ? insertChild(doc, index, right)
      : replaceAt(doc, containerPath, [insertChild(container, index, right)])
  return finish(doc, caret([...containerPath, index + 1], 0), null, context)
}

const withParagraph = (nodes: ReadonlyArray<Node>): ReadonlyArray<Node> =>
  nodes.length > 0 ? nodes : [paragraph()]

/**
 * Enter inside a list item. An item whose text is all empty lifts out of the
 * list. An empty block beside other blocks moves the following siblings into
 * the next item, and those siblings stay. Any other block splits its text.
 */
const enterListItem = (
  state: Edit,
  here: Located,
  itemPath: ReadonlyArray<number>,
  context: EditContext
): Edit | null => {
  const item = asElement(getNode(state.doc, itemPath))
  const listPath = parentPath(itemPath)
  const itemIndex = itemPath.at(-1)
  const blockIndex = here.block.path[itemPath.length]
  if (item === undefined || itemIndex === undefined || blockIndex === undefined) {
    return null
  }
  if (collectTextblocks(item, context.isTextblock).every(blockIsEmpty)) {
    return exitListItem(state, itemPath, context)
  }
  if (blockIsEmpty(here.block)) {
    const left = element("listItem", withParagraph(item.content.slice(0, blockIndex)), item.attrs)
    const right = listItem(...withParagraph(item.content.slice(blockIndex + 1)))
    let doc = replaceAt(state.doc, itemPath, [left])
    doc = replaceAt(doc, listPath, [
      insertChild(asElement(getNode(doc, listPath)), itemIndex, right)
    ])
    return finish(doc, caret([...listPath, itemIndex + 1, 0], 0), null, context)
  }
  const leftContent = replaceRange(
    here.block.node.content,
    here.offset,
    lengthOf(here.block.node.content),
    "",
    []
  )
  const rightContent = replaceRange(here.block.node.content, 0, here.offset, "", [])
  const rightType: BlockType =
    here.block.node.type === "heading" ? "paragraph" : here.block.node.type
  const rightAttrs = rightType === here.block.node.type ? here.block.node.attrs : {}
  const right = element(rightType, rightContent, rightAttrs)
  const leftBlock = { ...here.block.node, content: leftContent }
  const left = element("listItem", [...item.content.slice(0, blockIndex), leftBlock], item.attrs)
  const nextItem = listItem(right, ...item.content.slice(blockIndex + 1))
  let doc = replaceAt(state.doc, itemPath, [left])
  doc = replaceAt(doc, listPath, [
    insertChild(asElement(getNode(doc, listPath)), itemIndex, nextItem)
  ])
  return finish(doc, caret([...listPath, itemIndex + 1, 0], 0), null, context)
}

const insertChild = (parent: ElementNode | undefined, index: number, node: Node): ElementNode => {
  if (parent === undefined) {
    return element("doc", [node])
  }
  return element(
    parent.type,
    [...parent.content.slice(0, index + 1), node, ...parent.content.slice(index + 1)],
    parent.attrs
  )
}

const activeMarks = (state: Edit, context: EditContext): ReadonlyArray<Mark> | null => {
  if (state.storedMarks !== null) {
    return state.storedMarks
  }
  const here = locate(blocksOf(state.doc, context), state.selection.head)
  return here === undefined ? null : marksBefore(here.block.node.content, here.offset)
}

const transformMarks = (
  state: Edit,
  context: EditContext,
  update: (marks: ReadonlyArray<Mark>) => ReadonlyArray<Mark>,
  unchanged?: (current: ReadonlyArray<Mark>) => boolean
): Edit | null => {
  if (isCollapsed(state.selection)) {
    const current = activeMarks(state, context)
    if (current === null) {
      return null
    }
    if (unchanged !== undefined && unchanged(current)) {
      return state
    }
    return { ...state, storedMarks: update(current) }
  }
  const ranges = selectedRanges(state.doc, state.selection, context.isTextblock)
  if (ranges.length === 0) {
    return null
  }
  let doc = state.doc
  for (const { block, from, to } of ranges) {
    const content = mapAtoms(block.node.content, (atoms) => [
      ...atoms.slice(0, from),
      ...atoms.slice(from, to).map((atom) => ({ char: atom.char, marks: update(atom.marks) })),
      ...atoms.slice(to)
    ])
    doc = setBlock(doc, block, { ...block.node, content })
  }
  return finish(doc, state.selection, null, context)
}

const addMarkWithExcludes = (
  marks: ReadonlyArray<Mark>,
  type: string,
  attrs: Attrs,
  context: EditContext
): ReadonlyArray<Mark> => {
  const excluded = context.markExcludes?.(type)
  const kept =
    excluded === undefined || excluded.size === 0
      ? marks
      : marks.filter((item) => !excluded.has(item.type) && !excluded.has("_"))
  return addMark(kept, type, attrs)
}

export const toggleMark = (
  state: Edit,
  type: string,
  attrs: Attrs,
  context: EditContext
): Edit | null => {
  if (isCollapsed(state.selection)) {
    return transformMarks(state, context, (marks) =>
      hasMark(marks, type)
        ? removeMark(marks, type)
        : addMarkWithExcludes(marks, type, attrs, context)
    )
  }
  const ranges = selectedRanges(state.doc, state.selection, context.isTextblock)
  if (ranges.length === 0) {
    return null
  }
  let covered = 0
  let marked = 0
  for (const { block, from, to } of ranges) {
    for (const atom of atomsOf(block.node.content).slice(from, to)) {
      covered++
      if (hasMark(atom.marks, type)) {
        marked++
      }
    }
  }
  const remove = covered > 0 && marked === covered
  return transformMarks(state, context, (marks) =>
    remove ? removeMark(marks, type) : addMarkWithExcludes(marks, type, attrs, context)
  )
}

export const setMark = (
  state: Edit,
  type: string,
  attrs: Attrs,
  context: EditContext
): Edit | null =>
  transformMarks(
    state,
    context,
    (marks) => addMarkWithExcludes(marks, type, attrs, context),
    (current) => hasMark(current, type, attrs)
  )

export const unsetMark = (state: Edit, type: string, context: EditContext): Edit | null =>
  transformMarks(
    state,
    context,
    (marks) => removeMark(marks, type),
    (current) => !hasMark(current, type)
  )

export const unsetAllMarks = (state: Edit, context: EditContext): Edit | null =>
  transformMarks(
    state,
    context,
    () => [],
    (current) => current.length === 0
  )

export const setTextblockType = (
  state: Edit,
  type: BlockType,
  attrs: Attrs,
  context: EditContext
): Edit | null => {
  const ranges = selectedRanges(state.doc, state.selection, context.isTextblock)
  const decoded = decodeAttrs(type, attrs)
  if (ranges.length === 0 || Result.isFailure(decoded)) {
    return null
  }
  let doc = state.doc
  for (const { block } of ranges) {
    doc = setBlock(doc, block, element(type, block.node.content, decoded.success))
  }
  return finish(doc, state.selection, state.storedMarks, context)
}

const liftListItem = (
  state: Edit,
  itemPath: ReadonlyArray<number>,
  context: EditContext
): Edit | null => {
  const item = asElement(getNode(state.doc, itemPath))
  if (item === undefined) {
    return null
  }
  const spliced = spliceListItem(state.doc, itemPath, item.content)
  if (spliced === null) {
    return null
  }
  const blockIndex = state.selection.head.path[itemPath.length] ?? 0
  const inner = state.selection.head.path.slice(itemPath.length + 1)
  const path = [...spliced.basePath, spliced.insertIndex + blockIndex, ...inner]
  return finish(spliced.doc, caret(path, state.selection.head.offset), null, context)
}

const selectedBlocks = (state: Edit, context: EditContext): ReadonlyArray<Textblock> =>
  selectedRanges(state.doc, state.selection, context.isTextblock).map((range) => range.block)

const contiguousSiblings = (blocks: ReadonlyArray<Textblock>): boolean => {
  const first = blocks[0]
  if (first === undefined) {
    return false
  }
  const parent = parentPath(first.path)
  const start = first.path.at(-1)
  return (
    start !== undefined &&
    blocks.every(
      (block, index) =>
        pathEqual(parentPath(block.path), parent) && block.path.at(-1) === start + index
    )
  )
}

const replaceChildren = (
  doc: ElementNode,
  container: ReadonlyArray<number>,
  start: number,
  end: number,
  nodes: ReadonlyArray<Node>
): ElementNode => {
  const parent = container.length === 0 ? doc : asElement(getNode(doc, container))
  if (parent === undefined) {
    return doc
  }
  const content = [...parent.content.slice(0, start), ...nodes, ...parent.content.slice(end + 1)]
  const next = element(parent.type, content, parent.attrs)
  return container.length === 0 ? next : replaceAt(doc, container, [next])
}

const wrapAsList = (
  blocks: ReadonlyArray<Textblock>,
  type: "bulletList" | "orderedList"
): ElementNode =>
  element(
    type,
    blocks.map((block) => listItem(block.node))
  )

export const toggleList = (
  state: Edit,
  type: "bulletList" | "orderedList",
  context: EditContext
): Edit | null => {
  const selected = selectedBlocks(state, context)
  const head =
    selected.find((block) => pathEqual(block.path, state.selection.head.path)) ?? selected.at(-1)
  if (head === undefined) {
    return null
  }
  const scope = contiguousSiblings(selected) ? selected : [head]
  const otherType: "bulletList" | "orderedList" =
    type === "bulletList" ? "orderedList" : "bulletList"
  if (scope.every((block) => findAncestor(state.doc, block.path, type) !== undefined)) {
    const items = [
      ...new Set(scope.map((block) => findAncestor(state.doc, block.path, "listItem")?.join(".")))
    ]
      .flatMap((key) => (key === undefined ? [] : [key.split(".").map(Number)]))
      .toSorted(
        (left, right) => right.length - left.length || (right.at(-1) ?? 0) - (left.at(-1) ?? 0)
      )
    let edit: Edit = state
    for (const itemPath of items) {
      const lifted = liftListItem(edit, itemPath, context)
      if (lifted !== null) {
        edit = lifted
      }
    }
    return edit
  }
  if (scope.every((block) => findAncestor(state.doc, block.path, otherType) !== undefined)) {
    const lists = [
      ...new Set(scope.map((block) => findAncestor(state.doc, block.path, otherType)?.join(".")))
    ]
    let doc = state.doc
    for (const key of lists) {
      if (key === undefined) {
        continue
      }
      const path = key.split(".").map(Number)
      const list = asElement(getNode(doc, path))
      if (list === undefined) {
        continue
      }
      doc = replaceAt(doc, path, [element(type, list.content, list.attrs)])
    }
    return finish(doc, state.selection, state.storedMarks, context)
  }
  const first = scope[0]
  const last = scope.at(-1)
  if (first === undefined || last === undefined) {
    return null
  }
  const parent = parentPath(first.path)
  const start = first.path.at(-1)
  const end = last.path.at(-1)
  if (start === undefined || end === undefined) {
    return null
  }
  const doc = replaceChildren(state.doc, parent, start, end, [wrapAsList(scope, type)])
  const headIndex = scope.findIndex((block) => pathEqual(block.path, head.path))
  const path = [...parent, start, headIndex < 0 ? 0 : headIndex, 0]
  const offset = pathEqual(state.selection.head.path, head.path) ? state.selection.head.offset : 0
  return finish(
    doc,
    { anchor: { path, offset }, head: { path, offset } },
    state.storedMarks,
    context
  )
}

export const sinkListItem = (state: Edit, context: EditContext): Edit | null => {
  const here = locate(blocksOf(state.doc, context), state.selection.head)
  if (here === undefined) {
    return null
  }
  const itemPath = findAncestor(state.doc, here.block.path, "listItem")
  if (itemPath === undefined) {
    return null
  }
  const listPath = parentPath(itemPath)
  const list = asElement(getNode(state.doc, listPath))
  const itemIndex = itemPath.at(-1)
  if (list === undefined || itemIndex === undefined || itemIndex === 0) {
    return null
  }
  const item = list.content[itemIndex]
  const previous = list.content[itemIndex - 1]
  if (
    item === undefined ||
    previous === undefined ||
    !isElement(item) ||
    !isElement(previous) ||
    previous.type !== "listItem"
  ) {
    return null
  }
  const nested = [...previous.content]
  const last = nested.at(-1)
  const nextPrevious =
    last !== undefined && isElement(last) && last.type === list.type
      ? element(
          "listItem",
          [...nested.slice(0, -1), element(last.type, [...last.content, item], last.attrs)],
          previous.attrs
        )
      : element("listItem", [...nested, element(list.type, [item])], previous.attrs)
  const nextList = element(
    list.type,
    [...list.content.slice(0, itemIndex - 1), nextPrevious, ...list.content.slice(itemIndex + 1)],
    list.attrs
  )
  const doc = replaceAt(state.doc, listPath, [nextList])
  const inner = here.block.path.slice(itemPath.length)
  const nestedList = nextPrevious.content.at(-1)
  const insertedIndex =
    nestedList !== undefined && isElement(nestedList) ? nestedList.content.length - 1 : 0
  const path = [
    ...listPath,
    itemIndex - 1,
    nextPrevious.content.length - 1,
    insertedIndex,
    ...inner
  ]
  return finish(doc, caret(path, here.offset), state.storedMarks, context)
}

export const liftList = (state: Edit, context: EditContext): Edit | null => {
  const here = locate(blocksOf(state.doc, context), state.selection.head)
  if (here === undefined) {
    return null
  }
  const itemPath = findAncestor(state.doc, here.block.path, "listItem")
  return itemPath === undefined ? null : liftListItem(state, itemPath, context)
}

const mapPathThroughUnwrap = (
  path: ReadonlyArray<number>,
  wrapper: ReadonlyArray<number>
): ReadonlyArray<number> => {
  const index = wrapper.at(-1)
  if (index === undefined || path.length <= wrapper.length) {
    return path
  }
  const childIndex = path[wrapper.length]
  if (childIndex === undefined) {
    return path
  }
  return [...wrapper.slice(0, -1), index + childIndex, ...path.slice(wrapper.length + 1)]
}

const unwrapAncestor = (
  state: Edit,
  wrapperPath: ReadonlyArray<number>,
  context: EditContext
): Edit | null => {
  const wrapper = asElement(getNode(state.doc, wrapperPath))
  if (wrapper === undefined) {
    return null
  }
  const doc = replaceAt(state.doc, wrapperPath, wrapper.content)
  const anchor = mapPathThroughUnwrap(state.selection.anchor.path, wrapperPath)
  const head = mapPathThroughUnwrap(state.selection.head.path, wrapperPath)
  return finish(
    doc,
    {
      anchor: { path: anchor, offset: state.selection.anchor.offset },
      head: { path: head, offset: state.selection.head.offset }
    },
    state.storedMarks,
    context
  )
}

export const setWrap = (state: Edit, type: BlockType, context: EditContext): Edit | null => {
  const selected = selectedBlocks(state, context)
  const here = locate(blocksOf(state.doc, context), state.selection.head)
  if (here === undefined) {
    return null
  }
  if (findAncestor(state.doc, here.block.path, type) !== undefined) {
    return state
  }
  const scope = contiguousSiblings(selected) ? selected : [here.block]
  const first = scope[0]
  const last = scope.at(-1)
  if (first === undefined || last === undefined) {
    return null
  }
  const parent = parentPath(first.path)
  const start = first.path.at(-1)
  const end = last.path.at(-1)
  if (start === undefined || end === undefined) {
    return null
  }
  const doc = replaceChildren(state.doc, parent, start, end, [
    type === "blockquote"
      ? blockquote(...scope.map((block) => block.node))
      : element(
          type,
          scope.map((block) => block.node)
        )
  ])
  const headIndex = Math.max(
    0,
    scope.findIndex((block) => pathEqual(block.path, here.block.path))
  )
  const anchorIndex = scope.findIndex((block) => pathEqual(block.path, state.selection.anchor.path))
  const headPath = [...parent, start, headIndex]
  const anchorPath =
    anchorIndex >= 0 ? [...parent, start, anchorIndex] : state.selection.anchor.path
  return finish(
    doc,
    {
      anchor: { path: anchorPath, offset: state.selection.anchor.offset },
      head: { path: headPath, offset: here.offset }
    },
    state.storedMarks,
    context
  )
}

export const unsetWrap = (state: Edit, type: BlockType, context: EditContext): Edit | null => {
  const here = locate(blocksOf(state.doc, context), state.selection.head)
  if (here === undefined) {
    return null
  }
  const existing = findAncestor(state.doc, here.block.path, type)
  if (existing === undefined) {
    return state
  }
  return unwrapAncestor(state, existing, context)
}

export const toggleWrap = (state: Edit, type: BlockType, context: EditContext): Edit | null => {
  const here = locate(blocksOf(state.doc, context), state.selection.head)
  if (here === undefined) {
    return null
  }
  const existing = findAncestor(state.doc, here.block.path, type)
  if (existing !== undefined) {
    return unwrapAncestor(state, existing, context)
  }
  return setWrap(state, type, context)
}

/** Converts selected blocks to plain paragraphs and lifts them out of lists and blockquotes. */
export const clearNodes = (state: Edit, context: EditContext): Edit | null => {
  let current: Edit = state
  let guard = 0
  while (guard++ < 16) {
    const here = locate(blocksOf(current.doc, context), current.selection.head)
    if (here === undefined) {
      break
    }
    const itemPath = findAncestor(current.doc, here.block.path, "listItem")
    if (itemPath !== undefined) {
      const lifted = liftListItem(current, itemPath, context)
      if (lifted === null) {
        break
      }
      current = lifted
      continue
    }
    const quotePath = findAncestor(current.doc, here.block.path, "blockquote")
    if (quotePath !== undefined) {
      const unwrapped = unwrapAncestor(current, quotePath, context)
      if (unwrapped === null) {
        break
      }
      current = unwrapped
      continue
    }
    break
  }
  return setTextblockType(current, "paragraph", {}, context)
}

export const setHorizontalRule = (state: Edit, context: EditContext): Edit | null => {
  const here = locate(blocksOf(state.doc, context), state.selection.head)
  if (here === undefined) {
    return null
  }
  const index = here.block.path.at(-1)
  if (index === undefined) {
    return null
  }
  const container = parentPath(here.block.path)
  if (blockIsEmpty(here.block)) {
    const doc = replaceChildren(state.doc, container, index, index, [
      element("horizontalRule"),
      paragraph()
    ])
    return finish(doc, caret([...container, index + 1], 0), null, context)
  }
  const doc = replaceChildren(state.doc, container, index, index, [
    here.block.node,
    element("horizontalRule"),
    paragraph()
  ])
  return finish(doc, caret([...container, index + 2], 0), null, context)
}

export const setContent = (_state: Edit, nextDoc: ElementNode, context: EditContext): Edit => {
  const ensured = ensureDoc(nextDoc, context)
  const blocks = blocksOf(ensured, context)
  const first = blocks[0]
  const selection = first === undefined ? caret([0], 0) : caret(first.path, 0)
  return finish(ensured, selection, null, context)
}

export const selectAll = (state: Edit, context: EditContext): Edit | null => {
  const blocks = blocksOf(state.doc, context)
  const first = blocks[0]
  const last = blocks.at(-1)
  if (first === undefined || last === undefined) {
    return null
  }
  return {
    ...state,
    selection: {
      anchor: { path: first.path, offset: 0 },
      head: { path: last.path, offset: lengthOf(last.node.content) }
    },
    storedMarks: null
  }
}

interface Caret {
  readonly index: number
  readonly offset: number
}

/** Where the caret lands when it moves `direction` from `here`, by textblock index. */
const moveTarget = (
  blocks: ReadonlyArray<Textblock>,
  here: Located,
  direction: Direction
): Caret => {
  const { index, offset } = here
  const blockText = textOf(here.block.node.content)
  const length = charCount(blockText)
  const last = blocks.length - 1
  const lengthAt = (at: number): number => {
    const block = blocks[at]
    return block === undefined ? 0 : lengthOf(block.node.content)
  }
  const stay: Caret = { index, offset }
  const endOfPrevious = (): Caret =>
    index > 0 ? { index: index - 1, offset: lengthAt(index - 1) } : stay
  const startOfNext = (): Caret => (index < last ? { index: index + 1, offset: 0 } : stay)
  const sameColumn = (target: number): Caret => ({
    index: target,
    offset: Math.min(offset, lengthAt(target))
  })
  return Match.value(direction).pipe(
    Match.when("home", (): Caret => ({ index, offset: 0 })),
    Match.when("end", (): Caret => ({ index, offset: length })),
    Match.when("docStart", (): Caret => ({ index: 0, offset: 0 })),
    Match.when("docEnd", (): Caret => ({ index: last, offset: lengthAt(last) })),
    Match.when("left", (): Caret => (offset > 0 ? { index, offset: offset - 1 } : endOfPrevious())),
    Match.when("right", (): Caret =>
      offset < length ? { index, offset: offset + 1 } : startOfNext()
    ),
    Match.when("wordLeft", (): Caret =>
      offset > 0 ? { index, offset: prevWordOffset(blockText, offset) } : endOfPrevious()
    ),
    Match.when("wordRight", (): Caret =>
      offset < length ? { index, offset: nextWordOffset(blockText, offset) } : startOfNext()
    ),
    Match.when("up", (): Caret => (index > 0 ? sameColumn(index - 1) : stay)),
    Match.when("down", (): Caret => (index < last ? sameColumn(index + 1) : stay)),
    Match.when("pageUp", (): Caret => sameColumn(Math.max(0, index - 5))),
    Match.when("pageDown", (): Caret => sameColumn(Math.min(last, index + 5))),
    Match.exhaustive
  )
}

export const moveSelection = (
  state: Edit,
  direction: Direction,
  shift: boolean,
  context: EditContext
): Edit | null => {
  const blocks = blocksOf(state.doc, context)
  const here = locate(blocks, state.selection.head)
  if (here === undefined) {
    return null
  }
  const target = moveTarget(blocks, here, direction)
  const block = blocks[target.index]
  if (block === undefined) {
    return null
  }
  const head = { path: block.path, offset: target.offset }
  const selection: Selection = shift
    ? { anchor: state.selection.anchor, head }
    : { anchor: head, head }
  return { ...state, selection, storedMarks: null }
}

export const setPoint = (
  state: Edit,
  path: ReadonlyArray<number>,
  offset: number,
  shift: boolean,
  context: EditContext
): Edit => {
  const blocks = blocksOf(state.doc, context)
  const located = locate(blocks, { path, offset })
  if (located === undefined) {
    return state
  }
  const head = { path: located.block.path, offset: located.offset }
  const selection: Selection = shift
    ? { anchor: state.selection.anchor, head }
    : { anchor: head, head }
  return { ...state, selection, storedMarks: null }
}

/** Drops a leading marker such as "# " and leaves the caret where the text continues. */
export const consumeMarker = (
  edit: Edit,
  block: Textblock,
  marker: string,
  context: EditContext
): Edit => {
  const content = replaceRange(block.node.content, 0, charCount(marker), "", [])
  const doc = setBlock(edit.doc, block, { ...block.node, content })
  return finish(
    doc,
    caret(block.path, Math.max(0, edit.selection.head.offset - charCount(marker))),
    null,
    context
  )
}

export const headingRule = (level: number): InputRule => ({
  find: new RegExp(`^${"#".repeat(level)} $`),
  apply: ({ edit, match, block, context }) => {
    const cleared = consumeMarker(edit, block, match[0] ?? "", context)
    return setTextblockType(cleared, "heading", { level }, context)
  }
})

const listMarkerRule = (find: RegExp, type: "bulletList" | "orderedList"): InputRule => ({
  find,
  apply: ({ edit, match, block, context }) => {
    if (findAncestor(edit.doc, block.path, type) !== undefined) {
      return null
    }
    const cleared = consumeMarker(edit, block, match[0] ?? "", context)
    const asParagraph = setTextblockType(cleared, "paragraph", {}, context)
    return asParagraph === null ? null : toggleList(asParagraph, type, context)
  }
})

export const bulletRule: InputRule = listMarkerRule(/^- $/, "bulletList")

export const starRule: InputRule = listMarkerRule(/^\* $/, "bulletList")

export const plusRule: InputRule = listMarkerRule(/^\+ $/, "bulletList")

export const orderedRule: InputRule = {
  find: /^(\d+)\. $/,
  apply: ({ edit, match, block, context }) => {
    if (findAncestor(edit.doc, block.path, "orderedList") !== undefined) {
      return null
    }
    const startNum = Number.parseInt(match[1] ?? "1", 10)
    const cleared = consumeMarker(edit, block, match[0] ?? "", context)
    const asParagraph = setTextblockType(cleared, "paragraph", {}, context)
    if (asParagraph === null) {
      return null
    }
    const wrapped = toggleList(asParagraph, "orderedList", context)
    if (wrapped === null || !Number.isInteger(startNum) || startNum === 1) {
      return wrapped
    }
    const listPath = findAncestor(wrapped.doc, wrapped.selection.head.path, "orderedList")
    if (listPath === undefined) {
      return wrapped
    }
    const listNode = asElement(getNode(wrapped.doc, listPath))
    if (listNode === undefined) {
      return wrapped
    }
    const nextDoc = replaceAt(wrapped.doc, listPath, [
      element("orderedList", listNode.content, { ...listNode.attrs, start: startNum })
    ])
    return finish(nextDoc, wrapped.selection, wrapped.storedMarks, context)
  }
}

export const codeBlockFenceRule: InputRule = {
  find: /^(?:```|~~~)([a-zA-Z0-9_+-]*) $/,
  apply: ({ edit, match, block, context }) => {
    const language = match[1] ?? ""
    const cleared = consumeMarker(edit, block, match[0] ?? "", context)
    return setTextblockType(cleared, "codeBlock", language === "" ? {} : { language }, context)
  }
}

export const quoteRule: InputRule = {
  find: /^> $/,
  apply: ({ edit, match, block, context }) => {
    if (findAncestor(edit.doc, block.path, "blockquote") !== undefined) {
      return null
    }
    const cleared = consumeMarker(edit, block, match[0] ?? "", context)
    const asParagraph = setTextblockType(cleared, "paragraph", {}, context)
    return asParagraph === null ? null : toggleWrap(asParagraph, "blockquote", context)
  }
}

const markedRun = (type: string, find: RegExp): InputRule => ({
  find,
  apply: ({ edit, match, before, block, context }) => {
    const inner = match[1]
    const marker = match[0]
    if (inner === undefined || marker === undefined || match.index === undefined) {
      return null
    }
    const startOffset = utf16ToCodePointOffset(before, match.index)
    const markerLength = charCount(marker)
    const innerLength = charCount(inner)
    const opening = (markerLength - innerLength) / 2
    const content = replaceRange(
      block.node.content,
      startOffset,
      startOffset + markerLength,
      inner,
      addMark(marksBefore(block.node.content, startOffset + opening), type)
    )
    const doc = setBlock(edit.doc, block, { ...block.node, content })
    return finish(doc, caret(block.path, startOffset + innerLength), null, context)
  }
})

export const boldRule: InputRule = markedRun("bold", /\*\*([^*]+)\*\*$/)

export const boldUnderscoreRule: InputRule = markedRun("bold", /__([^_]+)__$/)

export const italicRule: InputRule = {
  find: /\*([^*]+)\*$/,
  apply: (input) => {
    const startOffset =
      input.match.index === undefined ? 0 : utf16ToCodePointOffset(input.before, input.match.index)
    const previous =
      startOffset === 0
        ? ""
        : sliceChars(textOf(input.block.node.content), startOffset - 1, startOffset)
    return previous === "*" ? null : markedRun("italic", /\*([^*]+)\*$/).apply(input)
  }
}

export const italicUnderscoreRule: InputRule = {
  find: /_([^_]+)_$/,
  apply: (input) => {
    const startOffset =
      input.match.index === undefined ? 0 : utf16ToCodePointOffset(input.before, input.match.index)
    const previous =
      startOffset === 0
        ? ""
        : sliceChars(textOf(input.block.node.content), startOffset - 1, startOffset)
    return previous === "_" ? null : markedRun("italic", /_([^_]+)_$/).apply(input)
  }
}

export const strikeRule: InputRule = markedRun("strike", /~~([^~]+)~~$/)

export const codeRule: InputRule = markedRun("code", /`([^`]+)`$/)

export const horizontalRuleRule: InputRule = {
  find: /^---$/,
  apply: ({ edit, match, block, context }) => {
    const cleared = consumeMarker(edit, block, match[0] ?? "", context)
    return setHorizontalRule(cleared, context)
  }
}

export const autolinkRule: InputRule = {
  find: /(https?:\/\/[^\s<>]+) $/,
  apply: ({ edit, match, before, block, context }) => {
    const url = match[1]
    const full = match[0]
    if (url === undefined || full === undefined || match.index === undefined) {
      return null
    }
    const startOffset = utf16ToCodePointOffset(before, match.index)
    const urlLen = charCount(url)
    const atoms = atomsOf(block.node.content)
    const alreadyLinked = atoms
      .slice(startOffset, startOffset + urlLen)
      .some((atom) => hasMark(atom.marks, "link"))
    if (alreadyLinked) {
      return null
    }
    const content = mapAtoms(block.node.content, (items) =>
      items.map((atom, index) =>
        index >= startOffset && index < startOffset + urlLen
          ? { char: atom.char, marks: addMark(atom.marks, "link", { href: url }) }
          : atom
      )
    )
    const doc = setBlock(edit.doc, block, { ...block.node, content })
    return finish(doc, edit.selection, null, context)
  }
}

/** Inserts a newline inside a codeBlock; returns `null` outside code blocks. */
export const newlineInCode = (state: Edit, context: EditContext): Edit | null => {
  const here = locate(blocksOf(state.doc, context), state.selection.head)
  if (here === undefined || here.block.node.type !== "codeBlock") {
    return null
  }
  return splitBlock(state, context)
}

/** Splits the current block while keeping the active marks as `storedMarks`. */
export const splitBlockKeepMarks = (state: Edit, context: EditContext): Edit | null => {
  const marks = activeMarks(state, context)
  const split = splitBlock(state, context)
  return split === null ? null : { ...split, storedMarks: marks }
}

/** Lifts an empty block out of its nearest list item or blockquote. */
export const liftEmptyBlock = (state: Edit, context: EditContext): Edit | null => {
  const here = locate(blocksOf(state.doc, context), state.selection.head)
  if (here === undefined || !blockIsEmpty(here.block)) {
    return null
  }
  const itemPath = findAncestor(state.doc, here.block.path, "listItem")
  if (itemPath !== undefined) {
    return liftListItem(state, itemPath, context)
  }
  const quotePath = findAncestor(state.doc, here.block.path, "blockquote")
  if (quotePath !== undefined) {
    return unwrapAncestor(state, quotePath, context)
  }
  return null
}

/** Inserts a new empty paragraph after the selected node or current block. */
export const createParagraphNear = (state: Edit, context: EditContext): Edit | null => {
  if (isNodeSelection(state.selection) && state.selection.nodePath !== undefined) {
    const nodePath = state.selection.nodePath
    const parent = parentPath(nodePath)
    const index = nodePath.at(-1)
    if (index === undefined) {
      return null
    }
    const container = parent.length === 0 ? state.doc : asElement(getNode(state.doc, parent))
    if (container === undefined) {
      return null
    }
    const nextContainer = insertChild(container, index, paragraph())
    const nextDoc =
      parent.length === 0 ? nextContainer : replaceAt(state.doc, parent, [nextContainer])
    return finish(nextDoc, caret([...parent, index + 1], 0), null, context)
  }
  const here = locate(blocksOf(state.doc, context), state.selection.head)
  if (here === undefined) {
    return null
  }
  const parent = parentPath(here.block.path)
  const index = here.block.path.at(-1)
  if (index === undefined) {
    return null
  }
  const container = parent.length === 0 ? state.doc : asElement(getNode(state.doc, parent))
  if (container === undefined) {
    return null
  }
  const nextContainer = insertChild(container, index, paragraph())
  const nextDoc =
    parent.length === 0 ? nextContainer : replaceAt(state.doc, parent, [nextContainer])
  return finish(nextDoc, caret([...parent, index + 1], 0), null, context)
}

/** Moves caret to the start of the current textblock. */
export const selectTextblockStart = (state: Edit, context: EditContext): Edit | null =>
  moveSelection(state, "home", false, context)

/** Moves caret to the end of the current textblock. */
export const selectTextblockEnd = (state: Edit, context: EditContext): Edit | null =>
  moveSelection(state, "end", false, context)

/** Selects the parent element node of the current selection. */
export const selectParentNode = (state: Edit, context: EditContext): Edit | null => {
  const currentPath =
    isNodeSelection(state.selection) && state.selection.nodePath !== undefined
      ? state.selection.nodePath
      : state.selection.head.path
  const parent = parentPath(currentPath)
  if (parent.length === 0) {
    return null
  }
  const node = getNode(state.doc, parent)
  if (node === undefined || !isElement(node) || node.type === "doc") {
    return null
  }
  return finish(state.doc, nodeSelection(parent, state.selection.head), null, context)
}

/** Joins the current wrapper/block with an identical preceding sibling container, or joins backward. */
export const joinUp = (state: Edit, context: EditContext): Edit | null => {
  const here = locate(blocksOf(state.doc, context), state.selection.head)
  if (here === undefined) {
    return null
  }
  const parent = parentPath(here.block.path)
  const index = here.block.path.at(-1)
  if (index !== undefined && index > 0) {
    const container = parent.length === 0 ? state.doc : asElement(getNode(state.doc, parent))
    const prev = container?.content[index - 1]
    const curr = container?.content[index]
    if (
      container !== undefined &&
      prev !== undefined &&
      curr !== undefined &&
      isElement(prev) &&
      isElement(curr) &&
      prev.type === curr.type &&
      !context.isTextblock(curr.type)
    ) {
      const merged = element(prev.type, [...prev.content, ...curr.content], prev.attrs)
      const nextDoc = replaceChildren(state.doc, parent, index - 1, index, [merged])
      return finish(nextDoc, state.selection, state.storedMarks, context)
    }
  }
  return deleteBackward({ ...state, selection: caret(here.block.path, 0) }, context)
}

/** Joins the current block with the following block or sibling container. */
export const joinDown = (state: Edit, context: EditContext): Edit | null => {
  const here = locate(blocksOf(state.doc, context), state.selection.head)
  if (here === undefined) {
    return null
  }
  return deleteForward(
    { ...state, selection: caret(here.block.path, lengthOf(here.block.node.content)) },
    context
  )
}

export const plainContext = (inputRules: ReadonlyArray<InputRule> = []): EditContext => ({
  isTextblock: (type) => type === "paragraph" || type === "heading" || type === "codeBlock",
  inputRules
})
