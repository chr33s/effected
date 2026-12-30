import { Command, Component, UiStruct } from "effect/ui"
import { Html, HtmlCommand, HtmlSubscription } from "effect/ui/html"
import { Effect, Predicate, Schema } from "effect"
import { ensureDoc, finishEdit, setPoint, wordBounds } from "../domain/edit.ts"
import {
  collectTextblocks,
  element,
  emptyDoc,
  getNode,
  isCollapsed,
  isElement,
  lengthOf,
  locate,
  nodesEqual,
  replaceAt,
  selectionsEqual,
  textOf
} from "../domain/node.ts"
import type { Edit } from "../domain/node.ts"
import {
  buildSchema,
  can,
  collectDecorations,
  createState,
  dispatch,
  getAttributes,
  isActive,
  keyAction,
  selectedHTML,
  selectedText
} from "../domain/runtime.ts"
import type { Args, EditorSchema, EditorState, Extension } from "../domain/runtime.ts"
import { DocSchema, EditorStateSchema, SelectionSchema } from "../domain/schema.ts"
import { StarterKit } from "../extensions/index.ts"
import { EditorEvents, EditorMessage } from "./messages.ts"
import { renderDocument } from "./render.ts"
import type { MarkViewRenderer, NodeViewRenderer } from "./render.ts"

export const EditorModel = Schema.Struct({
  ...EditorStateSchema.fields,
  focused: Schema.Boolean,
  dragging: Schema.Boolean,
  href: Schema.String,
  /** The selection a cut removes once its clipboard write succeeds. */
  pendingCut: Schema.NullOr(SelectionSchema)
})

export type EditorModel = typeof EditorModel.Type

/**
 * `initialContent` is a seed, read in `init` only. Later prop changes do not
 * reset the document.
 */
export const EditorProps = Schema.Struct({
  initialContent: Schema.optional(DocSchema),
  editable: Schema.optional(Schema.Boolean),
  placeholder: Schema.optional(Schema.String),
  autofocus: Schema.optional(Schema.Boolean),
  showToolbar: Schema.optional(Schema.Boolean),
  ariaLabel: Schema.optional(Schema.String)
})

export type EditorProps = typeof EditorProps.Type

/**
 * Writes `text` to the system clipboard. The editor issues it for a key
 * press, so the write starts while the press still has user activation.
 */
export const WriteClipboard = Command.make(
  "WriteClipboard",
  { args: { text: Schema.String, html: Schema.optional(Schema.String) } },
  ({ text, html }) =>
    Effect.tryPromise(async () => {
      if (
        html !== undefined &&
        typeof ClipboardItem !== "undefined" &&
        typeof navigator.clipboard.write === "function"
      ) {
        await navigator.clipboard.write([
          new ClipboardItem({
            "text/plain": new Blob([text], { type: "text/plain" }),
            "text/html": new Blob([html], { type: "text/html" })
          })
        ])
        return
      }
      await navigator.clipboard.writeText(text)
    }).pipe(
      Effect.match({
        onSuccess: () => EditorMessage.SucceededWriteClipboard({ text }),
        onFailure: (error) => EditorMessage.FailedWriteClipboard({ reason: error.message })
      })
    )
)

export interface ToolbarItem {
  readonly label: string
  readonly text: string
  readonly command: string
  /** String args, which the command decodes with its args Schema (`level: "2"` is level 2). */
  readonly args?: Readonly<Record<string, string>>
  readonly active?: string
  readonly activeAttrs?: Readonly<Record<string, string>>
  readonly className?: string
}

export const defaultToolbar: ReadonlyArray<ReadonlyArray<ToolbarItem>> = [
  [
    { label: "Bold", text: "B", command: "toggleBold", active: "bold", className: "serif" },
    {
      label: "Italic",
      text: "I",
      command: "toggleItalic",
      active: "italic",
      className: "serif italic"
    },
    {
      label: "Underline",
      text: "U",
      command: "toggleUnderline",
      active: "underline",
      className: "serif"
    },
    { label: "Strike", text: "S", command: "toggleStrike", active: "strike", className: "serif" },
    { label: "Code", text: "</>", command: "toggleCode", active: "code" }
  ],
  [
    {
      label: "Heading 1",
      text: "H1",
      command: "toggleHeading",
      args: { level: "1" },
      active: "heading",
      activeAttrs: { level: "1" }
    },
    {
      label: "Heading 2",
      text: "H2",
      command: "toggleHeading",
      args: { level: "2" },
      active: "heading",
      activeAttrs: { level: "2" }
    },
    {
      label: "Heading 3",
      text: "H3",
      command: "toggleHeading",
      args: { level: "3" },
      active: "heading",
      activeAttrs: { level: "3" }
    }
  ],
  [
    { label: "Blockquote", text: "❝", command: "toggleBlockquote", active: "blockquote" },
    { label: "Bullet list", text: "•", command: "toggleBulletList", active: "bulletList" },
    { label: "Numbered list", text: "1.", command: "toggleOrderedList", active: "orderedList" },
    { label: "Code block", text: "{ }", command: "toggleCodeBlock", active: "codeBlock" }
  ],
  [
    { label: "Undo", text: "↩", command: "undo" },
    { label: "Redo", text: "↪", command: "redo" }
  ]
]

export interface CreateEditorOptions {
  /** Component name registered with `effect/ui`. Defaults to `"Editor"`. */
  readonly name?: string
  /** Extensions contributing nodes, marks, commands, shortcuts, and input rules. Defaults to `StarterKit`. */
  readonly extensions?: ReadonlyArray<Extension>
  /** Maximum undo stack depth. Defaults to 100. */
  readonly historyLimit?: number
  /** Custom toolbar button groups, or `false` to omit the toolbar. Defaults to `defaultToolbar`. */
  readonly toolbar?: ReadonlyArray<ReadonlyArray<ToolbarItem>> | false
  /** Whether to include the link input form in the toolbar when `setLink` is registered. Defaults to `true`. */
  readonly linkForm?: boolean
  /** CSS class prefix applied to all editor elements. Defaults to `"effected-editor"`. */
  readonly classPrefix?: string
  /** Custom `effect/ui` renderers keyed by node type (NodeViews). */
  readonly nodeViews?: Readonly<Record<string, NodeViewRenderer>>
  /** Custom `effect/ui` renderers keyed by mark type (MarkViews). */
  readonly markViews?: Readonly<Record<string, MarkViewRenderer>>
  /** Optional contextual bubble menu items shown when text is selected. */
  readonly bubbleMenu?: ReadonlyArray<ToolbarItem>
  /** Optional floating menu items shown when the caret is in an empty paragraph. */
  readonly floatingMenu?: ReadonlyArray<ToolbarItem>
}

const browsing = new Set([
  "selectAll",
  "setTextSelection",
  "setNodeSelection",
  "move",
  "placeCaret"
])

const editorState = (model: EditorModel): EditorState => ({
  doc: model.doc,
  selection: model.selection,
  storedMarks: model.storedMarks,
  undo: model.undo,
  redo: model.redo
})

const activeLinkHref = (schema: EditorSchema, state: EditorState): string => {
  const href = getAttributes(schema, state, "link").href
  return Predicate.isString(href) ? href : ""
}

type ModelFields = UiStruct.EvolveFields<EditorModel>

/** An `update`'s `$`, or a step built from it, that can change the Model. */
interface Evolving<S> {
  readonly model: EditorModel
  evolve(fields: ModelFields): S
}

interface Emitting<S> {
  emit(...events: ReadonlyArray<EditorEvents>): S
}

const toolButton = (
  h: Html.H<EditorMessage>,
  schema: EditorSchema,
  state: EditorState,
  editable: boolean,
  tool: ToolbarItem,
  classPrefix: string
) => {
  const args = tool.args ?? {}
  const enabled = editable && can(schema, state, tool.command, args)
  const pressed =
    tool.active !== undefined && isActive(schema, state, tool.active, tool.activeAttrs ?? {})
  const press = () =>
    enabled ? EditorMessage.PressedTool({ command: tool.command, args }) : undefined
  const button = h.button
    .attr("type", "button")
    .attr("aria-label", tool.label)
    .attr("title", tool.label)
    .class(`${classPrefix}-tool`, tool.className)
    .disabled(!enabled)
    .on("pointerdown", press, { preventDefault: true })
    .on(
      "keydown",
      ({ alt, composing, ctrl, key, meta, shift }) =>
        !composing && !alt && !ctrl && !meta && !shift && (key === "Enter" || key === " ")
          ? press()
          : undefined,
      {
        preventDefault: true
      }
    )
  return (
    tool.active === undefined ? button : button.attr("aria-pressed", pressed ? "true" : "false")
  ).children(tool.text)
}

/**
 * Creates a configured `effect/ui` rich text editor component.
 *
 * Extensions contribute nodes, marks, commands, shortcuts, and input rules.
 * The component owns the document state and emits `Changed`, `Selected`,
 * `Copied`, `Focused`, and `Blurred` events. History restore keeps the
 * document and selection, and drops focus, a drag, a pending cut, and the
 * undo and redo stacks.
 */
export const createEditor = (options: CreateEditorOptions = {}) => {
  const name = options.name ?? "Editor"
  const classPrefix = options.classPrefix ?? "effected-editor"
  const schema = buildSchema(
    options.extensions ?? StarterKit,
    options.historyLimit === undefined ? undefined : { historyLimit: options.historyLimit }
  )
  const Surface = Html.ref(`${name}.surface`, "div")

  const rawToolbar = options.toolbar === undefined ? defaultToolbar : options.toolbar
  const toolbarGroups =
    rawToolbar === false
      ? false
      : rawToolbar
          .map((group) => group.filter((item) => schema.commands.has(item.command)))
          .filter((group) => group.length > 0)

  const showLinkForm =
    options.linkForm !== false && schema.commands.has("setLink") && toolbarGroups !== false

  const unlinkTool: ToolbarItem = {
    label: "Unlink",
    text: "Unlink",
    command: "unsetLink",
    className: `${classPrefix}-tool-text`
  }

  const attempt = (
    model: EditorModel,
    editable: boolean,
    command: string,
    args: Args
  ): EditorState | null => {
    if (!editable && !browsing.has(command)) {
      return null
    }
    return dispatch(schema, editorState(model), command, args)
  }

  return Html.component({
    name,
    props: EditorProps,
    model: EditorModel,
    message: EditorMessage,
    events: EditorEvents,
    // Saved when the Router leaves a history entry: focus and a drag were
    // only the DOM's, a pending cut waits on a Command that won't run again,
    // and the undo and redo stacks would put up to twice `historyLimit`
    // documents in every entry.
    restore: (model) =>
      UiStruct.evolve(model, {
        focused: false,
        dragging: false,
        pendingCut: null,
        undo: [],
        redo: []
      })
  }).make({
    init: ($) => {
      const seed = ensureDoc($.props.initialContent ?? emptyDoc(), schema)
      const initial = createState(seed, { schema })
      const base = $.set({
        ...initial,
        focused: false,
        dragging: false,
        href: activeLinkHref(schema, initial),
        pendingCut: null
      })
      return $.props.autofocus === true
        ? base.run(HtmlCommand.focus(Surface, () => Component.noop))
        : base
    },
    update: {
      PressedKey: ($, press) => {
        const action = keyAction(schema, press)
        if (action === undefined) {
          return $.model
        }
        const next = attempt($.model, $.props.editable !== false, action.command, action.args)
        if (next === null) {
          return $.evolve({ dragging: false })
        }
        return commitEdit($, next, { dragging: false })
      },
      CommittedComposition: ($, { text }) => {
        if (text === "") {
          return $.model
        }
        const next = attempt($.model, $.props.editable !== false, "insertText", { text })
        return next === null ? $.model : commitEdit($, next)
      },
      PastedText: ($, { text }) => {
        const here = locate(
          collectTextblocks($.model.doc, schema.isTextblock),
          $.model.selection.head
        )
        const inCodeBlock = here?.block.node.type === "codeBlock"
        const looksLikeHtml = !inCodeBlock && /<[a-zA-Z][\w:-]*[\s/>]/.test(text)
        const next = looksLikeHtml
          ? attempt($.model, $.props.editable !== false, "insertContent", { content: text })
          : attempt($.model, $.props.editable !== false, "insertText", { text, paste: true })
        return next === null ? $.model : commitEdit($, next)
      },
      ToggledTaskItem: ($, { path }) => {
        if ($.props.editable === false) {
          return $.model
        }
        const item = getNode($.model.doc, path)
        if (item === undefined || !isElement(item) || item.type !== "taskItem") {
          return $.model
        }
        const checked = item.attrs.checked === true
        const nextDoc = replaceAt($.model.doc, path, [
          element("taskItem", item.content, { ...item.attrs, checked: !checked })
        ])
        const edit = finishEdit(nextDoc, $.model.selection, $.model.storedMarks, schema)
        const nextState: EditorState = {
          ...edit,
          undo: [
            ...$.model.undo,
            { doc: $.model.doc, selection: $.model.selection, storedMarks: $.model.storedMarks }
          ].slice(-schema.historyLimit),
          redo: []
        }
        return commitEdit($, nextState)
      },
      PressedPoint: ($, { path, offset, shift }) =>
        commitSelection($, setPoint(editorState($.model), path, offset, shift, schema), {
          dragging: true
        }),
      EnteredPoint: ($, { path, offset }) =>
        $.model.dragging
          ? commitSelection($, setPoint(editorState($.model), path, offset, true, schema))
          : $.model,
      ReleasedPointer: ($) => $.evolve({ dragging: false }),
      CancelledPointer: ($) => $.evolve({ dragging: false }),
      DoubleClickedChar: ($, { path, offset }) => {
        const here = locate(collectTextblocks($.model.doc, schema.isTextblock), { path, offset })
        if (here === undefined) {
          return $.model
        }
        const [from, to] = wordBounds(textOf(here.block.node.content), here.offset)
        return commitSelection($, {
          ...editorState($.model),
          storedMarks: null,
          selection: {
            anchor: { path: here.block.path, offset: from },
            head: { path: here.block.path, offset: to }
          }
        })
      },
      DoubleClickedBlockTail: ($, { path }) => {
        const here = locate(collectTextblocks($.model.doc, schema.isTextblock), { path, offset: 0 })
        if (here === undefined) {
          return $.model
        }
        return commitSelection($, {
          ...editorState($.model),
          storedMarks: null,
          selection: {
            anchor: { path: here.block.path, offset: 0 },
            head: { path: here.block.path, offset: lengthOf(here.block.node.content) }
          }
        })
      },
      PressedNode: ($, { path }) => {
        const next = attempt($.model, true, "setNodeSelection", { path })
        return next === null ? $.model : commitEdit($, next, { dragging: false })
      },
      DroppedContent: ($, { content }) => {
        const next = attempt($.model, $.props.editable !== false, "insertContent", { content })
        return next === null ? $.model : commitEdit($, next)
      },
      FocusedSurface: ($) => $.evolve({ focused: true }).emit(EditorEvents.Focused()),
      BlurredSurface: ($) => $.evolve({ focused: false }).emit(EditorEvents.Blurred()),
      PressedTool: ($, { command, args }) => {
        const next = attempt($.model, $.props.editable !== false, command, args)
        return next === null
          ? $.model
          : commitEdit($, next).run(HtmlCommand.focus(Surface, () => Component.noop))
      },
      UpdatedHref: ($, { href }) => $.evolve({ href }),
      SubmittedLinkForm: ($) => {
        const next = attempt($.model, $.props.editable !== false, "setLink", {
          href: $.model.href
        })
        return next === null
          ? $.model
          : commitEdit($, next).run(HtmlCommand.focus(Surface, () => Component.noop))
      },
      RequestedCopy: ($) => {
        const state = editorState($.model)
        const text = selectedText(schema, state)
        if (text === "") {
          return $.model
        }
        const html = selectedHTML(schema, state)
        return $.run(
          html !== undefined ? WriteClipboard.make({ text, html }) : WriteClipboard.make({ text })
        )
      },
      RequestedCut: ($) => {
        const state = editorState($.model)
        const text = selectedText(schema, state)
        if (text === "") {
          return $.model
        }
        const html = selectedHTML(schema, state)
        const cmd =
          html !== undefined ? WriteClipboard.make({ text, html }) : WriteClipboard.make({ text })
        // Read-only: a cut copies. Otherwise the selection goes once the
        // clipboard holds it, so a failed write loses nothing.
        return $.props.editable === false
          ? $.run(cmd)
          : $.evolve({ pendingCut: $.model.selection }).run(cmd)
      },
      SucceededWriteClipboard: ($, { text }) => {
        const copied = $.emit(EditorEvents.Copied({ text }))
        const cut = $.model.pendingCut
        if (cut === null) {
          return copied
        }
        const cleared = copied.evolve({ pendingCut: null })
        // A selection that moved since the cut was asked for stays.
        const next =
          selectionsEqual(cut, $.model.selection) && $.props.editable !== false
            ? attempt($.model, true, "deleteSelection", {})
            : null
        return next === null ? cleared : commitEdit(cleared, next)
      },
      FailedWriteClipboard: ($) => $.evolve({ pendingCut: null })
    },
    subscriptions: ({ model }) => [
      // A drag ends wherever the pointer is released, not only over the surface.
      model.dragging && HtmlSubscription.onDocument("pointerup", EditorMessage.ReleasedPointer()),
      model.dragging &&
        HtmlSubscription.onDocument("pointercancel", EditorMessage.CancelledPointer())
    ],
    view: (h, model) => {
      const state = editorState(model)
      const editable = h.props.editable !== false
      const placeholder = h.props.placeholder ?? ""
      const ariaLabel = h.props.ariaLabel ?? "Editor"
      const renderToolbar = toolbarGroups !== false && h.props.showToolbar !== false
      const showBubble =
        options.bubbleMenu !== undefined &&
        options.bubbleMenu.length > 0 &&
        editable &&
        model.focused &&
        !isCollapsed(state.selection)
      const headBlock = locate(
        collectTextblocks(model.doc, schema.isTextblock),
        model.selection.head
      )
      const showFloating =
        options.floatingMenu !== undefined &&
        options.floatingMenu.length > 0 &&
        editable &&
        model.focused &&
        isCollapsed(state.selection) &&
        headBlock !== undefined &&
        headBlock.block.node.type === "paragraph" &&
        lengthOf(headBlock.block.node.content) === 0

      return h.div
        .class(classPrefix, model.focused && "is-focused", !editable && "is-readonly")
        .children(
          renderToolbar
            ? h.div
                .class(`${classPrefix}-toolbar`)
                .attr("role", "toolbar")
                .attr("aria-label", "Formatting")
                .attr("aria-orientation", "horizontal")
                .children(
                  ...toolbarGroups.map((group, index) =>
                    h.div
                      .key(`group-${index}`)
                      .class(`${classPrefix}-tool-group`)
                      .children(
                        ...group.map((tool) =>
                          toolButton(h, schema, state, editable, tool, classPrefix)
                        )
                      )
                  ),
                  showLinkForm
                    ? h.form
                        .class(`${classPrefix}-link-form`)
                        .on(
                          "submit",
                          () => (editable ? EditorMessage.SubmittedLinkForm() : undefined),
                          { preventDefault: true }
                        )
                        .children(
                          h.input
                            .attr("type", "text")
                            .attr("aria-label", "Link address")
                            .attr("placeholder", "https://")
                            .value(model.href)
                            .on("input", ({ value }) => EditorMessage.UpdatedHref({ href: value })),
                          h.button
                            .attr("type", "submit")
                            .class(`${classPrefix}-tool`, `${classPrefix}-tool-text`)
                            .disabled(!editable)
                            .children("Link"),
                          toolButton(h, schema, state, editable, unlinkTool, classPrefix)
                        )
                    : undefined
                )
            : undefined,
          h.div
            .ref(Surface)
            .class(`${classPrefix}-surface`)
            .attrs({
              role: "textbox",
              "aria-multiline": "true",
              "aria-label": ariaLabel,
              tabindex: "0",
              spellcheck: "false"
            })
            .attr("aria-readonly", editable ? undefined : "true")
            .on(
              "keydown",
              (event) => {
                const mod = event.ctrl || event.meta
                if (mod && !event.alt && !event.shift && !event.composing) {
                  const lower = event.key.toLowerCase()
                  if (lower === "c" && !isCollapsed(state.selection)) {
                    return EditorMessage.RequestedCopy()
                  }
                  if (lower === "x" && !isCollapsed(state.selection)) {
                    return EditorMessage.RequestedCut()
                  }
                }
                const action = keyAction(schema, event)
                if (action === undefined) {
                  return undefined
                }
                if (!editable && !browsing.has(action.command)) {
                  return undefined
                }
                if (
                  (action.command === "sinkListItem" || action.command === "liftListItem") &&
                  !can(schema, state, action.command, action.args)
                ) {
                  return undefined
                }
                return EditorMessage.PressedKey({
                  key: event.key,
                  shift: event.shift,
                  ctrl: event.ctrl,
                  alt: event.alt,
                  meta: event.meta,
                  composing: event.composing
                })
              },
              { preventDefault: true }
            )
            .on(
              "paste",
              ({ text }) =>
                text === "" || !editable ? undefined : EditorMessage.PastedText({ text }),
              { preventDefault: true }
            )
            .dropTarget({ accepts: ["text/html", "text/plain"], dropEffect: "copy" })
            .on("drop", ({ data }) => {
              if (!editable) {
                return undefined
              }
              const dropped = data["text/html"] ?? data["text/plain"] ?? ""
              return dropped === "" ? undefined : EditorMessage.DroppedContent({ content: dropped })
            })
            .on("focus", EditorMessage.FocusedSurface())
            .on("blur", EditorMessage.BlurredSurface())
            .children(
              renderDocument(h, {
                doc: model.doc,
                selection: model.selection,
                focused: model.focused,
                schema,
                placeholder,
                classPrefix,
                decorations: collectDecorations(schema, state),
                nodeViews: options.nodeViews,
                markViews: options.markViews
              })
            ),
          editable
            ? h.textarea
                .class(`${classPrefix}-ime-bridge`)
                .attr("aria-hidden", "true")
                .attr("tabindex", "-1")
                .value("")
                .on("compositionend", ({ value }) =>
                  value === "" ? undefined : EditorMessage.CommittedComposition({ text: value })
                )
            : undefined,
          showBubble
            ? h.div
                .class(`${classPrefix}-bubble-menu`)
                .attr("role", "toolbar")
                .attr("aria-label", "Selection formatting")
                .children(
                  ...(options.bubbleMenu ?? []).map((tool) =>
                    toolButton(h, schema, state, editable, tool, classPrefix)
                  )
                )
            : undefined,
          showFloating
            ? h.div
                .class(`${classPrefix}-floating-menu`)
                .attr("role", "toolbar")
                .attr("aria-label", "Insert block")
                .children(
                  ...(options.floatingMenu ?? []).map((tool) =>
                    toolButton(h, schema, state, editable, tool, classPrefix)
                  )
                )
            : undefined
        )
    }
  })

  /** Applies a command's result and reports a document change or a moved selection. */
  function commitEdit<S extends Emitting<S>>(
    $: Evolving<S>,
    next: EditorState,
    extra: ModelFields = {}
  ): S {
    const step = $.evolve({
      doc: next.doc,
      selection: next.selection,
      storedMarks: next.storedMarks,
      undo: next.undo,
      redo: next.redo,
      href: activeLinkHref(schema, next),
      ...extra
    })
    if (!nodesEqual($.model.doc, next.doc)) {
      return step.emit(EditorEvents.Changed({ doc: next.doc }))
    }
    if (!selectionsEqual($.model.selection, next.selection)) {
      return step.emit(EditorEvents.Selected({ selection: next.selection }))
    }
    return step
  }

  /** Moves the selection, outside history, and reports it when it moved. */
  function commitSelection<S extends Emitting<S>>(
    $: Evolving<S>,
    next: Edit,
    extra: ModelFields = {}
  ): S {
    const href = activeLinkHref(schema, { ...editorState($.model), ...next })
    const step = $.evolve({
      selection: next.selection,
      storedMarks: next.storedMarks,
      href,
      ...extra
    })
    return selectionsEqual($.model.selection, next.selection)
      ? step
      : step.emit(EditorEvents.Selected({ selection: next.selection }))
  }
}

/** Default rich text editor component configured with `StarterKit`. */
export const Editor = createEditor()
