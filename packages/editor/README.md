# @chr33s/effected-editor

A rich text editor built on [Effect](https://effect.website) and [`@effect/ui`](https://github.com/Effect-TS/ui), inspired by [Tiptap](https://tiptap.dev).

Extensions contribute nodes, marks, commands, keyboard shortcuts, input rules, and HTML renderers. The document is an immutable tree with Unicode code-point offsets, pure transforms, atomic command chains, and an Elm-style `@effect/ui` component.

## Installation

```sh
npm install @chr33s/effected-editor effect @effect/ui
```

## Quick Start

```ts
import { BrowserHost } from "@effect/ui/html"
import { Effect, Layer } from "effect"
import { Editor, doc, heading, paragraph, text } from "@chr33s/effected-editor"
import "@chr33s/effected-editor/styles.css"

const initial = doc(
  heading(1, text("Hello")),
  paragraph(text("Start typing or use Markdown shortcuts like # and **bold**."))
)

const Main = BrowserHost.mount(
  Editor,
  {
    content: initial,
    editable: true,
    placeholder: "Write something..."
  },
  document.querySelector("#app")!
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

## Props & Events

### Props (`EditorProps`)

| Prop          | Type          | Default             | Description                                   |
| ------------- | ------------- | ------------------- | --------------------------------------------- |
| `content`     | `ElementNode` | Empty paragraph doc | Initial document seed (read once on `init`).  |
| `editable`    | `boolean`     | `true`              | Enables or disables editing.                  |
| `placeholder` | `string`      | `""`                | Placeholder shown when the document is empty. |
| `autofocus`   | `boolean`     | `false`             | Focuses the editor surface on mount.          |
| `showToolbar` | `boolean`     | `true`              | Shows or hides the toolbar.                   |
| `ariaLabel`   | `string`      | `"Editor"`          | Accessible label for the textbox.             |

### Events (`EditorEvents`)

- `Changed`: `{ json: string; html: string; text: string }`
- `Selected`: `{ anchorPath: number[]; anchorOffset: number; headPath: number[]; headOffset: number }`
- `Focused`: `{}`
- `Blurred`: `{}`

## Headless Runtime API

The document model and command runtime are completely decoupled from the DOM and can be used directly on the server or in tests:

```ts
import {
  StarterKit,
  buildSchema,
  can,
  chain,
  createState,
  dispatch,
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
  toJSON(next.doc)
  isActive(schema, next, "bold")
  can(schema, next, "undo")
}
```

## Subpath Exports

- `@chr33s/effected-editor` — Full API (component, runtime, domain, extensions, schemas)
- `@chr33s/effected-editor/extensions` — `StarterKit`, `createStarterKit`, and individual extensions
- `@chr33s/effected-editor/html` — Static `toHTML` serializer and escaping utilities
- `@chr33s/effected-editor/schema` — Effect `Schema` codecs (`DocSchema`, `SelectionSchema`, `decodeDoc`, `encodeDoc`)
- `@chr33s/effected-editor/styles.css` — Optional themeable stylesheet using CSS custom properties

## Keyboard Shortcuts & Input Rules

- **Marks**: `Mod-B` (bold), `Mod-I` (italic), `Mod-U` (underline), `Mod-E` (code), `Mod-Shift-S` (strike)
- **Headings**: `Mod-Alt-1` through `Mod-Alt-6`
- **Lists**: `Tab` (sink item), `Shift-Tab` (lift item)
- **History**: `Mod-Z` (undo), `Mod-Shift-Z` / `Mod-Y` (redo)
- **Navigation**: Arrows, `Home`/`End`, `Alt-ArrowLeft`/`Right` (word), `Mod-ArrowLeft`/`Right` (line), `Mod-ArrowUp`/`Down` (document), `Mod-A` (select all)
- **Deletion**: `Backspace`, `Delete`, `Alt-Backspace` (word backward), `Alt-Delete` (word forward)
- **Input rules**: `# `..`###### `, `- `, `* `, `1. `, `> `, `---`, `**bold**`, `*italic*`, `~~strike~~`, `` `code` ``
