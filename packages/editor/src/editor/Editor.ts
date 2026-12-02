import { Component } from "@effect/ui"
import { Html, HtmlCommand } from "@effect/ui/html"
import { Schema } from "effect"
import { ensureDoc, setPoint, wordBounds } from "../domain/edit.ts"
import { toHTML } from "../domain/html.ts"
import {
  collectTextblocks,
  emptyDoc,
  isCollapsed,
  lengthOf,
  locate,
  nodesEqual,
  selectionsEqual,
  textOf,
  toJSON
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
  plainText,
  selectedText
} from "../domain/runtime.ts"
import type { Args, EditorSchema, EditorState, Extension } from "../domain/runtime.ts"
import { DocSchema, MarkListSchema, SelectionSchema, SnapshotSchema } from "../domain/schema.ts"
import { StarterKit } from "../extensions/index.ts"
import { EditorEvents, EditorMessage } from "./messages.ts"
import { renderDocument } from "./render.ts"
import type { MarkViewRenderer, NodeViewRenderer } from "./render.ts"

export const EditorModel = Schema.Struct({
  doc: DocSchema,
  selection: SelectionSchema,
  storedMarks: Schema.NullOr(MarkListSchema),
  undo: Schema.Array(SnapshotSchema),
  redo: Schema.Array(SnapshotSchema),
  focused: Schema.Boolean,
  dragging: Schema.Boolean,
  href: Schema.String
})

/**
 * `content` is a seed, read in `init` only. Later prop changes do not reset
 * the document, matching Tiptap's constructor option of the same name.
 */
export const EditorProps = Schema.Struct({
  content: Schema.optional(DocSchema),
  editable: Schema.optional(Schema.Boolean),
  placeholder: Schema.optional(Schema.String),
  autofocus: Schema.optional(Schema.Boolean),
  showToolbar: Schema.optional(Schema.Boolean),
  ariaLabel: Schema.optional(Schema.String)
})

type Model = typeof EditorModel.Type

export interface ToolbarItem {
  readonly label: string
  readonly text: string
  readonly command: string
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
  /** Component name registered with `@effect/ui`. Defaults to `"Editor"`. */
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
  /** Custom `@effect/ui` renderers keyed by node type (NodeViews). */
  readonly nodeViews?: Readonly<Record<string, NodeViewRenderer>>
  /** Custom `@effect/ui` renderers keyed by mark type (MarkViews). */
  readonly markViews?: Readonly<Record<string, MarkViewRenderer>>
}

const browsing = new Set([
  "selectAll",
  "setTextSelection",
  "setNodeSelection",
  "move",
  "placeCaret"
])

const editorState = (model: Model): EditorState => ({
  doc: model.doc,
  selection: model.selection,
  storedMarks: model.storedMarks,
  undo: model.undo,
  redo: model.redo
})

const activeLinkHref = (schema: EditorSchema, state: EditorState): string => {
  const href = getAttributes(schema, state, "link").href
  return typeof href === "string" ? href : ""
}

const withEditor = (model: Model, next: EditorState, schema: EditorSchema): Model => ({
  ...model,
  doc: next.doc,
  selection: next.selection,
  storedMarks: next.storedMarks,
  undo: next.undo,
  redo: next.redo,
  href: activeLinkHref(schema, next)
})

const changedEvent = (doc: Model["doc"], schema: EditorSchema) =>
  EditorEvents.Changed({
    json: JSON.stringify(toJSON(doc)),
    html: toHTML(doc, schema.htmlOptions),
    text: plainText(doc, schema)
  })

const selectedEvent = (selection: Model["selection"]) =>
  EditorEvents.Selected({
    anchorPath: [...selection.anchor.path],
    anchorOffset: selection.anchor.offset,
    headPath: [...selection.head.path],
    headOffset: selection.head.offset
  })

const toolButton = (
  h: Html.H<typeof EditorMessage.Type>,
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
  const command = () =>
    enabled ? EditorMessage.RequestedCommand({ name: tool.command, args }) : undefined
  const button = h.button
    .attr("type", "button")
    .attr("aria-label", tool.label)
    .attr("title", tool.label)
    .class(`${classPrefix}-tool`, tool.className)
    .disabled(!enabled)
    .on("pointerdown", command, { preventDefault: true })
    .on("keydown", ({ key }) => (key === "Enter" || key === " " ? command() : undefined), {
      preventDefault: true
    })
  return (
    tool.active === undefined ? button : button.attr("aria-pressed", pressed ? "true" : "false")
  ).children(tool.text)
}

/**
 * Creates a configured `@effect/ui` rich text editor component.
 *
 * Extensions contribute nodes, marks, commands, shortcuts, and input rules.
 * The component owns the document state and emits `Changed`, `Selected`,
 * `Copied`, `Focused`, and `Blurred` events.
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
    model: Model,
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
    events: EditorEvents
  }).make({
    init: ($) => {
      const seed = ensureDoc($.props.content ?? emptyDoc(), schema)
      const initial = createState(seed, { schema })
      const base = $.set({
        ...initial,
        focused: false,
        dragging: false,
        href: activeLinkHref(schema, initial)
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
      PastedText: ($, { text }) => {
        const next = attempt($.model, $.props.editable !== false, "insertText", {
          text,
          paste: "true"
        })
        return next === null ? $.model : commitEdit($, next)
      },
      PressedPoint: ($, { path, offset, shift }) =>
        commitSelection($, setPoint(editorState($.model), path, offset, shift, schema), true),
      PressedNode: ($, { path }) => {
        const next = attempt($.model, true, "setNodeSelection", { path })
        return next === null ? $.model : commitEdit($, next, { dragging: false })
      },
      MovedPoint: ($, { path, offset }) =>
        $.model.dragging
          ? commitSelection($, setPoint(editorState($.model), path, offset, true, schema))
          : $.model,
      ReleasedPointer: ($) => $.evolve({ dragging: false }),
      PressedWord: ($, { path, offset }) => {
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
      PressedBlock: ($, { path }) => {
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
      DroppedContent: ($, { content }) => {
        const next = attempt($.model, $.props.editable !== false, "insertContent", { content })
        return next === null ? $.model : commitEdit($, next)
      },
      FocusedSurface: ($) => $.evolve({ focused: true }).emit(EditorEvents.Focused()),
      BlurredSurface: ($) => $.evolve({ focused: false }).emit(EditorEvents.Blurred()),
      RequestedCommand: ($, { name: command, args }) => {
        const next = attempt($.model, $.props.editable !== false, command, args)
        return next === null
          ? $.model
          : commitEdit($, next).run(HtmlCommand.focus(Surface, () => Component.noop))
      },
      RequestedCopy: ($) => {
        const copied = selectedText(schema, editorState($.model))
        return copied === "" ? $.model : $.emit(EditorEvents.Copied({ text: copied }))
      },
      RequestedCut: ($) => {
        const copied = selectedText(schema, editorState($.model))
        if (copied === "") {
          return $.model
        }
        const next =
          $.props.editable !== false ? attempt($.model, true, "deleteSelection", {}) : null
        if (next === null) {
          return $.emit(EditorEvents.Copied({ text: copied }))
        }
        const step = $.set(withEditor($.model, next, schema)).emit(
          EditorEvents.Copied({ text: copied })
        )
        return !nodesEqual($.model.doc, next.doc) ? step.emit(changedEvent(next.doc, schema)) : step
      },
      UpdatedHref: ($, { href }) => $.evolve({ href })
    },
    view: (h, model) => {
      const state = editorState(model)
      const editable = h.props.editable !== false
      const placeholder = h.props.placeholder ?? ""
      const ariaLabel = h.props.ariaLabel ?? "Editor"
      const renderToolbar = toolbarGroups !== false && h.props.showToolbar !== false

      return h.div
        .class(classPrefix, model.focused && "is-focused", !editable && "is-readonly")
        .children(
          renderToolbar
            ? h.div
                .class(`${classPrefix}-toolbar`)
                .attr("role", "toolbar")
                .attr("aria-label", "Formatting")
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
                          () =>
                            editable
                              ? EditorMessage.RequestedCommand({
                                  name: "setLink",
                                  args: { href: model.href }
                                })
                              : undefined,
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
            .on("pointerup", EditorMessage.ReleasedPointer())
            .on("pointercancel", EditorMessage.ReleasedPointer())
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
            )
        )
    }
  })

  type Emittable<S> = { emit: (event: typeof EditorEvents.Type) => S }

  function commitEdit<S extends Emittable<S>>(
    $: {
      readonly model: Model
      set: (model: Model) => S
    },
    next: EditorState,
    opts?: { readonly dragging?: boolean }
  ): S {
    const model =
      opts?.dragging === undefined
        ? withEditor($.model, next, schema)
        : { ...withEditor($.model, next, schema), dragging: opts.dragging }
    const step = $.set(model)
    if (!nodesEqual($.model.doc, next.doc)) {
      return step.emit(changedEvent(next.doc, schema))
    }
    if (!selectionsEqual($.model.selection, next.selection)) {
      return step.emit(selectedEvent(next.selection))
    }
    return step
  }

  function commitSelection<S extends Emittable<S>>(
    $: {
      readonly model: Model
      evolve: (patch: Partial<Model>) => S
    },
    next: Edit,
    dragging?: boolean
  ): S {
    const nextState = { ...editorState($.model), ...next }
    const href = activeLinkHref(schema, nextState)
    const step =
      dragging === undefined
        ? $.evolve({ selection: next.selection, storedMarks: next.storedMarks, href })
        : $.evolve({ selection: next.selection, storedMarks: next.storedMarks, href, dragging })
    return !selectionsEqual($.model.selection, next.selection)
      ? step.emit(selectedEvent(next.selection))
      : step
  }
}

/** Default rich text editor component configured with `StarterKit`. */
export const Editor = createEditor()
