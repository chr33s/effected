/**
 * The editor runtime: resolves extensions into an `EditorSchema`, dispatches
 * single or chained commands with atomic undo/redo history, runs plugins
 * (`filterTransaction`, `appendTransaction`, `decorations`), and answers queries
 * (`can`, `isActive`, `getAttributes`).
 */

import { Data, Result, Schema } from "effect"
import type { EditContext, InputRule } from "./edit.ts"
import { fromHTML, toHTML } from "./html.ts"
import type {
  FromHTMLOptions,
  MarkHTMLRenderer,
  NodeHTMLRenderer,
  ParseHTMLRule,
  ToHTMLOptions
} from "./html.ts"
import {
  atomsOf,
  attrsMatch,
  caret,
  charCount,
  collectTextblocks,
  contentFromAtoms,
  defaultMarkRank,
  doc,
  element,
  emptyDoc,
  findAncestor,
  getNode,
  hasMark,
  isCollapsed,
  isElement,
  lengthOf,
  locate,
  marksBefore,
  nodesEqual,
  pathEqual,
  selectedRanges,
  selectionsEqual,
  sliceChars,
  storedMarksEqual,
  textOf
} from "./node.ts"
import type {
  AttrQuery,
  AttrValue,
  Attrs,
  BlockType,
  Edit,
  ElementNode,
  Node as EditorNode,
  Selection
} from "./node.ts"
import { decodeDoc, defaultMaxDepth, documentSchemas } from "./schema.ts"
import type { DocumentSchemas, EditorState, JSONElementNode, Snapshot } from "./schema.ts"

export type { EditorState, Snapshot } from "./schema.ts"

/**
 * A command's arguments: plain JSON data, such as a toolbar's strings, a
 * position, or a document. A command decodes the ones it reads with a Schema
 * (see `withArgs`), so a value of the wrong shape makes it not apply.
 */
export type Args = Schema.JsonObject

export type Outcome = Data.TaggedEnum<{
  Edit: { readonly edit: Edit; readonly history: "record" | "skip" }
  Restore: { readonly state: EditorState }
}>

/** Constructors for command outcomes, e.g. `Outcome.Restore({ state })`. */
export const Outcome = Data.taggedEnum<Outcome>()

const isRestore = Outcome.$is("Restore")

export interface CommandContext {
  readonly state: EditorState
  readonly schema: EditorSchema
  readonly args: Args
  /** The options of the extension that registered the command, after `configure`. */
  readonly options: ExtensionOptions
}

export type Command = (context: CommandContext) => Outcome | null

/**
 * Builds a command whose `args` decode with `schema`. When they don't
 * decode, the command does not apply and returns `null`.
 */
export const withArgs = <S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  run: (context: CommandContext, args: S["Type"]) => Outcome | null
): Command => {
  const decode = Schema.decodeUnknownResult(schema)
  return (context) =>
    Result.match(decode(context.args), {
      onFailure: () => null,
      onSuccess: (args) => run(context, args)
    })
}

/** A command in an `EditorSchema`, with the options of the extension that registered it. */
export interface RegisteredCommand {
  readonly extension: string
  readonly options: ExtensionOptions
  readonly run: Command
}

export interface Shortcut {
  readonly key: string
  readonly mod: boolean
  readonly shift: boolean
  readonly alt: boolean
  readonly command: string
  readonly args: Args
}

export type ShortcutTarget = string | { readonly command: string; readonly args?: Args }

export interface Transaction {
  readonly before: EditorState
  readonly after: EditorState
  readonly command: string
  readonly args: Args
  readonly docChanged: boolean
  readonly selectionChanged: boolean
}

export type Decoration = Data.TaggedEnum<{
  Inline: {
    readonly path: ReadonlyArray<number>
    readonly from: number
    readonly to: number
    readonly className?: string
  }
  Node: {
    readonly path: ReadonlyArray<number>
    readonly className?: string
  }
  Widget: {
    readonly path: ReadonlyArray<number>
    readonly offset: number
    readonly className?: string
    readonly text?: string
  }
}>

/** Constructors for plugin decorations, e.g. `Decoration.Node({ path, className })`. */
export const Decoration = Data.taggedEnum<Decoration>()

export interface EditorPlugin {
  readonly name: string
  readonly filterTransaction?: (
    transaction: Transaction,
    state: EditorState,
    schema: EditorSchema
  ) => boolean
  readonly appendTransaction?: (
    transaction: Transaction,
    state: EditorState,
    schema: EditorSchema
  ) => Edit | null
  readonly decorations?: (state: EditorState, schema: EditorSchema) => ReadonlyArray<Decoration>
}

export type ExtensionValue =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<ExtensionValue>
  | { readonly [key: string]: ExtensionValue }

export type ExtensionOptions = Readonly<Record<string, ExtensionValue>>

/** Declarative attribute specification for a node, mark, or global attribute extension. */
export interface AttributeSpec {
  readonly default?: AttrValue
  readonly keepOnSplit?: boolean
  readonly parseHTML?: (attrs: ReadonlyMap<string, string>) => AttrValue | undefined
  readonly renderHTML?: (attrs: Attrs) => Readonly<Record<string, string | undefined>>
}

/** Applies a set of attributes across multiple node or mark types (e.g. `TextAlign`). */
export interface GlobalAttributeSpec {
  readonly types: ReadonlyArray<string>
  readonly attributes: Readonly<Record<string, AttributeSpec>>
}

export interface Extension {
  readonly name: string
  readonly kind: "node" | "mark" | "extension"
  readonly priority: number
  readonly group?: "textblock" | "block" | "inline"
  readonly rank?: number
  readonly excludes?: ReadonlyArray<string>
  readonly inclusive?: boolean
  readonly options: ExtensionOptions
  readonly storage?: (options: ExtensionOptions) => ExtensionValue
  readonly attributes?: Readonly<Record<string, AttributeSpec>>
  readonly globalAttributes?: ReadonlyArray<GlobalAttributeSpec>
  readonly HTMLAttributes?: Readonly<Record<string, string>>
  readonly extensions?: ReadonlyArray<Extension>
  readonly commands: Readonly<Record<string, Command>>
  readonly shortcuts: ReadonlyArray<Shortcut>
  readonly inputRules: ReadonlyArray<InputRule>
  readonly pasteRules: ReadonlyArray<InputRule>
  readonly parseHTML: ReadonlyArray<ParseHTMLRule>
  readonly plugins: ReadonlyArray<EditorPlugin>
  readonly renderNodeHTML?: NodeHTMLRenderer
  readonly renderMarkHTML?: MarkHTMLRenderer
  readonly onTransaction?: (transaction: Transaction, state: EditorState) => void
  readonly configure: (options: ExtensionOptions) => Extension
  readonly extend: (overrides: Partial<NodeConfig & MarkConfig>) => Extension
}

export interface EditorSchema extends EditContext {
  readonly commands: ReadonlyMap<string, RegisteredCommand>
  readonly shortcuts: ReadonlyArray<Shortcut>
  readonly nodeTypes: ReadonlySet<string>
  readonly markTypes: ReadonlySet<string>
  readonly markRank: (type: string) => number
  readonly markExcludes: (type: string) => ReadonlySet<string>
  readonly markInclusive: (type: string) => boolean
  readonly attributes: ReadonlyMap<string, Readonly<Record<string, AttributeSpec>>>
  readonly plugins: ReadonlyArray<EditorPlugin>
  readonly storage: ReadonlyMap<string, ExtensionValue>
  readonly historyLimit: number
  readonly htmlOptions: ToHTMLOptions
  readonly parseHTMLOptions: FromHTMLOptions
  /** Document codecs that accept the built-in nodes and the node types of these extensions. */
  readonly documents: DocumentSchemas
  readonly onTransactionHooks: ReadonlyArray<(transaction: Transaction, state: EditorState) => void>
}

export interface KeyPress {
  readonly key: string
  readonly shift: boolean
  readonly ctrl: boolean
  readonly meta: boolean
  readonly alt: boolean
  readonly composing: boolean
}

export interface KeyAction {
  readonly command: string
  readonly args: Args
}

export interface BaseExtensionConfig {
  readonly name: string
  readonly priority?: number
  readonly options?: ExtensionOptions
  /** Builds the extension's storage from its options, after `configure`. */
  readonly storage?: (options: ExtensionOptions) => ExtensionValue
  readonly attributes?: Readonly<Record<string, AttributeSpec>>
  readonly globalAttributes?: ReadonlyArray<GlobalAttributeSpec>
  readonly HTMLAttributes?: Readonly<Record<string, string>>
  readonly extensions?: ReadonlyArray<Extension>
  readonly commands?: Readonly<Record<string, Command>>
  readonly shortcuts?: Readonly<Record<string, ShortcutTarget>>
  readonly inputRules?: ReadonlyArray<InputRule>
  readonly pasteRules?: ReadonlyArray<InputRule>
  readonly parseHTML?: ReadonlyArray<ParseHTMLRule>
  readonly plugins?: ReadonlyArray<EditorPlugin>
  readonly onTransaction?: (transaction: Transaction, state: EditorState) => void
}

export interface NodeConfig extends BaseExtensionConfig {
  readonly group?: "textblock" | "block" | "inline"
  readonly renderHTML?: NodeHTMLRenderer
}

export interface MarkConfig extends BaseExtensionConfig {
  /** Lower ranks wrap first (innermost); higher ranks wrap last (outermost). */
  readonly rank?: number
  /** Mark types excluded when this mark is applied (use `"_"` to exclude all other marks). */
  readonly excludes?: ReadonlyArray<string>
  /** Whether typing at the end of this mark continues it. Defaults to `true`. */
  readonly inclusive?: boolean
  readonly renderHTML?: MarkHTMLRenderer
}

export type ExtensionConfig = BaseExtensionConfig

const parseShortcuts = (
  shortcuts?: Readonly<Record<string, ShortcutTarget>>
): ReadonlyArray<Shortcut> =>
  Object.entries(shortcuts ?? {}).map(([pattern, target]) => {
    const command = typeof target === "string" ? target : target.command
    const args = typeof target === "string" ? {} : (target.args ?? {})
    return parseShortcut(pattern, command, args)
  })

interface MutableExtension {
  name: string
  kind: Extension["kind"]
  priority: number
  group?: "textblock" | "block" | "inline"
  rank?: number
  excludes?: ReadonlyArray<string>
  inclusive?: boolean
  options: ExtensionOptions
  storage?: (options: ExtensionOptions) => ExtensionValue
  attributes?: Readonly<Record<string, AttributeSpec>>
  globalAttributes?: ReadonlyArray<GlobalAttributeSpec>
  HTMLAttributes?: Readonly<Record<string, string>>
  extensions?: ReadonlyArray<Extension>
  commands: Readonly<Record<string, Command>>
  shortcuts: ReadonlyArray<Shortcut>
  inputRules: ReadonlyArray<InputRule>
  pasteRules: ReadonlyArray<InputRule>
  parseHTML: ReadonlyArray<ParseHTMLRule>
  plugins: ReadonlyArray<EditorPlugin>
  renderNodeHTML?: NodeHTMLRenderer
  renderMarkHTML?: MarkHTMLRenderer
  onTransaction?: (transaction: Transaction, state: EditorState) => void
  configure: (options: ExtensionOptions) => Extension
  extend: (overrides: Partial<NodeConfig & MarkConfig>) => Extension
}

const attachMethods = (base: Omit<MutableExtension, "configure" | "extend">): Extension => {
  const ext: MutableExtension = {
    ...base,
    configure: (nextOptions) =>
      attachMethods({
        ...ext,
        options: { ...ext.options, ...nextOptions }
      }),
    extend: (overrides) => {
      const next: Omit<MutableExtension, "configure" | "extend"> = {
        ...ext,
        name: overrides.name ?? ext.name,
        priority: overrides.priority ?? ext.priority,
        options: overrides.options ? { ...ext.options, ...overrides.options } : ext.options,
        commands: overrides.commands ? { ...ext.commands, ...overrides.commands } : ext.commands,
        shortcuts: overrides.shortcuts
          ? [...ext.shortcuts, ...parseShortcuts(overrides.shortcuts)]
          : ext.shortcuts,
        inputRules: overrides.inputRules
          ? [...ext.inputRules, ...overrides.inputRules]
          : ext.inputRules,
        pasteRules: overrides.pasteRules
          ? [...ext.pasteRules, ...overrides.pasteRules]
          : ext.pasteRules,
        parseHTML: overrides.parseHTML ? [...ext.parseHTML, ...overrides.parseHTML] : ext.parseHTML,
        plugins: overrides.plugins ? [...ext.plugins, ...overrides.plugins] : ext.plugins
      }
      if (overrides.group !== undefined) {
        next.group = overrides.group
      }
      if (overrides.rank !== undefined) {
        next.rank = overrides.rank
      }
      if (overrides.excludes !== undefined) {
        next.excludes = overrides.excludes
      }
      if (overrides.inclusive !== undefined) {
        next.inclusive = overrides.inclusive
      }
      if (overrides.storage !== undefined) {
        next.storage = overrides.storage
      }
      if (overrides.attributes !== undefined) {
        next.attributes = { ...ext.attributes, ...overrides.attributes }
      }
      if (overrides.globalAttributes !== undefined) {
        next.globalAttributes = [...(ext.globalAttributes ?? []), ...overrides.globalAttributes]
      }
      if (overrides.HTMLAttributes !== undefined) {
        next.HTMLAttributes = { ...ext.HTMLAttributes, ...overrides.HTMLAttributes }
      }
      if (overrides.extensions !== undefined) {
        next.extensions = [...(ext.extensions ?? []), ...overrides.extensions]
      }
      if (overrides.onTransaction !== undefined) {
        next.onTransaction = overrides.onTransaction
      }
      if (overrides.renderHTML !== undefined) {
        if (ext.kind === "node") {
          next.renderNodeHTML = overrides.renderHTML
        } else if (ext.kind === "mark") {
          next.renderMarkHTML = overrides.renderHTML
        }
      }
      return attachMethods(next)
    }
  }
  return ext
}

const baseFields = (
  kind: Extension["kind"],
  config: BaseExtensionConfig
): Omit<MutableExtension, "configure" | "extend"> => {
  const fields: Omit<MutableExtension, "configure" | "extend"> = {
    name: config.name,
    kind,
    priority: config.priority ?? 100,
    options: config.options ?? {},
    commands: config.commands ?? {},
    shortcuts: parseShortcuts(config.shortcuts),
    inputRules: config.inputRules ?? [],
    pasteRules: config.pasteRules ?? [],
    parseHTML: config.parseHTML ?? [],
    plugins: config.plugins ?? []
  }
  if (config.storage !== undefined) {
    fields.storage = config.storage
  }
  if (config.attributes !== undefined) {
    fields.attributes = config.attributes
  }
  if (config.globalAttributes !== undefined) {
    fields.globalAttributes = config.globalAttributes
  }
  if (config.HTMLAttributes !== undefined) {
    fields.HTMLAttributes = config.HTMLAttributes
  }
  if (config.extensions !== undefined) {
    fields.extensions = config.extensions
  }
  if (config.onTransaction !== undefined) {
    fields.onTransaction = config.onTransaction
  }
  return fields
}

export const Node = {
  define: (config: NodeConfig): Extension => {
    const fields = baseFields("node", config)
    if (config.group !== undefined) {
      fields.group = config.group
    }
    if (config.renderHTML !== undefined) {
      fields.renderNodeHTML = config.renderHTML
    }
    return attachMethods(fields)
  }
}

export const Mark = {
  define: (config: MarkConfig): Extension => {
    const fields = baseFields("mark", config)
    if (config.rank !== undefined) {
      fields.rank = config.rank
    }
    if (config.excludes !== undefined) {
      fields.excludes = config.excludes
    }
    if (config.inclusive !== undefined) {
      fields.inclusive = config.inclusive
    }
    if (config.renderHTML !== undefined) {
      fields.renderMarkHTML = config.renderHTML
    }
    return attachMethods(fields)
  }
}

export const Extension = {
  define: (config: ExtensionConfig): Extension => attachMethods(baseFields("extension", config))
}

export const parseShortcut = (pattern: string, command: string, args: Args = {}): Shortcut => {
  const parts = pattern.split("-")
  const key = parts.at(-1) ?? ""
  return {
    key: key.length === 1 ? key.toLowerCase() : key,
    mod: parts.includes("Mod"),
    shift: parts.includes("Shift"),
    alt: parts.includes("Alt"),
    command,
    args
  }
}

export interface BuildSchemaOptions {
  /** Maximum number of undo history entries retained. Defaults to 100. */
  readonly historyLimit?: number
  /** How many levels of `content` a decoded or parsed document may nest. Defaults to 200. */
  readonly maxDepth?: number
}

const flattenExtensions = (extensions: ReadonlyArray<Extension>): ReadonlyArray<Extension> => {
  const out: Array<Extension> = []
  for (const ext of extensions) {
    out.push(ext)
    if (ext.extensions !== undefined && ext.extensions.length > 0) {
      out.push(...flattenExtensions(ext.extensions))
    }
  }
  return out
}

/**
 * Resolves extensions into an `EditorSchema`. Extensions apply by ascending `priority`, then by their index in
 * `extensions`, so of two that register the same command the later one
 * wins. Shortcuts match the other way round: the highest priority, then
 * the latest extension, first.
 */
export const buildSchema = (
  extensions: ReadonlyArray<Extension>,
  options?: BuildSchemaOptions
): EditorSchema => {
  const flat = flattenExtensions(extensions)
  const sorted = flat
    .map((extension, order) => ({ extension, order }))
    .toSorted(
      (left, right) =>
        left.extension.priority - right.extension.priority || left.order - right.order
    )
  const commands = new Map<string, RegisteredCommand>()
  const shortcuts: Array<Shortcut & { readonly priority: number; readonly order: number }> = []
  const inputRules: Array<InputRule> = []
  const pasteRules: Array<InputRule> = []
  const parseHTMLRules: Array<ParseHTMLRule> = []
  const plugins: Array<EditorPlugin> = []
  const storage = new Map<string, ExtensionValue>()
  const textblocks = new Set<string>()
  const nodeTypes = new Set<string>()
  const markTypes = new Set<string>()
  const markRanks = new Map<string, number>()
  const markExcludesMap = new Map<string, ReadonlySet<string>>()
  const markInclusiveMap = new Map<string, boolean>()
  const attributesMap = new Map<string, Record<string, AttributeSpec>>()
  const nodeRenderers: Record<string, NodeHTMLRenderer> = {}
  const markRenderers: Record<string, MarkHTMLRenderer> = {}
  const onTransactionHooks: Array<(transaction: Transaction, state: EditorState) => void> = []

  const addAttrSpecs = (type: string, specs: Readonly<Record<string, AttributeSpec>>) => {
    const existing = attributesMap.get(type) ?? {}
    attributesMap.set(type, { ...existing, ...specs })
  }

  for (const { extension, order } of sorted) {
    if (extension.kind === "node") {
      nodeTypes.add(extension.name)
    }
    if (extension.kind === "mark") {
      markTypes.add(extension.name)
      if (extension.rank !== undefined) {
        markRanks.set(extension.name, extension.rank)
      }
      if (extension.excludes !== undefined) {
        markExcludesMap.set(extension.name, new Set(extension.excludes))
      }
      if (extension.inclusive !== undefined) {
        markInclusiveMap.set(extension.name, extension.inclusive)
      }
    }
    if (extension.attributes !== undefined) {
      addAttrSpecs(extension.name, extension.attributes)
    }
    if (extension.globalAttributes !== undefined) {
      for (const group of extension.globalAttributes) {
        for (const type of group.types) {
          addAttrSpecs(type, group.attributes)
        }
      }
    }
    if (extension.group === "textblock") {
      textblocks.add(extension.name)
    }
    if (extension.renderNodeHTML !== undefined) {
      nodeRenderers[extension.name] = extension.renderNodeHTML
    }
    if (extension.renderMarkHTML !== undefined) {
      markRenderers[extension.name] = extension.renderMarkHTML
    }
    if (extension.storage !== undefined) {
      storage.set(extension.name, extension.storage(extension.options))
    }
    for (const [name, run] of Object.entries(extension.commands)) {
      commands.set(name, { extension: extension.name, options: extension.options, run })
    }
    for (const shortcut of extension.shortcuts) {
      shortcuts.push({ ...shortcut, priority: extension.priority, order })
    }
    inputRules.push(...extension.inputRules)
    pasteRules.push(...extension.pasteRules)
    parseHTMLRules.push(...extension.parseHTML)
    plugins.push(...extension.plugins)
    if (extension.onTransaction !== undefined) {
      onTransactionHooks.push(extension.onTransaction)
    }
  }

  shortcuts.sort((left, right) => right.priority - left.priority || right.order - left.order)

  const markRank = (type: string): number => markRanks.get(type) ?? defaultMarkRank(type)
  const emptySet: ReadonlySet<string> = new Set()
  const markExcludes = (type: string): ReadonlySet<string> => markExcludesMap.get(type) ?? emptySet
  const markInclusive = (type: string): boolean => markInclusiveMap.get(type) ?? true
  const historyLimit = Math.max(1, options?.historyLimit ?? 100)
  const maxDepth = options?.maxDepth ?? defaultMaxDepth

  return {
    commands,
    shortcuts,
    inputRules,
    pasteRules: pasteRules.length > 0 ? pasteRules : inputRules,
    nodeTypes,
    markTypes,
    markRank,
    markExcludes,
    markInclusive,
    attributes: attributesMap,
    plugins,
    storage,
    historyLimit,
    htmlOptions: { nodes: nodeRenderers, marks: markRenderers, markRank },
    parseHTMLOptions: { rules: parseHTMLRules, maxDepth },
    documents: documentSchemas(nodeTypes, { maxDepth }),
    isTextblock: (type) => textblocks.has(type),
    onTransactionHooks
  }
}

export const snapshot = (state: EditorState): Snapshot => ({
  doc: state.doc,
  selection: state.selection,
  storedMarks: state.storedMarks
})

export const editOutcome = (
  result: Edit | null,
  history: "record" | "skip" = "record"
): Outcome | null => (result === null ? null : Outcome.Edit({ edit: result, history }))

/** Returns the first non-null outcome. */
export const first =
  (commands: ReadonlyArray<Command>): Command =>
  (context) => {
    for (const command of commands) {
      const result = command(context)
      if (result !== null) {
        return result
      }
    }
    return null
  }

/** Applies `fn`'s command for each item in sequence. */
export const forEach =
  <T>(items: ReadonlyArray<T>, fn: (item: T, index: number) => Command): Command =>
  (context) => {
    let current = context.state
    let record = false
    for (let index = 0; index < items.length; index++) {
      const item = items[index]
      if (item === undefined) {
        continue
      }
      const outcome = fn(item, index)({ ...context, state: current })
      if (outcome === null) {
        return null
      }
      if (isRestore(outcome)) {
        current = outcome.state
      } else {
        current = { ...current, ...outcome.edit }
        if (outcome.history === "record") {
          record = true
        }
      }
    }
    return Outcome.Edit({
      edit: { doc: current.doc, selection: current.selection, storedMarks: current.storedMarks },
      history: record ? "record" : "skip"
    })
  }

const sameEdit = (state: EditorState, edit: Edit): boolean =>
  nodesEqual(state.doc, edit.doc) &&
  selectionsEqual(state.selection, edit.selection) &&
  storedMarksEqual(state.storedMarks, edit.storedMarks)

const joinsTyping = (schema: EditorSchema, before: EditorState, after: Edit): boolean => {
  if (before.undo.length === 0 || !isCollapsed(before.selection) || !isCollapsed(after.selection)) {
    return false
  }
  if (!pathEqual(before.selection.head.path, after.selection.head.path)) {
    return false
  }
  if (!storedMarksEqual(before.storedMarks, after.storedMarks)) {
    return false
  }
  const path = before.selection.head.path
  const textAt = (doc: ElementNode) => {
    const block = collectTextblocks(doc, schema.isTextblock).find((item) =>
      pathEqual(item.path, path)
    )
    return block === undefined ? undefined : textOf(block.node.content)
  }
  const left = textAt(before.doc)
  const right = textAt(after.doc)
  if (left === undefined || right === undefined) {
    return false
  }
  const others = (doc: ElementNode) =>
    collectTextblocks(doc, schema.isTextblock).filter((item) => !pathEqual(item.path, path))
  const leftOthers = others(before.doc)
  const rightOthers = others(after.doc)
  if (leftOthers.length !== rightOthers.length) {
    return false
  }
  const sameNeighbors = leftOthers.every((block, index) => {
    const twin = rightOthers[index]
    return (
      twin !== undefined && pathEqual(block.path, twin.path) && nodesEqual(block.node, twin.node)
    )
  })
  if (!sameNeighbors) {
    return false
  }
  const from = before.selection.head.offset
  const to = after.selection.head.offset
  if (to === from + 1 && charCount(right) === charCount(left) + 1) {
    const inserted = sliceChars(right, from, to)
    const previous = from > 0 ? sliceChars(left, from - 1, from) : ""
    if (/\s/u.test(inserted) || (previous !== "" && /\s/u.test(previous))) {
      return false
    }
    return (
      sliceChars(right, 0, from) === sliceChars(left, 0, from) &&
      sliceChars(right, to) === sliceChars(left, from)
    )
  }
  if (to === from - 1 && charCount(right) === charCount(left) - 1) {
    return (
      sliceChars(right, 0, to) === sliceChars(left, 0, to) &&
      sliceChars(right, to) === sliceChars(left, from)
    )
  }
  return false
}

export const applyOutcome = (
  state: EditorState,
  outcome: Outcome,
  historyLimit = 100
): EditorState =>
  Outcome.$match(outcome, {
    Restore: ({ state: restored }): EditorState => restored,
    Edit: ({ edit, history }): EditorState => {
      if (sameEdit(state, edit)) {
        return state
      }
      if (history === "skip") {
        return { ...state, ...edit }
      }
      return {
        ...edit,
        undo: [...state.undo, snapshot(state)].slice(-historyLimit),
        redo: []
      }
    }
  })

const finalizeTransaction = (
  schema: EditorSchema,
  before: EditorState,
  candidate: EditorState,
  command: string,
  args: Args
): EditorState | null => {
  let after = candidate
  const makeTr = (next: EditorState): Transaction => ({
    before,
    after: next,
    command,
    args,
    docChanged: !nodesEqual(before.doc, next.doc),
    selectionChanged: !selectionsEqual(before.selection, next.selection)
  })

  if (schema.plugins.length > 0) {
    const initialTr = makeTr(after)
    for (const plugin of schema.plugins) {
      if (
        plugin.filterTransaction !== undefined &&
        !plugin.filterTransaction(initialTr, before, schema)
      ) {
        return null
      }
    }
    for (const plugin of schema.plugins) {
      if (plugin.appendTransaction === undefined) {
        continue
      }
      const appended = plugin.appendTransaction(makeTr(after), after, schema)
      if (appended !== null) {
        after = {
          doc: appended.doc,
          selection: appended.selection,
          storedMarks: appended.storedMarks,
          undo: after.undo,
          redo: after.redo
        }
      }
    }
  }
  if (schema.onTransactionHooks.length > 0) {
    const finalTr = makeTr(after)
    for (const hook of schema.onTransactionHooks) {
      hook(finalTr, after)
    }
  }
  return after
}

export const collectDecorations = (
  schema: EditorSchema,
  state: EditorState
): ReadonlyArray<Decoration> => {
  if (schema.plugins.length === 0) {
    return []
  }
  const result: Array<Decoration> = []
  for (const plugin of schema.plugins) {
    if (plugin.decorations !== undefined) {
      result.push(...plugin.decorations(state, schema))
    }
  }
  return result
}

export const dispatch = (
  schema: EditorSchema,
  state: EditorState,
  name: string,
  args: Args = {}
): EditorState | null => {
  const command = schema.commands.get(name)
  if (command === undefined) {
    return null
  }
  const outcome = command.run({ state, schema, args, options: command.options })
  if (outcome === null) {
    return null
  }
  const next =
    !isRestore(outcome) && outcome.history === "record" && joinsTyping(schema, state, outcome.edit)
      ? { ...outcome.edit, undo: state.undo, redo: [] }
      : applyOutcome(state, outcome, schema.historyLimit)
  return finalizeTransaction(schema, state, next, name, args)
}

export interface ChainStep {
  readonly name: string
  readonly args?: Args
}

export const chain = (
  schema: EditorSchema,
  state: EditorState,
  steps: ReadonlyArray<ChainStep>
): EditorState | null => {
  let current = state
  let base = state
  let record = false
  for (const step of steps) {
    const command = schema.commands.get(step.name)
    if (command === undefined) {
      return null
    }
    const outcome = command.run({
      state: current,
      schema,
      args: step.args ?? {},
      options: command.options
    })
    if (outcome === null) {
      return null
    }
    if (isRestore(outcome)) {
      current = outcome.state
      base = current
      record = false
    } else {
      current = { ...current, ...outcome.edit }
      if (outcome.history === "record") {
        record = true
      }
    }
  }
  const next = record
    ? applyOutcome(
        base,
        Outcome.Edit({
          edit: {
            doc: current.doc,
            selection: current.selection,
            storedMarks: current.storedMarks
          },
          history: "record"
        }),
        schema.historyLimit
      )
    : current
  return finalizeTransaction(schema, state, next, "chain", {})
}

export const can = (
  schema: EditorSchema,
  state: EditorState,
  name: string,
  args: Args = {}
): boolean => {
  const next = dispatch(schema, state, name, args)
  return next !== null && next !== state
}

/** Returns `true` if every step in `steps` can apply and changes the state. */
export const canChain = (
  schema: EditorSchema,
  state: EditorState,
  steps: ReadonlyArray<ChainStep>
): boolean => {
  const next = chain(schema, state, steps)
  return next !== null && next !== state
}

const ancestorMatches = (
  doc: ElementNode,
  path: ReadonlyArray<number>,
  name: string,
  attrs: AttrQuery
): boolean => {
  const found = findAncestor(doc, path, name)
  if (found === undefined) {
    return false
  }
  const node = getNode(doc, found)
  return node !== undefined && isElement(node) && attrsMatch(node.attrs, attrs)
}

export const isActive = (
  schema: EditorSchema,
  state: EditorState,
  nameOrAttrs: string | AttrQuery,
  attrs: AttrQuery = {}
): boolean => {
  const ranges = selectedRanges(state.doc, state.selection, schema.isTextblock)
  if (ranges.length === 0) {
    return false
  }
  if (typeof nameOrAttrs !== "string") {
    const expected = nameOrAttrs
    const blocksMatch = ranges.every(({ block }) => {
      if (attrsMatch(block.node.attrs, expected)) {
        return true
      }
      let cursor = block.path.slice(0, -1)
      while (cursor.length > 0) {
        const ancestor = getNode(state.doc, cursor)
        if (ancestor !== undefined && isElement(ancestor) && attrsMatch(ancestor.attrs, expected)) {
          return true
        }
        cursor = cursor.slice(0, -1)
      }
      return false
    })
    if (blocksMatch) {
      return true
    }
    if (isCollapsed(state.selection)) {
      const here = locate(collectTextblocks(state.doc, schema.isTextblock), state.selection.head)
      if (here === undefined) {
        return false
      }
      const marks = state.storedMarks ?? marksBefore(here.block.node.content, here.offset)
      return marks.some((item) => attrsMatch(item.attrs, expected))
    }
    return ranges.every(({ block, from, to }) => {
      const atoms = atomsOf(block.node.content).slice(from, to)
      return (
        atoms.length > 0 &&
        atoms.every((atom) => atom.marks.some((m) => attrsMatch(m.attrs, expected)))
      )
    })
  }
  const name = nameOrAttrs
  if (schema.isTextblock(name)) {
    return ranges.every(
      ({ block }) => block.node.type === name && attrsMatch(block.node.attrs, attrs)
    )
  }
  if (
    schema.nodeTypes.has(name) ||
    name === "bulletList" ||
    name === "orderedList" ||
    name === "blockquote"
  ) {
    if (ranges.every(({ block }) => ancestorMatches(state.doc, block.path, name, attrs))) {
      return true
    }
    if (
      state.selection.nodePath !== undefined &&
      getNode(state.doc, state.selection.nodePath)?.type === name
    ) {
      const selected = getNode(state.doc, state.selection.nodePath)
      return selected !== undefined && isElement(selected) && attrsMatch(selected.attrs, attrs)
    }
    if (!schema.markTypes.has(name)) {
      return false
    }
  }
  const expectedAttrs = Object.keys(attrs).length === 0 ? undefined : attrs
  if (isCollapsed(state.selection)) {
    const here = locate(collectTextblocks(state.doc, schema.isTextblock), state.selection.head)
    if (here === undefined) {
      return false
    }
    const marks = state.storedMarks ?? marksBefore(here.block.node.content, here.offset)
    return hasMark(marks, name, expectedAttrs)
  }
  let covered = 0
  let marked = 0
  for (const { block, from, to } of ranges) {
    for (const atom of atomsOf(block.node.content).slice(from, to)) {
      covered++
      if (hasMark(atom.marks, name, expectedAttrs)) {
        marked++
      }
    }
  }
  return covered > 0 && marked === covered
}

/** Returns the attributes of the active node (textblock, selected node, or ancestor) or mark at the current selection. */
export const getAttributes = (schema: EditorSchema, state: EditorState, name: string): Attrs => {
  if (state.selection.nodePath !== undefined) {
    const selected = getNode(state.doc, state.selection.nodePath)
    if (selected !== undefined && isElement(selected) && selected.type === name) {
      return selected.attrs
    }
  }
  const all = collectTextblocks(state.doc, schema.isTextblock)
  const here = locate(all, state.selection.head)
  if (here === undefined) {
    return {}
  }
  if (schema.isTextblock(name)) {
    return here.block.node.type === name ? here.block.node.attrs : {}
  }
  const ancestorPath = findAncestor(state.doc, here.block.path, name)
  if (ancestorPath !== undefined) {
    const ancestor = getNode(state.doc, ancestorPath)
    if (ancestor !== undefined && isElement(ancestor)) {
      return ancestor.attrs
    }
  }
  if (isCollapsed(state.selection)) {
    const marks = state.storedMarks ?? marksBefore(here.block.node.content, here.offset)
    const found = marks.find((item) => item.type === name)
    return found === undefined ? {} : found.attrs
  }
  for (const { block, from, to } of selectedRanges(
    state.doc,
    state.selection,
    schema.isTextblock
  )) {
    for (const atom of atomsOf(block.node.content).slice(from, to)) {
      const found = atom.marks.find((item) => item.type === name)
      if (found !== undefined) {
        return found.attrs
      }
    }
  }
  return {}
}

export const selectedText = (schema: EditorSchema, state: EditorState): string => {
  if (isCollapsed(state.selection)) {
    return ""
  }
  return selectedRanges(state.doc, state.selection, schema.isTextblock)
    .map(({ block, from, to }) => sliceChars(textOf(block.node.content), from, to))
    .join("\n")
}

/**
 * Renders the selected slice as HTML when it carries rich formatting (marks,
 * multiple blocks, or a non-paragraph block); returns `undefined` for plain single-paragraph text.
 */
export const selectedHTML = (schema: EditorSchema, state: EditorState): string | undefined => {
  if (isCollapsed(state.selection)) {
    return undefined
  }
  const ranges = selectedRanges(state.doc, state.selection, schema.isTextblock)
  if (ranges.length === 0) {
    return undefined
  }
  const hasRichFormatting =
    ranges.length > 1 ||
    ranges.some(
      ({ block, from, to }) =>
        block.node.type !== "paragraph" ||
        atomsOf(block.node.content)
          .slice(from, to)
          .some((atom) => atom.marks.length > 0)
    )
  if (!hasRichFormatting) {
    return undefined
  }
  const sliceNodes = ranges.map(({ block, from, to }) =>
    element(
      block.node.type,
      contentFromAtoms(atomsOf(block.node.content).slice(from, to)),
      block.node.attrs
    )
  )
  return toHTML(doc(...sliceNodes), schema.htmlOptions)
}

export const matchShortcut = (
  schema: EditorSchema,
  press: KeyPress
): { readonly command: string; readonly args: Args } | undefined => {
  if (press.composing) {
    return undefined
  }
  const key = press.key.length === 1 ? press.key.toLowerCase() : press.key
  const mod = press.ctrl || press.meta
  return schema.shortcuts.find(
    (shortcut) =>
      shortcut.key === key &&
      shortcut.mod === mod &&
      shortcut.shift === press.shift &&
      shortcut.alt === press.alt
  )
}

const altMoveKeys = new Map<string, string>([
  ["ArrowLeft", "wordLeft"],
  ["ArrowRight", "wordRight"]
])

const modMoveKeys = new Map<string, string>([
  ["ArrowLeft", "home"],
  ["ArrowRight", "end"],
  ["ArrowUp", "docStart"],
  ["ArrowDown", "docEnd"]
])

const plainMoveKeys = new Map<string, string>([
  ["ArrowLeft", "left"],
  ["ArrowRight", "right"],
  ["ArrowUp", "up"],
  ["ArrowDown", "down"],
  ["PageUp", "pageUp"],
  ["PageDown", "pageDown"],
  ["Home", "home"],
  ["End", "end"]
])

export const keyAction = (schema: EditorSchema, press: KeyPress): KeyAction | undefined => {
  if (press.composing || press.key === "Dead") {
    return undefined
  }
  const shortcut = matchShortcut(schema, press)
  if (shortcut !== undefined) {
    return { command: shortcut.command, args: shortcut.args }
  }
  const mod = press.ctrl || press.meta
  if (press.alt && !mod) {
    const dir = altMoveKeys.get(press.key)
    if (dir !== undefined) {
      return { command: "move", args: { direction: dir, shift: press.shift } }
    }
    if (press.key === "Backspace") {
      return { command: "deleteWordBackward", args: {} }
    }
    if (press.key === "Delete") {
      return { command: "deleteWordForward", args: {} }
    }
    return undefined
  }
  if (mod && !press.alt) {
    const dir = modMoveKeys.get(press.key)
    if (dir !== undefined) {
      return { command: "move", args: { direction: dir, shift: press.shift } }
    }
    if (press.key === "Enter") {
      return { command: "exitCode", args: {} }
    }
    return undefined
  }
  if (mod || press.alt) {
    return undefined
  }
  const dir = plainMoveKeys.get(press.key)
  if (dir !== undefined) {
    return { command: "move", args: { direction: dir, shift: press.shift } }
  }
  if (press.key === "Backspace") {
    return { command: "deleteBackward", args: {} }
  }
  if (press.key === "Delete") {
    return { command: "deleteForward", args: {} }
  }
  if (press.key === "Enter") {
    return { command: press.shift ? "insertHardBreak" : "splitBlock", args: {} }
  }
  return press.key.length === 1 ? { command: "insertText", args: { text: press.key } } : undefined
}

const defaultIsTextblock = (type: BlockType): boolean =>
  type === "paragraph" || type === "heading" || type === "codeBlock"

export interface CreateStateOptions {
  readonly selection?: Selection
  readonly schema?: Pick<EditorSchema, "isTextblock">
}

const isSelection = (value: Selection | CreateStateOptions | undefined): value is Selection =>
  value !== undefined && "anchor" in value && "head" in value

export const createState = (
  doc: ElementNode,
  options?: Selection | CreateStateOptions
): EditorState => {
  const selection = isSelection(options) ? options : options?.selection
  const isTextblock = isSelection(options)
    ? defaultIsTextblock
    : (options?.schema?.isTextblock ?? defaultIsTextblock)
  const blocks = collectTextblocks(doc, isTextblock)
  const last = blocks.at(-1)
  const fallback =
    last === undefined ? caret([0], 0) : caret(last.path, lengthOf(last.node.content))
  return { doc, selection: selection ?? fallback, storedMarks: null, undo: [], redo: [] }
}

export const plainText = (doc: ElementNode, schema?: Pick<EditorSchema, "isTextblock">): string =>
  collectTextblocks(doc, schema?.isTextblock ?? defaultIsTextblock)
    .map((block) => textOf(block.node.content))
    .join("\n")

export const characterCount = (
  doc: ElementNode,
  schema?: Pick<EditorSchema, "isTextblock">
): number =>
  collectTextblocks(doc, schema?.isTextblock ?? defaultIsTextblock).reduce(
    (count, block) => count + lengthOf(block.node.content),
    0
  )

export const wordCount = (doc: ElementNode, schema?: Pick<EditorSchema, "isTextblock">): number => {
  const value = collectTextblocks(doc, schema?.isTextblock ?? defaultIsTextblock)
    .map((block) => textOf(block.node.content))
    .join(" ")
    .trim()
  return value === "" ? 0 : value.split(/\s+/).length
}

/** Generates static HTML from a document or Tiptap JSON using the provided extensions (like `@tiptap/html`). */
export const generateHTML = (
  doc: EditorNode | JSONElementNode,
  extensions: ReadonlyArray<Extension>,
  options?: Pick<BuildSchemaOptions, "maxDepth">
): string => {
  const schema = buildSchema(extensions, options)
  const decoded = Result.getOrElse(decodeDoc(doc, options), () => emptyDoc())
  return toHTML(decoded, schema.htmlOptions)
}

/** Parses HTML into a validated document using the provided extensions (like `@tiptap/html`). */
export const generateJSON = (
  html: string,
  extensions: ReadonlyArray<Extension>,
  options?: Pick<BuildSchemaOptions, "maxDepth">
): Result.Result<ElementNode, Schema.SchemaError> => {
  const schema = buildSchema(extensions, options)
  return fromHTML(html, schema.parseHTMLOptions)
}

/** Extracts plain text from a document or Tiptap JSON using the provided extensions. */
export const generateText = (
  doc: ElementNode | JSONElementNode,
  extensions: ReadonlyArray<Extension>,
  options?: Pick<BuildSchemaOptions, "maxDepth">
): string => {
  const schema = buildSchema(extensions, options)
  const decoded = Result.getOrElse(decodeDoc(doc, options), () => emptyDoc())
  return plainText(decoded, schema)
}
