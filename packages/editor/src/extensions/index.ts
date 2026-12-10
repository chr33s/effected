/** Built-in extensions mirroring `@tiptap/starter-kit`. */

import { Effect, Result, Schema } from "effect"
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
import { DirectionSchema } from "../domain/edit.ts"
import type { InputRule } from "../domain/edit.ts"
import { fromHTML } from "../domain/html.ts"
import { isCollapsed, isSafeHref } from "../domain/node.ts"
import type { ElementNode } from "../domain/node.ts"
import {
  Extension,
  Mark,
  Node,
  Outcome,
  editOutcome,
  isActive,
  snapshot,
  withArgs
} from "../domain/runtime.ts"
import type { Command, Extension as ExtensionShape } from "../domain/runtime.ts"
import {
  AttrsSchema,
  HeadingLevelInputSchema,
  NodeSchema,
  PathSchema,
  PositionSchema
} from "../domain/schema.ts"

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

/** An optional key that decodes as `value` when it is missing. */
const withDefault = <S extends Schema.Top>(schema: S, value: S["Encoded"]) =>
  schema.pipe(Schema.withDecodingDefaultKey(Effect.succeed(value)))

const LevelArgs = Schema.Struct({
  level: withDefault(HeadingLevelInputSchema, 1)
})

/** Text, HTML, a node, or a list of nodes, as `insertContent` takes them. */
const ContentSchema = Schema.Union([Schema.String, NodeSchema, Schema.Array(NodeSchema)])

const TypedAttrsArgs = Schema.Struct({
  type: Schema.String,
  attrs: withDefault(AttrsSchema, {})
})

const RangeFields = { from: PositionSchema, to: PositionSchema }

/**
 * `setContent` takes one of a document, HTML or Tiptap JSON. The document is
 * decoded with the editor's own document Schema, which knows its node types.
 */
const SetContentArgs = Schema.Union([
  Schema.Struct({ doc: Schema.Unknown }),
  Schema.Struct({ html: Schema.String }),
  Schema.Struct({ json: Schema.fromJsonString(Schema.Unknown) })
])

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
    setHeading: withArgs(LevelArgs, ({ state, schema }, { level }) =>
      editOutcome(setTextblockType(state, "heading", { level }, schema))
    ),
    toggleHeading: withArgs(LevelArgs, ({ state, schema }, { level }) => {
      const active = isActive(schema, state, "heading", { level })
      return editOutcome(
        setTextblockType(state, active ? "paragraph" : "heading", active ? {} : { level }, schema)
      )
    })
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
    wrapInList: withArgs(
      Schema.Struct({
        type: withDefault(Schema.Literals(["bulletList", "orderedList"]), "bulletList")
      }),
      ({ state, schema }, { type }) => editOutcome(wrapInList(state, type, schema))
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
    setLink: withArgs(
      Schema.Struct({ href: withDefault(Schema.String, "") }),
      ({ state, schema }, args) => {
        const href = args.href.trim()
        if (href === "") {
          return editOutcome(unsetMark(state, "link", schema))
        }
        if (!isSafeHref(href)) {
          return null
        }
        return editOutcome(setMark(state, "link", { href }, schema))
      }
    ),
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
    insertText: withArgs(
      Schema.Struct({ text: Schema.String, paste: withDefault(Schema.Boolean, false) }),
      ({ state, schema }, { text, paste }) =>
        editOutcome(insertText(state, text, schema, { paste }))
    ),
    insertContent: withArgs(
      Schema.Struct({ content: ContentSchema }),
      ({ state, schema }, { content }) =>
        editOutcome(insertContent(state, content, schema, schema.parseHTMLOptions))
    ),
    insertContentAt: withArgs(
      Schema.Union([
        Schema.Struct({ position: PositionSchema, content: ContentSchema }),
        Schema.Struct({
          from: PositionSchema,
          to: Schema.optionalKey(PositionSchema),
          content: ContentSchema
        })
      ]),
      ({ state, schema }, args) => {
        const target =
          "position" in args ? args.position : { from: args.from, to: args.to ?? args.from }
        return editOutcome(
          insertContentAt(state, target, args.content, schema, schema.parseHTMLOptions)
        )
      }
    ),
    deleteSelection: ({ state, schema }) =>
      isCollapsed(state.selection) ? null : editOutcome(deleteSelection(state, schema)),
    deleteRange: withArgs(Schema.Struct(RangeFields), ({ state, schema }, range) =>
      editOutcome(deleteRange(state, range, schema))
    ),
    deleteNode: withArgs(Schema.Struct({ type: Schema.String }), ({ state, schema }, { type }) =>
      editOutcome(deleteNode(state, type, schema))
    ),
    cut: withArgs(
      Schema.Struct({ ...RangeFields, target: PositionSchema }),
      ({ state, schema }, { from, to, target }) =>
        editOutcome(cutRange(state, { from, to }, target, schema))
    ),
    clearContent: ({ state, schema }) => editOutcome(clearContent(state, schema)),
    deleteBackward: ({ state, schema }) => editOutcome(deleteBackward(state, schema)),
    deleteForward: ({ state, schema }) => editOutcome(deleteForward(state, schema)),
    deleteWordBackward: ({ state, schema }) => editOutcome(deleteWordBackward(state, schema)),
    deleteWordForward: ({ state, schema }) => editOutcome(deleteWordForward(state, schema)),
    splitBlock: ({ state, schema }) => editOutcome(splitBlock(state, schema)),
    selectAll: ({ state, schema }) => editOutcome(selectAll(state, schema), "skip"),
    setTextSelection: withArgs(
      Schema.Union([
        Schema.Struct({ position: PositionSchema }),
        Schema.Struct({ anchor: PositionSchema, head: Schema.optionalKey(PositionSchema) })
      ]),
      ({ state, schema }, args) => {
        const anchor = "position" in args ? args.position : args.anchor
        const head = "head" in args && args.head !== undefined ? args.head : anchor
        return editOutcome(setTextSelection(state, { anchor, head }, schema), "skip")
      }
    ),
    setNodeSelection: withArgs(Schema.Struct({ path: PathSchema }), ({ state, schema }, { path }) =>
      editOutcome(setNodeSelection(state, path, schema), "skip")
    ),
    updateAttributes: withArgs(
      Schema.Struct({ type: Schema.String, attrs: AttrsSchema }),
      ({ state, schema }, { type, attrs }) =>
        editOutcome(updateAttributes(state, type, attrs, schema))
    ),
    resetAttributes: withArgs(
      Schema.Struct({ type: Schema.String, keys: Schema.NonEmptyArray(Schema.String) }),
      ({ state, schema }, { type, keys }) => editOutcome(resetAttributes(state, type, keys, schema))
    ),
    extendMarkRange: withArgs(
      Schema.Struct({ type: Schema.String, attrs: Schema.optionalKey(AttrsSchema) }),
      ({ state, schema }, { type, attrs }) =>
        editOutcome(extendMarkRange(state, type, attrs, schema), "skip")
    ),
    joinBackward: ({ state, schema }) => editOutcome(joinBackward(state, schema)),
    joinForward: ({ state, schema }) => editOutcome(joinForward(state, schema)),
    lift: ({ state, schema }) => editOutcome(lift(state, schema)),
    wrapIn: withArgs(TypedAttrsArgs, ({ state, schema }, { type, attrs }) =>
      editOutcome(wrapIn(state, type, attrs, schema))
    ),
    toggleNode: withArgs(
      Schema.Struct({
        ...TypedAttrsArgs.fields,
        fallbackType: withDefault(Schema.String, "paragraph")
      }),
      ({ state, schema }, { type, fallbackType, attrs }) =>
        editOutcome(toggleNode(state, type, fallbackType, attrs, schema))
    ),
    insertHardBreak: ({ state, schema }) => editOutcome(insertHardBreak(state, schema)),
    clearNodes: ({ state, schema }) => editOutcome(clearNodes(state, schema)),
    unsetAllMarks: ({ state, schema }) => editOutcome(unsetAllMarks(state, schema)),
    setContent: withArgs(SetContentArgs, ({ state, schema }, args) => {
      const nextDoc: Result.Result<ElementNode, Schema.SchemaError> =
        "html" in args
          ? fromHTML(args.html, schema.parseHTMLOptions)
          : Schema.decodeUnknownResult(schema.documents.doc)("doc" in args ? args.doc : args.json)
      return Result.match(nextDoc, {
        onFailure: () => null,
        onSuccess: (decoded) => editOutcome(setContent(state, decoded, schema))
      })
    }),
    move: withArgs(
      Schema.Struct({ direction: DirectionSchema, shift: withDefault(Schema.Boolean, false) }),
      ({ state, schema }, { direction, shift }) =>
        editOutcome(moveSelection(state, direction, shift, schema), "skip")
    ),
    placeCaret: withArgs(
      Schema.Struct({
        ...PositionSchema.fields,
        shift: withDefault(Schema.Boolean, false)
      }),
      ({ state, schema }, { path, offset, shift }) =>
        editOutcome(setPoint(state, path, offset, shift, schema), "skip")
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

/** Builds the StarterKit extensions, with individual features disableable. */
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
