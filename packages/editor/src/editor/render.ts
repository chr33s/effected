import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Predicate } from "effect"
import {
  codePoints,
  collectTextblocks,
  isCollapsed,
  isSafeHref,
  isText,
  lengthOf,
  pathEqual,
  pathKey,
  selectionBounds,
  spansOf
} from "../domain/node.ts"
import type { Attrs, ElementNode, Mark, Node, Selection } from "../domain/node.ts"
import type { Decoration, EditorSchema } from "../domain/runtime.ts"
import { EditorMessage } from "./messages.ts"

type Msg = typeof EditorMessage.Type
type H = Html.H<Msg>
type Piece = View.Content<Msg>

export type NodeViewRenderer = (
  h: H,
  node: ElementNode,
  helpers: {
    readonly path: ReadonlyArray<number>
    readonly children: ReadonlyArray<Piece>
    readonly selected: boolean
    readonly classPrefix: string
  }
) => Piece

export type MarkViewRenderer = (
  h: H,
  mark: Mark,
  helpers: {
    readonly children: ReadonlyArray<Piece>
    readonly path: ReadonlyArray<number>
    readonly offset: number
    readonly classPrefix: string
  }
) => Piece

export interface RenderState {
  readonly doc: ElementNode
  readonly selection: Selection
  readonly focused: boolean
  readonly schema: EditorSchema
  readonly placeholder: string
  readonly classPrefix: string
  readonly decorations?: ReadonlyArray<Decoration> | undefined
  readonly nodeViews?: Readonly<Record<string, NodeViewRenderer>> | undefined
  readonly markViews?: Readonly<Record<string, MarkViewRenderer>> | undefined
}

const selectedAt = (
  bounds: ReturnType<typeof selectionBounds>,
  blockIndex: number,
  offset: number
): boolean => {
  if (bounds === undefined) {
    return false
  }
  if (bounds.start.index === bounds.end.index && bounds.start.offset === bounds.end.offset) {
    return false
  }
  if (blockIndex < bounds.start.index || blockIndex > bounds.end.index) {
    return false
  }
  if (blockIndex === bounds.start.index && offset < bounds.start.offset) {
    return false
  }
  if (blockIndex === bounds.end.index && offset >= bounds.end.offset) {
    return false
  }
  return true
}

const showCaret = (state: RenderState, path: ReadonlyArray<number>, offset: number): boolean =>
  state.focused &&
  isCollapsed(state.selection) &&
  pathEqual(state.selection.head.path, path) &&
  state.selection.head.offset === offset

const point = (path: ReadonlyArray<number>, offset: number, shift: boolean) =>
  EditorMessage.PressedPoint({ path: [...path], offset, shift })

const follow = (path: ReadonlyArray<number>, offset: number) =>
  EditorMessage.MovedPoint({ path: [...path], offset })

const inlineDecorationClasses = (
  decorations: ReadonlyArray<Decoration>,
  path: ReadonlyArray<number>,
  offset: number
): ReadonlyArray<string> => {
  const classes: Array<string> = []
  for (const dec of decorations) {
    if (
      Predicate.isTagged(dec, "Inline") &&
      dec.className !== undefined &&
      pathEqual(dec.path, path) &&
      offset >= dec.from &&
      offset < dec.to
    ) {
      classes.push(dec.className)
    }
  }
  return classes
}

const widgetDecorationsAt = (
  h: H,
  decorations: ReadonlyArray<Decoration>,
  path: ReadonlyArray<number>,
  offset: number
): ReadonlyArray<Piece> => {
  const widgets: Array<Piece> = []
  for (let index = 0; index < decorations.length; index++) {
    const dec = decorations[index]
    if (
      dec !== undefined &&
      Predicate.isTagged(dec, "Widget") &&
      pathEqual(dec.path, path) &&
      dec.offset === offset
    ) {
      widgets.push(
        h.span
          .key(`widget-${pathKey(path)}:${offset}:${index}`)
          .class(dec.className)
          .attr("aria-hidden", "true")
          .children(dec.text ?? "")
      )
    }
  }
  return widgets
}

const nodeDecorationClasses = (
  decorations: ReadonlyArray<Decoration>,
  path: ReadonlyArray<number>
): ReadonlyArray<string> => {
  const classes: Array<string> = []
  for (const dec of decorations) {
    if (
      Predicate.isTagged(dec, "Node") &&
      dec.className !== undefined &&
      pathEqual(dec.path, path)
    ) {
      classes.push(dec.className)
    }
  }
  return classes
}

/** Later wraps sit outside earlier ones, so a link ends up around the other marks. */
const wrapMarks = (
  h: H,
  children: ReadonlyArray<Piece>,
  marks: ReadonlyArray<{ readonly type: string; readonly attrs: Attrs }>,
  path: ReadonlyArray<number>,
  offset: number,
  state: RenderState
): ReadonlyArray<Piece> => {
  if (marks.length === 0) {
    return children
  }
  const cls = `${state.classPrefix}-mark`
  const sorted = marks.toSorted(
    (left, right) => state.schema.markRank(left.type) - state.schema.markRank(right.type)
  )
  let current: ReadonlyArray<Piece> = children
  for (const item of sorted) {
    const custom = state.markViews?.[item.type]
    if (custom !== undefined) {
      current = [
        custom(h, item, {
          children: current,
          path,
          offset,
          classPrefix: state.classPrefix
        })
      ]
      continue
    }
    switch (item.type) {
      case "bold":
        current = [h.strong.class(cls).children(current)]
        break
      case "italic":
        current = [h.em.class(cls).children(current)]
        break
      case "strike":
        current = [h.s.class(cls).children(current)]
        break
      case "underline":
        current = [h.u.class(cls).children(current)]
        break
      case "code":
        current = [h.code.class(cls).children(current)]
        break
      case "link": {
        const href = String(item.attrs.href ?? "")
        if (!isSafeHref(href)) {
          break
        }
        current = [
          h.a
            .class(cls)
            .attr("href", href)
            .on("click", () => point(path, offset, false), { preventDefault: true })
            .children(current)
        ]
        break
      }
      default:
        break
    }
  }
  return current
}

const renderInline = (
  h: H,
  content: ReadonlyArray<Node>,
  path: ReadonlyArray<number>,
  blockIndex: number,
  bounds: ReturnType<typeof selectionBounds>,
  state: RenderState,
  onlyBlock: boolean
): ReadonlyArray<Piece> => {
  const p = state.classPrefix
  const decorations = state.decorations ?? []
  const spans = spansOf(content)
  const pieces: Array<Piece> = []
  let offset = 0

  for (const span of spans) {
    const spanStart = offset
    const spanPieces: Array<Piece> = []
    for (const char of codePoints(span.text)) {
      const charOffset = offset
      if (showCaret(state, path, charOffset)) {
        spanPieces.push(h.span.class(`${p}-caret`).attr("aria-hidden", "true"))
      }
      spanPieces.push(...widgetDecorationsAt(h, decorations, path, charOffset))
      const selected = selectedAt(bounds, blockIndex, charOffset)
      const decoClasses = inlineDecorationClasses(decorations, path, charOffset)
      const token =
        char === "\n"
          ? h.br
              .key(`${pathKey(path)}:${charOffset}`)
              .class(selected && "is-selected", ...decoClasses)
              .on("pointerdown", ({ shift }) => point(path, charOffset, shift))
              .on("pointerenter", () => follow(path, charOffset))
          : h.span
              .key(`${pathKey(path)}:${charOffset}`)
              .class(`${p}-char`, selected && "is-selected", ...decoClasses)
              .on("pointerdown", ({ shift }) => point(path, charOffset, shift))
              .on("pointerenter", () => follow(path, charOffset))
              .on("dblclick", () =>
                EditorMessage.PressedWord({ path: [...path], offset: charOffset })
              )
              .children(char)
      spanPieces.push(token)
      offset += 1
    }
    pieces.push(...wrapMarks(h, spanPieces, span.marks, path, spanStart, state))
  }

  if (showCaret(state, path, offset)) {
    pieces.push(h.span.class(`${p}-caret`).attr("aria-hidden", "true"))
  }
  pieces.push(...widgetDecorationsAt(h, decorations, path, offset))
  if (offset === 0 && onlyBlock && state.placeholder !== "") {
    pieces.push(h.span.class(`${p}-placeholder`).children(state.placeholder))
  }
  pieces.push(
    h.span
      .class(`${p}-tail`)
      .attr("aria-hidden", "true")
      .on("pointerdown", ({ shift }) => point(path, lengthOf(content), shift))
      .on("pointerenter", () => follow(path, lengthOf(content)))
      .on("dblclick", () => EditorMessage.PressedBlock({ path: [...path] }))
  )
  return pieces
}

const headingTag = (h: H, level: string | number | undefined) => {
  switch (level) {
    case 2:
    case "2":
      return h.h2
    case 3:
    case "3":
      return h.h3
    case 4:
    case "4":
      return h.h4
    case 5:
    case "5":
      return h.h5
    case 6:
    case "6":
      return h.h6
    default:
      return h.h1
  }
}

const renderNode = (
  h: H,
  node: Node,
  path: ReadonlyArray<number>,
  state: RenderState,
  bounds: ReturnType<typeof selectionBounds>,
  cursor: { index: number },
  onlyBlock: boolean
): Piece => {
  const p = state.classPrefix
  const decorations = state.decorations ?? []
  if (isText(node)) {
    return h.span()
  }
  const nodeSelected =
    state.selection.nodePath !== undefined && pathEqual(state.selection.nodePath, path)
  const blockStateClasses = [
    ...(nodeSelected ? ["is-node-selected"] : []),
    ...nodeDecorationClasses(decorations, path)
  ]

  const customView = state.nodeViews?.[node.type]
  if (customView !== undefined) {
    const renderedChildren = state.schema.isTextblock(node.type)
      ? (() => {
          const blockIndex = cursor.index
          cursor.index += 1
          return renderInline(h, node.content, path, blockIndex, bounds, state, onlyBlock)
        })()
      : node.content.map((child, index) =>
          renderNode(h, child, [...path, index], state, bounds, cursor, onlyBlock)
        )
    return customView(h, node, {
      path,
      children: renderedChildren,
      selected: nodeSelected,
      classPrefix: p
    })
  }

  if (node.type === "horizontalRule") {
    return h.hr
      .key(pathKey(path))
      .class(`${p}-rule`, ...blockStateClasses)
      .on("pointerdown", () => EditorMessage.PressedNode({ path: [...path] }), {
        preventDefault: true
      })
  }
  if (state.schema.isTextblock(node.type)) {
    const blockIndex = cursor.index
    cursor.index += 1
    const inline = renderInline(h, node.content, path, blockIndex, bounds, state, onlyBlock)
    if (node.type === "codeBlock") {
      return h.pre
        .key(pathKey(path))
        .class(`${p}-textblock`, `${p}-code`, ...blockStateClasses)
        .attr("data-path", pathKey(path))
        .children(h.code.class(`${p}-codeblock`).children(inline))
    }
    const tag = node.type === "heading" ? headingTag(h, node.attrs.level) : h.p
    return tag
      .key(pathKey(path))
      .class(`${p}-textblock`, `${p}-${node.type}`, ...blockStateClasses)
      .attr("data-path", pathKey(path))
      .children(inline)
  }
  const children = node.content.map((child, index) =>
    renderNode(h, child, [...path, index], state, bounds, cursor, onlyBlock)
  )
  if (node.type === "blockquote") {
    return h.blockquote
      .key(pathKey(path))
      .class(`${p}-quote`, ...blockStateClasses)
      .children(children)
  }
  if (node.type === "bulletList") {
    return h.ul
      .key(pathKey(path))
      .class(`${p}-list`, ...blockStateClasses)
      .children(children)
  }
  if (node.type === "orderedList") {
    return h.ol
      .key(pathKey(path))
      .class(`${p}-list`, ...blockStateClasses)
      .children(children)
  }
  if (node.type === "listItem") {
    return h.li
      .key(pathKey(path))
      .class(...blockStateClasses)
      .children(children)
  }
  const blocks = collectTextblocks(node, state.schema.isTextblock)
  const last = blocks.at(-1)
  const rest =
    last === undefined
      ? h.div.class(`${p}-document-rest`)
      : h.div
          .class(`${p}-document-rest`)
          .on("pointerdown", ({ shift }) => point(last.path, lengthOf(last.node.content), shift))
          .on("pointerenter", () => follow(last.path, lengthOf(last.node.content)))
  return h.div.class(`${p}-document`).children([...children, rest])
}

export const renderDocument = (h: H, state: RenderState): Piece => {
  const blocks = collectTextblocks(state.doc, state.schema.isTextblock)
  const onlyBlock = blocks.length === 1 && lengthOf(blocks[0]?.node.content ?? []) === 0
  return renderNode(
    h,
    state.doc,
    [],
    state,
    selectionBounds(blocks, state.selection),
    { index: 0 },
    onlyBlock
  )
}
