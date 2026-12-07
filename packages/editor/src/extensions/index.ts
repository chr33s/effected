/**
 * Built-in extensions mirroring `@tiptap/starter-kit`.
 * Each extension can be used individually or composed via `StarterKit` / `createStarterKit`.
 */

import {
  clearContent,
  cutRange,
  deleteNode,
  deleteRange,
  exitCode,
  extendMarkRange,
  insertContent,
  insertContentAt,
  joinBackward,
  joinForward,
  lift,
  resetAttributes,
  setNodeSelection,
  setTextSelection,
  splitListItem,
  toggleNode,
  updateAttributes,
  wrapIn,
  wrapInList
} from "../domain/commands.ts"
import {
  boldRule,
  bulletRule,
  clearNodes,
  codeRule,
  deleteBackward,
  deleteForward,
  deleteSelection,
  deleteWordBackward,
  deleteWordForward,
  headingRule,
  horizontalRuleRule,
  insertHardBreak,
  insertText,
  italicRule,
  liftList,
  moveSelection,
  orderedRule,
  quoteRule,
  selectAll,
  setContent,
  setHorizontalRule,
  setMark,
  setPoint,
  setTextblockType,
  setWrap,
  sinkListItem,
  splitBlock,
  starRule,
  strikeRule,
  toggleList,
  toggleMark,
  toggleWrap,
  unsetAllMarks,
  unsetMark,
  unsetWrap
} from "../domain/edit.ts"
import type { Direction, InputRule } from "../domain/edit.ts"
import { fromHTML } from "../domain/html.ts"
import { fromJSON, isCollapsed, isSafeHref } from "../domain/node.ts"
import type { Attrs, ElementNode, Position } from "../domain/node.ts"
import {
  Extension,
  Mark,
  Node,
  Outcome,
  editOutcome,
  isActive,
  snapshot
} from "../domain/runtime.ts"
import type { Args, ArgValue, Command, Extension as ExtensionShape } from "../domain/runtime.ts"

const asString = (value: ArgValue | undefined): string | undefined =>
  typeof value === "string" ? value : undefined

const asBool = (value: ArgValue | undefined): boolean => value === true || value === "true"

const asLevel = (args: Args): number => {
  const raw = args.level
  const parsed = typeof raw === "number" ? raw : Number(typeof raw === "string" ? raw : "1")
  return parsed >= 1 && parsed <= 6 ? parsed : 1
}

const asPath = (value: ArgValue | undefined): ReadonlyArray<number> => {
  if (Array.isArray(value) && value.every((v): v is number => typeof v === "number")) {
    return value
  }
  if (typeof value === "string") {
    return value
      .split(".")
      .filter((part) => part !== "")
      .map(Number)
  }
  return []
}

const isPosition = (value: ArgValue | undefined): value is Position =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  "path" in value &&
  "offset" in value

const asPosition = (
  pos: ArgValue | undefined,
  pathArg?: ArgValue,
  offsetArg?: ArgValue
): Position =>
  isPosition(pos)
    ? pos
    : {
        path: asPath(pathArg),
        offset: typeof offsetArg === "number" ? offsetArg : Number(offsetArg ?? "0")
      }

const isAttrs = (value: ArgValue | undefined): value is Attrs =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !("path" in value) &&
  !("content" in value)

const isElementNode = (value: ArgValue | undefined): value is ElementNode =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  "type" in value &&
  "content" in value

const asStringArray = (value: ArgValue | undefined): ReadonlyArray<string> => {
  if (Array.isArray(value) && value.every((v): v is string => typeof v === "string")) {
    return value
  }
  return typeof value === "string"
    ? value
        .split(",")
        .map((k) => k.trim())
        .filter((k) => k !== "")
    : []
}

const capitalize = (value: string): string => value.slice(0, 1).toUpperCase() + value.slice(1)

const markCommands = (type: string) => {
  const suffix = capitalize(type)
  const toggle: Command = ({ state, schema }) => editOutcome(toggleMark(state, type, {}, schema))
  const set: Command = ({ state, schema }) => editOutcome(setMark(state, type, {}, schema))
  const unset: Command = ({ state, schema }) => editOutcome(unsetMark(state, type, schema))
  return {
    [`toggle${suffix}`]: toggle,
    [`set${suffix}`]: set,
    [`unset${suffix}`]: unset
  }
}

const isDirection = (value: ArgValue | undefined): value is Direction =>
  value === "left" ||
  value === "right" ||
  value === "up" ||
  value === "down" ||
  value === "home" ||
  value === "end" ||
  value === "wordLeft" ||
  value === "wordRight" ||
  value === "docStart" ||
  value === "docEnd" ||
  value === "pageUp" ||
  value === "pageDown"

export const starterRules: ReadonlyArray<InputRule> = [
  headingRule(6),
  headingRule(5),
  headingRule(4),
  headingRule(3),
  headingRule(2),
  headingRule(1),
  bulletRule,
  starRule,
  orderedRule,
  quoteRule,
  horizontalRuleRule,
  boldRule,
  strikeRule,
  codeRule,
  italicRule
]

export const Document: ExtensionShape = Node.define({ name: "doc" })

export const Paragraph: ExtensionShape = Node.define({
  name: "paragraph",
  group: "textblock",
  commands: {
    setParagraph: ({ state, schema }) =>
      editOutcome(setTextblockType(state, "paragraph", {}, schema))
  }
})

export const Heading: ExtensionShape = Node.define({
  name: "heading",
  group: "textblock",
  commands: {
    setHeading: ({ state, schema, args }) =>
      editOutcome(setTextblockType(state, "heading", { level: asLevel(args) }, schema)),
    toggleHeading: ({ state, schema, args }) => {
      const next = asLevel(args)
      const active = isActive(schema, state, "heading", { level: next })
      return editOutcome(
        setTextblockType(
          state,
          active ? "paragraph" : "heading",
          active ? {} : { level: next },
          schema
        )
      )
    }
  },
  shortcuts: {
    "Mod-Alt-1": { command: "toggleHeading", args: { level: 1 } },
    "Mod-Alt-2": { command: "toggleHeading", args: { level: 2 } },
    "Mod-Alt-3": { command: "toggleHeading", args: { level: 3 } },
    "Mod-Alt-4": { command: "toggleHeading", args: { level: 4 } },
    "Mod-Alt-5": { command: "toggleHeading", args: { level: 5 } },
    "Mod-Alt-6": { command: "toggleHeading", args: { level: 6 } }
  }
})

export const Blockquote: ExtensionShape = Node.define({
  name: "blockquote",
  group: "block",
  commands: {
    setBlockquote: ({ state, schema }) => editOutcome(setWrap(state, "blockquote", schema)),
    unsetBlockquote: ({ state, schema }) => editOutcome(unsetWrap(state, "blockquote", schema)),
    toggleBlockquote: ({ state, schema }) => editOutcome(toggleWrap(state, "blockquote", schema))
  }
})

export const BulletList: ExtensionShape = Node.define({
  name: "bulletList",
  group: "block",
  commands: {
    toggleBulletList: ({ state, schema }) => editOutcome(toggleList(state, "bulletList", schema)),
    wrapInList: ({ state, schema, args }) =>
      editOutcome(
        wrapInList(state, args.type === "orderedList" ? "orderedList" : "bulletList", schema)
      )
  }
})

export const OrderedList: ExtensionShape = Node.define({
  name: "orderedList",
  group: "block",
  commands: {
    toggleOrderedList: ({ state, schema }) => editOutcome(toggleList(state, "orderedList", schema))
  }
})

export const ListItem: ExtensionShape = Node.define({
  name: "listItem",
  group: "block",
  commands: {
    sinkListItem: ({ state, schema }) => editOutcome(sinkListItem(state, schema)),
    liftListItem: ({ state, schema }) => editOutcome(liftList(state, schema)),
    splitListItem: ({ state, schema }) => editOutcome(splitListItem(state, schema))
  },
  shortcuts: {
    Tab: "sinkListItem",
    "Shift-Tab": "liftListItem"
  }
})

export const CodeBlock: ExtensionShape = Node.define({
  name: "codeBlock",
  group: "textblock",
  commands: {
    setCodeBlock: ({ state, schema }) =>
      editOutcome(setTextblockType(state, "codeBlock", {}, schema)),
    toggleCodeBlock: ({ state, schema }) =>
      editOutcome(
        setTextblockType(
          state,
          isActive(schema, state, "codeBlock") ? "paragraph" : "codeBlock",
          {},
          schema
        )
      ),
    exitCode: ({ state, schema }) => editOutcome(exitCode(state, schema))
  }
})

export const HorizontalRule: ExtensionShape = Node.define({
  name: "horizontalRule",
  group: "block",
  commands: {
    setHorizontalRule: ({ state, schema }) => editOutcome(setHorizontalRule(state, schema))
  }
})

export const Text: ExtensionShape = Node.define({ name: "text", group: "inline" })

export const Bold: ExtensionShape = Mark.define({
  name: "bold",
  rank: 3,
  commands: markCommands("bold"),
  shortcuts: { "Mod-b": "toggleBold" }
})

export const Italic: ExtensionShape = Mark.define({
  name: "italic",
  rank: 2,
  commands: markCommands("italic"),
  shortcuts: { "Mod-i": "toggleItalic" }
})

export const Underline: ExtensionShape = Mark.define({
  name: "underline",
  rank: 0,
  commands: markCommands("underline"),
  shortcuts: { "Mod-u": "toggleUnderline" }
})

export const Strike: ExtensionShape = Mark.define({
  name: "strike",
  rank: 1,
  commands: markCommands("strike"),
  shortcuts: { "Mod-Shift-s": "toggleStrike" }
})

export const Code: ExtensionShape = Mark.define({
  name: "code",
  rank: 4,
  excludes: ["_"],
  commands: markCommands("code"),
  shortcuts: { "Mod-e": "toggleCode" }
})

export const Link: ExtensionShape = Mark.define({
  name: "link",
  rank: 5,
  commands: {
    setLink: ({ state, schema, args }) => {
      const href = (asString(args.href) ?? "").trim()
      if (href === "") {
        return editOutcome(unsetMark(state, "link", schema))
      }
      if (!isSafeHref(href)) {
        return null
      }
      return editOutcome(setMark(state, "link", { href }, schema))
    },
    unsetLink: ({ state, schema }) => editOutcome(unsetMark(state, "link", schema))
  }
})

export const History: ExtensionShape = Extension.define({
  name: "history",
  commands: {
    undo: ({ state }) => {
      const previous = state.undo.at(-1)
      if (previous === undefined) {
        return null
      }
      return Outcome.Restore({
        state: {
          ...previous,
          undo: state.undo.slice(0, -1),
          redo: [...state.redo, snapshot(state)]
        }
      })
    },
    redo: ({ state }) => {
      const next = state.redo.at(-1)
      if (next === undefined) {
        return null
      }
      return Outcome.Restore({
        state: { ...next, undo: [...state.undo, snapshot(state)], redo: state.redo.slice(0, -1) }
      })
    }
  },
  shortcuts: {
    "Mod-z": "undo",
    "Mod-Shift-z": "redo",
    "Mod-y": "redo"
  }
})

export const Keymap: ExtensionShape = Extension.define({
  name: "keymap",
  commands: {
    insertText: ({ state, schema, args }) =>
      editOutcome(
        insertText(state, asString(args.text) ?? "", schema, { paste: asBool(args.paste) })
      ),
    insertContent: ({ state, schema, args }) => {
      const content = isElementNode(args.content) ? args.content : (asString(args.content) ?? "")
      return editOutcome(insertContent(state, content, schema, schema.parseHTMLOptions))
    },
    insertContentAt: ({ state, schema, args }) => {
      const from = asPosition(args.from ?? args.position, args.path, args.offset)
      const target = isPosition(args.to) ? { from, to: args.to } : from
      const content = isElementNode(args.content) ? args.content : (asString(args.content) ?? "")
      return editOutcome(insertContentAt(state, target, content, schema, schema.parseHTMLOptions))
    },
    deleteSelection: ({ state, schema }) =>
      isCollapsed(state.selection) ? null : editOutcome(deleteSelection(state, schema)),
    deleteRange: ({ state, schema, args }) =>
      isPosition(args.from) && isPosition(args.to)
        ? editOutcome(deleteRange(state, { from: args.from, to: args.to }, schema))
        : null,
    deleteNode: ({ state, schema, args }) => {
      const type = asString(args.type)
      return type === undefined ? null : editOutcome(deleteNode(state, type, schema))
    },
    cut: ({ state, schema, args }) =>
      isPosition(args.from) && isPosition(args.to) && isPosition(args.target)
        ? editOutcome(cutRange(state, { from: args.from, to: args.to }, args.target, schema))
        : null,
    clearContent: ({ state, schema }) => editOutcome(clearContent(state, schema)),
    deleteBackward: ({ state, schema }) => editOutcome(deleteBackward(state, schema)),
    deleteForward: ({ state, schema }) => editOutcome(deleteForward(state, schema)),
    deleteWordBackward: ({ state, schema }) => editOutcome(deleteWordBackward(state, schema)),
    deleteWordForward: ({ state, schema }) => editOutcome(deleteWordForward(state, schema)),
    splitBlock: ({ state, schema }) => editOutcome(splitBlock(state, schema)),
    selectAll: ({ state, schema }) => editOutcome(selectAll(state, schema), "skip"),
    setTextSelection: ({ state, schema, args }) => {
      const anchor = asPosition(args.anchor ?? args.position, args.path, args.offset)
      const head = isPosition(args.head) ? args.head : anchor
      return editOutcome(setTextSelection(state, { anchor, head }, schema), "skip")
    },
    setNodeSelection: ({ state, schema, args }) =>
      editOutcome(setNodeSelection(state, asPath(args.path), schema), "skip"),
    updateAttributes: ({ state, schema, args }) => {
      const type = asString(args.type)
      if (type === undefined || !isAttrs(args.attrs)) {
        return null
      }
      return editOutcome(updateAttributes(state, type, args.attrs, schema))
    },
    resetAttributes: ({ state, schema, args }) => {
      const type = asString(args.type)
      const keys = asStringArray(args.keys)
      return type === undefined || keys.length === 0
        ? null
        : editOutcome(resetAttributes(state, type, keys, schema))
    },
    extendMarkRange: ({ state, schema, args }) => {
      const type = asString(args.type)
      if (type === undefined) {
        return null
      }
      const attrs = isAttrs(args.attrs) ? args.attrs : undefined
      return editOutcome(extendMarkRange(state, type, attrs, schema), "skip")
    },
    joinBackward: ({ state, schema }) => editOutcome(joinBackward(state, schema)),
    joinForward: ({ state, schema }) => editOutcome(joinForward(state, schema)),
    lift: ({ state, schema }) => editOutcome(lift(state, schema)),
    wrapIn: ({ state, schema, args }) => {
      const type = asString(args.type)
      if (type === undefined) {
        return null
      }
      return editOutcome(wrapIn(state, type, isAttrs(args.attrs) ? args.attrs : {}, schema))
    },
    toggleNode: ({ state, schema, args }) => {
      const type = asString(args.type)
      if (type === undefined) {
        return null
      }
      return editOutcome(
        toggleNode(
          state,
          type,
          asString(args.fallbackType) ?? "paragraph",
          isAttrs(args.attrs) ? args.attrs : {},
          schema
        )
      )
    },
    insertHardBreak: ({ state, schema }) => editOutcome(insertHardBreak(state, schema)),
    clearNodes: ({ state, schema }) => editOutcome(clearNodes(state, schema)),
    unsetAllMarks: ({ state, schema }) => editOutcome(unsetAllMarks(state, schema)),
    setContent: ({ state, schema, args }) => {
      if (isElementNode(args.doc)) {
        return editOutcome(setContent(state, args.doc, schema))
      }
      const html = asString(args.html)
      if (html !== undefined) {
        return editOutcome(setContent(state, fromHTML(html, schema.parseHTMLOptions), schema))
      }
      const json = asString(args.json)
      if (json === undefined) {
        return null
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(json)
      } catch {
        return null
      }
      const nextDoc = fromJSON(parsed, { allowedTypes: schema.nodeTypes })
      return nextDoc === undefined ? null : editOutcome(setContent(state, nextDoc, schema))
    },
    move: ({ state, schema, args }) =>
      isDirection(args.direction)
        ? editOutcome(moveSelection(state, args.direction, asBool(args.shift), schema), "skip")
        : null,
    placeCaret: ({ state, schema, args }) =>
      editOutcome(
        setPoint(
          state,
          asPath(args.path),
          typeof args.offset === "number" ? args.offset : Number(args.offset ?? "0"),
          asBool(args.shift),
          schema
        ),
        "skip"
      )
  },
  shortcuts: {
    "Mod-a": "selectAll"
  },
  inputRules: starterRules
})

export interface StarterKitOptions {
  readonly heading?: boolean
  readonly blockquote?: boolean
  readonly bulletList?: boolean
  readonly orderedList?: boolean
  readonly codeBlock?: boolean
  readonly horizontalRule?: boolean
  readonly bold?: boolean
  readonly italic?: boolean
  readonly underline?: boolean
  readonly strike?: boolean
  readonly code?: boolean
  readonly link?: boolean
  readonly history?: boolean
  readonly inputRules?: boolean
}

/** Builds a configured list of StarterKit extensions, allowing individual features to be disabled. */
export const createStarterKit = (
  options: StarterKitOptions = {}
): ReadonlyArray<ExtensionShape> => {
  const extensions: Array<ExtensionShape> = [Document, Paragraph, Text]
  if (options.heading !== false) {
    extensions.push(Heading)
  }
  if (options.blockquote !== false) {
    extensions.push(Blockquote)
  }
  const hasList = options.bulletList !== false || options.orderedList !== false
  if (options.bulletList !== false) {
    extensions.push(BulletList)
  }
  if (options.orderedList !== false) {
    extensions.push(OrderedList)
  }
  if (hasList) {
    extensions.push(ListItem)
  }
  if (options.codeBlock !== false) {
    extensions.push(CodeBlock)
  }
  if (options.horizontalRule !== false) {
    extensions.push(HorizontalRule)
  }
  if (options.bold !== false) {
    extensions.push(Bold)
  }
  if (options.italic !== false) {
    extensions.push(Italic)
  }
  if (options.underline !== false) {
    extensions.push(Underline)
  }
  if (options.strike !== false) {
    extensions.push(Strike)
  }
  if (options.code !== false) {
    extensions.push(Code)
  }
  if (options.link !== false) {
    extensions.push(Link)
  }
  if (options.history !== false) {
    extensions.push(History)
  }
  extensions.push(
    options.inputRules === false
      ? Extension.define({
          name: Keymap.name,
          priority: Keymap.priority,
          commands: Keymap.commands,
          shortcuts: { "Mod-a": "selectAll" }
        })
      : Keymap
  )
  return extensions
}

export const StarterKit: ReadonlyArray<ExtensionShape> = createStarterKit()
