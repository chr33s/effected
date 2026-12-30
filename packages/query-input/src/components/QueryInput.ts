/**
 * A headless search input for structured queries: `Autocomplete` from
 * `effect/ui/kit` with completions for the token at the caret and a
 * highlight layer drawn from the tokens.
 *
 * @since 0.1.0
 */
import { Component, Renderer, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { Autocomplete } from "effect/ui/kit"
import { Predicate, Schema } from "effect"
import { QueryIssue, QueryNode } from "../domain/ast.ts"
import type { ParsedQuery } from "../domain/ast.ts"
import { parseQuery } from "../domain/parse.ts"
import { QuerySuggestion, suggest } from "../domain/suggest.ts"
import { QueryField, QuerySyntax, defaultSyntax } from "../domain/syntax.ts"
import type { QueryToken } from "../domain/tokens.ts"

/**
 * The props of a `QueryInput`.
 *
 * - `value`: the query text. The input only asks, with `Updated`. Line
 *   breaks are dropped, as an `<input>` drops them.
 * - `fields`: the keywords it suggests and validates.
 * - `syntax`: `defaultSyntax` when left out.
 * - `autoHighlight`: highlight the first suggestion, so Enter picks it
 *   rather than submitting. False when left out.
 * - `name`, `form`, `id`, `disabled`, `readOnly`, `required`: put on the
 *   input, as on `Autocomplete`.
 *
 * @since 0.1.0
 * @category schemas
 */
export const QueryInputProps = Schema.Struct({
  value: Schema.String,
  fields: Schema.Array(QueryField),
  syntax: Schema.optional(QuerySyntax),
  autoHighlight: Schema.optional(Schema.Boolean),
  name: Schema.optional(Schema.String),
  form: Schema.optional(Schema.String),
  id: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
  readOnly: Schema.optional(Schema.Boolean),
  required: Schema.optional(Schema.Boolean)
})

/**
 * @since 0.1.0
 * @category models
 */
export type QueryInputProps = typeof QueryInputProps.Type

/**
 * What the input keeps.
 *
 * - `open`: whether the popup shows.
 * - `caret`, `text`: the caret, and the text it was measured in. When the
 *   parent changes `value` to anything else, the caret is taken to be at
 *   the end.
 * - `scrollLeft`: how far the input's text has scrolled.
 * - `highlighted`: the id of the highlighted suggestion.
 * - `reopen`: a picked keyword keeps the popup open for its values.
 * - `picked`: the pick being made was already handled.
 * - `held`: the suggestions shown when the popup closed, drawn while it
 *   animates out.
 *
 * @since 0.1.0
 * @category schemas
 */
export const QueryInputModel = Schema.Struct({
  open: Schema.Boolean,
  caret: Schema.Int,
  text: Schema.String,
  scrollLeft: Schema.Finite,
  highlighted: Schema.NullOr(Schema.String),
  reopen: Schema.Boolean,
  picked: Schema.Boolean,
  held: Schema.NullOr(Schema.Array(QuerySuggestion))
})

/**
 * @since 0.1.0
 * @category models
 */
export type QueryInputModel = typeof QueryInputModel.Type

/**
 * @since 0.1.0
 * @category messages
 */
export const QueryInputMessage = UiSchema.TaggedEnum({
  RequestedOpenSuggestions: {},
  RequestedCloseSuggestions: { reason: Schema.String },
  UpdatedText: { value: Schema.String, reason: Schema.String },
  MovedCaret: { caret: Schema.Int },
  ScrolledInput: { left: Schema.Finite },
  HighlightedSuggestion: { id: Schema.NullOr(Schema.String) },
  PaintedPick: { caret: Schema.Int }
})

/**
 * @since 0.1.0
 * @category messages
 */
export type QueryInputMessage = typeof QueryInputMessage.Type

/**
 * What a `QueryInput` emits.
 *
 * - `Updated`: asks for `value` to be `value`, with its parse. Treat `ast`
 *   as valid only when `issues` is empty.
 * - `Picked`: reports a picked suggestion, as rich-input's
 *   `rich-input-select` does.
 *
 * @since 0.1.0
 * @category events
 */
export const QueryInputEvents = UiSchema.TaggedEnum({
  Updated: {
    value: Schema.String,
    ast: Schema.NullOr(QueryNode),
    issues: Schema.Array(QueryIssue)
  },
  Picked: { suggestion: QuerySuggestion }
})

/**
 * @since 0.1.0
 * @category events
 */
export type QueryInputEvents = typeof QueryInputEvents.Type

/**
 * A token as the highlight layer draws it. `invalid` marks a token inside
 * an issue's span; an issue still being typed at the caret, such as `year:`
 * with no value yet, an open quote or a lone `-`, doesn't count.
 *
 * @since 0.1.0
 * @category models
 */
export interface HighlightToken extends QueryToken {
  readonly key: string
  readonly invalid: boolean
}

const InputRef = Renderer.ref<HTMLInputElement>("QueryInput.input")

const settings = (props: QueryInputProps) => ({
  syntax: props.syntax ?? defaultSyntax,
  fields: props.fields
})

const stripBreaks = (value: string): string => value.replaceAll(/[\r\n]/g, "")

/** The text the input shows: `value` without the line breaks it drops. */
const textOf = (props: QueryInputProps): string => stripBreaks(props.value)

/** The caret, or the end when the text changed since it was measured. */
const caretOf = (model: QueryInputModel, props: QueryInputProps): number => {
  const text = textOf(props)
  return model.text === text ? Math.max(0, Math.min(model.caret, text.length)) : text.length
}

// The last few parses, so a render, the update before it and renders that
// don't change the text (caret moves, scrolls) share one.
const parses: Array<{
  readonly value: string
  readonly syntax: QuerySyntax
  readonly fields: ReadonlyArray<QueryField>
  readonly parsed: ParsedQuery
}> = []

const parse = (value: string, props: QueryInputProps): ParsedQuery => {
  const { syntax, fields } = settings(props)
  const hit = parses.find(
    (entry) => entry.value === value && entry.syntax === syntax && entry.fields === fields
  )
  if (hit !== undefined) {
    return hit.parsed
  }
  const parsed = parseQuery(value, { syntax, fields })
  parses.unshift({ value, syntax, fields, parsed })
  parses.length = Math.min(parses.length, 4)
  return parsed
}

const suggestionsOf = (
  model: QueryInputModel,
  props: QueryInputProps
): ReadonlyArray<QuerySuggestion> => {
  const text = textOf(props)
  return suggest({
    text,
    caret: caretOf(model, props),
    tokens: parse(text, props).tokens,
    ...settings(props)
  })
}

/**
 * The suggestion a pick that leaves `text` chose: the highlighted one, or
 * for a press with nothing highlighted, the first that leaves `text`.
 */
const pickOf = (
  model: QueryInputModel,
  props: QueryInputProps,
  text: string
): QuerySuggestion | undefined => {
  const suggestions = suggestionsOf(model, props)
  const highlighted = suggestions.find((suggestion) => suggestion.id === model.highlighted)
  return highlighted?.text === text
    ? highlighted
    : suggestions.find((suggestion) => suggestion.text === text)
}

const updated = (value: string, props: QueryInputProps) => {
  const { ast, issues } = parse(value, props)
  return QueryInputEvents.Updated({ value, ast, issues })
}

const typing = (issue: QueryIssue, caret: number): boolean =>
  issue.end === caret &&
  (Predicate.isTagged(issue, "MissingValue") ||
    Predicate.isTagged(issue, "UnterminatedQuote") ||
    Predicate.isTagged(issue, "DanglingOperator"))

// Keyed by position, so an edit patches the spans after it instead of
// remounting them.
const highlightTokens = (parsed: ParsedQuery, caret: number): ReadonlyArray<HighlightToken> => {
  const live = parsed.issues.filter((issue) => !typing(issue, caret))
  // Tokens and issues are both in start order, so one sweep finds the
  // overlaps: `reach` is how far the issues starting before a token's end go.
  let next = 0
  let reach = 0
  return parsed.tokens.map((token, index) => {
    for (let issue = live[next]; issue !== undefined && issue.start < token.end;) {
      reach = Math.max(reach, issue.end)
      issue = live[++next]
    }
    return {
      ...token,
      key: String(index),
      invalid: token.kind !== "whitespace" && token.start < reach
    }
  })
}

/**
 * Where the caret lands after an edit the `Autocomplete` reported without
 * a selection: the end of the changed run, found by trimming the common
 * prefix (no further than the caret, where an edit starts) and the common
 * suffix. A forward Delete changes nothing after the caret, so it stays.
 * `selectionchange` corrects the rest.
 */
const caretAfterEdit = (before: string, after: string, caret: number): number => {
  let prefix = 0
  const limit = Math.min(before.length, after.length, caret)
  while (prefix < limit && before[prefix] === after[prefix]) {
    prefix++
  }
  let suffix = 0
  const room = Math.min(before.length, after.length) - prefix
  while (suffix < room && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) {
    suffix++
  }
  return after.length - suffix
}

/** Whether picking `suggestion` should keep the popup open for values. */
const reopens = (suggestion: QuerySuggestion, props: QueryInputProps): boolean =>
  suggestion.kind === "keyword" &&
  (props.fields.find((field) => field.key === suggestion.keyword)?.options?.length ?? 0) > 0

const tokenAttrs = (token: HighlightToken) => ({
  "data-token": token.kind,
  "data-keyword": token.keyword ?? undefined,
  "data-invalid": token.invalid ? "" : undefined
})

/**
 * A headless structured search input.
 *
 * **Details**
 *
 * The parts are the `Autocomplete` parts, with `input` wired to track the
 * caret and the scroll, plus:
 *
 * - `highlight`: an `aria-hidden` `<div>` to stack under the input, scrolled
 *   with it through `--query-input-scroll`. Draw `tokens` in it with
 *   `token`, and make the input's text transparent; `styles.css` does both.
 * - `token`: a `<span>` per token, with `data-token` (its kind),
 *   `data-keyword` and `data-invalid`.
 * - `tokens`, `parsed`, `suggestions`: the highlight tokens, the parse and
 *   the completions, in `autocomplete.items` order. Draw each suggestion
 *   with `item({ element, value: suggestion.id })`. While the popup closes,
 *   `suggestions` keeps the ones it showed, for an exit animation.
 *
 * Picking a keyword fills in `key:` and keeps the popup open for its
 * values, when it has options; picking a value or combinator closes it and
 * moves the caret past the space after it.
 *
 * @since 0.1.0
 * @category components
 */
export const QueryInput = Html.component({
  name: "QueryInput",
  props: QueryInputProps,
  model: QueryInputModel,
  message: QueryInputMessage,
  events: QueryInputEvents
}).make({
  init: ($) => {
    const text = textOf($.props)
    return {
      open: false,
      caret: text.length,
      text,
      scrollLeft: 0,
      highlighted: null,
      reopen: false,
      picked: false,
      held: null
    }
  },
  update: {
    RequestedOpenSuggestions: ($) => $.evolve({ open: true, held: null, picked: false }),
    // A pick asks for the new text, then to close. When the text doesn't
    // change, `Autocomplete` skips the first, so the pick shows up here.
    RequestedCloseSuggestions: ($, { reason }) => {
      const held = suggestionsOf($.model, $.props)
      if (reason !== "item-press") {
        return $.evolve({ open: false, reopen: false, picked: false, held })
      }
      if ($.model.picked) {
        return $.model.reopen
          ? $.evolve({ reopen: false, picked: false, held: null })
          : $.evolve({ open: false, picked: false })
      }
      const text = textOf($.props)
      const same = pickOf($.model, $.props, text)
      if (same === undefined) {
        return $.evolve({ open: false, held })
      }
      const open = reopens(same, $.props)
      return $.evolve({ caret: same.caret, text, open, held: open ? null : held })
        .emit(QueryInputEvents.Picked({ suggestion: same }))
        .run(HtmlCommand.waitForPaint(() => QueryInputMessage.PaintedPick({ caret: same.caret })))
    },
    UpdatedText: ($, { value, reason }) => {
      const clean = stripBreaks(value)
      const picked = reason === "item-press" ? pickOf($.model, $.props, clean) : undefined
      if (picked === undefined) {
        return $.evolve({
          caret: caretAfterEdit(textOf($.props), clean, caretOf($.model, $.props)),
          text: clean,
          reopen: false,
          picked: false
        }).emit(updated(clean, $.props))
      }
      return $.evolve({
        caret: picked.caret,
        text: clean,
        reopen: reopens(picked, $.props),
        picked: true,
        held: suggestionsOf($.model, $.props)
      })
        .emit(updated(clean, $.props))
        .emit(QueryInputEvents.Picked({ suggestion: picked }))
        .run(HtmlCommand.waitForPaint(() => QueryInputMessage.PaintedPick({ caret: picked.caret })))
    },
    MovedCaret: ($, { caret }) => $.evolve({ caret, text: textOf($.props) }),
    ScrolledInput: ($, { left }) => $.evolve({ scrollLeft: left }),
    HighlightedSuggestion: ($, { id }) => $.evolve({ highlighted: id }),
    PaintedPick: ($, { caret }) =>
      $.run(HtmlCommand.select(InputRef, () => Component.noop, { start: caret }))
  },
  parts: (p, model) => {
    const text = textOf(p.props)
    const caret = caretOf(model, p.props)
    const parsed = parse(text, p.props)
    const suggestions = model.open
      ? suggestionsOf(model, p.props)
      : (model.held ?? suggestionsOf(model, p.props))
    const tokens = highlightTokens(parsed, caret)
    return p.child(Autocomplete, {
      props: {
        open: model.open,
        value: text,
        items: suggestions.map((suggestion) => ({
          value: suggestion.id,
          label: suggestion.text,
          group: suggestion.kind
        })),
        mode: "none",
        filter: "none",
        autoHighlight: p.props.autoHighlight ?? false,
        name: p.props.name,
        form: p.props.form,
        id: p.props.id,
        disabled: p.props.disabled,
        readOnly: p.props.readOnly,
        required: p.props.required
      },
      onEmit: {
        RequestedOpen: () => QueryInputMessage.RequestedOpenSuggestions(),
        RequestedClose: ({ reason }) => QueryInputMessage.RequestedCloseSuggestions({ reason }),
        Updated: ({ value, reason }) => QueryInputMessage.UpdatedText({ value, reason }),
        Highlighted: ({ value }) => QueryInputMessage.HighlightedSuggestion({ id: value }),
        Settled: () => undefined
      },
      parts: (autocomplete) => ({
        ...autocomplete,
        input: p.part(autocomplete.input, (b) =>
          b
            .ref(InputRef)
            .attrs({ autocomplete: "off", autocapitalize: "off", spellcheck: "false" })
            .on("selectionchange", ({ selectionStart }) =>
              selectionStart === null || selectionStart === caret
                ? undefined
                : QueryInputMessage.MovedCaret({ caret: selectionStart })
            )
            .on("scroll", ({ left }) => QueryInputMessage.ScrolledInput({ left }))
        ),
        highlight: p.part("div", (b) =>
          b
            .attrs({ "aria-hidden": "true", "data-query-highlight": "" })
            .attr("style", `--query-input-scroll: ${-model.scrollLeft}px`)
        ),
        token: p.part("span", (b, token: HighlightToken) => b.attrs(tokenAttrs(token))),
        tokens,
        parsed,
        suggestions
      })
    })
  }
})
