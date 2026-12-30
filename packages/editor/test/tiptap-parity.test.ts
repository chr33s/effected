import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Effect, Result } from "effect"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import {
  BackgroundColor,
  Color,
  Decoration,
  Details,
  DetailsContent,
  DetailsSummary,
  EditorEvents,
  EditorMessage,
  FontFamily,
  FontSize,
  Highlight,
  Image,
  InvisibleCharacters,
  Mention,
  StarterKit,
  Subscript,
  Superscript,
  TableKit,
  TaskItem,
  TaskList,
  TextAlign,
  TextStyle,
  Typography,
  WriteClipboard,
  YouTube,
  buildSchema,
  canChain,
  caret,
  collectDecorations,
  createCharacterCount,
  createEditor,
  createFocus,
  createPlaceholder,
  createStarterKit,
  createUniqueID,
  dispatch,
  doc,
  element,
  extractYoutubeEmbedUrl,
  findSuggestionMatch,
  fromHTML,
  generateHTML,
  generateJSON,
  generateText,
  getAttributes,
  getTableOfContents,
  heading,
  horizontalRule,
  isActive,
  keyAction,
  mark,
  mergeAttributes,
  nodeSelection,
  paragraph,
  plainText,
  selectedHTML,
  text,
  toHTML,
  toJSON,
  fromJSON
} from "../src/index.ts"

const allExtensions = [
  ...StarterKit,
  Highlight,
  Subscript,
  Superscript,
  TextStyle,
  Color,
  BackgroundColor,
  FontFamily,
  FontSize,
  TextAlign,
  TaskList,
  TaskItem,
  Image,
  YouTube,
  Details,
  DetailsSummary,
  DetailsContent,
  TableKit,
  Mention,
  Typography
]

describe("Schema, attributes, and mark specs", () => {
  it("supports boolean and null attribute values and inline extension nodes in DocSchema", () => {
    const schema = buildSchema(allExtensions)
    const document = doc(
      element("taskList", [
        element(
          "taskItem",
          [paragraph(text("Ship it"), element("mention", [], { id: "alice", label: "Alice" }))],
          {
            checked: true,
            note: null
          }
        )
      ])
    )
    const json = Result.getOrThrow(toJSON(document))
    const decoded = Result.getOrThrow(fromJSON(json, { allowedTypes: schema.nodeTypes }))
    assert.deepEqual(decoded, document)
  })

  it("merges HTML attributes cleanly with mergeAttributes", () => {
    const merged = mergeAttributes(
      { class: "a", style: "color: red", id: "x" },
      { class: "b", style: "font-size: 12px", id: "y" }
    )
    assert.deepEqual(merged, { class: "a b", style: "color: red; font-size: 12px", id: "y" })
  })

  it("treats Link as non-inclusive when typing at the end of a link", () => {
    const schema = buildSchema(StarterKit)
    const initial = createStateAt(
      doc(paragraph(text("docs", [mark("link", { href: "https://effect.website" })]))),
      [0],
      4
    )
    const next = dispatch(schema, initial, "insertText", { text: "!" })
    assert.ok(next !== null)
    assert.equal(
      toHTML(next.doc, schema.htmlOptions),
      '<p><a href="https://effect.website">docs</a>!</p>'
    )
  })
})

import type { EditorState } from "../src/index.ts"

const createStateAt = (
  d: ReturnType<typeof doc>,
  path: ReadonlyArray<number>,
  offset: number
): EditorState => ({
  doc: d,
  selection: caret(path, offset),
  storedMarks: null,
  undo: [],
  redo: []
})

describe("StarterKit v3 parity", () => {
  it("supports autolink, toggleLink, codeBlock language fence, orderedList start, and underscore rules", () => {
    const schema = buildSchema(StarterKit)
    let state = createStateAt(doc(paragraph()), [0], 0)

    state = dispatch(schema, state, "insertText", { text: "Visit https://effect.website " })!
    assert.equal(
      toHTML(state.doc, schema.htmlOptions),
      '<p>Visit <a href="https://effect.website">https://effect.website</a> </p>'
    )

    // toggleLink removes active link
    state = {
      ...state,
      selection: { anchor: { path: [0], offset: 6 }, head: { path: [0], offset: 10 } }
    }
    state = dispatch(schema, state, "toggleLink", { href: "https://effect.website" })!
    assert.equal(isActive(schema, state, "link"), false)

    // CodeBlock fence with language
    let codeState = createStateAt(doc(paragraph()), [0], 0)
    codeState = dispatch(schema, codeState, "insertText", { text: "```ts " })!
    assert.equal(isActive(schema, codeState, "codeBlock", { language: "ts" }), true)
    assert.equal(
      toHTML(codeState.doc, schema.htmlOptions),
      '<pre><code class="language-ts"></code></pre>'
    )

    // OrderedList preserves start attribute
    let listState = createStateAt(doc(paragraph()), [0], 0)
    listState = dispatch(schema, listState, "insertText", { text: "3. " })!
    assert.equal(getAttributes(schema, listState, "orderedList").start, 3)
    assert.equal(toHTML(listState.doc, schema.htmlOptions), '<ol start="3"><li><p></p></li></ol>')

    // Underscore bold and italic rules
    let markState = createStateAt(doc(paragraph()), [0], 0)
    markState = dispatch(schema, markState, "insertText", { text: "__bold__" })!
    markState = dispatch(schema, markState, "unsetBold")!
    markState = dispatch(schema, markState, "insertText", { text: " and " })!
    markState = dispatch(schema, markState, "insertText", { text: "_italic_" })!
    assert.equal(
      toHTML(markState.doc, schema.htmlOptions),
      "<p><strong>bold</strong> and <em>italic</em></p>"
    )
  })

  it("supports TrailingNode, Gapcursor, standalone HardBreak, and new shortcuts", () => {
    const schema = buildSchema(createStarterKit({ trailingNode: true }))
    let state = createStateAt(doc(paragraph(text("code"))), [0], 4)
    state = dispatch(schema, state, "setCodeBlock", { language: "js" })!
    assert.equal(state.doc.content.length, 2)
    assert.equal(state.doc.content[1]?.type, "paragraph")

    const hAction = keyAction(schema, {
      key: "0",
      ctrl: true,
      meta: false,
      shift: false,
      alt: true,
      composing: false
    })
    assert.equal(hAction?.command, "setParagraph")

    const bqAction = keyAction(schema, {
      key: "b",
      ctrl: true,
      meta: false,
      shift: true,
      alt: false,
      composing: false
    })
    assert.equal(bqAction?.command, "toggleBlockquote")

    assert.equal(canChain(schema, state, [{ name: "setHardBreak" }]), true)
  })

  it("supports new core commands and generateHTML/generateJSON/generateText", () => {
    const schema = buildSchema(allExtensions)
    const html = generateHTML(doc(paragraph(text("Hello &mdash; world"))), allExtensions)
    assert.equal(html, "<p>Hello &amp;mdash; world</p>")

    const parsed = Result.getOrThrow(
      generateJSON("<p>Hello &mdash; &copy; 2026</p>", allExtensions)
    )
    assert.equal(generateText(parsed, allExtensions), "Hello \u2014 \u00A9 2026")

    let state = createStateAt(doc(paragraph(text("hello world"))), [0], 5)
    state = dispatch(schema, state, "selectTextblockStart")!
    assert.equal(state.selection.head.offset, 0)
    state = dispatch(schema, state, "selectTextblockEnd")!
    assert.equal(state.selection.head.offset, 11)
    state = dispatch(schema, state, "createParagraphNear")!
    assert.equal(state.doc.content.length, 2)
  })
})

describe("Official Tiptap extensions", () => {
  it("supports Highlight, Subscript, Superscript, TextStyle, Color, BackgroundColor, FontFamily, FontSize", () => {
    const schema = buildSchema(allExtensions)
    let state: EditorState = {
      doc: doc(paragraph(text("Hello"))),
      selection: { anchor: { path: [0], offset: 0 }, head: { path: [0], offset: 5 } },
      storedMarks: null,
      undo: [],
      redo: []
    }

    state = dispatch(schema, state, "setHighlight", { color: "#ff0" })!
    assert.equal(isActive(schema, state, "highlight", { color: "#ff0" }), true)
    assert.equal(
      toHTML(state.doc, schema.htmlOptions),
      '<p><mark data-color="#ff0" style="background-color: #ff0">Hello</mark></p>'
    )

    state = dispatch(schema, state, "setColor", { color: "red" })!
    state = dispatch(schema, state, "setFontFamily", { fontFamily: "Georgia" })!
    state = dispatch(schema, state, "setFontSize", { fontSize: "18px" })!
    const html = toHTML(state.doc, schema.htmlOptions)
    assert.match(html, /color: red/)
    assert.match(html, /font-family: Georgia/)
    assert.match(html, /font-size: 18px/)

    // Subscript and Superscript exclude each other
    state = dispatch(schema, state, "setSubscript")!
    assert.equal(isActive(schema, state, "subscript"), true)
    state = dispatch(schema, state, "setSuperscript")!
    assert.equal(isActive(schema, state, "superscript"), true)
    assert.equal(isActive(schema, state, "subscript"), false)
  })

  it("supports TextAlign with attribute-only isActive and HTML round-trip", () => {
    const schema = buildSchema(allExtensions)
    let state = createStateAt(doc(paragraph(text("Centered"))), [0], 0)
    state = dispatch(schema, state, "setTextAlign", { alignment: "center" })!
    assert.equal(isActive(schema, state, { textAlign: "center" }), true)
    assert.equal(
      toHTML(state.doc, schema.htmlOptions),
      '<p style="text-align: center">Centered</p>'
    )

    const reparsed = Result.getOrThrow(
      fromHTML('<p style="text-align: center">Centered</p>', schema.parseHTMLOptions)
    )
    const first = reparsed.content[0]
    assert.equal(first !== undefined && "attrs" in first && first.attrs.textAlign, "center")
  })

  it("supports TaskList & TaskItem commands, input rules, and HTML round-trip", () => {
    const schema = buildSchema(allExtensions)
    let state = createStateAt(doc(paragraph()), [0], 0)
    state = dispatch(schema, state, "insertText", { text: "[ ] " })!
    state = dispatch(schema, state, "insertText", { text: "Buy milk" })!
    assert.equal(isActive(schema, state, "taskList"), true)
    assert.equal(getAttributes(schema, state, "taskItem").checked, false)

    state = dispatch(schema, state, "toggleTaskItem")!
    assert.equal(getAttributes(schema, state, "taskItem").checked, true)

    const html = toHTML(state.doc, schema.htmlOptions)
    assert.match(html, /data-type="taskList"/)
    assert.match(html, /data-checked="true"/)
  })

  it("supports TableKit operations (insert, rows, columns, headers, merge, split, navigation, delete)", () => {
    const schema = buildSchema(allExtensions)
    let state = createStateAt(doc(paragraph()), [0], 0)
    state = dispatch(schema, state, "insertTable", { rows: 2, cols: 2, withHeaderRow: true })!
    assert.equal(isActive(schema, state, "table"), true)

    state = dispatch(schema, state, "addRowAfter")!
    state = dispatch(schema, state, "addColumnAfter")!
    const tableNode = state.doc.content[0]!
    assert.equal(tableNode.type, "table")
    assert.equal("content" in tableNode && tableNode.content.length, 3)

    // Merge and split cells
    state = { ...state, selection: caret([0, 1, 0, 0], 0) }
    state = dispatch(schema, state, "mergeCells")!
    assert.equal(getAttributes(schema, state, "tableCell").colspan, 2)
    state = dispatch(schema, state, "splitCell")!
    assert.equal(getAttributes(schema, state, "tableCell").colspan, 1)

    // Navigate cells
    const nextCell = dispatch(schema, state, "goToNextCell")!
    assert.notDeepEqual(nextCell.selection.head.path, state.selection.head.path)

    // Delete table
    state = dispatch(schema, state, "deleteTable")!
    assert.equal(isActive(schema, state, "table"), false)
  })

  it("supports Image, YouTube, Details, Mention, Suggestion, and Typography", () => {
    const schema = buildSchema(allExtensions)

    assert.equal(
      extractYoutubeEmbedUrl("https://youtu.be/dQw4w9WgXcQ"),
      "https://www.youtube.com/embed/dQw4w9WgXcQ"
    )

    let state = createStateAt(doc(paragraph()), [0], 0)
    state = dispatch(schema, state, "setImage", { src: "https://example.com/a.png", alt: "A" })!
    assert.match(
      toHTML(state.doc, schema.htmlOptions),
      /<img src="https:\/\/example\.com\/a\.png" alt="A">/
    )

    // Details
    let det = createStateAt(doc(paragraph(text("Body"))), [0], 0)
    det = dispatch(schema, det, "setDetails")!
    assert.match(toHTML(det.doc, schema.htmlOptions), /<details open><summary>Details<\/summary>/)
    det = dispatch(schema, det, "unsetDetails")!
    assert.equal(isActive(schema, det, "details"), false)

    // Mention & Suggestion
    let mState = createStateAt(doc(paragraph(text("Hi @ali"))), [0], 7)
    const match = findSuggestionMatch(schema, mState, { char: "@" })
    assert.deepEqual(match, { query: "ali", path: [0], from: 3, to: 7 })
    mState = dispatch(schema, mState, "insertMention", { id: "alice", label: "Alice" })!
    assert.match(toHTML(mState.doc, schema.htmlOptions), /data-type="mention"/)

    // Typography
    let typo = createStateAt(doc(paragraph()), [0], 0)
    typo = dispatch(schema, typo, "insertText", { text: "a--" })!
    typo = dispatch(schema, typo, "insertText", { text: "b..." })!
    assert.equal(plainText(typo.doc, schema), "a\u2014b\u2026")
  })

  it("supports CharacterCount limit, Focus, Placeholder, InvisibleCharacters, UniqueID, and TableOfContents", () => {
    const schema = buildSchema([
      ...StarterKit,
      createCharacterCount({ limit: 5 }),
      createFocus({ mode: "deepest" }),
      createPlaceholder(),
      InvisibleCharacters,
      createUniqueID({ types: ["heading"] })
    ])

    let state = createStateAt(doc(heading(1, text("Hi"))), [0], 2)
    // Exceeding limit (2 + 4 = 6 > 5) is blocked
    assert.equal(dispatch(schema, state, "insertText", { text: "1234" }), null)
    // Within limit (2 + 3 = 5) succeeds and UniqueID assigns an id
    state = dispatch(schema, state, "insertText", { text: "123" })!
    const toc = getTableOfContents(state.doc, schema)
    assert.equal(toc.length, 1)
    assert.equal(toc[0]?.text, "Hi123")
    assert.ok(typeof toc[0]?.id === "string" && toc[0].id.startsWith("node-"))

    const decs = collectDecorations(schema, state)
    assert.ok(decs.some((d) => Decoration.$is("Node")(d) && d.className === "has-focus"))
  })
})

describe("Editor component: TaskItem, BubbleMenu, FloatingMenu, IME composition, and HTML paste", () => {
  it("renders TaskItem checkboxes, BubbleMenu/FloatingMenu, and handles IME composition", () => {
    const FullEditor = createEditor({
      name: "FullEditor",
      extensions: allExtensions,
      bubbleMenu: [
        { label: "Highlight", text: "H", command: "toggleHighlight", active: "highlight" }
      ],
      floatingMenu: [
        { label: "Heading 1", text: "H1", command: "toggleHeading", args: { level: "1" } }
      ]
    })

    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FullEditor, {
        initialContent: doc(
          element("taskList", [element("taskItem", [paragraph(text("Task"))], { checked: false })])
        ),
        editable: true
      })

      // Toggle task checkbox directly via DOM change event
      s.change(HtmlLocator.role("checkbox"), { checked: true }).emitted(
        EditorEvents.Changed({
          doc: doc(
            element("taskList", [element("taskItem", [paragraph(text("Task"))], { checked: true })])
          )
        })
      )

      // IME composition inserts text via the hidden bridge textarea
      s.compositionEnd(Locator.className("effected-editor-ime-bridge"), "日本語").emitted(
        EditorEvents.Changed({
          doc: doc(
            element("taskList", [
              element("taskItem", [paragraph(text("Task日本語"))], { checked: true })
            ])
          )
        })
      )
      const textbox = HtmlLocator.role("textbox", { name: "Editor" })
      s.expect(textbox).toHaveText("Task日本語")
    }).pipe(Effect.scoped, Effect.runSync)
  })
})

describe("Code review regression tests", () => {
  it("blocks unsafe image/youtube URLs and CSS injection in toHTML and live rendering", () => {
    const schema = buildSchema(allExtensions)
    const malicious = doc(
      paragraph(
        text("bad", [
          mark("textStyle", { color: "red; background: url(javascript:alert(1))" }),
          mark("highlight", { color: "yellow; position: fixed" })
        ])
      ),
      element("image", [], { src: "javascript:alert(1)", alt: "x" }),
      element("youtube", [], { src: "https://evil.example/embed/12345678901" })
    )
    const html = toHTML(malicious, schema.htmlOptions)
    assert.ok(!html.includes("javascript:"))
    assert.ok(!html.includes("position: fixed"))
    assert.ok(!html.includes("<img"))
    assert.ok(!html.includes("<iframe"))

    const SafeEditor = createEditor({
      name: "SafeEditor",
      extensions: allExtensions,
      toolbar: false
    })
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SafeEditor, { initialContent: malicious })
      s.expect(HtmlLocator.role("img")).toHaveCount(0)
      s.expect(Locator.className("effected-editor-youtube")).toHaveCount(0)
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("round-trips Table HTML with tbody/thead through fromHTML and toHTML", () => {
    const schema = buildSchema(allExtensions)
    const tableHtml =
      "<table><tbody><tr><th><p>A</p></th></tr><tr><td><p>B</p></td></tr></tbody></table>"
    const parsed = Result.getOrThrow(fromHTML(tableHtml, schema.parseHTMLOptions))
    assert.equal(parsed.content[0]?.type, "table")
    assert.equal(toHTML(parsed, schema.htmlOptions), tableHtml)
  })

  it("preserves inline mention nodes across text edits and inserts at caret offset", () => {
    const schema = buildSchema(allExtensions)
    let state = createStateAt(doc(paragraph(text("Hello world"))), [0], 6)
    state = dispatch(schema, state, "insertMention", { id: "alice", label: "Alice" })!
    assert.match(toHTML(state.doc, schema.htmlOptions), /Hello .*data-id="alice".* world/)

    // Typing after the mention must preserve the mention node
    state = dispatch(schema, state, "insertText", { text: "!" })!
    assert.match(toHTML(state.doc, schema.htmlOptions), /data-id="alice"/)
    assert.match(toHTML(state.doc, schema.htmlOptions), /!world/)
  })

  it("coalesces adjacent text nodes with identical marks in live rendering", () => {
    const SimpleEditor = createEditor({ name: "CoalesceEditor", toolbar: false })
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SimpleEditor, {
        initialContent: doc(paragraph(text("a", [mark("bold")]), text("b", [mark("bold")])))
      })
      s.expect(Locator.className("effected-editor-mark")).toHaveCount(1)
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("disables autolink and codeBlock fence input rules when those extensions are disabled", () => {
    const noLinkSchema = buildSchema(createStarterKit({ link: false, codeBlock: false }))
    let state = createStateAt(doc(paragraph()), [0], 0)
    state = dispatch(noLinkSchema, state, "insertText", { text: "https://example.com " })!
    assert.equal(toHTML(state.doc, noLinkSchema.htmlOptions), "<p>https://example.com </p>")

    let fence = createStateAt(doc(paragraph()), [0], 0)
    fence = dispatch(noLinkSchema, fence, "insertText", { text: "```ts " })!
    assert.equal(toHTML(fence.doc, noLinkSchema.htmlOptions), "<p>```ts </p>")
  })

  it("counts custom textblocks in CharacterCount limit and inserts paragraph on Enter over node selection", () => {
    const schema = buildSchema([
      ...StarterKit,
      Details,
      DetailsSummary,
      DetailsContent,
      createCharacterCount({ limit: 10 })
    ])
    const detDoc = doc(
      element("details", [
        element("detailsSummary", [text("12345")]),
        element("detailsContent", [paragraph(text("67890"))])
      ])
    )
    const detState = createStateAt(detDoc, [0, 0], 5)
    assert.equal(dispatch(schema, detState, "insertText", { text: "x" }), null)

    const hrState: EditorState = {
      doc: doc(horizontalRule(), paragraph(text("after"))),
      selection: nodeSelection([0], { path: [1], offset: 0 }),
      storedMarks: null,
      undo: [],
      redo: []
    }
    const afterEnter = dispatch(schema, hrState, "splitBlock")!
    assert.equal(afterEnter.doc.content.length, 3)
    assert.equal(afterEnter.doc.content[0]?.type, "horizontalRule")
    assert.equal(afterEnter.doc.content[1]?.type, "paragraph")
  })

  it("writes rich HTML alongside plain text on formatted copy", () => {
    const schema = buildSchema(StarterKit)
    const richState: EditorState = {
      doc: doc(paragraph(text("bold", [mark("bold")]))),
      selection: { anchor: { path: [0], offset: 0 }, head: { path: [0], offset: 4 } },
      storedMarks: null,
      undo: [],
      redo: []
    }
    assert.equal(selectedHTML(schema, richState), "<p><strong>bold</strong></p>")

    const RichEditor = createEditor({ name: "RichCopyEditor", toolbar: false })
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RichEditor, {
        initialContent: doc(paragraph(text("bold", [mark("bold")])))
      })
      const textbox = HtmlLocator.role("textbox", { name: "Editor" })
      s.keydown(textbox, "a", { ctrl: true })
        .emitted(
          EditorEvents.Selected({
            selection: { anchor: { path: [0], offset: 0 }, head: { path: [0], offset: 4 } }
          })
        )
        .keydown(textbox, "c", { ctrl: true })
        .expectExact(WriteClipboard.make({ text: "bold", html: "<p><strong>bold</strong></p>" }))
        .resolve(WriteClipboard, EditorMessage.SucceededWriteClipboard({ text: "bold" }))
        .emitted(EditorEvents.Copied({ text: "bold" }))
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("code review regressions: preserves mentions across marks/joins/autolink/splice and standalone HTML", () => {
    const schema = buildSchema(allExtensions)
    let state = createStateAt(
      doc(
        paragraph(
          text("Hello "),
          element("mention", [], { id: "a", label: "Alice" }),
          text(" world")
        )
      ),
      [0],
      0
    )
    state = dispatch(schema, state, "setTextSelection", {
      anchor: { path: [0], offset: 0 },
      head: { path: [0], offset: 5 }
    })!
    state = dispatch(schema, state, "toggleBold")!
    assert.match(toHTML(state.doc, schema.htmlOptions), /<strong>Hello<\/strong> .*data-id="a"/)

    // Joining paragraphs preserves mention nodes
    let two = createStateAt(
      doc(
        paragraph(text("Hi "), element("mention", [], { id: "a", label: "Alice" })),
        paragraph(text("there"))
      ),
      [1],
      0
    )
    two = dispatch(schema, two, "deleteBackward")!
    assert.match(toHTML(two.doc, schema.htmlOptions), /data-id="a"/)
    assert.match(toHTML(two.doc, schema.htmlOptions), /there/)

    // Standalone inline mention HTML is not dropped by flushInline
    const parsedMention = Result.getOrThrow(
      fromHTML(
        '<span data-type="mention" data-id="bob" data-label="Bob">@Bob</span>',
        schema.parseHTMLOptions
      )
    )
    assert.match(toHTML(parsedMention, schema.htmlOptions), /data-id="bob"/)

    // Self-closing tag with unquoted attribute strips trailing slash
    const parsedImg = Result.getOrThrow(
      fromHTML("<img src=https://example.com/a.png/>", schema.parseHTMLOptions)
    )
    assert.equal(toHTML(parsedImg, schema.htmlOptions), '<img src="https://example.com/a.png">')
  })

  it("code review regressions: YouTube host validation, multi-type TextAlign, UniqueID collisions, multi-block listItem split, and codeBlock paste", () => {
    // YouTube host validation & query parameter order
    assert.equal(
      extractYoutubeEmbedUrl("https://www.youtube.com/watch?si=123&v=dQw4w9WgXcQ"),
      "https://www.youtube.com/embed/dQw4w9WgXcQ"
    )
    assert.equal(
      extractYoutubeEmbedUrl("https://m.youtube.com/watch?v=dQw4w9WgXcQ"),
      "https://www.youtube.com/embed/dQw4w9WgXcQ"
    )
    assert.equal(extractYoutubeEmbedUrl("https://evil.com/youtube.com/watch?v=dQw4w9WgXcQ"), null)
    assert.equal(extractYoutubeEmbedUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQEXTRA"), null)

    // Multi-type TextAlign aligns both heading and paragraph in one selection
    const schema = buildSchema(allExtensions)
    let aligned: EditorState = {
      doc: doc(heading(1, text("Title")), paragraph(text("Body"))),
      selection: { anchor: { path: [0], offset: 0 }, head: { path: [1], offset: 4 } },
      storedMarks: null,
      undo: [],
      redo: []
    }
    aligned = dispatch(schema, aligned, "setTextAlign", { alignment: "center" })!
    assert.equal(
      toHTML(aligned.doc, schema.htmlOptions),
      '<h1 style="text-align: center">Title</h1>\n<p style="text-align: center">Body</p>'
    )

    // UniqueID avoids colliding with existing "node-1"
    const uidSchema = buildSchema([...StarterKit, createUniqueID({ types: ["paragraph"] })])
    let uidState = createStateAt(
      doc(element("paragraph", [text("first")], { id: "node-1" }), paragraph(text("second"))),
      [1],
      6
    )
    uidState = dispatch(uidSchema, uidState, "insertText", { text: "!" })!
    const ids = uidState.doc.content.map((n) => ("attrs" in n ? n.attrs.id : undefined))
    assert.equal(ids[0], "node-1")
    assert.notEqual(ids[1], "node-1")
    assert.ok(typeof ids[1] === "string" && ids[1].length > 0)

    // Splitting first block in a multi-block listItem preserves order
    let listState = createStateAt(
      doc(
        element("bulletList", [element("listItem", [paragraph(text("ab")), paragraph(text("c"))])])
      ),
      [0, 0, 0],
      1
    )
    listState = dispatch(schema, listState, "splitBlock")!
    assert.equal(
      toHTML(listState.doc, schema.htmlOptions),
      "<ul><li><p>a</p></li><li><p>b</p><p>c</p></li></ul>"
    )

    // Pasting HTML inside a codeBlock keeps it literal
    const CodeEditor = createEditor({ name: "CodePasteEditor", toolbar: false })
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CodeEditor, {
        initialContent: doc(element("codeBlock", [text("")]))
      })
      const textbox = HtmlLocator.role("textbox", { name: "Editor" })
      s.fire(textbox, "paste", { text: "<div>hi</div>" }).emitted(
        EditorEvents.Changed({ doc: doc(element("codeBlock", [text("<div>hi</div>")])) })
      )
    }).pipe(Effect.scoped, Effect.runSync)
  })
})
