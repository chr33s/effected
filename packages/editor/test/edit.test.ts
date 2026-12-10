import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Result } from "effect"
import {
  boldRule,
  bulletRule,
  deleteBackward,
  deleteForward,
  deleteWordBackward,
  deleteWordForward,
  headingRule,
  insertHardBreak,
  insertText,
  orderedRule,
  plainContext,
  sinkListItem,
  splitBlock,
  toggleList,
  toggleMark,
  toggleWrap
} from "../src/domain/edit.ts"
import {
  Extension,
  Mark,
  Node,
  StarterKit,
  blockquote,
  buildSchema,
  bulletList,
  can,
  caret,
  chain,
  characterCount,
  codeBlock,
  createStarterKit,
  createState,
  decodeDoc,
  dispatch,
  doc,
  element,
  emptyDoc,
  encodeDoc,
  fromJSON,
  fromText,
  getAttributes,
  heading,
  horizontalRule,
  isActive,
  isElement,
  isEmptyDoc,
  isText,
  keyAction,
  listItem,
  mark,
  nodesEqual,
  paragraph,
  plainText,
  selectedText,
  text,
  textOf,
  toHTML,
  toJSON,
  wordCount
} from "../src/index.ts"
import type { Edit, ElementNode } from "../src/index.ts"

const rules = plainContext([headingRule(1), headingRule(2), bulletRule, boldRule])
const plain = plainContext()
const schema = buildSchema(StarterKit)

const at = (
  root: ElementNode,
  path: ReadonlyArray<number>,
  offset: number,
  storedMarks: Edit["storedMarks"] = null
): Edit => ({
  doc: root,
  selection: caret(path, offset),
  storedMarks
})

const paragraphText = (root: ElementNode, index = 0): string => {
  const node = root.content[index]
  return node !== undefined &&
    isElement(node) &&
    (node.type === "paragraph" || node.type === "heading" || node.type === "codeBlock")
    ? textOf(node.content)
    : ""
}

describe("insert and marks", () => {
  it("inserts into the middle of a paragraph", () => {
    const next = insertText(at(doc(paragraph(text("ac"))), [0], 1), "b", plain, { rules: false })
    assert.ok(next)
    assert.equal(paragraphText(next.doc), "abc")
    assert.deepEqual(next.selection.head, { path: [0], offset: 2 })
  })

  it("normalizes CRLF line endings on paste", () => {
    const next = insertText(at(emptyDoc(), [0], 0), "first\r\nsecond", plain, { rules: false })
    assert.ok(next)
    assert.equal(next.doc.content.length, 2)
    assert.equal(paragraphText(next.doc, 0), "first")
    assert.equal(paragraphText(next.doc, 1), "second")
  })

  it("types with stored marks and keeps them for the next character", () => {
    const next = insertText(at(doc(paragraph()), [0], 0, [mark("bold")]), "A", plain, {
      rules: false
    })
    assert.ok(next)
    const paragraphNode = next.doc.content[0]
    assert.ok(paragraphNode && isElement(paragraphNode) && paragraphNode.type === "paragraph")
    const leaf = paragraphNode.content[0]
    assert.ok(leaf && isText(leaf))
    assert.deepEqual(
      leaf.marks.map((item) => item.type),
      ["bold"]
    )
    assert.deepEqual(next.storedMarks, [mark("bold")])
  })

  it("toggles a mark on a range, then removes it when the range is fully marked", () => {
    const start: Edit = {
      doc: doc(paragraph(text("hello"))),
      selection: { anchor: { path: [0], offset: 1 }, head: { path: [0], offset: 4 } },
      storedMarks: null
    }
    const on = toggleMark(start, "bold", {}, plain)
    assert.ok(on)
    const content = on.doc.content[0]
    assert.ok(content && isElement(content) && content.type === "paragraph")
    assert.deepEqual(
      content.content.map((node) =>
        isText(node) ? [node.text, node.marks.map((item) => item.type)] : []
      ),
      [
        ["h", []],
        ["ell", ["bold"]],
        ["o", []]
      ]
    )
    const off = toggleMark({ ...on, selection: start.selection }, "bold", {}, plain)
    assert.ok(off)
    const again = off.doc.content[0]
    assert.ok(again && isElement(again) && again.type === "paragraph")
    assert.equal(textOf(again.content), "hello")
    assert.equal(again.content.length, 1)
  })

  it("turns **bold** into a bold mark even after surrogate-pair emoji", () => {
    let state = at(doc(paragraph()), [0], 0)
    for (const char of Array.from("🚀 **bold**")) {
      const next = insertText(state, char, rules)
      assert.ok(next)
      state = next
    }
    const paragraphNode = state.doc.content[0]
    assert.ok(paragraphNode && isElement(paragraphNode) && paragraphNode.type === "paragraph")
    assert.equal(textOf(paragraphNode.content), "🚀 bold")
    assert.equal(paragraphNode.content.length, 2)
    const second = paragraphNode.content[1]
    assert.ok(second && isText(second))
    assert.equal(second.text, "bold")
    assert.equal(second.marks[0]?.type, "bold")
    assert.deepEqual(state.selection.head, { path: [0], offset: 6 })
  })

  it("clears all marks on a selection with unsetAllMarks", () => {
    const start = createState(
      doc(paragraph(text("styled", [mark("bold"), mark("italic"), mark("underline")]))),
      {
        anchor: { path: [0], offset: 0 },
        head: { path: [0], offset: 6 }
      }
    )
    const cleared = dispatch(schema, start, "unsetAllMarks")
    assert.ok(cleared)
    assert.equal(isActive(schema, cleared, "bold"), false)
    assert.equal(isActive(schema, cleared, "italic"), false)
    assert.equal(isActive(schema, cleared, "underline"), false)
  })
})

describe("blocks", () => {
  it("splits a heading into a heading and a paragraph", () => {
    const next = splitBlock(at(doc(heading(1, text("Title"))), [0], 5), plain)
    assert.ok(next)
    assert.equal(next.doc.content[0]?.type, "heading")
    assert.equal(next.doc.content[1]?.type, "paragraph")
    assert.deepEqual(next.selection.head, { path: [1], offset: 0 })
  })

  it("inserts a newline inside a code block", () => {
    const next = splitBlock(at(doc(codeBlock(text("ab"))), [0], 1), plain)
    assert.ok(next)
    assert.equal(next.doc.content.length, 1)
    assert.equal(paragraphText(next.doc), "a\nb")
  })

  it("converts heading, listItem, and blockquote on Backspace at offset 0", () => {
    const fromHeading = deleteBackward(at(doc(heading(2, text("Title"))), [0], 0), plain)
    assert.ok(fromHeading)
    assert.equal(fromHeading.doc.content[0]?.type, "paragraph")
    assert.equal(paragraphText(fromHeading.doc), "Title")

    const fromList = deleteBackward(
      at(doc(bulletList(listItem(paragraph(text("Item"))))), [0, 0, 0], 0),
      plain
    )
    assert.ok(fromList)
    assert.equal(fromList.doc.content[0]?.type, "paragraph")
    assert.equal(paragraphText(fromList.doc), "Item")

    const fromQuote = deleteBackward(
      at(doc(blockquote(paragraph(text("Quote")))), [0, 0], 0),
      plain
    )
    assert.ok(fromQuote)
    assert.equal(fromQuote.doc.content[0]?.type, "paragraph")
    assert.equal(paragraphText(fromQuote.doc), "Quote")
  })

  it("keeps the rest of a list item when enter is pressed in an empty sibling", () => {
    const next = splitBlock(
      at(doc(bulletList(listItem(paragraph(text("keep")), paragraph()))), [0, 0, 1], 0),
      plain
    )
    assert.ok(next)
    const list = next.doc.content[0]
    assert.ok(list && isElement(list) && list.type === "bulletList")
    assert.equal(list.content.length, 2)
    const kept = list.content[0]
    assert.ok(kept && isElement(kept) && kept.type === "listItem")
    const keptText = kept.content[0]
    assert.ok(keptText && isElement(keptText) && keptText.type === "paragraph")
    assert.equal(textOf(keptText.content), "keep")
  })

  it("splits a list item and lifts an empty item out of the list", () => {
    const split = splitBlock(
      at(doc(bulletList(listItem(paragraph(text("One"))))), [0, 0, 0], 3),
      plain
    )
    assert.ok(split)
    const list = split.doc.content[0]
    assert.ok(list && isElement(list) && list.type === "bulletList")
    assert.equal(list.content.length, 2)
    const lifted = splitBlock({ ...split, selection: caret([0, 1, 0], 0) }, plain)
    assert.ok(lifted)
    assert.equal(lifted.doc.content[0]?.type, "bulletList")
    assert.equal(lifted.doc.content[1]?.type, "paragraph")
  })

  it("joins a paragraph backward and refuses to delete before the document", () => {
    const joined = deleteBackward(
      at(doc(paragraph(text("ab")), paragraph(text("cd"))), [1], 0),
      plain
    )
    assert.ok(joined)
    assert.equal(joined.doc.content.length, 1)
    assert.equal(paragraphText(joined.doc), "abcd")
    assert.equal(deleteBackward(at(doc(paragraph(text("ab"))), [0], 0), plain), null)
  })

  it("deletes words backward and forward", () => {
    const back = deleteWordBackward(at(doc(paragraph(text("hello world"))), [0], 11), plain)
    assert.ok(back)
    assert.equal(paragraphText(back.doc), "hello ")
    const fwd = deleteWordForward(at(doc(paragraph(text("hello world"))), [0], 0), plain)
    assert.ok(fwd)
    assert.equal(paragraphText(fwd.doc), " world")
  })

  it("deletes a selection that crosses blocks", () => {
    const next = deleteBackward(
      {
        doc: doc(paragraph(text("hello")), paragraph(text("world"))),
        selection: { anchor: { path: [0], offset: 3 }, head: { path: [1], offset: 2 } },
        storedMarks: null
      },
      plain
    )
    assert.ok(next)
    assert.equal(next.doc.content.length, 1)
    assert.equal(paragraphText(next.doc), "helrld")
  })

  it("deletes forward across the end of a block", () => {
    const next = deleteForward(at(doc(paragraph(text("ab")), paragraph(text("cd"))), [0], 2), plain)
    assert.ok(next)
    assert.equal(paragraphText(next.doc), "abcd")
  })

  it("wraps a paragraph in a bullet list and lifts it back out", () => {
    const wrapped = toggleList(at(doc(paragraph(text("Item"))), [0], 4), "bulletList", plain)
    assert.ok(wrapped)
    assert.equal(wrapped.doc.content[0]?.type, "bulletList")
    assert.deepEqual(wrapped.selection.head.path, [0, 0, 0])
    const lifted = toggleList(wrapped, "bulletList", plain)
    assert.ok(lifted)
    assert.equal(lifted.doc.content[0]?.type, "paragraph")
    assert.equal(paragraphText(lifted.doc), "Item")
  })

  it("turns a bullet list into an ordered list", () => {
    const next = toggleList(
      at(doc(bulletList(listItem(paragraph(text("Item"))))), [0, 0, 0], 0),
      "orderedList",
      plain
    )
    assert.ok(next)
    assert.equal(next.doc.content[0]?.type, "orderedList")
  })

  it("wraps and unwraps a blockquote", () => {
    const wrapped = toggleWrap(at(doc(paragraph(text("Note"))), [0], 0), "blockquote", plain)
    assert.ok(wrapped)
    assert.equal(wrapped.doc.content[0]?.type, "blockquote")
    const unwrapped = toggleWrap(wrapped, "blockquote", plain)
    assert.ok(unwrapped)
    assert.equal(unwrapped.doc.content[0]?.type, "paragraph")
  })

  it("preserves text when inserting horizontal rule on a non-empty paragraph", () => {
    const state = createState(doc(paragraph(text("Keep me"))))
    const next = dispatch(schema, state, "setHorizontalRule")
    assert.ok(next)
    assert.equal(next.doc.content[0]?.type, "paragraph")
    assert.equal(paragraphText(next.doc, 0), "Keep me")
    assert.equal(next.doc.content[1]?.type, "horizontalRule")
    assert.equal(next.doc.content[2]?.type, "paragraph")
    assert.deepEqual(next.selection.head, { path: [2], offset: 0 })
  })

  it("wraps every selected sibling paragraph in one list and one quote", () => {
    const root = doc(paragraph(text("One")), paragraph(text("Two")))
    const selection = { anchor: { path: [0], offset: 0 }, head: { path: [1], offset: 3 } }
    const listed = toggleList({ doc: root, selection, storedMarks: null }, "bulletList", plain)
    assert.ok(listed)
    assert.equal(listed.doc.content[0]?.type, "bulletList")
    const list = listed.doc.content[0]
    assert.ok(list && isElement(list) && list.type === "bulletList")
    assert.equal(list.content.length, 2)
    const quoted = toggleWrap({ doc: root, selection, storedMarks: null }, "blockquote", plain)
    assert.ok(quoted)
    assert.equal(quoted.doc.content[0]?.type, "blockquote")
    const quote = quoted.doc.content[0]
    assert.ok(quote && isElement(quote) && quote.type === "blockquote")
    assert.equal(quote.content.length, 2)
    assert.deepEqual(quoted.selection, {
      anchor: { path: [0, 0], offset: 0 },
      head: { path: [0, 1], offset: 3 }
    })
  })

  it("turns a numbered marker into an ordered list and nests the next item", () => {
    let state = at(doc(paragraph()), [0], 0)
    const context = plainContext([orderedRule])
    for (const char of Array.from("1. ")) {
      const next = insertText(state, char, context)
      assert.ok(next)
      state = next
    }
    assert.equal(state.doc.content[0]?.type, "orderedList")
    const nested = sinkListItem(
      at(
        doc(bulletList(listItem(paragraph(text("A"))), listItem(paragraph(text("B"))))),
        [0, 1, 0],
        1
      ),
      plain
    )
    assert.ok(nested)
    const list = nested.doc.content[0]
    assert.ok(list && isElement(list) && list.type === "bulletList" && list.content.length === 1)
    const item = list.content[0]
    assert.ok(item && isElement(item) && item.type === "listItem")
    assert.equal(item.content[1]?.type, "bulletList")
  })

  it("inserts a hard break inside the paragraph", () => {
    const next = insertHardBreak(at(doc(paragraph(text("ab"))), [0], 1), plain)
    assert.ok(next)
    assert.equal(next.doc.content.length, 1)
    assert.equal(paragraphText(next.doc), "a\nb")
  })

  it("makes a heading from a markdown marker", () => {
    let state = at(doc(paragraph()), [0], 0)
    for (const char of Array.from("# ")) {
      const next = insertText(state, char, rules)
      assert.ok(next)
      state = next
    }
    assert.equal(state.doc.content[0]?.type, "heading")
    const first = state.doc.content[0]
    assert.equal(first !== undefined && isElement(first) && first.attrs.level, 1)
  })
})

describe("commands, queries, and extensions", () => {
  it("records one undo step for a chain and leaves the document alone when a step fails", () => {
    const state = createState(doc(paragraph(text("hello"))))
    const changed = chain(schema, state, [
      { name: "toggleBold" },
      { name: "insertText", args: { text: "!" } }
    ])
    assert.ok(changed)
    assert.equal(changed.undo.length, 1)
    const undone = dispatch(schema, changed, "undo")
    assert.ok(undone)
    assert.equal(paragraphText(undone.doc), "hello")
    assert.equal(chain(schema, state, [{ name: "toggleBold" }, { name: "missing" }]), null)
    assert.equal(can(schema, state, "deleteBackward"), true)
    assert.equal(can(schema, createState(doc(paragraph())), "deleteBackward"), false)
  })

  it("reports active marks, headings, attributes, and selected text", () => {
    const state = createState(
      doc(
        heading(
          2,
          text("Title", [mark("italic"), mark("link", { href: "https://effect.website" })])
        )
      ),
      { anchor: { path: [0], offset: 0 }, head: { path: [0], offset: 5 } }
    )
    assert.equal(isActive(schema, state, "heading", { level: 2 }), true)
    assert.equal(isActive(schema, state, "heading", { level: 1 }), false)
    assert.equal(isActive(schema, state, "italic"), true)
    assert.equal(isActive(schema, state, "bold"), false)
    assert.deepEqual(getAttributes(schema, state, "heading"), { level: 2 })
    assert.deepEqual(getAttributes(schema, state, "link"), { href: "https://effect.website" })
    assert.equal(selectedText(schema, state), "Title")
  })

  it("computes plainText, wordCount, characterCount, isEmptyDoc, and fromText", () => {
    const document = fromText("Hello world\nSecond line")
    assert.equal(isEmptyDoc(document), false)
    assert.equal(isEmptyDoc(emptyDoc()), true)
    assert.equal(plainText(document, schema), "Hello world\nSecond line")
    assert.equal(wordCount(document, schema), 4)
    assert.equal(characterCount(document, schema), 22)
  })

  it("maps shortcuts and word/document navigation keys", () => {
    const bold = keyAction(schema, {
      key: "b",
      shift: false,
      ctrl: true,
      meta: false,
      alt: false,
      composing: false
    })
    assert.deepEqual(bold, { command: "toggleBold", args: {} })

    const wordLeft = keyAction(schema, {
      key: "ArrowLeft",
      shift: false,
      ctrl: false,
      meta: false,
      alt: true,
      composing: false
    })
    assert.deepEqual(wordLeft, { command: "move", args: { direction: "wordLeft", shift: false } })

    const wordDel = keyAction(schema, {
      key: "Backspace",
      shift: false,
      ctrl: false,
      meta: false,
      alt: true,
      composing: false
    })
    assert.deepEqual(wordDel, { command: "deleteWordBackward", args: {} })

    const moved = dispatch(schema, createState(doc(paragraph(text("hello world")))), "move", {
      direction: "wordLeft",
      shift: false
    })
    assert.ok(moved)
    assert.equal(moved.selection.head.offset, 6)
    assert.equal(moved.undo.length, 0)
  })

  it("supports createStarterKit options and custom extensions with renderHTML", () => {
    const minimal = buildSchema(createStarterKit({ heading: false, link: false }))
    assert.equal(minimal.commands.has("toggleHeading"), false)
    assert.equal(minimal.commands.has("setLink"), false)
    assert.equal(minimal.commands.has("toggleBold"), true)

    const Highlight = Mark.define({
      name: "highlight",
      rank: 1,
      renderHTML: (m, inner, { escapeAttr }) =>
        `<mark data-color="${escapeAttr(String(m.attrs.color ?? "yellow"))}">${inner}</mark>`
    })
    const Callout = Node.define({
      name: "callout",
      group: "block",
      renderHTML: (_node, { renderChildren }) =>
        `<aside class="callout">${renderChildren()}</aside>`
    })
    const Ping = Extension.define({
      name: "ping",
      priority: 200,
      shortcuts: { "Mod-k": "toggleBold" }
    })
    const customSchema = buildSchema([...StarterKit, Highlight, Callout, Ping])
    const customDoc = doc(
      element("callout", [paragraph(text("note", [mark("highlight", { color: "amber" })]))])
    )
    assert.equal(
      toHTML(customDoc, customSchema.htmlOptions),
      '<aside class="callout"><p><mark data-color="amber">note</mark></p></aside>'
    )
    const json = Result.getOrThrow(toJSON(customDoc))
    const parsed = Result.getOrThrow(fromJSON(json, { allowedTypes: customSchema.nodeTypes }))
    assert.equal(nodesEqual(parsed, customDoc), true)
    assert.ok(Result.isFailure(fromJSON(json)), "an unregistered extension node is refused")
  })

  it("redoes an undone insert and respects historyLimit", () => {
    const limitedSchema = buildSchema(StarterKit, { historyLimit: 2 })
    let state = createState(doc(paragraph()))
    for (const token of ["a ", "b ", "c "]) {
      const next = dispatch(limitedSchema, state, "insertText", { text: token })
      assert.ok(next)
      state = next
    }
    assert.equal(state.undo.length, 2)
    const undone = dispatch(limitedSchema, state, "undo")
    assert.ok(undone)
    const redone = dispatch(limitedSchema, undone, "redo")
    assert.ok(redone)
    assert.equal(paragraphText(redone.doc), "a b c ")
  })

  it("validates link schemes, groups typing undo, and supports setContent", () => {
    const state = createState(doc(paragraph(text("hi", [mark("bold")]))))
    assert.equal(dispatch(schema, state, "unsetLink"), state)
    assert.equal(dispatch(schema, state, "setLink", { href: "javascript:alert(1)" }), null)
    assert.equal(can(schema, state, "unsetLink"), false)

    let word = createState(doc(paragraph()))
    for (const char of ["a", "b", " ", "c"]) {
      const next = dispatch(schema, word, "insertText", { text: char })
      assert.ok(next)
      word = next
    }
    assert.equal(word.undo.length, 3)
    assert.equal(paragraphText(word.doc), "ab c")
    const withoutC = dispatch(schema, word, "undo")
    assert.equal(withoutC && paragraphText(withoutC.doc), "ab ")

    let rule = createState(doc(paragraph()))
    for (const char of Array.from("---")) {
      const next = dispatch(schema, rule, "insertText", { text: char })
      assert.ok(next)
      rule = next
    }
    assert.equal(rule.doc.content[0]?.type, "horizontalRule")
    assert.equal(rule.doc.content[1]?.type, "paragraph")

    const replaced = dispatch(schema, state, "setContent", {
      json: JSON.stringify(Result.getOrThrow(toJSON(doc(paragraph(text("fresh"))))))
    })
    assert.ok(replaced)
    assert.equal(paragraphText(replaced.doc), "fresh")
    assert.equal(replaced.undo.length, 1)
  })
})

describe("html, json, and Effect Schema", () => {
  it("renders marks, headings, lists and escaped text", () => {
    const html = toHTML(
      doc(
        heading(1, text("A & B")),
        paragraph(text("plain "), text("bold", [mark("bold")]), text("<tag>")),
        bulletList(listItem(paragraph(text("item")))),
        codeBlock(text("x < y"))
      )
    )
    assert.equal(toHTML(doc(horizontalRule())), "<hr>")
    assert.ok(
      Result.isFailure(
        fromJSON({
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "bulletList" }] }]
        })
      )
    )
    assert.equal(
      html,
      [
        "<h1>A &amp; B</h1>",
        "<p>plain <strong>bold</strong>&lt;tag&gt;</p>",
        "<ul><li><p>item</p></li></ul>",
        "<pre><code>x &lt; y</code></pre>"
      ].join("\n")
    )
    assert.equal(
      toHTML(paragraph(text("x", [mark("bold"), mark("link", { href: "https://example.com" })]))),
      '<p><a href="https://example.com"><strong>x</strong></a></p>'
    )
  })

  it("round-trips JSON and Effect Schema codecs", () => {
    const root = doc(heading(2, text("Hi")), paragraph(text("there", [mark("italic")])))
    const json = Result.getOrThrow(toJSON(root))
    assert.deepEqual(json, {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Hi" }] },
        {
          type: "paragraph",
          content: [{ type: "text", text: "there", marks: [{ type: "italic" }] }]
        }
      ]
    })
    assert.deepEqual(Result.getOrThrow(fromJSON(json)), root)

    const encoded = Result.getOrThrow(encodeDoc(root))
    const decoded = Result.getOrThrow(decodeDoc(encoded))
    assert.equal(nodesEqual(decoded, root), true)
    assert.ok(Result.isFailure(decodeDoc(paragraph(text("not a doc")))))
  })
})
