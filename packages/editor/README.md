# @chr33s/effected-editor

A rich text editor built on [Effect](https://effect.website) and its built-in UI library, `effect/ui`, inspired by [Tiptap](https://tiptap.dev).

Extensions contribute nodes, marks, commands, keyboard shortcuts, input rules, and HTML renderers. The document is an immutable tree with Unicode code-point offsets, typed and validated by Effect `Schema`, with pure transforms, atomic command chains, and an Elm-style `effect/ui` component.

## Installation

```sh
npm install @chr33s/effected-editor effect
```

## Quick Start

```ts
import { BrowserHost } from "effect/ui/html"
import { Effect, Layer } from "effect"
import { Editor, doc, heading, paragraph, text } from "@chr33s/effected-editor"
import "@chr33s/effected-editor/styles.css"

const initial = doc(
  heading(1, text("Hello")),
  paragraph(text("Start typing or use Markdown shortcuts like # and **bold**."))
)

const Main = Layer.suspend(() =>
  BrowserHost.mount(
    Editor,
    {
      initialContent: initial,
      editable: true,
      placeholder: "Write something..."
    },
    document.querySelector("#app")!
  )
)

Layer.launch(Main).pipe(Effect.runFork)
```

## Customizing the Editor

Use `createEditor` and `createStarterKit` to customize extensions, toolbar items, history limits, or CSS class prefixes:

```ts
import { Mark, createEditor, createStarterKit } from "@chr33s/effected-editor"

const Highlight = Mark.define({
  name: "highlight",
  rank: 1,
  renderHTML: (_mark, inner) => `<mark>${inner}</mark>`
})

export const CustomEditor = createEditor({
  name: "CustomEditor",
  extensions: [...createStarterKit({ codeBlock: false }), Highlight],
  historyLimit: 200
})
```

Pass `toolbar: false` (or `showToolbar: false` as a prop) to render only the editing surface.

Limit headings to some levels with `heading: { levels }`, as Tiptap's `Heading.configure({ levels })` does: the heading commands refuse other levels, only those levels get a `Mod-Alt-<level>` shortcut and a `#` input rule, and pasted `<h4>`–`<h6>` become paragraphs. `createHeading({ levels })` builds the same extension for a custom list.

```ts
createStarterKit({ heading: { levels: [1, 2, 3] } })
```

## Props & Events

### Props (`EditorProps`)

| Prop             | Type          | Default             | Description                                   |
| ---------------- | ------------- | ------------------- | --------------------------------------------- |
| `initialContent` | `ElementNode` | Empty paragraph doc | Initial document seed (read once on `init`).  |
| `editable`       | `boolean`     | `true`              | Enables or disables editing.                  |
| `placeholder`    | `string`      | `""`                | Placeholder shown when the document is empty. |
| `autofocus`      | `boolean`     | `false`             | Focuses the editor surface on mount.          |
| `showToolbar`    | `boolean`     | `true`              | Shows or hides the toolbar.                   |
| `ariaLabel`      | `string`      | `"Editor"`          | Accessible label for the textbox.             |

### Events (`EditorEvents`)

- `Changed`: `{ doc: ElementNode }`. Derive HTML or text with `toHTML(doc, schema.htmlOptions)` or `plainText(doc)` where you need them.
- `Selected`: `{ selection: Selection }`, when the selection moves without changing the document.
- `Copied`: `{ text: string }`, once the text is on the clipboard.
- `Focused`: `{}`
- `Blurred`: `{}`

Copy and cut write to the clipboard with the `WriteClipboard` Command. A cut removes the selection only after the write succeeds, so a failed write loses nothing.

On Back and forward, the Router restores the document and selection, but not focus, a drag in progress, a pending cut, or the undo and redo stacks.

## Headless Runtime API

The document model and command runtime are decoupled from the DOM and can be used directly on the server or in tests:

```ts
import { Result } from "effect"
import {
  StarterKit,
  buildSchema,
  can,
  chain,
  createState,
  doc,
  isActive,
  paragraph,
  text,
  toHTML,
  toJSON
} from "@chr33s/effected-editor"

const schema = buildSchema(StarterKit)
const state = createState(doc(paragraph(text("Hello"))))

const next = chain(schema, state, [
  { name: "toggleBold" },
  { name: "insertText", args: { text: " world" } }
])

if (next !== null) {
  toHTML(next.doc, schema.htmlOptions)
  Result.getOrThrow(toJSON(next.doc))
  isActive(schema, next, "bold")
  can(schema, next, "undo")
}
```

## Documents and Schemas

The document types are derived from Effect `Schema`s. `DocSchema` is also the Tiptap JSON codec: it decodes JSON whose `attrs`, `marks`, and `content` may be missing, checks each built-in node's attrs (a heading's `level` is a number from 1 to 6, and `"2"` decodes to 2) and children (a paragraph holds text, a list holds list items, and so on), and encodes back to JSON without the empty fields.

Decoding returns a `Result` with the `SchemaError` that says what was wrong:

```ts
import { Result } from "effect"
import { decodeDoc, fromHTML, fromJSON } from "@chr33s/effected-editor"

decodeDoc({ type: "doc", content: [{ type: "heading", attrs: { level: "2" } }] }) // Success, level 2
fromJSON({ type: "doc", content: [{ type: "callout" }] }) // Failure: an unregistered node type
fromJSON(json, { allowedTypes: schema.nodeTypes }) // Accepts this editor's extension nodes
Result.getOrThrow(fromHTML("<h2>Title</h2>")) // The HTML parser's output is decoded too
```

A hard break (`Shift-Enter`, or `<br>` in HTML) is a `"\n"` in a paragraph's or heading's text. Tiptap JSON holds it as a `hardBreak` node, marks included, and `DocSchema` decodes and encodes that node, so `{ type: "text", text: "a" }, { type: "hardBreak" }, { type: "text", text: "b" }` round-trips. In a code block, `"\n"` stays a newline in the text.

Extension node types are open: any type that isn't built-in decodes with any attrs and children. `documentSchemas(nodeTypes)` builds codecs that accept only the listed extension types, and `buildSchema` puts the editor's own as `schema.documents`.

## Commands

A command reads its arguments by decoding them with a Schema. `withArgs` builds one, and the command does not apply (returns `null`) when its args don't decode. An extension's options, after `configure`, reach its commands as `options` and its `storage` function:

```ts
import { Schema } from "effect"
import {
  Extension,
  StarterKit,
  buildSchema,
  dispatch,
  editOutcome,
  withArgs
} from "@chr33s/effected-editor"

const Stamp = Extension.define({
  name: "stamp",
  options: { mark: "*" },
  commands: {
    stamp: withArgs(
      Schema.Struct({ times: Schema.Int }),
      ({ state, schema, options }, { times }) => {
        const next = dispatch(schema, state, "insertText", {
          text: String(options.mark).repeat(times)
        })
        return next === null ? null : editOutcome(next)
      }
    )
  }
})

buildSchema([...StarterKit, Stamp.configure({ mark: "!" })])
```

Extensions apply by ascending `priority`, then by their position in the `extensions` array, so of two that register the same command the later one wins.

## Subpath Exports

- `@chr33s/effected-editor` — Full API (component, runtime, domain, extensions, schemas)
- `@chr33s/effected-editor/extensions` — `StarterKit`, `createStarterKit`, and individual extensions
- `@chr33s/effected-editor/html` — Static `toHTML` serializer, the `fromHTML` parser, and escaping utilities
- `@chr33s/effected-editor/schema` — Effect `Schema` codecs (`DocSchema`, `NodeSchema`, `SelectionSchema`, `HeadingAttrsSchema`, `decodeDoc`, `encodeDoc`, `fromJSON`, `toJSON`)
- `@chr33s/effected-editor/styles.css` — Optional themeable stylesheet using CSS custom properties

## Keyboard Shortcuts & Input Rules

- **Marks**: `Mod-B` (bold), `Mod-I` (italic), `Mod-U` (underline), `Mod-E` (code), `Mod-Shift-S` (strike), `Mod-Shift-H` (highlight), `Mod-,` (subscript), `Mod-.` (superscript)
- **Blocks & Headings**: `Mod-Alt-0` (paragraph), `Mod-Alt-1` through `Mod-Alt-6` (configured heading levels), `Mod-Shift-B` (blockquote), `Mod-Shift-7` (ordered list), `Mod-Shift-8` (bullet list), `Mod-Shift-9` (task list), `Mod-Alt-C` (code block)
- **Alignment**: `Mod-Shift-L` (left), `Mod-Shift-E` (center), `Mod-Shift-R` (right), `Mod-Shift-J` (justify)
- **Hard break**: `Shift-Enter`
- **Lists**: `Tab` (sink item), `Shift-Tab` (lift item)
- **History**: `Mod-Z` (undo), `Mod-Shift-Z` / `Mod-Y` (redo)
- **Clipboard**: `Mod-C` (copy plain text + rich HTML), `Mod-X` (cut)
- **Navigation**: Arrows, `Home`/`End`, `Alt-ArrowLeft`/`Right` (word), `Mod-ArrowLeft`/`Right` (line), `Mod-ArrowUp`/`Down` (document), `Mod-A` (select all)
- **Deletion**: `Backspace`, `Delete`, `Alt-Backspace` (word backward), `Alt-Delete` (word forward)
- **Input rules**: `# `..`###### `, `- `, `* `, `+ `, `1. ` (preserves start number), `[ ] ` / `[x] `, `> `, ` ```lang `, `---`, `**bold**` / `__bold__`, `*italic*` / `_italic_`, `~~strike~~`, `` `code` ``, `==highlight==`, autolink (`https://... `), and `Typography` (`--`, `...`, `->`, `<-`, `(c)`, etc.)

## Official Extensions & Helpers

Beyond `StarterKit` (which includes `HardBreak`, `Gapcursor`, `Dropcursor`, and optional `TrailingNode`), `@chr33s/effected-editor/extensions` exports:

- **Marks**: `Highlight` (`createHighlight`), `Subscript`, `Superscript`, `TextStyle`, `Color`, `BackgroundColor`, `FontFamily`, `FontSize`
- **Nodes**: `TaskList`, `TaskItem`, `TableKit` (`Table`, `TableRow`, `TableHeader`, `TableCell`), `Image`, `YouTube`, `Details` (`DetailsSummary`, `DetailsContent`), `Mention` (`createMention`, `findSuggestionMatch`)
- **Utilities & Plugins**: `TextAlign` (`createTextAlign`), `Typography`, `CharacterCount` (`createCharacterCount`), `Focus` (`createFocus`), `Placeholder` (`createPlaceholder`), `InvisibleCharacters`, `UniqueID` (`createUniqueID`), `TableOfContents` (`getTableOfContents`)
- **HTML/JSON Helpers**: `generateHTML(doc, extensions)`, `generateJSON(html, extensions)`, `generateText(doc, extensions)`, `canChain`, `selectedHTML`, `mergeAttributes`
- **UI Menus**: Pass `bubbleMenu` or `floatingMenu` to `createEditor` for contextual selection/empty-block toolbars.
