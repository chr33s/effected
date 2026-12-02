// Component
export { Editor, EditorModel, EditorProps, createEditor, defaultToolbar } from "./editor/Editor.ts"
export type { CreateEditorOptions, ToolbarItem } from "./editor/Editor.ts"
export { EditorEvents, EditorMessage } from "./editor/messages.ts"
export type { EditorEventType, EditorMessageType } from "./editor/messages.ts"
export type { MarkViewRenderer, NodeViewRenderer } from "./editor/render.ts"

// Document model & serialization
export {
  blockquote,
  bulletList,
  caret,
  codeBlock,
  doc,
  element,
  emptyDoc,
  fromJSON,
  fromText,
  heading,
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
  textOf,
  toJSON
} from "./domain/node.ts"
export type {
  AttrValue,
  Attrs,
  BlockType,
  BuiltInBlockType,
  Edit,
  ElementNode,
  FromJSONOptions,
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
  DocSchema,
  MarkSchema,
  NodeSchema,
  PositionSchema,
  SelectionSchema,
  decodeDoc,
  encodeDoc
} from "./domain/schema.ts"

// Runtime, plugins & extension API
export {
  Extension,
  Mark,
  Node,
  buildSchema,
  can,
  chain,
  characterCount,
  collectDecorations,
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
  wordCount
} from "./domain/runtime.ts"
export type {
  ArgValue,
  Args,
  BaseExtensionConfig,
  BuildSchemaOptions,
  ChainStep,
  Command,
  CommandContext,
  CreateStateOptions,
  Decoration,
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
  Outcome,
  Shortcut,
  ShortcutTarget,
  Snapshot,
  Transaction
} from "./domain/runtime.ts"
export type { Direction, EditContext, InputRule, InputRuleInput } from "./domain/edit.ts"

// Built-in extensions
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
