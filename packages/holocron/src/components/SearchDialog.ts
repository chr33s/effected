/**
 * Full-text documentation search modal built with `effect/ui/kit` `Dialog`.
 *
 * @since 0.1.0
 */
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Dialog, ListNavigation } from "effect/ui/kit"
import { Schema } from "effect"
import { SearchEntry, searchDocs } from "../domain/search.ts"

const SearchDialogProps = Schema.Struct({
  open: Schema.Boolean,
  entries: Schema.Array(SearchEntry),
  prompt: Schema.String
})

const SearchDialogMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  TypedQuery: { query: Schema.String },
  SetHighlight: { index: Schema.Int },
  PickedHref: { href: Schema.String }
})

const SearchDialogEvents = UiSchema.TaggedEnum({
  Opened: {},
  Closed: {},
  Navigated: { href: Schema.String }
})

/**
 * Interactive search dialog backed by `effect/ui/kit` `Dialog` and
 * Holocron's local full-text `searchDocs` engine.
 *
 * @since 0.1.0
 * @category components
 */
export const SearchDialog = Html.component({
  name: "HolocronSearchDialog",
  props: SearchDialogProps,
  model: Schema.Struct({
    query: Schema.String,
    highlightedIndex: Schema.Int
  }),
  message: SearchDialogMessage,
  events: SearchDialogEvents
}).make({
  init: () => ({ query: "", highlightedIndex: 0 }),
  update: {
    RequestedOpen: ($) => $.evolve({ highlightedIndex: 0 }).emit(SearchDialogEvents.Opened()),
    RequestedClose: ($) =>
      $.set({ query: "", highlightedIndex: 0 }).emit(SearchDialogEvents.Closed()),
    TypedQuery: (_, { query }) => ({ query, highlightedIndex: 0 }),
    SetHighlight: ($, { index }) => ({ ...$.model, highlightedIndex: Math.max(0, index) }),
    PickedHref: ($, { href }) =>
      $.set({ query: "", highlightedIndex: 0 }).emit(SearchDialogEvents.Navigated({ href }))
  },
  view: (h, model) => {
    const props = h.props
    const results = props.open ? searchDocs(props.entries, model.query) : []

    return Dialog(h, {
      props: {
        open: props.open,
        modal: true
      },
      onEmit: {
        RequestedOpen: () => SearchDialogMessage.RequestedOpen(),
        RequestedClose: () => SearchDialogMessage.RequestedClose(),
        Settled: () => undefined
      },
      view: (parts) =>
        h.div.class("hc-search-root").children(
          parts
            .trigger(
              h.button
                .attr("type", "button")
                .class("hc-search-trigger")
                .attr("aria-label", props.prompt)
            )
            .children(
              h.span.class("hc-search-trigger-icon").attr("aria-hidden", "true"),
              h.span.class("hc-search-trigger-label").children(props.prompt),
              h.kbd.class("hc-kbd").children("⌘K")
            ),
          parts.portal(h.div)?.children(
            parts.backdrop(h.div.class("hc-dialog-backdrop")),
            parts.viewport(h.div.class("hc-dialog-viewport")).children(
              parts.popup(h.div.class("hc-search-popup")).children(
                parts.title(h.h2.class("hc-sr-only").children("Search documentation")),
                h.div.class("hc-search-input-row").children(
                  h.input
                    .class("hc-search-input")
                    .attr("type", "search")
                    .attr("placeholder", props.prompt)
                    .attr("aria-label", props.prompt)
                    .attr("autofocus", "")
                    .prop("value", model.query)
                    .on("input", ({ value }) => SearchDialogMessage.TypedQuery({ query: value }))
                    .on(
                      "keydown",
                      (e) => {
                        if (e.composing || e.alt || e.ctrl || e.meta || e.shift) {
                          return undefined
                        }
                        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                          const next = ListNavigation.target(e.key, {
                            at: model.highlightedIndex,
                            last: results.length - 1,
                            orientation: "vertical",
                            loop: "wrap"
                          })
                          if (next !== undefined && next >= 0) {
                            return SearchDialogMessage.SetHighlight({ index: next })
                          }
                        }
                        if (e.key === "Enter") {
                          const target = results[model.highlightedIndex] ?? results[0]
                          if (target !== undefined) {
                            return SearchDialogMessage.PickedHref({ href: target.href })
                          }
                        }
                        return undefined
                      },
                      { preventDefault: true }
                    ),
                  parts
                    .close(
                      h.button
                        .attr("type", "button")
                        .class("hc-search-close")
                        .attr("aria-label", "Close search")
                    )
                    .children("Esc")
                ),
                h.div
                  .class("hc-search-results")
                  .attr("role", "listbox")
                  .children(
                    results.length === 0
                      ? h.div.class("hc-search-empty").children(`No results for "${model.query}"`)
                      : results.map((result, idx) => {
                          const active = idx === model.highlightedIndex
                          return h.a
                            .key(result.id + result.href)
                            .attr("href", result.href)
                            .attr("role", "option")
                            .attr("aria-selected", active ? "true" : "false")
                            .attr("data-active", active ? "" : undefined)
                            .class("hc-search-result")
                            .on(
                              "click",
                              (e) =>
                                e.button === 0 && !e.meta && !e.ctrl && !e.shift && !e.alt
                                  ? SearchDialogMessage.PickedHref({ href: result.href })
                                  : undefined,
                              {
                                preventDefault: true
                              }
                            )
                            .children(
                              h.div
                                .class("hc-search-result-top")
                                .children(
                                  h.span.class("hc-search-result-title").children(result.title),
                                  result.section !== undefined
                                    ? h.span
                                        .class("hc-search-result-section")
                                        .children(result.section)
                                    : undefined
                                ),
                              result.heading !== undefined
                                ? h.div
                                    .class("hc-search-result-heading")
                                    .children(`# ${result.heading}`)
                                : undefined,
                              result.snippet.length > 0
                                ? h.div.class("hc-search-result-snippet").children(result.snippet)
                                : undefined
                            )
                        })
                  )
              )
            )
          )
        )
    })
  }
})
