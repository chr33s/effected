import { describe, it } from "node:test"
import { HtmlCommand } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Effect } from "effect"
import {
  Editor,
  EditorEvents,
  createEditor,
  createStarterKit,
  doc,
  mark,
  paragraph,
  text
} from "../src/index.ts"

describe("Editor component", () => {
  it("renders seed content, handles typing, and emits Changed events", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Editor, {
        content: doc(paragraph(text("Hello"))),
        editable: true,
        ariaLabel: "Document editor"
      })

      const textbox = HtmlLocator.role("textbox", { name: "Document editor" })
      s.expect(textbox).toHaveText("Hello")

      s.keydown(textbox, "!")
        .expect(textbox)
        .toHaveText("Hello!")
        .emitted(
          EditorEvents.Changed({
            json: JSON.stringify({
              type: "doc",
              content: [{ type: "paragraph", content: [{ type: "text", text: "Hello!" }] }]
            }),
            html: "<p>Hello!</p>",
            text: "Hello!"
          })
        )
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("toggles formatting via toolbar buttons and keyboard shortcuts", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Editor, {
        content: doc(paragraph(text("hi"))),
        editable: true
      })

      const textbox = HtmlLocator.role("textbox", { name: "Editor" })
      const h1 = HtmlLocator.role("button", { name: "Heading 1" })

      s.expect(h1).toHaveAttribute("aria-pressed", "false")
      s.click(h1)
        .expect(h1)
        .toHaveAttribute("aria-pressed", "true")
        .emitted(
          EditorEvents.Changed({
            json: JSON.stringify({
              type: "doc",
              content: [
                { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "hi" }] }
              ]
            }),
            html: "<h1>hi</h1>",
            text: "hi"
          })
        )
        .resolve(HtmlCommand.Focus, { found: true })

      s.keydown(textbox, "z", { ctrl: true })
        .expect(h1)
        .toHaveAttribute("aria-pressed", "false")
        .emitted(
          EditorEvents.Changed({
            json: JSON.stringify({
              type: "doc",
              content: [{ type: "paragraph", content: [{ type: "text", text: "hi" }] }]
            }),
            html: "<p>hi</p>",
            text: "hi"
          })
        )
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("emits Focused and Blurred events", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Editor, {
        content: doc(paragraph(text("hi")))
      })

      const textbox = HtmlLocator.role("textbox", { name: "Editor" })
      s.focus(textbox).emitted(EditorEvents.Focused())
      s.blur(textbox).emitted(EditorEvents.Blurred())
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("shows placeholder when empty and hides it once text is entered", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Editor, {
        placeholder: "Start writing..."
      })

      const textbox = HtmlLocator.role("textbox", { name: "Editor" })
      s.expect(textbox).toHaveText("Start writing...")
      s.keydown(textbox, "A")
        .expect(textbox)
        .toHaveText("A")
        .emitted(
          EditorEvents.Changed({
            json: JSON.stringify({
              type: "doc",
              content: [{ type: "paragraph", content: [{ type: "text", text: "A" }] }]
            }),
            html: "<p>A</p>",
            text: "A"
          })
        )
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("prevents edits when editable is false", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Editor, {
        content: doc(paragraph(text("Read only"))),
        editable: false
      })

      const textbox = HtmlLocator.role("textbox", { name: "Editor" })
      s.expect(textbox).toHaveAttribute("aria-readonly", "true")
      s.expect(HtmlLocator.role("button", { name: "Bold" })).toBeDisabled()
      s.keydown(textbox, "x").expectIgnored().expect(textbox).toHaveText("Read only")
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("supports createEditor with custom extensions and disabled toolbar", () => {
    const HeadlessEditor = createEditor({
      name: "HeadlessEditor",
      extensions: createStarterKit({ heading: false, link: false }),
      toolbar: false
    })

    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HeadlessEditor, {
        content: doc(paragraph(text("Plain")))
      })

      const textbox = HtmlLocator.role("textbox", { name: "Editor" })
      s.expect(textbox).toHaveText("Plain")
      s.expect(HtmlLocator.role("toolbar")).toBeAbsent()
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("drops unsafe link hrefs in live rendering and groups contiguous marks", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Editor, {
        content: doc(
          paragraph(
            text("bad", [mark("link", { href: "javascript:alert(1)" })]),
            text(" "),
            text("good", [mark("link", { href: "https://effect.website" })])
          )
        )
      })

      s.expect(HtmlLocator.role("link")).toHaveCount(1)
      s.expect(HtmlLocator.role("link")).toHaveAttribute("href", "https://effect.website")
      s.expect(HtmlLocator.role("link")).toHaveText("good")
      s.expect(HtmlLocator.label("Link address")).toHaveValue("https://effect.website")
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("normalizes an empty doc() seed and handles copy/cut on selection", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Editor, {
        content: doc()
      })

      const textbox = HtmlLocator.role("textbox", { name: "Editor" })
      s.keydown(textbox, "H")
        .emitted(
          EditorEvents.Changed({
            json: JSON.stringify({
              type: "doc",
              content: [{ type: "paragraph", content: [{ type: "text", text: "H" }] }]
            }),
            html: "<p>H</p>",
            text: "H"
          })
        )
        .keydown(textbox, "a", { ctrl: true })
        .emitted(
          EditorEvents.Selected({
            anchorPath: [0],
            anchorOffset: 0,
            headPath: [0],
            headOffset: 1
          })
        )
        .keydown(textbox, "c", { ctrl: true })
        .emitted(EditorEvents.Copied({ text: "H" }))
        .keydown(textbox, "x", { ctrl: true })
        .emitted(
          EditorEvents.Copied({ text: "H" }),
          EditorEvents.Changed({
            json: JSON.stringify({
              type: "doc",
              content: [{ type: "paragraph" }]
            }),
            html: "<p></p>",
            text: ""
          })
        )
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("allows keyboard activation of the Unlink button", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Editor, {
        content: doc(paragraph(text("go", [mark("link", { href: "https://effect.website" })])))
      })

      const unlink = HtmlLocator.role("button", { name: "Unlink" })
      s.keydown(unlink, "Enter").resolve(HtmlCommand.Focus, { found: true })
      s.expect(HtmlLocator.label("Link address")).toHaveValue("")
    }).pipe(Effect.scoped, Effect.runSync)
  })
})
