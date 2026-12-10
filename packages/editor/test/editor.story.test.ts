import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { HtmlCommand } from "effect/ui/html"
import { Story } from "effect/ui/testing"
import { Effect } from "effect"
import type { Scope } from "effect"
import {
  Editor,
  EditorEvents,
  EditorMessage,
  WriteClipboard,
  bulletList,
  doc,
  heading,
  listItem,
  mark,
  paragraph,
  text
} from "../src/index.ts"
import type { EditorModel, Selection } from "../src/index.ts"

// Stories drive `update` with messages and resolve Commands by hand: no view
// and no runtime. What the user sees is in `editor.test.ts`.

const story = (body: Effect.Effect<void, never, Scope.Scope>) =>
  body.pipe(Effect.scoped, Effect.runSync)

const key = (
  value: string,
  modifiers: { readonly shift?: boolean; readonly ctrl?: boolean; readonly alt?: boolean } = {}
) =>
  EditorMessage.PressedKey({
    key: value,
    shift: modifiers.shift ?? false,
    ctrl: modifiers.ctrl ?? false,
    alt: modifiers.alt ?? false,
    meta: false,
    composing: false
  })

const range = (anchor: number, head: number, path: ReadonlyArray<number> = [0]): Selection => ({
  anchor: { path, offset: anchor },
  head: { path, offset: head }
})

const selecting =
  (selection: Selection) =>
  (model: EditorModel): EditorModel => ({ ...model, selection })

describe("Editor stories: history", () => {
  it("groups typing into one undo step, and undo and redo move between the two", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(Editor, { initialContent: doc(paragraph(text("hi"))) })
        s.send(key("!"))
          .emitted(EditorEvents.Changed({ doc: doc(paragraph(text("hi!"))) }))
          .send(key("?"))
          .emitted(EditorEvents.Changed({ doc: doc(paragraph(text("hi!?"))) }))
        assert.equal(s.model.undo.length, 1)

        s.send(key("z", { ctrl: true })).emitted(
          EditorEvents.Changed({ doc: doc(paragraph(text("hi"))) })
        )
        assert.equal(s.model.undo.length, 0)
        assert.equal(s.model.redo.length, 1)

        s.send(key("z", { ctrl: true, shift: true })).emitted(
          EditorEvents.Changed({ doc: doc(paragraph(text("hi!?"))) })
        )
        assert.deepEqual([s.model.undo.length, s.model.redo.length], [1, 0])

        // Nothing left to redo: the Model stays and nothing is reported.
        const before = s.model
        s.send(key("y", { ctrl: true }))
        assert.equal(s.model.doc, before.doc)
      })
    ))

  // `restore` runs when the Router saves the instance for Back and forward.
  it("restores the document and selection without focus, a drag, a pending cut or history", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(Editor, { initialContent: doc(paragraph(text("hi"))) })
        s.given(selecting(range(0, 2)))
          .send(EditorMessage.FocusedSurface())
          .emitted(EditorEvents.Focused())
          .send(key("x"))
          .emitted(EditorEvents.Changed({ doc: doc(paragraph(text("x"))) }))
          .send(EditorMessage.PressedPoint({ path: [0], offset: 0, shift: false }))
          .emitted(EditorEvents.Selected({ selection: range(0, 0) }))
          .send(EditorMessage.EnteredPoint({ path: [0], offset: 1 }))
          .emitted(EditorEvents.Selected({ selection: range(0, 1) }))
          .send(EditorMessage.RequestedCut())
          .expectExact(WriteClipboard.make({ text: "x" }))
        const saved = s.model
        assert.deepEqual(
          [saved.focused, saved.dragging, saved.pendingCut !== null, saved.undo.length],
          [true, true, true, 1]
        )

        const { restore } = Editor.definition
        assert.ok(typeof restore === "function")
        const restored = restore(saved, s.props)
        assert.deepEqual(restored, {
          ...saved,
          focused: false,
          dragging: false,
          pendingCut: null,
          undo: [],
          redo: []
        })
        s.resolve(WriteClipboard, EditorMessage.FailedWriteClipboard({ reason: "denied" }))
      })
    ))
})

describe("Editor stories: copy and cut", () => {
  it("emits Copied only once the clipboard holds the text", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(Editor, { initialContent: doc(paragraph(text("hello"))) })
        s.given(selecting(range(0, 5)))
          .send(EditorMessage.RequestedCopy())
          .expectExact(WriteClipboard.make({ text: "hello" }))
          .resolve(WriteClipboard, EditorMessage.SucceededWriteClipboard({ text: "hello" }))
          .emitted(EditorEvents.Copied({ text: "hello" }))

        // `Copied` is reported only after a successful write.
        s.send(EditorMessage.RequestedCopy())
          .expectExact(WriteClipboard.make({ text: "hello" }))
          .resolve(WriteClipboard, EditorMessage.FailedWriteClipboard({ reason: "denied" }))
          .expectNone()
      })
    ))

  it("ignores a copy with nothing selected", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(Editor, { initialContent: doc(paragraph(text("hello"))) })
        s.send(EditorMessage.RequestedCopy()).expectNone()
        s.send(EditorMessage.RequestedCut()).expectNone()
      })
    ))

  it("removes the cut text only after the clipboard write succeeds", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(Editor, { initialContent: doc(paragraph(text("hello"))) })
        s.given(selecting(range(0, 2)))
          .send(EditorMessage.RequestedCut())
          .expectExact(WriteClipboard.make({ text: "he" }))
        assert.deepEqual(s.model.pendingCut, range(0, 2))
        assert.deepEqual(s.model.doc, doc(paragraph(text("hello"))))

        s.resolve(WriteClipboard, EditorMessage.SucceededWriteClipboard({ text: "he" })).emitted(
          EditorEvents.Copied({ text: "he" }),
          EditorEvents.Changed({ doc: doc(paragraph(text("llo"))) })
        )
        assert.equal(s.model.pendingCut, null)
        assert.equal(s.model.undo.length, 1)
      })
    ))

  it("keeps the text when the clipboard write fails", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(Editor, { initialContent: doc(paragraph(text("hello"))) })
        s.given(selecting(range(0, 2)))
          .send(EditorMessage.RequestedCut())
          .resolve(WriteClipboard, EditorMessage.FailedWriteClipboard({ reason: "denied" }))
        assert.equal(s.model.pendingCut, null)
        assert.deepEqual(s.model.doc, doc(paragraph(text("hello"))))
      })
    ))

  it("keeps the text when the selection moved before the write finished", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(Editor, { initialContent: doc(paragraph(text("hello"))) })
        s.given(selecting(range(0, 2)))
          .send(EditorMessage.RequestedCut())
          // The write is still running while the user keeps going.
          .keepPending(WriteClipboard)
          .send(key("End"))
          .emitted(EditorEvents.Selected({ selection: range(5, 5) }))
          .resolve(WriteClipboard, EditorMessage.SucceededWriteClipboard({ text: "he" }))
          .emitted(EditorEvents.Copied({ text: "he" }))
        assert.deepEqual(s.model.doc, doc(paragraph(text("hello"))))
        assert.equal(s.model.pendingCut, null)
      })
    ))

  it("copies without removing anything when read-only", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(Editor, {
          initialContent: doc(paragraph(text("hello"))),
          editable: false
        })
        s.given(selecting(range(0, 2)))
          .send(EditorMessage.RequestedCut())
          .resolve(WriteClipboard, EditorMessage.SucceededWriteClipboard({ text: "he" }))
          .emitted(EditorEvents.Copied({ text: "he" }))
        assert.deepEqual(s.model.doc, doc(paragraph(text("hello"))))
      })
    ))
})

describe("Editor stories: keys", () => {
  it("moves and extends the selection with arrows, Home, End and word jumps", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(Editor, {
          initialContent: doc(paragraph(text("one two")), paragraph(text("three")))
        })
        assert.deepEqual(s.model.selection, range(5, 5, [1]))
        s.send(key("ArrowUp"))
          .emitted(EditorEvents.Selected({ selection: range(5, 5) }))
          .send(key("ArrowLeft", { alt: true }))
          .emitted(EditorEvents.Selected({ selection: range(4, 4) }))
          .send(key("End", { shift: true }))
          .emitted(EditorEvents.Selected({ selection: range(4, 7) }))
          .send(key("ArrowDown", { ctrl: true }))
          .emitted(EditorEvents.Selected({ selection: range(5, 5, [1]) }))
          .send(key("a", { ctrl: true }))
          .emitted(
            EditorEvents.Selected({
              selection: { anchor: { path: [0], offset: 0 }, head: { path: [1], offset: 5 } }
            })
          )
        // Moving never touches history.
        assert.equal(s.model.undo.length, 0)
      })
    ))

  it("maps editing keys to commands", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(Editor, { initialContent: doc(paragraph(text("ab cd"))) })
        s.send(key("Backspace"))
          .emitted(EditorEvents.Changed({ doc: doc(paragraph(text("ab c"))) }))
          .send(key("Backspace", { alt: true }))
          .emitted(EditorEvents.Changed({ doc: doc(paragraph(text("ab "))) }))
          .send(key("Enter"))
          .emitted(EditorEvents.Changed({ doc: doc(paragraph(text("ab ")), paragraph()) }))
          .send(key("2", { ctrl: true, alt: true }))
          .emitted(EditorEvents.Changed({ doc: doc(paragraph(text("ab ")), heading(2)) }))
          .send(key("b", { ctrl: true }))
          .send(key("x"))
          .emitted(
            EditorEvents.Changed({
              doc: doc(paragraph(text("ab ")), heading(2, text("x", [mark("bold")])))
            })
          )
        // A key with no command leaves the Model as it was.
        const before = s.model
        s.send(key("F5"))
        assert.equal(s.model, before)
      })
    ))

  it("refuses edits when read-only, but still moves the selection", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(Editor, {
          initialContent: doc(paragraph(text("ab"))),
          editable: false
        })
        s.send(key("x")).send(key("Backspace"))
        assert.deepEqual(s.model.doc, doc(paragraph(text("ab"))))
        s.send(key("Home")).emitted(EditorEvents.Selected({ selection: range(0, 0) }))
      })
    ))

  it("sinks a list item with Tab", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(Editor, {
          initialContent: doc(
            bulletList(listItem(paragraph(text("a"))), listItem(paragraph(text("b"))))
          )
        })
        s.send(key("Tab")).emitted(
          EditorEvents.Changed({
            doc: doc(
              bulletList(listItem(paragraph(text("a")), bulletList(listItem(paragraph(text("b"))))))
            )
          })
        )
      })
    ))
})

describe("Editor stories: pointer, toolbar and link form", () => {
  it("listens on the document for the end of a drag only while dragging", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(Editor, { initialContent: doc(paragraph(text("abc"))) })
        assert.equal(s.subscriptions.length, 0)
        s.send(EditorMessage.PressedPoint({ path: [0], offset: 1, shift: false })).emitted(
          EditorEvents.Selected({ selection: range(1, 1) })
        )
        assert.equal(s.model.dragging, true)
        const [released, cancelled] = s.subscriptions
        assert.ok(released !== undefined && released.includes("pointerup"))
        assert.ok(cancelled !== undefined && cancelled.includes("pointercancel"))

        s.subscription(released, EditorMessage.ReleasedPointer())
        assert.equal(s.model.dragging, false)
        assert.equal(s.subscriptions.length, 0)
        s.send(EditorMessage.EnteredPoint({ path: [0], offset: 3 }))
        assert.deepEqual(s.model.selection, range(1, 1))
      })
    ))

  it("selects a word on a double click and a whole block on its tail", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(Editor, { initialContent: doc(paragraph(text("one two"))) })
        s.send(EditorMessage.DoubleClickedChar({ path: [0], offset: 5 }))
          .emitted(EditorEvents.Selected({ selection: range(4, 7) }))
          .send(EditorMessage.DoubleClickedBlockTail({ path: [0] }))
          .emitted(EditorEvents.Selected({ selection: range(0, 7) }))
      })
    ))

  it("decodes a toolbar's string args, then focuses the surface", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(Editor, { initialContent: doc(paragraph(text("hi"))) })
        s.send(EditorMessage.PressedTool({ command: "toggleHeading", args: { level: "2" } }))
          .emitted(EditorEvents.Changed({ doc: doc(heading(2, text("hi"))) }))
          .expectExact(HtmlCommand.Focus)
          .resolve(HtmlCommand.Focus, { found: true })
        // A level the heading Schema refuses does nothing.
        s.send(
          EditorMessage.PressedTool({ command: "toggleHeading", args: { level: "7" } })
        ).expectNone()
      })
    ))

  it("links the selection with the href typed into the link form", () =>
    story(
      Effect.gen(function* () {
        const s = yield* Story.make(Editor, { initialContent: doc(paragraph(text("go"))) })
        s.given(selecting(range(0, 2)))
          .send(EditorMessage.UpdatedHref({ href: "https://effect.website" }))
          .send(EditorMessage.SubmittedLinkForm())
          .emitted(
            EditorEvents.Changed({
              doc: doc(paragraph(text("go", [mark("link", { href: "https://effect.website" })])))
            })
          )
          .resolve(HtmlCommand.Focus, { found: true })
      })
    ))
})
