# @chr33s/effected-editor

A rich text editor built on [Effect](https://effect.website) and `effect/ui`, inspired by [Tiptap](https://tiptap.dev).

Documents are immutable trees with Unicode code-point offsets validated by Effect `Schema`, with pure transforms, atomic command chains, and extensible nodes, marks, shortcuts, input rules, and HTML codecs.

## Install

```sh
npm install @chr33s/effected-editor effect
```

## Quick start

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
    { initialContent: initial, editable: true, placeholder: "Write something..." },
    document.querySelector("#app")!
  )
)

Layer.launch(Main).pipe(Effect.runFork)
```

## Customizing

Use `createEditor` and `createStarterKit` to configure extensions, heading levels, toolbar (`toolbar: false`), `bubbleMenu`/`floatingMenu`, `historyLimit`, or class prefixes:

```ts
import { Mark, createEditor, createStarterKit } from "@chr33s/effected-editor"

const Highlight = Mark.define({
  name: "highlight",
  rank: 1,
  renderHTML: (_mark, inner) => `<mark>${inner}</mark>`
})

export const CustomEditor = createEditor({
  name: "CustomEditor",
  extensions: [
    ...createStarterKit({ codeBlock: false, heading: { levels: [1, 2, 3] } }),
    Highlight
  ],
  historyLimit: 200
})
```

Extensions apply by ascending `priority`, then array order (later wins for duplicate commands). Custom commands use `withArgs(schema, handler)` to validate arguments before applying.

## Props & events

| Prop             | Type          | Default             |
| ---------------- | ------------- | ------------------- |
| `initialContent` | `ElementNode` | Empty paragraph doc |
| `editable`       | `boolean`     | `true`              |
| `placeholder`    | `string`      | `""`                |
| `autofocus`      | `boolean`     | `false`             |
| `showToolbar`    | `boolean`     | `true`              |
| `ariaLabel`      | `string`      | `"Editor"`          |

Events (`EditorEvents`): `Changed` (`{ doc }`), `Selected` (`{ selection }`), `Copied` (`{ text }`), `Focused`, `Blurred`.

## Headless runtime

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

Use `decodeDoc`, `fromJSON(json, { allowedTypes: schema.nodeTypes })`, and `fromHTML` to decode documents (returning `Result<ElementNode, SchemaError>`). For documents from other people, prefer `fromJSON` with `allowedTypes`, which refuses node types your extensions don't register. Hard breaks are `"\n"` in paragraph/heading text and round-trip as `hardBreak` nodes in Tiptap JSON.

### Untrusted documents

- Documents may nest `content` up to 200 levels deep. `decodeDoc`, `fromJSON` and the document Schemas fail on deeper ones, so `generateHTML` and `generateText` treat those as empty. `fromHTML` ignores the tags that nest deeper and keeps their text. Change the limit with `maxDepth` in the options of `decodeDoc`, `fromJSON`, `fromHTML`, `documentSchemas`, `buildSchema`, `generateHTML`, `generateJSON` and `generateText`. Decoding recurses, so a limit in the high hundreds can overflow the call stack. The `Editor` component always uses 200.
- Rendered links never have `rel="opener"`, and have `rel="noopener"` when their `target` can open a tab, unless their `rel` has `noreferrer`.
- The editor draws `image` and `youtube` nodes only with their extension or a `nodeViews` entry, and `insertContent` refuses node types that no extension registers.

## Subpath exports

- `@chr33s/effected-editor` — Component, runtime, domain, extensions, schemas
- `@chr33s/effected-editor/extensions` — `StarterKit`, `createStarterKit`, and individual extensions
- `@chr33s/effected-editor/html` — `toHTML`, `fromHTML`, escaping helpers
- `@chr33s/effected-editor/schema` — `DocSchema`, `NodeSchema`, `SelectionSchema`, `decodeDoc`, `encodeDoc`, `fromJSON`, `toJSON`, `documentSchemas`
- `@chr33s/effected-editor/styles` — Default stylesheet exported as a `styles` string (for runtimes that inline CSS)
- `@chr33s/effected-editor/styles.css` — Themeable stylesheet

## Extensions & shortcuts

Beyond `StarterKit` (includes `HardBreak`, `Gapcursor`, `Dropcursor`, optional `TrailingNode`), `@chr33s/effected-editor/extensions` provides:

- **Marks**: `Highlight`, `Subscript`, `Superscript`, `TextStyle`, `Color`, `BackgroundColor`, `FontFamily`, `FontSize`
- **Nodes**: `TaskList`, `TaskItem`, `TableKit`, `Image`, `YouTube`, `Details`, `Mention`
- **Utilities**: `TextAlign`, `Typography`, `CharacterCount`, `Focus`, `Placeholder`, `InvisibleCharacters`, `UniqueID`, `TableOfContents`, `generateHTML`, `generateJSON`, `generateText`, `canChain`, `selectedHTML`, `mergeAttributes`

Common shortcuts: `Mod-B`/`I`/`U`/`E`, `Mod-Shift-S`/`H`, `Mod-Alt-0..6`, `Mod-Shift-7/8/9/B`, `Shift-Enter`, `Tab`/`Shift-Tab`, `Mod-Z` / `Mod-Shift-Z`, `Mod-C`/`X`/`A`. Markdown input rules (`# `, `- `, `1. `, `[ ] `, `> `, ` ``` `, `---`, `**bold**`, `*italic*`, `~~strike~~`, `` `code` ``, `==highlight==`, autolink, typography) are enabled by default.
