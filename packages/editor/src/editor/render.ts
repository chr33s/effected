import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import {
  codePoints,
  collectTextblocks,
  extractYoutubeEmbedUrl,
  headingLevel,
  isCollapsed,
  isSafeCssValue,
  isSafeHref,
  isSafeMediaSrc,
  isSafeTextAlign,
  isText,
  lengthOf,
  pathEqual,
  pathKey,
  rendererFor,
  safeLinkRel,
  selectionBounds,
  spansOf
} from "../domain/node.ts"
import type { Attrs, ElementNode, HeadingLevel, Mark, Node, Selection } from "../domain/node.ts"
import { Decoration } from "../domain/runtime.ts"
import type { EditorSchema } from "../domain/runtime.ts"
import { EditorMessage } from "./messages.ts"

type H = Html.H<EditorMessage>
type Piece = View.Content<EditorMessage>

const isInline = Decoration.$is("Inline")
const isNodeDecoration = Decoration.$is("Node")
const isWidget = Decoration.$is("Widget")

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

const entered = (path: ReadonlyArray<number>, offset: number) =>
  EditorMessage.EnteredPoint({ path: [...path], offset })

const inlineDecorationClasses = (
  decorations: ReadonlyArray<Decoration>,
  path: ReadonlyArray<number>,
  offset: number
): ReadonlyArray<string> => {
  const classes: Array<string> = []
  for (const dec of decorations) {
    if (
      isInline(dec) &&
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
    if (dec !== undefined && isWidget(dec) && pathEqual(dec.path, path) && dec.offset === offset) {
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
    if (isNodeDecoration(dec) && dec.className !== undefined && pathEqual(dec.path, path)) {
      classes.push(dec.className)
    }
  }
  return classes
}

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
    const custom = rendererFor(state.markViews, item.type)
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
        let link = h.a
          .class(cls)
          .attr("href", href)
          .on("click", () => point(path, offset, false), { preventDefault: true })
        if (typeof item.attrs.target === "string" && item.attrs.target !== "") {
          link = link.attr("target", item.attrs.target)
        }
        const rel = safeLinkRel(item.attrs)
        if (rel !== undefined) {
          link = link.attr("rel", rel)
        }
        current = [link.children(current)]
        break
      }
      case "highlight": {
        const color = typeof item.attrs.color === "string" ? item.attrs.color : ""
        let el = h.mark.class(cls, `${state.classPrefix}-highlight`)
        if (isSafeCssValue(color)) {
          el = el.attr("data-color", color).attr("style", `background-color: ${color}`)
        }
        current = [el.children(current)]
        break
      }
      case "subscript":
        current = [h.sub.class(cls).children(current)]
        break
      case "superscript":
        current = [h.sup.class(cls).children(current)]
        break
      case "textStyle": {
        const styles: Array<string> = []
        if (typeof item.attrs.color === "string" && isSafeCssValue(item.attrs.color)) {
          styles.push(`color: ${item.attrs.color}`)
        }
        if (
          typeof item.attrs.backgroundColor === "string" &&
          isSafeCssValue(item.attrs.backgroundColor)
        ) {
          styles.push(`background-color: ${item.attrs.backgroundColor}`)
        }
        if (typeof item.attrs.fontFamily === "string" && isSafeCssValue(item.attrs.fontFamily)) {
          styles.push(`font-family: ${item.attrs.fontFamily}`)
        }
        if (typeof item.attrs.fontSize === "string" && isSafeCssValue(item.attrs.fontSize)) {
          styles.push(`font-size: ${item.attrs.fontSize}`)
        }
        let el = h.span.class(cls)
        if (styles.length > 0) {
          el = el.attr("style", styles.join("; "))
        }
        current = [el.children(current)]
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
  const pieces: Array<Piece> = []
  let offset = 0

  const flushTextRun = (run: ReadonlyArray<Node>) => {
    for (const span of spansOf(run)) {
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
                .on("pointerenter", () => entered(path, charOffset))
            : h.span
                .key(`${pathKey(path)}:${charOffset}`)
                .class(`${p}-char`, selected && "is-selected", ...decoClasses)
                .on("pointerdown", ({ shift }) => point(path, charOffset, shift))
                .on("pointerenter", () => entered(path, charOffset))
                .on("dblclick", () =>
                  EditorMessage.DoubleClickedChar({ path: [...path], offset: charOffset })
                )
                .children(char)
        spanPieces.push(token)
        offset += 1
      }
      pieces.push(...wrapMarks(h, spanPieces, span.marks, path, spanStart, state))
    }
  }

  let textRun: Array<Node> = []
  for (let childIdx = 0; childIdx < content.length; childIdx++) {
    const child = content[childIdx]
    if (child === undefined) {
      continue
    }
    if (isText(child)) {
      textRun.push(child)
      continue
    }
    if (textRun.length > 0) {
      flushTextRun(textRun)
      textRun = []
    }
    const childPath = [...path, childIdx]
    const customInline = rendererFor(state.nodeViews, child.type)
    if (customInline !== undefined) {
      pieces.push(
        customInline(h, child, {
          path: childPath,
          children: [],
          selected: false,
          classPrefix: p
        })
      )
    } else if (child.type === "mention") {
      const label = String(child.attrs.label ?? child.attrs.id ?? "")
      pieces.push(
        h.span
          .key(`${pathKey(childPath)}`)
          .class(`${p}-mention`)
          .attr("data-type", "mention")
          .attr("data-id", String(child.attrs.id ?? ""))
          .children(`@${label}`)
      )
    }
  }
  if (textRun.length > 0) {
    flushTextRun(textRun)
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
      .on("pointerenter", () => entered(path, lengthOf(content)))
      .on("dblclick", () => EditorMessage.DoubleClickedBlockTail({ path: [...path] }))
  )
  return pieces
}

const headingTag = (h: H, level: HeadingLevel) => {
  switch (level) {
    case 1:
      return h.h1
    case 2:
      return h.h2
    case 3:
      return h.h3
    case 4:
      return h.h4
    case 5:
      return h.h5
    case 6:
      return h.h6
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

  const customView = rendererFor(state.nodeViews, node.type)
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
  // These load a URL the document's author chose, so only an editor that has the extension
  // draws them, as in `toHTML`.
  if (
    (node.type === "image" || node.type === "youtube") &&
    !state.schema.nodeTypes.has(node.type)
  ) {
    return h.span.key(pathKey(path))
  }
  if (node.type === "image") {
    const src = typeof node.attrs.src === "string" ? node.attrs.src : ""
    if (!isSafeMediaSrc(src)) {
      return h.span.key(pathKey(path))
    }
    let img = h.img
      .key(pathKey(path))
      .class(`${p}-image`, ...blockStateClasses)
      .attr("src", src)
      .on("pointerdown", () => EditorMessage.PressedNode({ path: [...path] }), {
        preventDefault: true
      })
    if (typeof node.attrs.alt === "string") {
      img = img.attr("alt", node.attrs.alt)
    }
    if (typeof node.attrs.title === "string") {
      img = img.attr("title", node.attrs.title)
    }
    return img
  }
  if (node.type === "youtube") {
    const rawSrc = typeof node.attrs.src === "string" ? node.attrs.src : ""
    const embed = extractYoutubeEmbedUrl(rawSrc)
    if (embed === null) {
      return h.span.key(pathKey(path))
    }
    return h.div
      .key(pathKey(path))
      .class(`${p}-youtube`, ...blockStateClasses)
      .attr("data-youtube-video", "true")
      .on("pointerdown", () => EditorMessage.PressedNode({ path: [...path] }), {
        preventDefault: true
      })
      .children(
        h.iframe
          .attr("src", embed)
          .attr("width", String(node.attrs.width ?? 640))
          .attr("height", String(node.attrs.height ?? 480))
      )
  }
  if (state.schema.isTextblock(node.type)) {
    const blockIndex = cursor.index
    cursor.index += 1
    const inline = renderInline(h, node.content, path, blockIndex, bounds, state, onlyBlock)
    if (node.type === "codeBlock") {
      const lang = typeof node.attrs.language === "string" ? node.attrs.language : ""
      return h.pre
        .key(pathKey(path))
        .class(`${p}-textblock`, `${p}-code`, ...blockStateClasses)
        .attr("data-path", pathKey(path))
        .children(
          h.code
            .class(`${p}-codeblock`, lang !== "" ? `language-${lang}` : undefined)
            .children(inline)
        )
    }
    if (node.type === "detailsSummary") {
      return h.summary
        .key(pathKey(path))
        .class(`${p}-textblock`, `${p}-details-summary`, ...blockStateClasses)
        .attr("data-path", pathKey(path))
        .children(inline)
    }
    const tag = node.type === "heading" ? headingTag(h, headingLevel(node)) : h.p
    let el = tag
      .key(pathKey(path))
      .class(`${p}-textblock`, `${p}-${node.type}`, ...blockStateClasses)
      .attr("data-path", pathKey(path))
    if (typeof node.attrs.textAlign === "string" && isSafeTextAlign(node.attrs.textAlign)) {
      el = el.attr("style", `text-align: ${node.attrs.textAlign.trim().toLowerCase()}`)
    }
    if (typeof node.attrs.id === "string" && node.attrs.id !== "") {
      el = el.attr("id", node.attrs.id)
    }
    return el.children(inline)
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
    let el = h.ol.key(pathKey(path)).class(`${p}-list`, ...blockStateClasses)
    if (typeof node.attrs.start === "number" && node.attrs.start !== 1) {
      el = el.attr("start", String(node.attrs.start))
    }
    return el.children(children)
  }
  if (node.type === "listItem") {
    return h.li
      .key(pathKey(path))
      .class(...blockStateClasses)
      .children(children)
  }
  if (node.type === "taskList") {
    return h.ul
      .key(pathKey(path))
      .class(`${p}-task-list`, ...blockStateClasses)
      .attr("data-type", "taskList")
      .children(children)
  }
  if (node.type === "taskItem") {
    const checked = node.attrs.checked === true
    return h.li
      .key(pathKey(path))
      .class(`${p}-task-item`, ...blockStateClasses)
      .attr("data-type", "taskItem")
      .attr("data-checked", checked ? "true" : "false")
      .children(
        h.label.children(
          h.input
            .attr("type", "checkbox")
            .checked(checked)
            .on("change", () => EditorMessage.ToggledTaskItem({ path: [...path] }))
        ),
        h.div.class(`${p}-task-content`).children(children)
      )
  }
  if (node.type === "table") {
    return h.table
      .key(pathKey(path))
      .class(`${p}-table`, ...blockStateClasses)
      .children(h.tbody.children(children))
  }
  if (node.type === "tableRow") {
    return h.tr
      .key(pathKey(path))
      .class(...blockStateClasses)
      .children(children)
  }
  if (node.type === "tableHeader" || node.type === "tableCell") {
    const cellTag = node.type === "tableHeader" ? h.th : h.td
    let el = cellTag.key(pathKey(path)).class(...blockStateClasses)
    if (typeof node.attrs.colspan === "number" && node.attrs.colspan > 1) {
      el = el.attr("colspan", String(node.attrs.colspan))
    }
    if (typeof node.attrs.rowspan === "number" && node.attrs.rowspan > 1) {
      el = el.attr("rowspan", String(node.attrs.rowspan))
    }
    return el.children(children)
  }
  if (node.type === "details") {
    let el = h.details.key(pathKey(path)).class(`${p}-details`, ...blockStateClasses)
    if (node.attrs.open === true) {
      el = el.attr("open", "true")
    }
    return el.children(children)
  }
  if (node.type === "detailsContent") {
    return h.div
      .key(pathKey(path))
      .class(`${p}-details-content`, ...blockStateClasses)
      .attr("data-type", "detailsContent")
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
          .on("pointerenter", () => entered(last.path, lengthOf(last.node.content)))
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
