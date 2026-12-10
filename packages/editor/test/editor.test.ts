import { describe, it } from "node:test"
import { HtmlCommand } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect } from "effect"
import {
  Editor,
  EditorEvents,
  EditorMessage,
  WriteClipboard,
  createEditor,
  createStarterKit,
  doc,
  element,
  heading,
  mark,
  paragraph,
  text
} from "../src/index.ts"

const char = (value: string) =>
  Locator.and(Locator.className("effected-editor-char"), Locator.text(value))

const selected = Locator.className("is-selected")

const range = (anchor: number, head: number) => ({
  selection: { anchor: { path: [0], offset: anchor }, head: { path: [0], offset: head } }
})

describe("Editor component", () => {
  it("renders seed content, handles typing, and emits Changed events", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Editor, {
        initialContent: doc(paragraph(text("Hello"))),
        editable: true,
        ariaLabel: "Document editor"
      })

      const textbox = HtmlLocator.role("textbox", { name: "Document editor" })
      s.expect(textbox).toHaveText("Hello")

      s.keydown(textbox, "!")
        .expect(textbox)
        .toHaveText("Hello!")
        .emitted(EditorEvents.Changed({ doc: doc(paragraph(text("Hello!"))) }))
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("toggles formatting via toolbar buttons and keyboard shortcuts", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Editor, {
        initialContent: doc(paragraph(text("hi"))),
        editable: true
      })

      const textbox = HtmlLocator.role("textbox", { name: "Editor" })
      const h1 = HtmlLocator.role("button", { name: "Heading 1" })

      s.expect(h1).toHaveAttribute("aria-pressed", "false")
      s.click(h1)
        .expect(h1)
        .toHaveAttribute("aria-pressed", "true")
        .emitted(EditorEvents.Changed({ doc: doc(heading(1, text("hi"))) }))
        .resolve(HtmlCommand.Focus, { found: true })

      s.keydown(textbox, "z", { ctrl: true })
        .expect(h1)
        .toHaveAttribute("aria-pressed", "false")
        .emitted(EditorEvents.Changed({ doc: doc(paragraph(text("hi"))) }))
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("emits Focused and Blurred events", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Editor, {
        initialContent: doc(paragraph(text("hi")))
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
        .emitted(EditorEvents.Changed({ doc: doc(paragraph(text("A"))) }))
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("prevents edits when editable is false", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Editor, {
        initialContent: doc(paragraph(text("Read only"))),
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
        initialContent: doc(paragraph(text("Plain")))
      })

      const textbox = HtmlLocator.role("textbox", { name: "Editor" })
      s.expect(textbox).toHaveText("Plain")
      s.expect(HtmlLocator.role("toolbar")).toBeAbsent()
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("drops unsafe link hrefs in live rendering and groups contiguous marks", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Editor, {
        initialContent: doc(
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

  it("normalizes an empty doc() seed and copies and cuts through the clipboard", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Editor, {
        initialContent: doc()
      })

      const textbox = HtmlLocator.role("textbox", { name: "Editor" })
      const all = {
        anchor: { path: [0], offset: 0 },
        head: { path: [0], offset: 1 }
      }
      s.keydown(textbox, "H")
        .emitted(EditorEvents.Changed({ doc: doc(paragraph(text("H"))) }))
        .keydown(textbox, "a", { ctrl: true })
        .emitted(EditorEvents.Selected({ selection: all }))
        // `Copied` waits for the clipboard: it is a fact, not a request.
        .keydown(textbox, "c", { ctrl: true })
        .expectExact(WriteClipboard.make({ text: "H" }))
        .resolve(WriteClipboard, EditorMessage.SucceededWriteClipboard({ text: "H" }))
        .emitted(EditorEvents.Copied({ text: "H" }))
        .keydown(textbox, "x", { ctrl: true })
        .expect(textbox)
        .toHaveText("H")
        .resolve(WriteClipboard, EditorMessage.SucceededWriteClipboard({ text: "H" }))
        .emitted(
          EditorEvents.Copied({ text: "H" }),
          EditorEvents.Changed({ doc: doc(paragraph()) })
        )
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("allows keyboard activation of the Unlink button", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Editor, {
        initialContent: doc(
          paragraph(text("go", [mark("link", { href: "https://effect.website" })]))
        )
      })

      const unlink = HtmlLocator.role("button", { name: "Unlink" })
      s.keydown(unlink, "Enter").resolve(HtmlCommand.Focus, { found: true })
      s.expect(HtmlLocator.label("Link address")).toHaveValue("")
    }).pipe(Effect.scoped, Effect.runSync)
  })

  it("submits the link form with the href typed into it", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Editor, {
        initialContent: doc(paragraph(text("go")))
      })
      const textbox = HtmlLocator.role("textbox", { name: "Editor" })
      const address = HtmlLocator.label("Link address")
      s.keydown(textbox, "a", { ctrl: true })
        .emitted(
          EditorEvents.Selected({
            selection: { anchor: { path: [0], offset: 0 }, head: { path: [0], offset: 2 } }
          })
        )
        .type(address, "https://effect.website")
        .submit(address)
        .emitted(
          EditorEvents.Changed({
            doc: doc(paragraph(text("go", [mark("link", { href: "https://effect.website" })])))
          })
        )
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(HtmlLocator.role("link"))
        .toHaveAttribute("href", "https://effect.website")
    }).pipe(Effect.scoped, Effect.runSync)
  })

  // The view and `toHTML` must both read the level through the heading attrs Schema.
  it("draws a heading at the level toHTML gives it, whether the level is a number or a string", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Editor, {
        initialContent: doc(element("heading", [text("Title")], { level: "2" }))
      })
      s.expect(Locator.tag("h2")).toHaveText("Title")
      s.expect(Locator.tag("h1")).toBeAbsent()
    }).pipe(Effect.scoped, Effect.runSync)
  })

  // A drag released outside the surface must still end.
  it("ends a drag when the pointer is released anywhere on the page", () => {
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Editor, {
        initialContent: doc(paragraph(text("abc")))
      })
      // While the pointer is down, entering a character extends the selection.
      s.fire(char("a"), "pointerdown", { shift: false })
        .emitted(EditorEvents.Selected(range(0, 0)))
        .fire(char("c"), "pointerenter")
        .emitted(EditorEvents.Selected(range(0, 2)))
        // Released over the toolbar, or anywhere else: the document hears it.
        .fireDocument("pointerup")
        .fire(char("b"), "pointerenter")
        .expect(selected)
        .toHaveCount(2)
      // A cancelled press, such as a touch that turns into a scroll, ends it too.
      s.fire(char("b"), "pointerdown", { shift: false })
        .emitted(EditorEvents.Selected(range(1, 1)))
        .fireDocument("pointercancel")
        .fire(char("c"), "pointerenter")
        .expect(selected)
        .toBeAbsent()
    }).pipe(Effect.scoped, Effect.runSync)
  })
})
