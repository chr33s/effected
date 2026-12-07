import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Effect } from "effect"
import {
  Bold,
  Decoration,
  Editor,
  EditorEvents,
  Extension,
  Mark,
  Node,
  StarterKit,
  blockquote,
  buildSchema,
  bulletList,
  chain,
  codeBlock,
  createEditor,
  createState,
  dispatch,
  doc,
  editOutcome,
  first,
  forEach,
  fromHTML,
  heading,
  horizontalRule,
  isActive,
  isNodeSelection,
  keyAction,
  listItem,
  mark,
  paragraph,
  plainText,
  text,
  toHTML
} from "../src/index.ts"
import type { EditorPlugin } from "../src/index.ts"

const schema = buildSchema(StarterKit)

describe("HTML parsing (fromHTML)", () => {
  it("parses headings, paragraphs, marks, lists, quotes, code blocks, and hr", () => {
    const html = [
      "<h1>Hello &amp; Welcome</h1>",
      '<p>Plain <strong>bold</strong> <em>italic</em> <a href="https://effect.website">link</a><br>next</p>',
      "<blockquote><p>Quoted</p></blockquote>",
      "<ul><li><p>One</p></li><li><p>Two</p></li></ul>",
      "<pre><code>const x = 1 &lt; 2</code></pre>",
      "<hr>",
      "<script>alert(1)</script>"
    ].join("")

    const parsed = fromHTML(html)
    assert.equal(parsed.content.length, 6)
    assert.equal(
      toHTML(parsed),
      [
        "<h1>Hello &amp; Welcome</h1>",
        '<p>Plain <strong>bold</strong> <em>italic</em> <a href="https://effect.website">link</a><br>next</p>',
        "<blockquote><p>Quoted</p></blockquote>",
        "<ul><li><p>One</p></li><li><p>Two</p></li></ul>",
        "<pre><code>const x = 1 &lt; 2</code></pre>",
        "<hr>"
      ].join("\n")
    )
    assert.equal(plainText(fromHTML("<p>Hi</p>")), "Hi")
  })

  it("drops unsafe hrefs and supports custom parseHTML rules", () => {
    const safe = fromHTML('<p><a href="javascript:alert(1)">bad</a></p>')
    assert.equal(toHTML(safe), "<p>bad</p>")

    const Highlight = Mark.define({
      name: "highlight",
      parseHTML: [{ tag: "mark", mark: "highlight" }],
      renderHTML: (_m, inner) => `<mark>${inner}</mark>`
    })
    const custom = buildSchema([...StarterKit, Highlight])
    const parsed = fromHTML("<p><mark>glow</mark></p>", custom.parseHTMLOptions)
    assert.equal(toHTML(parsed, custom.htmlOptions), "<p><mark>glow</mark></p>")
  })

  it("handles malformed numeric entities safely without double-decoding", () => {
    const parsed = fromHTML("<p>&#99999999; &#x110000; &amp;#60; &#65;</p>")
    assert.equal(plainText(parsed), "&#99999999; &#x110000; &#60; A")
  })
})

describe("core architecture: configure, plugins, decorations, storage, excludes, combinators", () => {
  it("supports Extension.configure(), Extension.extend(), storage, and mark excludes", () => {
    const configured = Bold.configure({ HTMLAttributes: { class: "strong" } })
    assert.equal(configured.options.HTMLAttributes !== undefined, true)
    assert.equal(Bold.options.HTMLAttributes, undefined)

    const Counter = Extension.define({
      name: "counter",
      storage: () => ({ count: 42 })
    })
    const extended = Counter.extend({ priority: 250 })
    assert.equal(extended.priority, 250)

    const s = buildSchema([...StarterKit, extended])
    assert.deepEqual(s.storage.get("counter"), { count: 42 })

    const state = createState(doc(paragraph(text("hello", [mark("bold")]))), {
      anchor: { path: [0], offset: 0 },
      head: { path: [0], offset: 5 }
    })
    const coded = dispatch(s, state, "setCode")
    assert.ok(coded)
    assert.equal(isActive(s, coded, "code"), true)
    assert.equal(isActive(s, coded, "bold"), false)
  })

  it("supports filterTransaction, appendTransaction, and decorations plugins", () => {
    const plugin: EditorPlugin = {
      name: "guard",
      filterTransaction: (tr) => !plainText(tr.after.doc).includes("FORBIDDEN"),
      decorations: (state): ReadonlyArray<Decoration> => [
        Decoration.Inline({ path: [0], from: 0, to: 2, className: "search-hit" }),
        Decoration.Node({ path: [0], className: "active-block" }),
        Decoration.Widget({
          path: [0],
          offset: state.selection.head.offset,
          className: "pin",
          text: "*"
        })
      ]
    }
    const Guard = Extension.define({ name: "guard", plugins: [plugin] })
    const s = buildSchema([...StarterKit, Guard])

    const start = createState(doc(paragraph(text("ok"))))
    assert.equal(dispatch(s, start, "insertText", { text: " FORBIDDEN" }), null)
    const allowed = dispatch(s, start, "insertText", { text: "!" })
    assert.ok(allowed)
    assert.equal(plainText(allowed.doc), "ok!")
  })

  it("supports atomic chains and first/forEach combinators", () => {
    const state = createState(doc(paragraph(text("hello"))))
    const next = chain(schema, state, [
      { name: "selectAll" },
      { name: "toggleBold" },
      { name: "insertText", args: { text: "world!" } }
    ])
    assert.ok(next)
    assert.equal(toHTML(next.doc), "<p><strong>world!</strong></p>")
    assert.equal(isActive(schema, next, "bold"), true)

    const combo = first([
      () => null,
      ({ state: st, schema: sc }) => {
        const res = dispatch(sc, st, "insertText", { text: "!" })
        return res === null ? null : editOutcome(res)
      }
    ])
    const each = forEach(["a", "b"], (ch) => ({ state: st, schema: sc }) => {
      const res = dispatch(sc, st, "insertText", { text: ch })
      return res === null ? null : editOutcome(res)
    })
    const Ext = Extension.define({ name: "combo", commands: { combo, each } })
    const s2 = buildSchema([...StarterKit, Ext])
    const st = createState(doc(paragraph(text("x"))))
    const r1 = dispatch(s2, st, "combo")
    assert.ok(r1)
    assert.equal(plainText(r1.doc), "x!")
    const r2 = dispatch(s2, st, "each")
    assert.ok(r2)
    assert.equal(plainText(r2.doc), "xab")
  })
})

describe("Tiptap commands suite (typed args)", () => {
  it("supports insertContent, insertContentAt, deleteRange, clearContent, and cut", () => {
    const st = createState(doc(paragraph(text("hello world"))))
    const inserted = dispatch(schema, st, "insertContent", {
      content: "<p><strong>!</strong></p>"
    })
    assert.ok(inserted)
    assert.equal(toHTML(inserted.doc), "<p>hello world<strong>!</strong></p>")

    const atStart = dispatch(schema, st, "insertContentAt", {
      position: { path: [0], offset: 0 },
      content: "say "
    })
    assert.ok(atStart)
    assert.equal(plainText(atStart.doc), "say hello world")

    const deleted = dispatch(schema, st, "deleteRange", {
      from: { path: [0], offset: 5 },
      to: { path: [0], offset: 11 }
    })
    assert.ok(deleted)
    assert.equal(plainText(deleted.doc), "hello")

    const cut = dispatch(schema, st, "cut", {
      from: { path: [0], offset: 6 },
      to: { path: [0], offset: 11 },
      target: { path: [0], offset: 0 }
    })
    assert.ok(cut)
    assert.equal(plainText(cut.doc), "worldhello ")

    const cleared = dispatch(schema, st, "clearContent")
    assert.ok(cleared)
    assert.equal(plainText(cleared.doc), "")

    assert.equal(dispatch(schema, st, "deleteRange", {}), null)
    assert.equal(dispatch(schema, st, "cut", {}), null)

    const atZero = dispatch(
      schema,
      createState(doc(paragraph(text("after"))), {
        anchor: { path: [0], offset: 0 },
        head: { path: [0], offset: 0 }
      }),
      "insertContent",
      { content: "<ul><li><p>One</p></li><li><p>Two</p></li></ul>" }
    )
    assert.ok(atZero)
    assert.equal(atZero.doc.content.length, 2)
    assert.equal(atZero.doc.content[0]?.type, "bulletList")
    assert.equal(atZero.doc.content[1]?.type, "paragraph")
    assert.deepEqual(atZero.selection.head, { path: [0, 1, 0], offset: 3 })
  })

  it("supports setTextSelection, setNodeSelection, deleteNode, and setContent with HTML or doc", () => {
    const st = createState(doc(paragraph(text("top")), horizontalRule(), paragraph(text("bot"))))
    const sel = dispatch(schema, st, "setNodeSelection", { path: [1] })
    assert.ok(sel)
    assert.equal(isNodeSelection(sel.selection), true)

    const removed = dispatch(schema, sel, "deleteNode", { type: "horizontalRule" })
    assert.ok(removed)
    assert.equal(removed.doc.content.length, 2)

    const textSel = dispatch(schema, removed, "setTextSelection", {
      anchor: { path: [0], offset: 0 },
      head: { path: [0], offset: 3 }
    })
    assert.ok(textSel)
    assert.deepEqual(textSel.selection, {
      anchor: { path: [0], offset: 0 },
      head: { path: [0], offset: 3 }
    })

    const fromHtml = dispatch(schema, st, "setContent", { html: "<h2>Fresh</h2>" })
    assert.ok(fromHtml)
    assert.equal(toHTML(fromHtml.doc), "<h2>Fresh</h2>")

    const fromDoc = dispatch(schema, st, "setContent", { doc: doc(paragraph(text("Typed"))) })
    assert.ok(fromDoc)
    assert.equal(plainText(fromDoc.doc), "Typed")
  })

  it("supports updateAttributes, resetAttributes, extendMarkRange, and exitCode", () => {
    const h = createState(doc(heading(1, text("Title"))))
    const updated = dispatch(schema, h, "updateAttributes", {
      type: "heading",
      attrs: { level: 3 }
    })
    assert.ok(updated)
    assert.equal(toHTML(updated.doc), "<h3>Title</h3>")

    const reset = dispatch(schema, updated, "resetAttributes", {
      type: "heading",
      keys: ["level"]
    })
    assert.ok(reset)
    assert.equal(toHTML(reset.doc), "<h1>Title</h1>")

    const linked = createState(
      doc(
        paragraph(
          text("visit "),
          text("effect", [mark("link", { href: "https://effect.website" })]),
          text(" now")
        )
      ),
      { anchor: { path: [0], offset: 8 }, head: { path: [0], offset: 8 } }
    )
    const expanded = dispatch(schema, linked, "extendMarkRange", { type: "link" })
    assert.ok(expanded)
    assert.deepEqual(expanded.selection, {
      anchor: { path: [0], offset: 6 },
      head: { path: [0], offset: 12 }
    })

    const code = createState(doc(codeBlock(text("let x = 1"))))
    const exited = dispatch(schema, code, "exitCode")
    assert.ok(exited)
    assert.equal(exited.doc.content.length, 2)
    assert.equal(exited.doc.content[1]?.type, "paragraph")
    assert.deepEqual(
      keyAction(schema, {
        key: "Enter",
        ctrl: true,
        meta: false,
        shift: false,
        alt: false,
        composing: false
      }),
      { command: "exitCode", args: {} }
    )
  })

  it("supports joinBackward, joinForward, lift, wrapIn, toggleNode, splitListItem, and wrapInList", () => {
    const two = createState(doc(paragraph(text("ab")), paragraph(text("cd"))), {
      anchor: { path: [1], offset: 1 },
      head: { path: [1], offset: 1 }
    })
    const jb = dispatch(schema, two, "joinBackward")
    assert.ok(jb)
    assert.equal(plainText(jb.doc), "abcd")

    const twoStart = createState(doc(paragraph(text("ab")), paragraph(text("cd"))), {
      anchor: { path: [0], offset: 0 },
      head: { path: [0], offset: 0 }
    })
    const jf = dispatch(schema, twoStart, "joinForward")
    assert.ok(jf)
    assert.equal(plainText(jf.doc), "abcd")

    const quoted = createState(doc(blockquote(paragraph(text("q")))))
    const lifted = dispatch(schema, quoted, "lift")
    assert.ok(lifted)
    assert.equal(lifted.doc.content[0]?.type, "paragraph")

    const single = createState(doc(paragraph(text("item"))))
    const wrapped = dispatch(schema, single, "wrapIn", { type: "blockquote" })
    assert.ok(wrapped)
    assert.equal(wrapped.doc.content[0]?.type, "blockquote")

    const toggled = dispatch(schema, single, "toggleNode", {
      type: "heading",
      attrs: { level: 2 }
    })
    assert.ok(toggled)
    assert.equal(toHTML(toggled.doc), "<h2>item</h2>")
    const back = dispatch(schema, toggled, "toggleNode", {
      type: "heading",
      attrs: { level: 2 }
    })
    assert.ok(back)
    assert.equal(toHTML(back.doc), "<p>item</p>")

    const listed = dispatch(schema, single, "wrapInList", { type: "bulletList" })
    assert.ok(listed)
    assert.equal(listed.doc.content[0]?.type, "bulletList")

    const split = dispatch(
      schema,
      createState(doc(bulletList(listItem(paragraph(text("ab"))))), {
        anchor: { path: [0, 0, 0], offset: 1 },
        head: { path: [0, 0, 0], offset: 1 }
      }),
      "splitListItem"
    )
    assert.ok(split)
    assert.equal(plainText(split.doc), "a\nb")
  })
})

describe("Editor component: decorations, nodeViews, drop, and node selection", () => {
  it("renders custom nodeViews and plugin decorations", () => {
    const Callout = Node.define({
      name: "callout",
      group: "block",
      plugins: [
        {
          name: "highlight-first",
          decorations: (): ReadonlyArray<Decoration> => [
            Decoration.Widget({ path: [0], offset: 0, className: "badge", text: "!" })
          ]
        }
      ]
    })
    const CustomEditor = createEditor({
      name: "CustomEditor",
      extensions: [...StarterKit, Callout],
      toolbar: false,
      nodeViews: {
        paragraph: (h, _node, { children }) => h.div.attr("data-custom", "yes").children(children)
      }
    })

    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CustomEditor, {
        content: doc(paragraph(text("Hi")))
      })
      const textbox = HtmlLocator.role("textbox", { name: "Editor" })
      s.expect(textbox).toHaveText("!Hi")
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("handles dropping external text onto the editor surface", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Editor, {
        content: doc(paragraph(text("Hello ")))
      })
      const textbox = HtmlLocator.role("textbox", { name: "Editor" })
      s.drop(textbox, { data: { "text/plain": "world" } })
        .expect(textbox)
        .toHaveText("Hello world")
        .emitted(
          EditorEvents.Changed({
            json: JSON.stringify({
              type: "doc",
              content: [{ type: "paragraph", content: [{ type: "text", text: "Hello world" }] }]
            }),
            html: "<p>Hello world</p>",
            text: "Hello world"
          })
        )
    }).pipe(Effect.scoped, Effect.runSync)
  })
})
