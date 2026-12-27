/** Built-in extensions mirroring `@tiptap/starter-kit`. */

import { Effect, Option, Predicate, Result, Schema } from "effect"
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
import type { InsertableContent } from "../domain/commands.ts"
import {
  autolinkRule,
  boldRule,
  boldUnderscoreRule,
  bulletRule,
  clearNodes,
  codeBlockFenceRule,
  codeRule,
  createParagraphNear,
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
  italicUnderscoreRule,
  joinDown,
  joinUp,
  liftEmptyBlock,
  liftList,
  moveSelection,
  newlineInCode,
  orderedRule,
  plusRule,
  quoteRule,
  selectAll,
  selectParentNode,
  selectTextblockEnd,
  selectTextblockStart,
  setContent,
  setHorizontalRule,
  setMark,
  setPoint,
  setTextblockType,
  setWrap,
  sinkListItem,
  splitBlock,
  splitBlockKeepMarks,
  starRule,
  strikeRule,
  toggleList,
  toggleMark,
  toggleWrap,
  unsetAllMarks,
  unsetMark,
  DirectionSchema,
  unsetWrap
} from "../domain/edit.ts"
import type { InputRule } from "../domain/edit.ts"
import { fromHTML } from "../domain/html.ts"
import { element, isCollapsed, isElement, isSafeHref } from "../domain/node.ts"
import type { ElementNode } from "../domain/node.ts"
import {
  Decoration,
  Extension,
  Mark,
  Node,
  Outcome,
  editOutcome,
  isActive,
  snapshot,
  withArgs
} from "../domain/runtime.ts"
import type {
  Command,
  EditorSchema,
  ExtensionOptions,
  Extension as ExtensionShape
} from "../domain/runtime.ts"
import {
  AttrsSchema,
  HeadingLevelInputSchema,
  HeadingLevelSchema,
  PathSchema,
  PositionSchema
} from "../domain/schema.ts"
import type { HeadingLevel } from "../domain/schema.ts"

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

/**
 * Decodes the text, HTML, node, or list of nodes `insertContent` takes. Nodes decode with
 * the editor's own document Schema, which knows its node types. Returns `null` for others.
 */
const decodeContent = (content: unknown, schema: EditorSchema): InsertableContent | null => {
  if (Predicate.isString(content)) {
    return content
  }
  const decode = Schema.decodeUnknownResult(schema.documents.node)
  const decoded: Result.Result<InsertableContent, Schema.SchemaError> = Array.isArray(content)
    ? Result.all(content.map((node) => decode(node)))
    : decode(content)
  return Result.getOrElse(decoded, () => null)
}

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

/** The StarterKit's input rules besides the extension-owned heading, codeBlock, and link rules. */
export const starterRules: ReadonlyArray<InputRule> = [
  bulletRule,
  starRule,
  plusRule,
  orderedRule,
  quoteRule,
  horizontalRuleRule,
  boldRule,
  boldUnderscoreRule,
  strikeRule,
  codeRule,
  italicRule,
  italicUnderscoreRule
]

export const Document: ExtensionShape = Node.define({ name: "doc" })

export const Paragraph: ExtensionShape = Node.define({
  name: "paragraph",
  group: "textblock",
  commands: {
    setParagraph: ({ state, schema }) =>
      editOutcome(setTextblockType(state, "paragraph", {}, schema))
  },
  shortcuts: {
    "Mod-Alt-0": "setParagraph"
  }
})

const headingLevels: ReadonlyArray<HeadingLevel> = [1, 2, 3, 4, 5, 6]

const decodeLevels = Schema.decodeUnknownOption(Schema.Array(HeadingLevelSchema))

/** Whether the Heading extension's `levels` option allows `level`. */
const allowsLevel = (options: ExtensionOptions, level: HeadingLevel): boolean =>
  Option.match(decodeLevels(options.levels), {
    onNone: () => true,
    onSome: (levels) => levels.includes(level)
  })

export interface HeadingOptions {
  /** The heading levels the editor writes. Defaults to 1 through 6. */
  readonly levels?: ReadonlyArray<HeadingLevel>
  /** Whether `# ` through `###### ` turn a paragraph into a heading. Defaults to `true`. */
  readonly inputRules?: boolean
}

/**
 * Builds the heading node for `levels`: its commands refuse other levels, it has a
 * `Mod-Alt-<level>` shortcut and a `#` input rule for each level, and pasted HTML
 * headings of other levels become paragraphs, as with Tiptap's `Heading.configure({ levels })`.
 */
export const createHeading = (options: HeadingOptions = {}): ExtensionShape => {
  const levels = (options.levels ?? headingLevels).toSorted((left, right) => left - right)
  return Node.define({
    name: "heading",
    group: "textblock",
    options: { levels },
    commands: {
      setHeading: withArgs(LevelArgs, ({ state, schema, options }, { level }) =>
        allowsLevel(options, level)
          ? editOutcome(setTextblockType(state, "heading", { level }, schema))
          : null
      ),
      toggleHeading: withArgs(LevelArgs, ({ state, schema, options }, { level }) => {
        if (!allowsLevel(options, level)) {
          return null
        }
        const active = isActive(schema, state, "heading", { level })
        return editOutcome(
          setTextblockType(state, active ? "paragraph" : "heading", active ? {} : { level }, schema)
        )
      })
    },
    shortcuts: Object.fromEntries(
      levels.map((level) => [`Mod-Alt-${level}`, { command: "toggleHeading", args: { level } }])
    ),
    inputRules: options.inputRules === false ? [] : levels.toReversed().map(headingRule),
    parseHTML: headingLevels.flatMap((level) =>
      levels.includes(level) ? [] : [{ tag: `h${level}`, node: "paragraph" }]
    )
  })
}

export const Heading: ExtensionShape = createHeading()

export const Blockquote: ExtensionShape = Node.define({
  name: "blockquote",
  group: "block",
  commands: {
    setBlockquote: ({ state, schema }) => editOutcome(setWrap(state, "blockquote", schema)),
    unsetBlockquote: ({ state, schema }) => editOutcome(unsetWrap(state, "blockquote", schema)),
    toggleBlockquote: ({ state, schema }) => editOutcome(toggleWrap(state, "blockquote", schema))
  },
  shortcuts: {
    "Mod-Shift-b": "toggleBlockquote"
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
  },
  shortcuts: {
    "Mod-Shift-8": "toggleBulletList"
  }
})

export const OrderedList: ExtensionShape = Node.define({
  name: "orderedList",
  group: "block",
  attributes: {
    start: { default: 1 }
  },
  commands: {
    toggleOrderedList: ({ state, schema }) => editOutcome(toggleList(state, "orderedList", schema))
  },
  shortcuts: {
    "Mod-Shift-7": "toggleOrderedList"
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

const CodeBlockArgs = Schema.Struct({
  language: Schema.optionalKey(Schema.String)
})

export const CodeBlock: ExtensionShape = Node.define({
  name: "codeBlock",
  group: "textblock",
  attributes: {
    language: { default: null }
  },
  commands: {
    setCodeBlock: withArgs(CodeBlockArgs, ({ state, schema }, { language }) =>
      editOutcome(
        setTextblockType(
          state,
          "codeBlock",
          language !== undefined && language !== "" ? { language } : {},
          schema
        )
      )
    ),
    toggleCodeBlock: withArgs(CodeBlockArgs, ({ state, schema }, { language }) =>
      editOutcome(
        setTextblockType(
          state,
          isActive(schema, state, "codeBlock") ? "paragraph" : "codeBlock",
          !isActive(schema, state, "codeBlock") && language !== undefined && language !== ""
            ? { language }
            : {},
          schema
        )
      )
    ),
    exitCode: ({ state, schema }) => editOutcome(exitCode(state, schema))
  },
  shortcuts: {
    "Mod-Alt-c": "toggleCodeBlock"
  },
  inputRules: [codeBlockFenceRule]
})

export const HorizontalRule: ExtensionShape = Node.define({
  name: "horizontalRule",
  group: "block",
  commands: {
    setHorizontalRule: ({ state, schema }) => editOutcome(setHorizontalRule(state, schema))
  }
})

export const HardBreak: ExtensionShape = Node.define({
  name: "hardBreak",
  group: "inline",
  commands: {
    setHardBreak: ({ state, schema }) => editOutcome(insertHardBreak(state, schema)),
    insertHardBreak: ({ state, schema }) => editOutcome(insertHardBreak(state, schema))
  },
  shortcuts: {
    "Shift-Enter": "setHardBreak"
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

const LinkArgs = Schema.Struct({
  href: withDefault(Schema.String, ""),
  target: Schema.optionalKey(Schema.String),
  rel: Schema.optionalKey(Schema.String),
  class: Schema.optionalKey(Schema.String)
})

export interface LinkOptions {
  readonly openOnClick?: boolean
  readonly autolink?: boolean
  readonly defaultProtocol?: string
  readonly target?: string
  readonly rel?: string
}

const buildLinkAttrs = (
  href: string,
  args: {
    readonly target?: string | undefined
    readonly rel?: string | undefined
    readonly class?: string | undefined
  }
) => {
  const entries: Array<readonly [string, string]> = [["href", href]]
  if (args.target !== undefined) {
    entries.push(["target", args.target])
  }
  if (args.rel !== undefined) {
    entries.push(["rel", args.rel])
  }
  if (args.class !== undefined) {
    entries.push(["class", args.class])
  }
  return Object.fromEntries(entries)
}

export const createLink = (options: LinkOptions = {}): ExtensionShape => {
  const autolink = options.autolink ?? true
  const linkOptions: Record<string, string | boolean> = {}
  linkOptions.openOnClick = options.openOnClick ?? false
  linkOptions.autolink = autolink
  linkOptions.defaultProtocol = options.defaultProtocol ?? "https"
  if (options.target !== undefined) {
    linkOptions.target = options.target
  }
  if (options.rel !== undefined) {
    linkOptions.rel = options.rel
  }
  return Mark.define({
    name: "link",
    rank: 5,
    inclusive: false,
    options: linkOptions,
    inputRules: autolink ? [autolinkRule] : [],
    commands: {
      setLink: withArgs(LinkArgs, ({ state, schema }, args) => {
        const href = args.href.trim()
        if (href === "") {
          return editOutcome(unsetMark(state, "link", schema))
        }
        if (!isSafeHref(href)) {
          return null
        }
        return editOutcome(setMark(state, "link", buildLinkAttrs(href, args), schema))
      }),
      toggleLink: withArgs(LinkArgs, ({ state, schema }, args) => {
        if (isActive(schema, state, "link")) {
          return editOutcome(unsetMark(state, "link", schema))
        }
        const href = args.href.trim()
        if (href === "" || !isSafeHref(href)) {
          return null
        }
        return editOutcome(setMark(state, "link", buildLinkAttrs(href, args), schema))
      }),
      unsetLink: ({ state, schema }) => editOutcome(unsetMark(state, "link", schema))
    }
  })
}

export const Link: ExtensionShape = createLink()

export interface TrailingNodeOptions {
  /** Block type to append at the end of the document. Defaults to `"paragraph"`. */
  readonly node?: string
  /** Block types that do not require a trailing node after them. Defaults to `["paragraph"]`. */
  readonly notAfter?: ReadonlyArray<string>
}

/** Ensures a trailing paragraph exists when the document ends with a block outside `notAfter`. */
export const createTrailingNode = (options: TrailingNodeOptions = {}): ExtensionShape => {
  const nodeType = options.node ?? "paragraph"
  const notAfter = new Set(options.notAfter ?? ["paragraph"])
  return Extension.define({
    name: "trailingNode",
    options: { node: nodeType, notAfter: [...notAfter] },
    plugins: [
      {
        name: "trailingNode",
        appendTransaction: (tr, state) => {
          if (!tr.docChanged) {
            return null
          }
          const last = state.doc.content.at(-1)
          if (last === undefined || (isElement(last) && notAfter.has(last.type))) {
            return null
          }
          const nextDoc: ElementNode = {
            ...state.doc,
            content: [...state.doc.content, element(nodeType)]
          }
          return { doc: nextDoc, selection: state.selection, storedMarks: state.storedMarks }
        }
      }
    ]
  })
}

export const TrailingNode: ExtensionShape = createTrailingNode()

/** Provides gap-cursor navigation/insertion around non-textblock void nodes like `horizontalRule`. */
export const Gapcursor: ExtensionShape = Extension.define({
  name: "gapcursor",
  commands: {
    insertGapParagraph: ({ state, schema }) => editOutcome(createParagraphNear(state, schema))
  },
  plugins: [
    {
      name: "gapcursor",
      decorations: (state) =>
        state.selection.nodePath !== undefined
          ? [Decoration.Node({ path: state.selection.nodePath, className: "is-gapcursor" })]
          : []
    }
  ]
})

export interface DropcursorOptions {
  readonly class?: string
  readonly color?: string
  readonly width?: number
}

/** Adds visual dropcursor configuration and decoration hook for drag-and-drop. */
export const createDropcursor = (options: DropcursorOptions = {}): ExtensionShape =>
  Extension.define({
    name: "dropcursor",
    options: {
      class: options.class ?? "effected-editor-dropcursor",
      color: options.color ?? "currentColor",
      width: options.width ?? 2
    }
  })

export const Dropcursor: ExtensionShape = createDropcursor()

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
      Schema.Struct({ content: Schema.Unknown }),
      ({ state, schema }, args) => {
        const content = decodeContent(args.content, schema)
        return content === null
          ? null
          : editOutcome(insertContent(state, content, schema, schema.parseHTMLOptions))
      }
    ),
    insertContentAt: withArgs(
      Schema.Union([
        Schema.Struct({ position: PositionSchema, content: Schema.Unknown }),
        Schema.Struct({
          from: PositionSchema,
          to: Schema.optionalKey(PositionSchema),
          content: Schema.Unknown
        })
      ]),
      ({ state, schema }, args) => {
        const content = decodeContent(args.content, schema)
        if (content === null) {
          return null
        }
        const target =
          "position" in args ? args.position : { from: args.from, to: args.to ?? args.from }
        return editOutcome(insertContentAt(state, target, content, schema, schema.parseHTMLOptions))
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
    joinUp: ({ state, schema }) => editOutcome(joinUp(state, schema)),
    joinDown: ({ state, schema }) => editOutcome(joinDown(state, schema)),
    lift: ({ state, schema }) => editOutcome(lift(state, schema)),
    liftEmptyBlock: ({ state, schema }) => editOutcome(liftEmptyBlock(state, schema)),
    newlineInCode: ({ state, schema }) => editOutcome(newlineInCode(state, schema)),
    splitBlockKeepMarks: ({ state, schema }) => editOutcome(splitBlockKeepMarks(state, schema)),
    createParagraphNear: ({ state, schema }) => editOutcome(createParagraphNear(state, schema)),
    selectTextblockStart: ({ state, schema }) =>
      editOutcome(selectTextblockStart(state, schema), "skip"),
    selectTextblockEnd: ({ state, schema }) =>
      editOutcome(selectTextblockEnd(state, schema), "skip"),
    selectParentNode: ({ state, schema }) => editOutcome(selectParentNode(state, schema), "skip"),
    setNode: withArgs(TypedAttrsArgs, ({ state, schema }, { type, attrs }) =>
      editOutcome(setTextblockType(state, type, attrs, schema))
    ),
    toggleWrap: withArgs(Schema.Struct({ type: Schema.String }), ({ state, schema }, { type }) =>
      editOutcome(toggleWrap(state, type, schema))
    ),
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
  /** `false` leaves headings out; `{ levels }` limits them, as `createHeading` does. */
  readonly heading?: boolean | Omit<HeadingOptions, "inputRules">
  readonly blockquote?: boolean
  readonly bulletList?: boolean
  readonly orderedList?: boolean
  readonly codeBlock?: boolean
  readonly horizontalRule?: boolean
  readonly hardBreak?: boolean
  readonly bold?: boolean
  readonly italic?: boolean
  readonly underline?: boolean
  readonly strike?: boolean
  readonly code?: boolean
  readonly link?: boolean | LinkOptions
  readonly history?: boolean
  readonly trailingNode?: boolean | TrailingNodeOptions
  readonly gapcursor?: boolean
  readonly dropcursor?: boolean | DropcursorOptions
  readonly inputRules?: boolean
}

/** Builds the StarterKit extensions, with individual features disableable or configurable. */
export const createStarterKit = (
  options: StarterKitOptions = {}
): ReadonlyArray<ExtensionShape> => {
  const extensions: Array<ExtensionShape> = [Document, Paragraph, Text]
  if (options.heading !== false) {
    const heading = options.heading === true ? {} : (options.heading ?? {})
    extensions.push(
      options.inputRules === false || heading.levels !== undefined
        ? createHeading({ ...heading, inputRules: options.inputRules !== false })
        : Heading
    )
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
    extensions.push(
      options.inputRules === false
        ? Node.define({
            name: CodeBlock.name,
            group: "textblock",
            attributes: CodeBlock.attributes ?? {},
            commands: CodeBlock.commands,
            shortcuts: { "Mod-Alt-c": "toggleCodeBlock" }
          })
        : CodeBlock
    )
  }
  if (options.horizontalRule !== false) {
    extensions.push(HorizontalRule)
  }
  if (options.hardBreak !== false) {
    extensions.push(HardBreak)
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
    const linkOpts = typeof options.link === "object" ? options.link : {}
    extensions.push(
      options.inputRules === false
        ? createLink({ ...linkOpts, autolink: false })
        : typeof options.link === "object"
          ? createLink(linkOpts)
          : Link
    )
  }
  if (options.history !== false) {
    extensions.push(History)
  }
  if (options.trailingNode !== undefined && options.trailingNode !== false) {
    extensions.push(
      typeof options.trailingNode === "object"
        ? createTrailingNode(options.trailingNode)
        : TrailingNode
    )
  }
  if (options.gapcursor !== false) {
    extensions.push(Gapcursor)
  }
  if (options.dropcursor !== false) {
    extensions.push(
      typeof options.dropcursor === "object" ? createDropcursor(options.dropcursor) : Dropcursor
    )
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

export {
  BackgroundColor,
  CharacterCount,
  Color,
  Details,
  DetailsContent,
  DetailsSummary,
  Focus,
  FontFamily,
  FontSize,
  Highlight,
  Image,
  InvisibleCharacters,
  Mention,
  Placeholder,
  Subscript,
  Superscript,
  Table,
  TableCell,
  TableHeader,
  TableKit,
  TableOfContents,
  TableRow,
  TaskItem,
  TaskList,
  TextAlign,
  TextStyle,
  Typography,
  UniqueID,
  YouTube,
  createCharacterCount,
  createFocus,
  createHighlight,
  createMention,
  createPlaceholder,
  createTextAlign,
  createUniqueID,
  extractYoutubeEmbedUrl,
  findSuggestionMatch,
  getTableOfContents
} from "./official.ts"
export type {
  Alignment,
  CharacterCountOptions,
  FocusOptions,
  HighlightOptions,
  MentionOptions,
  PlaceholderOptions,
  SuggestionMatch,
  TableOfContentsItem,
  TextAlignOptions,
  UniqueIDOptions
} from "./official.ts"
