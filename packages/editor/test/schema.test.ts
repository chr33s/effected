import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Result, Schema } from "effect"
import {
  Extension,
  Node,
  StarterKit,
  buildSchema,
  createStarterKit,
  createState,
  decodeDoc,
  dispatch,
  doc,
  editOutcome,
  element,
  encodeDoc,
  fromHTML,
  fromJSON,
  heading,
  headingLevel,
  mark,
  paragraph,
  plainText,
  text,
  toHTML,
  withArgs
} from "../src/index.ts"
import { insertText } from "../src/domain/edit.ts"
import type { ElementNode } from "../src/index.ts"

const schema = buildSchema(StarterKit)

const decoded = (input: unknown): ElementNode => Result.getOrThrow(decodeDoc(input))

/** An extension whose `write` command inserts `value`. */
const writing = (name: string, value: string) =>
  Extension.define({
    name,
    commands: {
      write: ({ state, schema: context }) => editOutcome(insertText(state, value, context))
    }
  })

describe("heading level", () => {
  it("reads one normalised level in the view and in toHTML", () => {
    const loose = element("heading", [text("Title")], { level: "2" })
    assert.equal(headingLevel(loose), 2)
    assert.equal(toHTML(loose), "<h2>Title</h2>")
    assert.equal(toHTML(element("heading", [text("Title")], { level: 9 })), "<h1>Title</h1>")
  })

  it("decodes a string level to a number and a missing level to 1", () => {
    const fromString = decoded({
      type: "doc",
      content: [{ type: "heading", attrs: { level: "3" }, content: [{ type: "text", text: "x" }] }]
    })
    assert.deepEqual(fromString, doc(heading(3, text("x"))))
    assert.deepEqual(decoded({ type: "doc", content: [{ type: "heading" }] }), doc(heading(1)))
    assert.ok(
      Result.isFailure(
        decodeDoc({ type: "doc", content: [{ type: "heading", attrs: { level: 7 } }] })
      )
    )
  })

  it("normalises the level commands write", () => {
    const state = createState(doc(heading(1, text("Title"))))
    const updated = dispatch(schema, state, "updateAttributes", {
      type: "heading",
      attrs: { level: "3" }
    })
    assert.deepEqual(updated?.doc, doc(heading(3, text("Title"))))
    assert.equal(
      dispatch(schema, state, "updateAttributes", { type: "heading", attrs: { level: 9 } }),
      null
    )
    const toggled = dispatch(schema, createState(doc(paragraph(text("x")))), "toggleNode", {
      type: "heading",
      attrs: { level: "2" }
    })
    assert.deepEqual(toggled?.doc, doc(heading(2, text("x"))))
  })
})

describe("document Schema", () => {
  it("checks each built-in node's children", () => {
    const refused = [
      { type: "doc", content: [{ type: "paragraph", content: [{ type: "paragraph" }] }] },
      { type: "doc", content: [{ type: "bulletList", content: [{ type: "paragraph" }] }] },
      {
        type: "doc",
        content: [{ type: "horizontalRule", content: [{ type: "text", text: "x" }] }]
      },
      { type: "doc", content: [{ type: "text", text: "loose" }] },
      { type: "doc", content: [{ type: "listItem", content: [{ type: "paragraph" }] }] },
      { type: "doc", content: [{ type: "blockquote", content: [{ type: "doc" }] }] }
    ]
    for (const input of refused) {
      assert.ok(Result.isFailure(decodeDoc(input)), JSON.stringify(input))
    }
    const nested = {
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                { type: "paragraph" },
                { type: "orderedList", content: [{ type: "listItem" }] }
              ]
            }
          ]
        },
        { type: "callout", content: [{ type: "paragraph" }] }
      ]
    }
    assert.ok(Result.isSuccess(decodeDoc(nested)))
  })

  it("reports why Tiptap JSON is refused instead of returning undefined", () => {
    const result = fromJSON({ type: "doc", content: [{ type: "callout" }] })
    assert.ok(Result.isFailure(result))
    assert.match(result.failure.message, /registered node type/)
    assert.ok(
      Result.isSuccess(
        fromJSON(
          { type: "doc", content: [{ type: "callout" }] },
          { allowedTypes: new Set(["callout"]) }
        )
      )
    )
  })

  it("validates what the HTML parser builds", () => {
    const rules = [{ tag: "section", node: "paragraph" }]
    const parsed = fromHTML("<section><p>a</p><p>b</p></section>", { rules })
    assert.ok(Result.isFailure(parsed), "a paragraph can't hold paragraphs")
    const callout = fromHTML("<aside><p>a</p></aside>", {
      rules: [{ tag: "aside", node: "callout" }]
    })
    assert.deepEqual(Result.getOrThrow(callout), doc(element("callout", [paragraph(text("a"))])))
  })
})

describe("command args", () => {
  const state = createState(doc(paragraph(text("hello"))))

  // `setContent` must not trust any object with `type` and `content` as a document.
  it("decodes setContent's doc, json and html with the editor's document Schema", () => {
    assert.equal(
      dispatch(schema, state, "setContent", { doc: { type: "doc", content: "nope" } }),
      null
    )
    assert.equal(
      dispatch(schema, state, "setContent", {
        doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "bulletList" }] }] }
      }),
      null
    )
    assert.equal(dispatch(schema, state, "setContent", { json: "{not json" }), null)
    assert.equal(
      dispatch(schema, state, "setContent", {
        json: JSON.stringify({ type: "doc", content: [{ type: "callout" }] })
      }),
      null,
      "a node type no extension registers"
    )
    const fromJson = dispatch(schema, state, "setContent", {
      json: JSON.stringify({ type: "doc", content: [{ type: "heading", attrs: { level: "2" } }] })
    })
    assert.deepEqual(fromJson?.doc, doc(heading(2)))
    const withCallout = buildSchema([
      ...StarterKit,
      Node.define({ name: "callout", group: "block" })
    ])
    assert.ok(
      dispatch(withCallout, state, "setContent", {
        doc: { type: "doc", content: [{ type: "callout", content: [{ type: "paragraph" }] }] }
      })
    )
  })

  it("returns null for args that don't decode", () => {
    assert.equal(dispatch(schema, state, "move", { direction: "sideways" }), null)
    assert.equal(dispatch(schema, state, "toggleHeading", { level: "7" }), null)
    assert.equal(dispatch(schema, state, "insertText", {}), null)
    assert.equal(dispatch(schema, state, "insertContent", { content: { type: 1 } }), null)
    assert.equal(
      dispatch(schema, state, "deleteRange", { from: { path: [0] }, to: { path: [0], offset: 2 } }),
      null
    )
    assert.equal(dispatch(schema, state, "resetAttributes", { type: "heading", keys: [] }), null)
    assert.equal(
      dispatch(schema, state, "updateAttributes", { type: "heading", attrs: { path: [0] } }),
      null
    )
  })

  it("decodes defaults and string levels", () => {
    assert.deepEqual(dispatch(schema, state, "setHeading")?.doc, doc(heading(1, text("hello"))))
    assert.deepEqual(
      dispatch(schema, state, "toggleHeading", { level: "4" })?.doc,
      doc(heading(4, text("hello")))
    )
    assert.equal(
      plainText(dispatch(schema, state, "move", { direction: "home" })?.doc ?? doc()),
      "hello"
    )
  })

  it("builds commands from an args Schema with withArgs", () => {
    const Shout = Extension.define({
      name: "shout",
      commands: {
        shout: withArgs(
          Schema.Struct({ times: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })) }),
          ({ state: current, schema: context }, { times }) =>
            editOutcome(insertText(current, "!".repeat(times), context))
        )
      }
    })
    const s = buildSchema([...StarterKit, Shout])
    assert.equal(plainText(dispatch(s, state, "shout", { times: 2 })?.doc ?? doc()), "hello!!")
    assert.equal(dispatch(s, state, "shout", { times: 5 }), null)
    assert.equal(dispatch(s, state, "shout", { times: "2" }), null)
  })
})

describe("extension options and order", () => {
  it("passes the configured options to the extension's commands and storage", () => {
    const Greeting = Extension.define({
      name: "greeting",
      options: { word: "hello" },
      storage: (options) => ({ word: options.word ?? null }),
      commands: {
        greet: ({ state, schema: context, options }) =>
          editOutcome(insertText(state, String(options.word), context))
      }
    })
    const empty = createState(doc(paragraph()))
    const plain = buildSchema([...StarterKit, Greeting])
    assert.equal(plainText(dispatch(plain, empty, "greet")?.doc ?? doc()), "hello")

    const configured = buildSchema([...StarterKit, Greeting.configure({ word: "howdy" })])
    assert.equal(plainText(dispatch(configured, empty, "greet")?.doc ?? doc()), "howdy")
    assert.deepEqual(configured.storage.get("greeting"), { word: "howdy" })
    assert.deepEqual(configured.commands.get("greet")?.options, { word: "howdy" })
  })

  // Ties go by position in `extensions`, not creation order.
  it("breaks priority ties by position in the extensions array", () => {
    const First = writing("first", "1")
    const Second = writing("second", "2")
    const empty = createState(doc(paragraph()))
    const written = (extensions: ReadonlyArray<typeof First>) =>
      plainText(dispatch(buildSchema([...StarterKit, ...extensions]), empty, "write")?.doc ?? doc())

    assert.equal(written([First, Second]), "2")
    assert.equal(written([Second, First]), "1")
    // Configuring an extension later doesn't move it.
    const Reconfigured = First.configure({})
    assert.equal(written([Reconfigured, Second]), "2")
  })
})

describe("hard break", () => {
  const json = {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "a" },
          { type: "hardBreak" },
          { type: "text", text: "b", marks: [{ type: "bold" }] },
          { type: "hardBreak", marks: [{ type: "bold" }] },
          { type: "text", text: "c", marks: [{ type: "bold" }] },
          { type: "hardBreak" }
        ]
      },
      { type: "heading", attrs: { level: 2 }, content: [{ type: "hardBreak" }] },
      { type: "codeBlock", content: [{ type: "text", text: "x\ny" }] }
    ]
  }

  it("decodes Tiptap hardBreak nodes as line breaks in the text around them", () => {
    const bold = [mark("bold")]
    assert.deepEqual(
      decoded(json),
      doc(
        paragraph(text("a\n"), text("b\nc", bold), text("\n")),
        heading(2, text("\n")),
        element("codeBlock", [text("x\ny")])
      )
    )
  })

  it("encodes line breaks back to the same Tiptap JSON", () => {
    assert.deepEqual(Result.getOrThrow(encodeDoc(decoded(json))), json)
    assert.deepEqual(Result.getOrThrow(fromJSON(json)), decoded(json))
  })

  it("reads and writes <br> in HTML", () => {
    const parsed = Result.getOrThrow(fromHTML("<p>a<br>b</p>"))
    assert.deepEqual(Result.getOrThrow(encodeDoc(parsed)), {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "a" }, { type: "hardBreak" }, { type: "text", text: "b" }]
        }
      ]
    })
    assert.equal(toHTML(decoded(json)).split("\n")[0], "<p>a<br><strong>b<br>c</strong><br></p>")
  })

  it("inserts one with Shift-Enter", () => {
    const state = createState(doc(paragraph(text("ab"))), {
      selection: { anchor: { path: [0], offset: 1 }, head: { path: [0], offset: 1 } },
      schema
    })
    const next = dispatch(schema, state, "insertHardBreak")
    assert.ok(next !== null)
    assert.deepEqual(Result.getOrThrow(encodeDoc(next.doc)).content?.[0], {
      type: "paragraph",
      content: [{ type: "text", text: "a" }, { type: "hardBreak" }, { type: "text", text: "b" }]
    })
  })
})

describe("heading levels", () => {
  const limited = buildSchema(createStarterKit({ heading: { levels: [1, 2, 3] } }))
  const at = (block: ElementNode, offset: number) =>
    createState(doc(block), {
      selection: { anchor: { path: [0], offset }, head: { path: [0], offset } },
      schema: limited
    })
  const typed = (context: typeof limited, marker: string) =>
    dispatch(
      context,
      createState(doc(paragraph(text(marker))), {
        selection: {
          anchor: { path: [0], offset: marker.length },
          head: { path: [0], offset: marker.length }
        },
        schema: context
      }),
      "insertText",
      { text: " " }
    )?.doc

  it("refuses the commands of other levels", () => {
    const state = at(paragraph(text("x")), 0)
    assert.equal(dispatch(limited, state, "toggleHeading", { level: 4 }), null)
    assert.equal(dispatch(limited, state, "setHeading", { level: "5" }), null)
    assert.deepEqual(
      dispatch(limited, state, "toggleHeading", { level: 3 })?.doc,
      doc(heading(3, text("x")))
    )
  })

  it("has a shortcut and an input rule for each level only", () => {
    const levels = limited.shortcuts
      .filter((shortcut) => shortcut.command === "toggleHeading")
      .map((shortcut) => shortcut.args.level)
    assert.deepEqual(
      levels.toSorted((left, right) => Number(left) - Number(right)),
      [1, 2, 3]
    )
    assert.deepEqual(typed(limited, "##"), doc(heading(2)))
    assert.deepEqual(typed(limited, "####"), doc(paragraph(text("#### "))))
  })

  it("parses pasted headings of other levels as paragraphs", () => {
    const parsed = Result.getOrThrow(fromHTML("<h2>a</h2><h5>b</h5>", limited.parseHTMLOptions))
    assert.deepEqual(parsed, doc(heading(2, text("a")), paragraph(text("b"))))
  })

  it("leaves the # rules out with headings, and with input rules", () => {
    const headless = buildSchema(createStarterKit({ heading: false }))
    assert.deepEqual(typed(headless, "#"), doc(paragraph(text("# "))))
    const ruleless = buildSchema(createStarterKit({ inputRules: false }))
    assert.deepEqual(typed(ruleless, "#"), doc(paragraph(text("# "))))
    assert.deepEqual(typed(schema, "###"), doc(heading(3)))
  })
})
