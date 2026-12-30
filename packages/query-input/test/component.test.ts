import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Effect, Schema } from "effect"
import type { Scope } from "effect"
import { UiSchema } from "effect/ui"
import { Html, HtmlServer } from "effect/ui/html"
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing"
import { Locator, TestHost } from "effect/ui/testing"
import { QueryIssue, QueryInput, QuerySuggestion } from "../src/index.ts"
import type { QueryField } from "../src/index.ts"

const fields: ReadonlyArray<QueryField> = [
  { key: "label", label: "Label", options: [{ value: "Running Back" }, { value: "Dial" }] },
  { key: "year", type: "number" }
]

const SearchMessage = UiSchema.TaggedEnum({
  UpdatedQuery: { value: Schema.String, issues: Schema.Array(QueryIssue) },
  Reset: { value: Schema.String },
  PickedSuggestion: { suggestion: QuerySuggestion }
})

const Search = Html.component({
  name: "Search",
  props: Schema.Struct({ initial: Schema.String }),
  model: Schema.Struct({
    value: Schema.String,
    issues: Schema.Array(Schema.String),
    picked: Schema.Array(Schema.String)
  }),
  message: SearchMessage
}).make({
  init: ($) => ({ value: $.props.initial, issues: [], picked: [] }),
  update: {
    UpdatedQuery: ($, { value, issues }) =>
      $.evolve({ value, issues: issues.map((issue) => issue._tag) }),
    Reset: ($, { value }) => $.evolve({ value }),
    PickedSuggestion: ($, { suggestion }) =>
      $.evolve({ picked: [...$.model.picked, suggestion.id] })
  },
  view: (h, model) =>
    h.form(
      QueryInput(h, {
        props: { value: model.value, fields, name: "q" },
        onEmit: {
          Updated: ({ value, issues }) => SearchMessage.UpdatedQuery({ value, issues }),
          Picked: ({ suggestion }) => SearchMessage.PickedSuggestion({ suggestion })
        },
        view: (queryInput) =>
          h.div(
            h.div
              .class("effected-query-input")
              .children(
                queryInput
                  .highlight(h.div)
                  .children(
                    queryInput.tokens.map((token) =>
                      queryInput.token(h.span.key(token.key), token).children(token.text)
                    )
                  ),
                queryInput.input(h.input.attr("aria-label", "Search"))
              ),
            queryInput
              .positioner(h.div)
              .children(
                queryInput
                  .popup(h.div)
                  .children(
                    queryInput
                      .list(h.div)
                      .children(
                        queryInput.suggestions.map((suggestion) =>
                          queryInput
                            .item({ element: h.div, value: suggestion.id })
                            .children(suggestion.label)
                        )
                      )
                  )
              ),
            h.output.attr("data-testid", "issues").children(model.issues.join(",")),
            h.output
              .attr("data-testid", "suggestions")
              .children(queryInput.suggestions.map((s) => s.id).join(",")),
            h.button
              .attr("type", "button")
              .on("click", SearchMessage.Reset({ value: "year:" }))
              .children("Reset"),
            h.output.attr("data-testid", "picked").children(model.picked.join(","))
          )
      })
    )
})

// Counts the tokens instead of drawing them, so its time is the component's own.
const Counted = Html.component({
  name: "Counted",
  props: Schema.Struct({ value: Schema.String }),
  model: Schema.Null,
  message: UiSchema.TaggedEnum({ Ignored: {} })
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    QueryInput(h, {
      props: { value: h.props.value, fields },
      onEmit: { Updated: () => undefined, Picked: () => undefined },
      view: (queryInput) =>
        h.output.children(
          `${queryInput.tokens.filter((t) => t.invalid).length}/${queryInput.tokens.length}`
        )
    })
})

const runPlay = <A, E>(effect: Effect.Effect<A, E, TestHost.TestHost | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)

const input = HtmlLocator.role("combobox", { name: "Search" })
const testId = (id: string) => Locator.attr("data-testid", id)
const option = (name: string | RegExp) => HtmlLocator.role("option", { name })
const token = (kind: string) => Locator.attr("data-token", kind)

describe("QueryInput", () => {
  it("server-renders the input and the highlight tokens", async () => {
    const { html } = await Effect.runPromise(
      HtmlServer.renderToHtml(Search, { initial: "label:Dial -year:x" })
    )
    assert.match(html, /<input[^>]* name="q"/)
    assert.match(html, /<input[^>]* value="label:Dial -year:x"/)
    assert.match(html, /<div[^>]*aria-hidden="true"[^>]*data-query-highlight/)
    assert.match(html, /<span data-token="keyword" data-keyword="label">label<\/span>/)
    assert.match(html, /<span data-token="operator">-<\/span>/)
    assert.match(html, /<span data-token="value" data-keyword="year" data-invalid>x<\/span>/)
  })

  it("marks exactly the tokens inside an issue's span", async () => {
    const { html } = await Effect.runPromise(
      HtmlServer.renderToHtml(Search, { initial: ") a () label:Dial year:x b ) c" })
    )
    const invalid = [...html.matchAll(/<span data-token="[^"]*"[^>]* data-invalid>([^<]*)</g)]
    assert.deepEqual(
      invalid.map(([, text]) => text),
      [")", "(", ")", "x", ")"]
    )
  })

  it("highlights a long run of issues in linear time", async () => {
    const length = 100_000
    const started = performance.now()
    const { html } = await Effect.runPromise(
      HtmlServer.renderToHtml(Counted, { value: ")".repeat(length) })
    )
    assert.ok(html.includes(`${length}/${length}`))
    assert.ok(performance.now() - started < 3000)
  })

  it("suggests keywords, then the picked keyword's values, then emits the query", () =>
    runPlay(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(Search, { initial: "" })
        yield* play.focus(input)
        yield* play.type(input, "la")
        yield* play.expect(option("Label")).toHaveCount(1)
        yield* play.expect(option("year")).toHaveCount(0)

        yield* play.keydown(input, "ArrowDown")
        yield* play.keydown(input, "Enter")
        yield* play.expect(input).toHaveValue("label:")
        yield* play.expect(option("Running Back")).toHaveCount(1)
        yield* play.expect(testId("picked")).toHaveText("keyword:label")

        yield* play.keydown(input, "ArrowDown")
        yield* play.keydown(input, "Enter")
        yield* play.expect(input).toHaveValue('label:"Running Back" ')
        yield* play.expect(testId("picked")).toHaveText("keyword:label,value:label:Running Back")
        yield* play.expect(token("value")).toHaveText('"Running Back"')
        yield* play.expect(testId("issues")).toHaveText("")
      })
    ))

  it("completes the word at the caret, not the end of the text", () =>
    runPlay(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(Search, { initial: "" })
        yield* play.focus(input)
        yield* play.type(input, "ye foo")
        yield* play.fire(input, "selectionchange", { selectionStart: 2, selectionEnd: 2 })
        yield* play.keydown(input, "ArrowDown")
        yield* play.expect(option("year")).toHaveCount(1)
        yield* play.keydown(input, "Enter")
        yield* play.expect(input).toHaveValue("year: foo")
      })
    ))

  it("reports a pick that leaves the text as it is", () =>
    runPlay(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(Search, { initial: "" })
        yield* play.focus(input)
        yield* play.type(input, "label:")
        yield* play.fire(input, "selectionchange", { selectionStart: 2, selectionEnd: 2 })
        yield* play.keydown(input, "ArrowDown")
        yield* play.keydown(input, "Enter")
        yield* play.expect(input).toHaveValue("label:")
        yield* play.expect(testId("picked")).toHaveText("keyword:label")
        yield* play.expect(option("Running Back")).toHaveCount(1)
      })
    ))

  it("keeps the caret in place on a forward Delete", () =>
    runPlay(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(Search, { initial: "" })
        yield* play.focus(input)
        yield* play.type(input, "ye xfoo")
        yield* play.fire(input, "selectionchange", { selectionStart: 3, selectionEnd: 3 })
        yield* play.type(input, "ye foo")
        yield* play.keydown(input, "ArrowDown")
        yield* play.expect(option("Label")).toHaveCount(1)
        yield* play.expect(option("year")).toHaveCount(1)
      })
    ))

  it("leaves Enter to submit when nothing is highlighted", () =>
    runPlay(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(Search, { initial: "" })
        yield* play.focus(input)
        yield* play.type(input, "foo ")
        yield* play.keydown(input, "Enter")
        yield* play.expectIgnored()
        yield* play.expect(input).toHaveValue("foo ")
      })
    ))

  it("closes the popup after picking a keyword with no options", () =>
    runPlay(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(Search, { initial: "" })
        yield* play.focus(input)
        yield* play.type(input, "ye")
        yield* play.keydown(input, "ArrowDown")
        yield* play.keydown(input, "Enter")
        yield* play.expect(input).toHaveValue("year:")
        yield* play.expect(input).toHaveAttribute("aria-expanded", "false")
      })
    ))

  it("doesn't mark what's still being typed as invalid", () =>
    runPlay(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(Search, { initial: "" })
        yield* play.focus(input)
        yield* play.type(input, "-year:")
        yield* play.expect(Locator.attr("data-invalid", "")).toHaveCount(0)
        yield* play.type(input, 'label:"We')
        yield* play.expect(Locator.attr("data-invalid", "")).toHaveCount(0)
      })
    ))

  it("moves the caret to the end when the parent changes the text", () =>
    runPlay(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(Search, { initial: "" })
        yield* play.click("Reset")
        yield* play.expect(input).toHaveValue("year:")
        yield* play.expect(Locator.attr("data-invalid", "")).toHaveCount(0)
      })
    ))

  it("keeps the suggestions it showed while the popup closes", () =>
    runPlay(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(Search, { initial: "" })
        yield* play.focus(input)
        yield* play.type(input, "label:")
        yield* play.keydown(input, "ArrowDown")
        yield* play.keydown(input, "Enter")
        yield* play.expect(input).toHaveValue('label:"Running Back" ')
        yield* play
          .expect(testId("suggestions"))
          .toHaveText("value:label:Running Back,value:label:Dial")
      })
    ))

  it("drops line breaks from the value, as the input does", async () => {
    const { html } = await Effect.runPromise(
      HtmlServer.renderToHtml(Search, { initial: "label:Dial\nyear:2026" })
    )
    assert.match(html, /<input[^>]* value="label:Dialyear:2026"/)
    assert.doesNotMatch(html, /data-token="whitespace">\n/)
  })

  it("reports issues from the parse", () =>
    runPlay(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(Search, { initial: "" })
        yield* play.type(input, "year:soon (")
        yield* play.expect(testId("issues")).toHaveText("InvalidNumber,UnmatchedOpen")
        yield* play.expect(Locator.attr("data-invalid", "")).toHaveCount(2)
      })
    ))

  it("strips line breaks emitted from input updates", () =>
    runPlay(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(Search, { initial: "" })
        yield* play.focus(input)
        yield* play.type(input, "label:Dial\n year:2026")
        yield* play.expect(input).toHaveValue("label:Dial year:2026")
        yield* play.expect(testId("issues")).toHaveText("")
      })
    ))
})
