export {
  Editor,
  EditorModel,
  EditorProps,
  WriteClipboard,
  createEditor,
  defaultToolbar
} from "./editor/Editor.ts"
export type { CreateEditorOptions, ToolbarItem } from "./editor/Editor.ts"
export { EditorEvents, EditorMessage } from "./editor/messages.ts"
export type { MarkViewRenderer, NodeViewRenderer } from "./editor/render.ts"

export {
  blockquote,
  bulletList,
  caret,
  codeBlock,
  doc,
  element,
  emptyDoc,
  fromText,
  heading,
  headingLevel,
  horizontalRule,
  isElement,
  isEmptyDoc,
  isNodeSelection,
  isSafeHref,
  isText,
  listItem,
  mark,
  nodeSelection,
  nodesEqual,
  orderedList,
  paragraph,
  text,
  textOf
} from "./domain/node.ts"
export type {
  AttrValue,
  Attrs,
  BlockType,
  BuiltInBlockType,
  Edit,
  ElementNode,
  HeadingLevel,
  JSONElementNode,
  JSONMark,
  JSONNode,
  JSONTextNode,
  Mark as TextMark,
  Node as EditorNode,
  Position,
  Selection,
  TextNode
} from "./domain/node.ts"
export { fromHTML, toHTML } from "./domain/html.ts"
export type {
  FromHTMLOptions,
  MarkHTMLRenderer,
  NodeHTMLRenderer,
  ParseHTMLRule,
  ToHTMLOptions
} from "./domain/html.ts"
export {
  AttrsSchema,
  DocSchema,
  EditorStateSchema,
  ElementNodeSchema,
  HeadingAttrsSchema,
  HeadingLevelInputSchema,
  HeadingLevelSchema,
  MarkSchema,
  NodeSchema,
  PathSchema,
  PositionSchema,
  SelectionSchema,
  SnapshotSchema,
  TextNodeSchema,
  decodeAttrs,
  decodeDoc,
  encodeDoc,
  fromJSON,
  documentSchemas,
  toJSON
} from "./domain/schema.ts"
export type { DocumentSchemas, FromJSONOptions } from "./domain/schema.ts"

export {
  Extension,
  Mark,
  Node,
  Outcome,
  buildSchema,
  can,
  chain,
  characterCount,
  collectDecorations,
  Decoration,
  createState,
  dispatch,
  editOutcome,
  first,
  forEach,
  getAttributes,
  isActive,
  keyAction,
  plainText,
  selectedText,
  withArgs,
  wordCount
} from "./domain/runtime.ts"
export type {
  Args,
  BaseExtensionConfig,
  BuildSchemaOptions,
  ChainStep,
  Command,
  CommandContext,
  CreateStateOptions,
  EditorPlugin,
  EditorSchema,
  EditorState,
  Extension as ExtensionDefinition,
  ExtensionConfig,
  ExtensionOptions,
  ExtensionValue,
  KeyAction,
  KeyPress,
  MarkConfig,
  NodeConfig,
  RegisteredCommand,
  Shortcut,
  ShortcutTarget,
  Snapshot,
  Transaction
} from "./domain/runtime.ts"
export { DirectionSchema } from "./domain/edit.ts"
export type { Direction, EditContext, InputRule, InputRuleInput } from "./domain/edit.ts"

export {
  Blockquote,
  Bold,
  BulletList,
  Code,
  CodeBlock,
  Document,
  Heading,
  History,
  HorizontalRule,
  Italic,
  Keymap,
  Link,
  ListItem,
  OrderedList,
  Paragraph,
  StarterKit,
  Strike,
  Text,
  Underline,
  createStarterKit
} from "./extensions/index.ts"
export type { StarterKitOptions } from "./extensions/index.ts"
