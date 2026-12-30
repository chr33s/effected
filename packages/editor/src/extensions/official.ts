/**
 * Official Tiptap-inspired extensions beyond StarterKit:
 * Highlight, Subscript, Superscript, TextStyle, Color, BackgroundColor,
 * FontFamily, FontSize, TextAlign, TaskList/TaskItem, Image, YouTube,
 * Details/DetailsSummary/DetailsContent, Table/TableRow/TableHeader/TableCell,
 * Mention + Suggestion helper, Typography, CharacterCount, Focus, UniqueID,
 * TableOfContents, Placeholder, and InvisibleCharacters.
 */

import { Effect, RegExp as Re, Schema } from "effect"
import { insertContent, updateAttributes, resetAttributes, deleteNode } from "../domain/commands.ts"
import {
  consumeMarker,
  deleteSelection,
  finishEdit,
  setMark,
  toggleMark,
  unsetMark
} from "../domain/edit.ts"
import type { InputRule } from "../domain/edit.ts"
import { parseStyleAttr } from "../domain/html.ts"
import {
  addMark,
  caret,
  charCount,
  collectTextblocks,
  element,
  extractYoutubeEmbedUrl,
  findAncestor,
  getNode,
  headingLevel,
  insertInlineNode,
  isElement,
  isSafeCssValue,
  isSafeMediaSrc,
  isText,
  lengthOf,
  locate,
  marksBefore,
  paragraph,
  pathEqual,
  replaceAt,
  replaceRange,
  sliceChars,
  text,
  textOf,
  utf16ToCodePointOffset
} from "../domain/node.ts"
import type { Attrs, ElementNode, Node as EditorNode } from "../domain/node.ts"
import {
  Decoration,
  Extension,
  Mark,
  Node,
  characterCount,
  editOutcome,
  getAttributes,
  withArgs
} from "../domain/runtime.ts"
import type { EditorSchema, EditorState, Extension as ExtensionShape } from "../domain/runtime.ts"

const withDefault = <S extends Schema.Top>(schema: S, value: S["Encoded"]) =>
  schema.pipe(Schema.withDecodingDefaultKey(Effect.succeed(value)))

export { extractYoutubeEmbedUrl }

// ---------------------------------------------------------------------------
// Marks: Highlight, Subscript, Superscript, TextStyle, Color, BackgroundColor,
//        FontFamily, FontSize
// ---------------------------------------------------------------------------

export interface HighlightOptions {
  readonly multicolor?: boolean
}

const highlightRule: InputRule = {
  find: /==([^=]+)==$/,
  apply: ({ edit, match, before, block, context }) => {
    const inner = match[1]
    const marker = match[0]
    if (inner === undefined || marker === undefined || match.index === undefined) {
      return null
    }
    const startOffset = utf16ToCodePointOffset(before, match.index)
    const markerLen = charCount(marker)
    const innerLen = charCount(inner)
    const content = replaceRange(
      block.node.content,
      startOffset,
      startOffset + markerLen,
      inner,
      addMark(marksBefore(block.node.content, startOffset + 2), "highlight")
    )
    const nextDoc = replaceAt(edit.doc, block.path, [{ ...block.node, content }])
    return finishEdit(nextDoc, caret(block.path, startOffset + innerLen), null, context)
  }
}

export const createHighlight = (options: HighlightOptions = {}): ExtensionShape => {
  const multicolor = options.multicolor ?? true
  return Mark.define({
    name: "highlight",
    rank: 1.5,
    options: { multicolor },
    commands: {
      setHighlight: withArgs(
        Schema.Struct({ color: Schema.optionalKey(Schema.String) }),
        ({ state, schema }, { color }) =>
          editOutcome(
            setMark(state, "highlight", multicolor && color !== undefined ? { color } : {}, schema)
          )
      ),
      toggleHighlight: withArgs(
        Schema.Struct({ color: Schema.optionalKey(Schema.String) }),
        ({ state, schema }, { color }) =>
          editOutcome(
            toggleMark(
              state,
              "highlight",
              multicolor && color !== undefined ? { color } : {},
              schema
            )
          )
      ),
      unsetHighlight: ({ state, schema }) => editOutcome(unsetMark(state, "highlight", schema))
    },
    shortcuts: { "Mod-Shift-h": "toggleHighlight" },
    inputRules: [highlightRule],
    parseHTML: [
      {
        tag: "mark",
        mark: "highlight",
        getAttrs: (attrs) => {
          const color =
            attrs.get("data-color") ?? parseStyleAttr(attrs.get("style")).get("background-color")
          return multicolor && color !== undefined && color !== "" ? { color } : {}
        }
      }
    ],
    renderHTML: (m, inner, { escapeAttr }) => {
      const color = typeof m.attrs.color === "string" ? m.attrs.color : ""
      return multicolor && isSafeCssValue(color)
        ? `<mark data-color="${escapeAttr(color)}" style="background-color: ${escapeAttr(color)}">${inner}</mark>`
        : `<mark>${inner}</mark>`
    }
  })
}

export const Highlight: ExtensionShape = createHighlight()

export const Subscript: ExtensionShape = Mark.define({
  name: "subscript",
  rank: -2,
  excludes: ["superscript"],
  commands: {
    setSubscript: ({ state, schema }) => editOutcome(setMark(state, "subscript", {}, schema)),
    toggleSubscript: ({ state, schema }) => editOutcome(toggleMark(state, "subscript", {}, schema)),
    unsetSubscript: ({ state, schema }) => editOutcome(unsetMark(state, "subscript", schema))
  },
  shortcuts: { "Mod-,": "toggleSubscript" },
  parseHTML: [{ tag: "sub", mark: "subscript" }],
  renderHTML: (_m, inner) => `<sub>${inner}</sub>`
})

export const Superscript: ExtensionShape = Mark.define({
  name: "superscript",
  rank: -2,
  excludes: ["subscript"],
  commands: {
    setSuperscript: ({ state, schema }) => editOutcome(setMark(state, "superscript", {}, schema)),
    toggleSuperscript: ({ state, schema }) =>
      editOutcome(toggleMark(state, "superscript", {}, schema)),
    unsetSuperscript: ({ state, schema }) => editOutcome(unsetMark(state, "superscript", schema))
  },
  shortcuts: { "Mod-.": "toggleSuperscript" },
  parseHTML: [{ tag: "sup", mark: "superscript" }],
  renderHTML: (_m, inner) => `<sup>${inner}</sup>`
})

const mergeTextStyle = (state: EditorState, schema: EditorSchema, patch: Attrs) => {
  const current = getAttributes(schema, state, "textStyle")
  const merged: Attrs = Object.fromEntries(
    Object.entries({ ...current, ...patch }).filter(([, v]) => v !== null && v !== "")
  )
  return Object.keys(merged).length === 0
    ? unsetMark(state, "textStyle", schema)
    : setMark(state, "textStyle", merged, schema)
}

export const TextStyle: ExtensionShape = Mark.define({
  name: "textStyle",
  rank: -1,
  commands: {
    removeEmptyTextStyle: ({ state, schema }) => {
      const attrs = getAttributes(schema, state, "textStyle")
      return Object.keys(attrs).length === 0
        ? editOutcome(unsetMark(state, "textStyle", schema))
        : null
    }
  },
  parseHTML: [
    {
      tag: "span[style]",
      mark: "textStyle",
      getAttrs: (attrs) => {
        const styles = parseStyleAttr(attrs.get("style"))
        const out: Record<string, string> = {}
        const color = styles.get("color")
        if (color !== undefined) {
          out.color = color
        }
        const bg = styles.get("background-color")
        if (bg !== undefined) {
          out.backgroundColor = bg
        }
        const fontFamily = styles.get("font-family")
        if (fontFamily !== undefined) {
          out.fontFamily = fontFamily
        }
        const fontSize = styles.get("font-size")
        if (fontSize !== undefined) {
          out.fontSize = fontSize
        }
        return Object.keys(out).length > 0 ? out : false
      }
    }
  ]
})

export const Color: ExtensionShape = Extension.define({
  name: "color",
  commands: {
    setColor: withArgs(Schema.Struct({ color: Schema.String }), ({ state, schema }, { color }) =>
      editOutcome(mergeTextStyle(state, schema, { color }))
    ),
    unsetColor: ({ state, schema }) => editOutcome(mergeTextStyle(state, schema, { color: null }))
  }
})

export const BackgroundColor: ExtensionShape = Extension.define({
  name: "backgroundColor",
  commands: {
    setBackgroundColor: withArgs(
      Schema.Struct({ color: Schema.String }),
      ({ state, schema }, { color }) =>
        editOutcome(mergeTextStyle(state, schema, { backgroundColor: color }))
    ),
    unsetBackgroundColor: ({ state, schema }) =>
      editOutcome(mergeTextStyle(state, schema, { backgroundColor: null }))
  }
})

export const FontFamily: ExtensionShape = Extension.define({
  name: "fontFamily",
  commands: {
    setFontFamily: withArgs(
      Schema.Struct({ fontFamily: Schema.String }),
      ({ state, schema }, { fontFamily }) =>
        editOutcome(mergeTextStyle(state, schema, { fontFamily }))
    ),
    unsetFontFamily: ({ state, schema }) =>
      editOutcome(mergeTextStyle(state, schema, { fontFamily: null }))
  }
})

export const FontSize: ExtensionShape = Extension.define({
  name: "fontSize",
  commands: {
    setFontSize: withArgs(
      Schema.Struct({ fontSize: Schema.String }),
      ({ state, schema }, { fontSize }) => editOutcome(mergeTextStyle(state, schema, { fontSize }))
    ),
    unsetFontSize: ({ state, schema }) =>
      editOutcome(mergeTextStyle(state, schema, { fontSize: null }))
  }
})

// ---------------------------------------------------------------------------
// TextAlign (global attribute)
// ---------------------------------------------------------------------------

export type Alignment = "left" | "center" | "right" | "justify"

export interface TextAlignOptions {
  readonly types?: ReadonlyArray<string>
  readonly alignments?: ReadonlyArray<Alignment>
  readonly defaultAlignment?: Alignment
}

export const createTextAlign = (options: TextAlignOptions = {}): ExtensionShape => {
  const types = options.types ?? ["heading", "paragraph"]
  const alignments = options.alignments ?? ["left", "center", "right", "justify"]
  const defaultAlignment = options.defaultAlignment ?? "left"
  return Extension.define({
    name: "textAlign",
    options: { types: [...types], alignments: [...alignments], defaultAlignment },
    globalAttributes: [
      {
        types,
        attributes: {
          textAlign: {
            default: defaultAlignment,
            parseHTML: (attrs) => parseStyleAttr(attrs.get("style")).get("text-align"),
            renderHTML: (attrs) =>
              typeof attrs.textAlign === "string" && attrs.textAlign !== defaultAlignment
                ? { style: `text-align: ${attrs.textAlign}` }
                : {}
          }
        }
      }
    ],
    commands: {
      setTextAlign: withArgs(
        Schema.Struct({ alignment: Schema.String }),
        ({ state, schema }, { alignment }) => {
          if (!alignments.some((item) => item === alignment)) {
            return null
          }
          let current: {
            readonly doc: EditorState["doc"]
            readonly selection: EditorState["selection"]
            readonly storedMarks: EditorState["storedMarks"]
          } = state
          let changed = false
          for (const type of types) {
            const updated = updateAttributes(current, type, { textAlign: alignment }, schema)
            if (updated !== null) {
              current = updated
              changed = true
            }
          }
          return changed ? editOutcome(current) : null
        }
      ),
      unsetTextAlign: ({ state, schema }) => {
        let current: {
          readonly doc: EditorState["doc"]
          readonly selection: EditorState["selection"]
          readonly storedMarks: EditorState["storedMarks"]
        } = state
        let changed = false
        for (const type of types) {
          const updated = resetAttributes(current, type, ["textAlign"], schema)
          if (updated !== null) {
            current = updated
            changed = true
          }
        }
        return changed ? editOutcome(current) : null
      }
    },
    shortcuts: {
      "Mod-Shift-l": { command: "setTextAlign", args: { alignment: "left" } },
      "Mod-Shift-e": { command: "setTextAlign", args: { alignment: "center" } },
      "Mod-Shift-r": { command: "setTextAlign", args: { alignment: "right" } },
      "Mod-Shift-j": { command: "setTextAlign", args: { alignment: "justify" } }
    }
  })
}

export const TextAlign: ExtensionShape = createTextAlign()

// ---------------------------------------------------------------------------
// TaskList & TaskItem
// ---------------------------------------------------------------------------

const taskInputRule = (checked: boolean, find: RegExp): InputRule => ({
  find,
  apply: ({ edit, match, block, context }) => {
    const cleared = consumeMarker(edit, block, match[0] ?? "", context)
    const clearedBlocks = collectTextblocks(cleared.doc, context.isTextblock)
    const here = locate(clearedBlocks, cleared.selection.head)
    if (here === undefined) {
      return null
    }
    const item = element("taskItem", [paragraph(...here.block.node.content)], { checked })
    const list = element("taskList", [item])
    const nextDoc = replaceAt(cleared.doc, here.block.path, [list])
    return finishEdit(nextDoc, caret([...here.block.path, 0, 0], 0), null, context)
  }
})

export const TaskItem: ExtensionShape = Node.define({
  name: "taskItem",
  group: "block",
  attributes: { checked: { default: false } },
  commands: {
    toggleTaskItem: ({ state, schema }) => {
      const blocks = collectTextblocks(state.doc, schema.isTextblock)
      const here = locate(blocks, state.selection.head)
      if (here === undefined) {
        return null
      }
      const itemPath = findAncestor(state.doc, here.block.path, "taskItem")
      if (itemPath === undefined) {
        return null
      }
      const item = getNode(state.doc, itemPath)
      if (item === undefined || !isElement(item)) {
        return null
      }
      const checked = item.attrs.checked === true
      const nextDoc = replaceAt(state.doc, itemPath, [
        element("taskItem", item.content, { ...item.attrs, checked: !checked })
      ])
      return editOutcome(finishEdit(nextDoc, state.selection, state.storedMarks, schema))
    }
  },
  inputRules: [taskInputRule(false, /^\[ \] $/), taskInputRule(true, /^\[[xX]\] $/)],
  parseHTML: [
    {
      tag: 'li[data-type="taskItem"]',
      node: "taskItem",
      priority: 60,
      getAttrs: (attrs) => ({ checked: attrs.get("data-checked") === "true" })
    }
  ],
  renderHTML: (node, { renderChildren }) => {
    const checked = node.attrs.checked === true
    return `<li data-type="taskItem" data-checked="${checked ? "true" : "false"}"><label><input type="checkbox"${checked ? " checked" : ""}></label><div>${renderChildren()}</div></li>`
  }
})

export const TaskList: ExtensionShape = Node.define({
  name: "taskList",
  group: "block",
  commands: {
    toggleTaskList: ({ state, schema }) => {
      const blocks = collectTextblocks(state.doc, schema.isTextblock)
      const here = locate(blocks, state.selection.head)
      if (here === undefined) {
        return null
      }
      const existing = findAncestor(state.doc, here.block.path, "taskList")
      if (existing !== undefined) {
        const list = getNode(state.doc, existing)
        if (list === undefined || !isElement(list)) {
          return null
        }
        const unwrapped: Array<EditorNode> = list.content.flatMap((child) =>
          isElement(child) ? child.content : []
        )
        const nextDoc = replaceAt(
          state.doc,
          existing,
          unwrapped.length > 0 ? unwrapped : [paragraph()]
        )
        return editOutcome(finishEdit(nextDoc, caret(existing, here.offset), null, schema))
      }
      const item = element("taskItem", [here.block.node], { checked: false })
      const list = element("taskList", [item])
      const nextDoc = replaceAt(state.doc, here.block.path, [list])
      return editOutcome(
        finishEdit(nextDoc, caret([...here.block.path, 0, 0], here.offset), null, schema)
      )
    }
  },
  shortcuts: { "Mod-Shift-9": "toggleTaskList" },
  parseHTML: [
    {
      tag: 'ul[data-type="taskList"]',
      node: "taskList",
      priority: 60
    }
  ],
  renderHTML: (_node, { renderChildren }) => `<ul data-type="taskList">${renderChildren()}</ul>`
})

// ---------------------------------------------------------------------------
// Image & YouTube
// ---------------------------------------------------------------------------

export const Image: ExtensionShape = Node.define({
  name: "image",
  group: "block",
  attributes: {
    src: { default: null },
    alt: { default: null },
    title: { default: null }
  },
  commands: {
    setImage: withArgs(
      Schema.Struct({
        src: Schema.String,
        alt: Schema.optionalKey(Schema.String),
        title: Schema.optionalKey(Schema.String)
      }),
      ({ state, schema }, { src, alt, title }) => {
        if (!isSafeMediaSrc(src)) {
          return null
        }
        const attrs: Record<string, string> = {}
        attrs.src = src.trim()
        if (alt !== undefined) {
          attrs.alt = alt
        }
        if (title !== undefined) {
          attrs.title = title
        }
        return editOutcome(insertContent(state, element("image", [], attrs), schema))
      }
    )
  },
  parseHTML: [
    {
      tag: "img[src]",
      node: "image",
      getAttrs: (attrs) => {
        const src = attrs.get("src") ?? ""
        if (!isSafeMediaSrc(src)) {
          return false
        }
        const out: Record<string, string> = {}
        out.src = src
        const alt = attrs.get("alt")
        if (alt !== undefined) {
          out.alt = alt
        }
        const title = attrs.get("title")
        if (title !== undefined) {
          out.title = title
        }
        return out
      }
    }
  ],
  renderHTML: (node, { escapeAttr }) => {
    const src = typeof node.attrs.src === "string" ? node.attrs.src : ""
    if (!isSafeMediaSrc(src)) {
      return ""
    }
    const parts = [`src="${escapeAttr(src)}"`]
    if (typeof node.attrs.alt === "string") {
      parts.push(`alt="${escapeAttr(node.attrs.alt)}"`)
    }
    if (typeof node.attrs.title === "string") {
      parts.push(`title="${escapeAttr(node.attrs.title)}"`)
    }
    return `<img ${parts.join(" ")}>`
  }
})

export const YouTube: ExtensionShape = Node.define({
  name: "youtube",
  group: "block",
  attributes: {
    src: { default: null },
    width: { default: 640 },
    height: { default: 480 }
  },
  commands: {
    setYoutubeVideo: withArgs(
      Schema.Struct({
        src: Schema.String,
        width: withDefault(Schema.Finite, 640),
        height: withDefault(Schema.Finite, 480)
      }),
      ({ state, schema }, { src, width, height }) => {
        const embed = extractYoutubeEmbedUrl(src)
        if (embed === null) {
          return null
        }
        return editOutcome(
          insertContent(state, element("youtube", [], { src: embed, width, height }), schema)
        )
      }
    )
  },
  parseHTML: [
    {
      tag: "div[data-youtube-video]",
      node: "youtube",
      priority: 60,
      getAttrs: (attrs) => {
        const src = attrs.get("data-src") ?? ""
        const embed = extractYoutubeEmbedUrl(src)
        return embed === null ? false : { src: embed }
      }
    }
  ],
  renderHTML: (node, { escapeAttr }) => {
    const src = typeof node.attrs.src === "string" ? node.attrs.src : ""
    const embed = extractYoutubeEmbedUrl(src)
    if (embed === null) {
      return ""
    }
    const width = typeof node.attrs.width === "number" ? node.attrs.width : 640
    const height = typeof node.attrs.height === "number" ? node.attrs.height : 480
    return `<div data-youtube-video data-src="${escapeAttr(embed)}"><iframe width="${width}" height="${height}" src="${escapeAttr(embed)}" allowfullscreen></iframe></div>`
  }
})

// ---------------------------------------------------------------------------
// Details, DetailsSummary, DetailsContent
// ---------------------------------------------------------------------------

export const DetailsSummary: ExtensionShape = Node.define({
  name: "detailsSummary",
  group: "textblock",
  parseHTML: [{ tag: "summary", node: "detailsSummary" }],
  renderHTML: (_node, { renderInline }) => `<summary>${renderInline(true)}</summary>`
})

export const DetailsContent: ExtensionShape = Node.define({
  name: "detailsContent",
  group: "block",
  parseHTML: [{ tag: 'div[data-type="detailsContent"]', node: "detailsContent", priority: 60 }],
  renderHTML: (_node, { renderChildren }) =>
    `<div data-type="detailsContent">${renderChildren()}</div>`
})

export const Details: ExtensionShape = Node.define({
  name: "details",
  group: "block",
  attributes: { open: { default: true } },
  commands: {
    setDetails: ({ state, schema }) => {
      const blocks = collectTextblocks(state.doc, schema.isTextblock)
      const here = locate(blocks, state.selection.head)
      if (here === undefined) {
        return null
      }
      const detailsNode = element(
        "details",
        [
          element("detailsSummary", [text("Details")]),
          element("detailsContent", [here.block.node])
        ],
        { open: true }
      )
      const nextDoc = replaceAt(state.doc, here.block.path, [detailsNode])
      return editOutcome(finishEdit(nextDoc, caret([...here.block.path, 0], 0), null, schema))
    },
    unsetDetails: ({ state, schema }) => {
      const blocks = collectTextblocks(state.doc, schema.isTextblock)
      const here = locate(blocks, state.selection.head)
      if (here === undefined) {
        return null
      }
      const detailsPath = findAncestor(state.doc, here.block.path, "details")
      if (detailsPath === undefined) {
        return null
      }
      const node = getNode(state.doc, detailsPath)
      if (node === undefined || !isElement(node)) {
        return null
      }
      const extracted: Array<EditorNode> = []
      for (const child of node.content) {
        if (isElement(child) && child.type === "detailsSummary") {
          extracted.push(paragraph(...child.content))
        } else if (isElement(child) && child.type === "detailsContent") {
          extracted.push(...child.content)
        }
      }
      const nextDoc = replaceAt(
        state.doc,
        detailsPath,
        extracted.length > 0 ? extracted : [paragraph()]
      )
      return editOutcome(finishEdit(nextDoc, caret(detailsPath, 0), null, schema))
    }
  },
  parseHTML: [
    {
      tag: "details",
      node: "details",
      getAttrs: (attrs) => ({ open: attrs.has("open") })
    }
  ],
  renderHTML: (node, { renderChildren }) =>
    `<details${node.attrs.open === true ? " open" : ""}>${renderChildren()}</details>`
})

// ---------------------------------------------------------------------------
// Table, TableRow, TableHeader, TableCell & TableKit
// ---------------------------------------------------------------------------

const makeCell = (type: "tableCell" | "tableHeader" = "tableCell"): ElementNode =>
  element(type, [paragraph()], { colspan: 1, rowspan: 1 })

const locateCell = (state: EditorState, schema: EditorSchema) => {
  const blocks = collectTextblocks(state.doc, schema.isTextblock)
  const here = locate(blocks, state.selection.head)
  if (here === undefined) {
    return null
  }
  const cellPath =
    findAncestor(state.doc, here.block.path, "tableCell") ??
    findAncestor(state.doc, here.block.path, "tableHeader")
  if (cellPath === undefined) {
    return null
  }
  const rowPath = findAncestor(state.doc, cellPath, "tableRow")
  const tablePath = rowPath === undefined ? undefined : findAncestor(state.doc, rowPath, "table")
  if (rowPath === undefined || tablePath === undefined) {
    return null
  }
  const table = getNode(state.doc, tablePath)
  const rowIndex = rowPath.at(-1)
  const colIndex = cellPath.at(-1)
  if (
    table === undefined ||
    !isElement(table) ||
    rowIndex === undefined ||
    colIndex === undefined
  ) {
    return null
  }
  return { here, tablePath, rowPath, cellPath, table, rowIndex, colIndex }
}

const renderCellHTML =
  (tag: "th" | "td") =>
  (node: ElementNode, { renderChildren }: { readonly renderChildren: () => string }) => {
    const attrs: Array<string> = []
    if (typeof node.attrs.colspan === "number" && node.attrs.colspan > 1) {
      attrs.push(`colspan="${node.attrs.colspan}"`)
    }
    if (typeof node.attrs.rowspan === "number" && node.attrs.rowspan > 1) {
      attrs.push(`rowspan="${node.attrs.rowspan}"`)
    }
    const open = attrs.length > 0 ? `<${tag} ${attrs.join(" ")}>` : `<${tag}>`
    return `${open}${renderChildren()}</${tag}>`
  }

const parseCellAttrs = (attrs: ReadonlyMap<string, string>): Attrs => {
  const colspan = Number.parseInt(attrs.get("colspan") ?? "1", 10)
  const rowspan = Number.parseInt(attrs.get("rowspan") ?? "1", 10)
  return {
    colspan: Number.isInteger(colspan) && colspan > 0 ? colspan : 1,
    rowspan: Number.isInteger(rowspan) && rowspan > 0 ? rowspan : 1
  }
}

export const TableCell: ExtensionShape = Node.define({
  name: "tableCell",
  group: "block",
  attributes: { colspan: { default: 1 }, rowspan: { default: 1 } },
  parseHTML: [{ tag: "td", node: "tableCell", getAttrs: parseCellAttrs }],
  renderHTML: renderCellHTML("td")
})

export const TableHeader: ExtensionShape = Node.define({
  name: "tableHeader",
  group: "block",
  attributes: { colspan: { default: 1 }, rowspan: { default: 1 } },
  parseHTML: [{ tag: "th", node: "tableHeader", getAttrs: parseCellAttrs }],
  renderHTML: renderCellHTML("th")
})

export const TableRow: ExtensionShape = Node.define({
  name: "tableRow",
  group: "block",
  parseHTML: [{ tag: "tr", node: "tableRow" }],
  renderHTML: (_node, { renderChildren }) => `<tr>${renderChildren()}</tr>`
})

const mapTableRows = (
  table: ElementNode,
  fn: (row: ElementNode, rowIndex: number) => ElementNode | null
): ElementNode => {
  const nextRows: Array<ElementNode> = []
  table.content.forEach((child, index) => {
    if (isElement(child) && child.type === "tableRow") {
      const mapped = fn(child, index)
      if (mapped !== null) {
        nextRows.push(mapped)
      }
    }
  })
  return element("table", nextRows, table.attrs)
}

export const Table: ExtensionShape = Node.define({
  name: "table",
  group: "block",
  commands: {
    insertTable: withArgs(
      Schema.Struct({
        rows: withDefault(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)), 3),
        cols: withDefault(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)), 3),
        withHeaderRow: withDefault(Schema.Boolean, true)
      }),
      ({ state, schema }, { rows, cols, withHeaderRow }) => {
        const rowNodes = Array.from({ length: rows }, (_, r) =>
          element(
            "tableRow",
            Array.from({ length: cols }, () =>
              makeCell(withHeaderRow && r === 0 ? "tableHeader" : "tableCell")
            )
          )
        )
        return editOutcome(insertContent(state, element("table", rowNodes), schema))
      }
    ),
    addRowBefore: ({ state, schema }) => {
      const loc = locateCell(state, schema)
      if (loc === null) {
        return null
      }
      const refRow = loc.table.content[loc.rowIndex]
      const colCount = refRow !== undefined && isElement(refRow) ? refRow.content.length : 1
      const newRow = element(
        "tableRow",
        Array.from({ length: colCount }, () => makeCell())
      )
      const nextTable = element(
        "table",
        [
          ...loc.table.content.slice(0, loc.rowIndex),
          newRow,
          ...loc.table.content.slice(loc.rowIndex)
        ],
        loc.table.attrs
      )
      const nextDoc = replaceAt(state.doc, loc.tablePath, [nextTable])
      return editOutcome(
        finishEdit(
          nextDoc,
          caret([...loc.tablePath, loc.rowIndex, loc.colIndex, 0], 0),
          null,
          schema
        )
      )
    },
    addRowAfter: ({ state, schema }) => {
      const loc = locateCell(state, schema)
      if (loc === null) {
        return null
      }
      const refRow = loc.table.content[loc.rowIndex]
      const colCount = refRow !== undefined && isElement(refRow) ? refRow.content.length : 1
      const newRow = element(
        "tableRow",
        Array.from({ length: colCount }, () => makeCell())
      )
      const nextTable = element(
        "table",
        [
          ...loc.table.content.slice(0, loc.rowIndex + 1),
          newRow,
          ...loc.table.content.slice(loc.rowIndex + 1)
        ],
        loc.table.attrs
      )
      const nextDoc = replaceAt(state.doc, loc.tablePath, [nextTable])
      return editOutcome(
        finishEdit(
          nextDoc,
          caret([...loc.tablePath, loc.rowIndex + 1, loc.colIndex, 0], 0),
          null,
          schema
        )
      )
    },
    deleteRow: ({ state, schema }) => {
      const loc = locateCell(state, schema)
      if (loc === null) {
        return null
      }
      if (loc.table.content.length <= 1) {
        return editOutcome(deleteNode(state, "table", schema))
      }
      const nextTable = mapTableRows(loc.table, (row, r) => (r === loc.rowIndex ? null : row))
      const nextDoc = replaceAt(state.doc, loc.tablePath, [nextTable])
      const targetRow = Math.min(loc.rowIndex, nextTable.content.length - 1)
      return editOutcome(
        finishEdit(nextDoc, caret([...loc.tablePath, targetRow, 0, 0], 0), null, schema)
      )
    },
    addColumnBefore: ({ state, schema }) => {
      const loc = locateCell(state, schema)
      if (loc === null) {
        return null
      }
      const nextTable = mapTableRows(loc.table, (row) => {
        const ref = row.content[loc.colIndex]
        const cellType =
          ref !== undefined && isElement(ref) && ref.type === "tableHeader"
            ? "tableHeader"
            : "tableCell"
        return element(
          "tableRow",
          [
            ...row.content.slice(0, loc.colIndex),
            makeCell(cellType),
            ...row.content.slice(loc.colIndex)
          ],
          row.attrs
        )
      })
      const nextDoc = replaceAt(state.doc, loc.tablePath, [nextTable])
      return editOutcome(
        finishEdit(
          nextDoc,
          caret([...loc.tablePath, loc.rowIndex, loc.colIndex, 0], 0),
          null,
          schema
        )
      )
    },
    addColumnAfter: ({ state, schema }) => {
      const loc = locateCell(state, schema)
      if (loc === null) {
        return null
      }
      const nextTable = mapTableRows(loc.table, (row) => {
        const ref = row.content[loc.colIndex]
        const cellType =
          ref !== undefined && isElement(ref) && ref.type === "tableHeader"
            ? "tableHeader"
            : "tableCell"
        return element(
          "tableRow",
          [
            ...row.content.slice(0, loc.colIndex + 1),
            makeCell(cellType),
            ...row.content.slice(loc.colIndex + 1)
          ],
          row.attrs
        )
      })
      const nextDoc = replaceAt(state.doc, loc.tablePath, [nextTable])
      return editOutcome(
        finishEdit(
          nextDoc,
          caret([...loc.tablePath, loc.rowIndex, loc.colIndex + 1, 0], 0),
          null,
          schema
        )
      )
    },
    deleteColumn: ({ state, schema }) => {
      const loc = locateCell(state, schema)
      if (loc === null) {
        return null
      }
      const firstRow = loc.table.content[0]
      if (firstRow !== undefined && isElement(firstRow) && firstRow.content.length <= 1) {
        return editOutcome(deleteNode(state, "table", schema))
      }
      const nextTable = mapTableRows(loc.table, (row) =>
        element(
          "tableRow",
          row.content.filter((_, c) => c !== loc.colIndex),
          row.attrs
        )
      )
      const nextDoc = replaceAt(state.doc, loc.tablePath, [nextTable])
      const targetCol = Math.max(0, loc.colIndex - 1)
      return editOutcome(
        finishEdit(nextDoc, caret([...loc.tablePath, loc.rowIndex, targetCol, 0], 0), null, schema)
      )
    },
    deleteTable: ({ state, schema }) => editOutcome(deleteNode(state, "table", schema)),
    toggleHeaderRow: ({ state, schema }) => {
      const loc = locateCell(state, schema)
      if (loc === null) {
        return null
      }
      const firstRow = loc.table.content[0]
      if (firstRow === undefined || !isElement(firstRow)) {
        return null
      }
      const allHeaders = firstRow.content.every((c) => isElement(c) && c.type === "tableHeader")
      const nextType = allHeaders ? "tableCell" : "tableHeader"
      const nextTable = mapTableRows(loc.table, (row, r) =>
        r === 0
          ? element(
              "tableRow",
              row.content.map((c) => (isElement(c) ? element(nextType, c.content, c.attrs) : c)),
              row.attrs
            )
          : row
      )
      return editOutcome(
        finishEdit(replaceAt(state.doc, loc.tablePath, [nextTable]), state.selection, null, schema)
      )
    },
    toggleHeaderColumn: ({ state, schema }) => {
      const loc = locateCell(state, schema)
      if (loc === null) {
        return null
      }
      const allHeaders = loc.table.content.every((r) => {
        if (!isElement(r)) {
          return false
        }
        const firstCell = r.content[0]
        return firstCell !== undefined && isElement(firstCell) && firstCell.type === "tableHeader"
      })
      const nextType = allHeaders ? "tableCell" : "tableHeader"
      const nextTable = mapTableRows(loc.table, (row) =>
        element(
          "tableRow",
          row.content.map((c, idx) =>
            idx === 0 && isElement(c) ? element(nextType, c.content, c.attrs) : c
          ),
          row.attrs
        )
      )
      return editOutcome(
        finishEdit(replaceAt(state.doc, loc.tablePath, [nextTable]), state.selection, null, schema)
      )
    },
    toggleHeaderCell: ({ state, schema }) => {
      const loc = locateCell(state, schema)
      if (loc === null) {
        return null
      }
      const cell = getNode(state.doc, loc.cellPath)
      if (cell === undefined || !isElement(cell)) {
        return null
      }
      const nextType = cell.type === "tableHeader" ? "tableCell" : "tableHeader"
      const nextDoc = replaceAt(state.doc, loc.cellPath, [
        element(nextType, cell.content, cell.attrs)
      ])
      return editOutcome(finishEdit(nextDoc, state.selection, null, schema))
    },
    mergeCells: ({ state, schema }) => {
      const loc = locateCell(state, schema)
      if (loc === null) {
        return null
      }
      const row = loc.table.content[loc.rowIndex]
      if (row === undefined || !isElement(row)) {
        return null
      }
      const curr = row.content[loc.colIndex]
      const next = row.content[loc.colIndex + 1]
      if (curr === undefined || next === undefined || !isElement(curr) || !isElement(next)) {
        return null
      }
      const colspan =
        (typeof curr.attrs.colspan === "number" ? curr.attrs.colspan : 1) +
        (typeof next.attrs.colspan === "number" ? next.attrs.colspan : 1)
      const merged = element(curr.type, [...curr.content, ...next.content], {
        ...curr.attrs,
        colspan
      })
      const nextRow = element(
        "tableRow",
        [...row.content.slice(0, loc.colIndex), merged, ...row.content.slice(loc.colIndex + 2)],
        row.attrs
      )
      const nextDoc = replaceAt(state.doc, loc.rowPath, [nextRow])
      return editOutcome(finishEdit(nextDoc, state.selection, null, schema))
    },
    splitCell: ({ state, schema }) => {
      const loc = locateCell(state, schema)
      if (loc === null) {
        return null
      }
      const row = loc.table.content[loc.rowIndex]
      if (row === undefined || !isElement(row)) {
        return null
      }
      const curr = row.content[loc.colIndex]
      if (curr === undefined || !isElement(curr)) {
        return null
      }
      const colspan = typeof curr.attrs.colspan === "number" ? curr.attrs.colspan : 1
      if (colspan <= 1) {
        return null
      }
      const first = element(curr.type, curr.content, { ...curr.attrs, colspan: 1 })
      const extras = Array.from({ length: colspan - 1 }, () =>
        makeCell(curr.type === "tableHeader" ? "tableHeader" : "tableCell")
      )
      const nextRow = element(
        "tableRow",
        [
          ...row.content.slice(0, loc.colIndex),
          first,
          ...extras,
          ...row.content.slice(loc.colIndex + 1)
        ],
        row.attrs
      )
      const nextDoc = replaceAt(state.doc, loc.rowPath, [nextRow])
      return editOutcome(finishEdit(nextDoc, state.selection, null, schema))
    },
    goToNextCell: ({ state, schema }) => {
      const loc = locateCell(state, schema)
      if (loc === null) {
        return null
      }
      const blocks = collectTextblocks(state.doc, schema.isTextblock)
      const idx = blocks.findIndex((b) => pathEqual(b.path, loc.here.block.path))
      const next = blocks[idx + 1]
      if (next === undefined) {
        return null
      }
      return editOutcome(
        finishEdit(state.doc, caret(next.path, lengthOf(next.node.content)), null, schema),
        "skip"
      )
    },
    goToPreviousCell: ({ state, schema }) => {
      const loc = locateCell(state, schema)
      if (loc === null) {
        return null
      }
      const blocks = collectTextblocks(state.doc, schema.isTextblock)
      const idx = blocks.findIndex((b) => pathEqual(b.path, loc.here.block.path))
      const prev = idx > 0 ? blocks[idx - 1] : undefined
      if (prev === undefined) {
        return null
      }
      return editOutcome(
        finishEdit(state.doc, caret(prev.path, lengthOf(prev.node.content)), null, schema),
        "skip"
      )
    }
  },
  parseHTML: [{ tag: "table", node: "table" }],
  renderHTML: (_node, { renderChildren }) => `<table><tbody>${renderChildren()}</tbody></table>`
})

/** Compound extension bundling `Table`, `TableRow`, `TableHeader`, and `TableCell`. */
export const TableKit: ExtensionShape = Extension.define({
  name: "tableKit",
  extensions: [Table, TableRow, TableHeader, TableCell]
})

// ---------------------------------------------------------------------------
// Mention & Suggestion Helper
// ---------------------------------------------------------------------------

export interface MentionOptions {
  readonly char?: string
}

export const createMention = (options: MentionOptions = {}): ExtensionShape => {
  const char = options.char ?? "@"
  return Node.define({
    name: "mention",
    group: "inline",
    options: { char },
    attributes: {
      id: { default: null },
      label: { default: null }
    },
    commands: {
      insertMention: withArgs(
        Schema.Struct({
          id: Schema.String,
          label: Schema.optionalKey(Schema.String)
        }),
        ({ state, schema }, { id, label }) => {
          const cleared = deleteSelection(state, schema)
          const blocks = collectTextblocks(cleared.doc, schema.isTextblock)
          const here = locate(blocks, cleared.selection.head)
          if (here === undefined) {
            return null
          }
          const mentionNode = element("mention", [], { id, label: label ?? id })
          const withMention = insertInlineNode(here.block.node.content, here.offset, mentionNode)
          const content = replaceRange(withMention, here.offset, here.offset, " ", [])
          const nextDoc = replaceAt(cleared.doc, here.block.path, [{ ...here.block.node, content }])
          return editOutcome(
            finishEdit(nextDoc, caret(here.block.path, here.offset + 1), null, schema)
          )
        }
      )
    },
    parseHTML: [
      {
        tag: 'span[data-type="mention"]',
        node: "mention",
        inline: true,
        priority: 60,
        getAttrs: (attrs) => {
          const id = attrs.get("data-id") ?? ""
          if (id === "") {
            return false
          }
          const label = attrs.get("data-label") ?? id
          return { id, label }
        }
      }
    ],
    renderHTML: (node, { escapeAttr, escapeText }) => {
      const id = String(node.attrs.id ?? "")
      const label = String(node.attrs.label ?? id)
      return `<span data-type="mention" data-id="${escapeAttr(id)}" data-label="${escapeAttr(label)}">${escapeText(`${char}${label}`)}</span>`
    }
  })
}

export const Mention: ExtensionShape = createMention()

export interface SuggestionMatch {
  readonly query: string
  readonly path: ReadonlyArray<number>
  readonly from: number
  readonly to: number
}

/** Detects an active `@mention` or `/slash` suggestion trigger before the caret. */
export const findSuggestionMatch = (
  schema: EditorSchema,
  state: EditorState,
  options: { readonly char: string; readonly allowSpaces?: boolean }
): SuggestionMatch | null => {
  const blocks = collectTextblocks(state.doc, schema.isTextblock)
  const here = locate(blocks, state.selection.head)
  if (here === undefined) {
    return null
  }
  const before = sliceChars(textOf(here.block.node.content), 0, here.offset)
  const escaped = Re.escape(options.char)
  const pattern =
    options.allowSpaces === true
      ? new RegExp(`(?:^|\\s)(${escaped}([^${escaped}]*))$`)
      : new RegExp(`(?:^|\\s)(${escaped}([^\\s${escaped}]*))$`)
  const match = pattern.exec(before)
  if (match === null || match[1] === undefined || match[2] === undefined) {
    return null
  }
  const triggerLen = charCount(match[1])
  return {
    query: match[2],
    path: here.block.path,
    from: here.offset - triggerLen,
    to: here.offset
  }
}

// ---------------------------------------------------------------------------
// Typography
// ---------------------------------------------------------------------------

const textReplaceRule = (find: RegExp, replacement: string): InputRule => ({
  find,
  apply: ({ edit, match, before, block, context }) => {
    const matched = match[0]
    if (matched === undefined || match.index === undefined) {
      return null
    }
    const startOffset = utf16ToCodePointOffset(before, match.index)
    const len = charCount(matched)
    const marks = marksBefore(block.node.content, startOffset + 1)
    const content = replaceRange(
      block.node.content,
      startOffset,
      startOffset + len,
      replacement,
      marks
    )
    const nextDoc = replaceAt(edit.doc, block.path, [{ ...block.node, content }])
    return finishEdit(
      nextDoc,
      caret(block.path, startOffset + charCount(replacement)),
      null,
      context
    )
  }
})

export const Typography: ExtensionShape = Extension.define({
  name: "typography",
  inputRules: [
    textReplaceRule(/--$/, "\u2014"),
    textReplaceRule(/\.\.\.$/, "\u2026"),
    textReplaceRule(/\(c\)$/i, "\u00A9"),
    textReplaceRule(/\(r\)$/i, "\u00AE"),
    textReplaceRule(/\(tm\)$/i, "\u2122"),
    textReplaceRule(/->$/, "\u2192"),
    textReplaceRule(/<-$/, "\u2190"),
    textReplaceRule(/!=$/, "\u2260"),
    textReplaceRule(/\+-$/, "\u00B1"),
    textReplaceRule(/<<$/, "\u00AB"),
    textReplaceRule(/>>$/, "\u00BB"),
    textReplaceRule(/1\/2$/, "\u00BD"),
    textReplaceRule(/1\/4$/, "\u00BC"),
    textReplaceRule(/3\/4$/, "\u00BE")
  ]
})

// ---------------------------------------------------------------------------
// CharacterCount (with hard limit enforcement)
// ---------------------------------------------------------------------------

export interface CharacterCountOptions {
  readonly limit?: number
}

export const createCharacterCount = (options: CharacterCountOptions = {}): ExtensionShape => {
  const limit = options.limit
  return Extension.define({
    name: "characterCount",
    options: limit === undefined ? {} : { limit },
    plugins:
      limit === undefined
        ? []
        : [
            {
              name: "characterCount",
              filterTransaction: (tr, _state, schema) => {
                if (!tr.docChanged) {
                  return true
                }
                const beforeCount = characterCount(tr.before.doc, schema)
                const afterCount = characterCount(tr.after.doc, schema)
                return afterCount <= limit || afterCount < beforeCount
              }
            }
          ]
  })
}

export const CharacterCount: ExtensionShape = createCharacterCount()

// ---------------------------------------------------------------------------
// Focus, Placeholder, InvisibleCharacters, UniqueID, TableOfContents
// ---------------------------------------------------------------------------

export interface FocusOptions {
  readonly className?: string
  readonly mode?: "all" | "deepest" | "shallowest"
}

export const createFocus = (options: FocusOptions = {}): ExtensionShape => {
  const className = options.className ?? "has-focus"
  const mode = options.mode ?? "all"
  return Extension.define({
    name: "focus",
    options: { className, mode },
    plugins: [
      {
        name: "focus",
        decorations: (state) => {
          const headPath = state.selection.nodePath ?? state.selection.head.path
          if (headPath.length === 0) {
            return []
          }
          if (mode === "deepest") {
            return [Decoration.Node({ path: headPath, className })]
          }
          if (mode === "shallowest") {
            return [Decoration.Node({ path: headPath.slice(0, 1), className })]
          }
          const decs: Array<Decoration> = []
          for (let len = 1; len <= headPath.length; len++) {
            decs.push(Decoration.Node({ path: headPath.slice(0, len), className }))
          }
          return decs
        }
      }
    ]
  })
}

export const Focus: ExtensionShape = createFocus()

export interface PlaceholderOptions {
  readonly emptyNodeClass?: string
}

export const createPlaceholder = (options: PlaceholderOptions = {}): ExtensionShape => {
  const emptyNodeClass = options.emptyNodeClass ?? "is-empty"
  return Extension.define({
    name: "placeholder",
    options: { emptyNodeClass },
    plugins: [
      {
        name: "placeholder",
        decorations: (state, schema) =>
          collectTextblocks(state.doc, schema.isTextblock)
            .filter((block) => lengthOf(block.node.content) === 0)
            .map((block) => Decoration.Node({ path: block.path, className: emptyNodeClass }))
      }
    ]
  })
}

export const Placeholder: ExtensionShape = createPlaceholder()

export const InvisibleCharacters: ExtensionShape = Extension.define({
  name: "invisibleCharacters",
  plugins: [
    {
      name: "invisibleCharacters",
      decorations: (state, schema) => {
        const decs: Array<Decoration> = []
        for (const block of collectTextblocks(state.doc, schema.isTextblock)) {
          const chars = Array.from(textOf(block.node.content))
          for (let i = 0; i < chars.length; i++) {
            if (chars[i] === " ") {
              decs.push(
                Decoration.Inline({
                  path: block.path,
                  from: i,
                  to: i + 1,
                  className: "is-invisible-space"
                })
              )
            } else if (chars[i] === "\n") {
              decs.push(
                Decoration.Widget({
                  path: block.path,
                  offset: i,
                  className: "is-invisible-break",
                  text: "\u21B5"
                })
              )
            }
          }
        }
        return decs
      }
    }
  ]
})

export interface UniqueIDOptions {
  readonly types?: ReadonlyArray<string>
  readonly attributeName?: string
  readonly generateID?: () => string
}

interface AssignIdsResult {
  readonly node: EditorNode
  readonly changed: boolean
}

export const createUniqueID = (options: UniqueIDOptions = {}): ExtensionShape => {
  const types = new Set(options.types ?? ["heading", "paragraph"])
  const attributeName = options.attributeName ?? "id"
  let counter = 0
  const nextId = options.generateID ?? (() => `node-${++counter}`)

  const generateFreshId = (seen: ReadonlySet<string>): string => {
    for (let attempt = 0; attempt < 10_000; attempt++) {
      const candidate = nextId()
      if (!seen.has(candidate)) {
        return candidate
      }
    }
    return `node-${++counter}`
  }

  const assignIds = (node: EditorNode, seen: Set<string>): AssignIdsResult => {
    if (isText(node)) {
      return { node, changed: false }
    }
    let changed = false
    let attrs = node.attrs
    if (types.has(node.type)) {
      const existing = attrs[attributeName]
      if (typeof existing !== "string" || existing === "" || seen.has(existing)) {
        const id = generateFreshId(seen)
        seen.add(id)
        attrs = { ...attrs, [attributeName]: id }
        changed = true
      } else {
        seen.add(existing)
      }
    }
    const content: Array<EditorNode> = []
    for (const child of node.content) {
      const res = assignIds(child, seen)
      if (res.changed) {
        changed = true
      }
      content.push(res.node)
    }
    return changed
      ? { node: element(node.type, content, attrs), changed: true }
      : { node, changed: false }
  }

  return Extension.define({
    name: "uniqueID",
    options: { types: [...types], attributeName },
    plugins: [
      {
        name: "uniqueID",
        appendTransaction: (tr, state) => {
          if (!tr.docChanged) {
            return null
          }
          const seen = new Set<string>()
          const res = assignIds(state.doc, seen)
          if (!res.changed || !isElement(res.node)) {
            return null
          }
          return { doc: res.node, selection: state.selection, storedMarks: state.storedMarks }
        }
      }
    ]
  })
}

export const UniqueID: ExtensionShape = createUniqueID()

export interface TableOfContentsItem {
  readonly id: string | null
  readonly level: number
  readonly text: string
  readonly path: ReadonlyArray<number>
}

/** Extracts a flat Table of Contents outline from all heading nodes in `doc`. */
export const getTableOfContents = (
  doc: ElementNode,
  schema?: Pick<EditorSchema, "isTextblock">
): ReadonlyArray<TableOfContentsItem> => {
  const isTextblock =
    schema?.isTextblock ??
    ((t: string) => t === "paragraph" || t === "heading" || t === "codeBlock")
  return collectTextblocks(doc, isTextblock)
    .filter((block) => block.node.type === "heading")
    .map((block) => ({
      id: typeof block.node.attrs.id === "string" ? block.node.attrs.id : null,
      level: headingLevel(block.node),
      text: textOf(block.node.content),
      path: block.path
    }))
}

export const TableOfContents: ExtensionShape = Extension.define({
  name: "tableOfContents",
  options: { levels: [1, 2, 3, 4, 5, 6] },
  storage: (opts) => ({ levels: opts.levels ?? [1, 2, 3, 4, 5, 6] })
})
