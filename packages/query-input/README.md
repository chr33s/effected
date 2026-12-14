# @chr33s/effected-query-input

A structured search input built on [Effect](https://effect.website) and `effect/ui`, inspired by [rich-input](https://github.com/bramus/rich-input). It reads queries such as `(label:"Running Back" OR year:2026) -style:"Acid House"`.

The package has two layers:

- **`@chr33s/effected-query-input/query`**: the query language as pure functions and Schemas, with no UI. It tokenizes, parses into a typed tree, validates against your fields, prints, suggests completions and compiles to SQL. It is safe to use on a server.
- **`QueryInput`**: a headless component built on `Autocomplete` from `effect/ui/kit`. It completes the token at the caret and draws a highlight layer from the tokens.

## Installation

```sh
npm install @chr33s/effected-query-input effect
```

`effect` 4.2 or later is a peer dependency. The stylesheet is optional: `import "@chr33s/effected-query-input/styles.css"`.

## The query language

```ts
import { parseQuery, defaultSyntax } from "@chr33s/effected-query-input/query"
import type { QueryField } from "@chr33s/effected-query-input/query"

const fields: ReadonlyArray<QueryField> = [
  { key: "label", options: [{ value: "Running Back" }, { value: "Dial" }] },
  { key: "year", type: "number" },
  { key: "style", options: [{ value: "Acid House" }], strict: true }
]

const { tokens, ast, issues } = parseQuery(
  'label:"Running Back" year:2026 OR -style:"Acid House"',
  { fields }
)
// ast: Or[And[Filter(label, "Running Back"), Filter(year, 2026)], Operator("-", Filter(style, "Acid House"))]
```

| Syntax           | Meaning                                                                 |
| :--------------- | :---------------------------------------------------------------------- |
| `key:value`      | A filter. Quote values with spaces: `key:"a b"`, escaping `\"` and `\\` |
| `word`, `"a b"`  | Free text                                                               |
| `a b`, `a AND b` | Both. Binds tighter than OR                                             |
| `a OR b`         | Either                                                                  |
| `-term`          | A prefix operator; `toSqlWhere` reads `-` as NOT                        |
| `( … )`          | A group                                                                 |

You can change all of this with `QuerySyntax` (`operators`, `and`, `or`, `delimiters`, `separator`).

- `parseQuery` never fails. It returns every `QueryIssue` with its span (`UnknownKeyword`, `MissingValue`, `InvalidNumber`, `UnknownOption`, `UnterminatedQuote`, `UnmatchedOpen`, `UnmatchedClose`, `EmptyGroup`, `DanglingOperator`, `MisplacedCombinator`, `NestingTooDeep`), and a tree of whatever did parse. `formatIssue` describes an issue in English.
- `decodeQuery(text, options)` fails with `QueryParseError` unless the query parsed cleanly.
- `printQuery(ast, syntax)` writes a tree back as text that parses to the same tree. It throws `QueryPrintError` for a tree the syntax can't write, such as an OR when `or` is empty.
- `QueryFromString(options)` is a `Schema` from text to tree, for URL search params and `HttpApi` parameters. It encodes with `printQuery`, and fails unless the text decodes back to the same tree.
- `suggest({ text, caret, fields })` returns completions for the token at the caret, with the resulting text and caret position.
- `foldQuery(ast, folder)` folds the tree bottom-up, for example into an in-memory predicate.

### SQL

```ts
import { Effect } from "effect"
import { decodeQuery, toSqlWhere } from "@chr33s/effected-query-input/query"

const search = Effect.fnUntraced(function* (url: URL) {
  const ast = yield* decodeQuery(url.searchParams.get("q") ?? "", { fields })
  const where = yield* toSqlWhere(ast, {
    columns: { label: "label", year: "year", style: "style" },
    textColumns: ["title", "artist"]
    // placeholder: (n) => `$${n}` for Postgres, like: "ILIKE"
  })
  return db.prepare(`SELECT * FROM releases WHERE ${where.sql}`).bind(...where.params)
})
```

Every value is passed as a parameter, and free text has its `LIKE` wildcards escaped (with `ESCAPE '!'`, which works in every dialect). Negation compiles to `(...) IS NOT TRUE`, so rows where a column is NULL still count as not matching. Column names are written as given, so they must come from your code. An unmapped keyword or an unknown operator fails with `QueryCompileError`.

## The component

`QueryInput` is headless. It owns the suggestions, the keyboard and the ARIA (through `Autocomplete`), and you draw the markup. You own the text: pass it as `value`, and store what `Updated` asks for. Line breaks in `value` are dropped, as an `<input>` drops them. When you change `value` yourself (a reset, or a restored `?q=`), the caret moves to the end.

```ts
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { QueryInput, QueryIssue } from "@chr33s/effected-query-input"
import "@chr33s/effected-query-input/styles.css"

const SearchMessage = UiSchema.TaggedEnum({
  UpdatedQuery: { value: Schema.String, issues: Schema.Array(QueryIssue) }
})

export const Search = Html.component({
  name: "Search",
  model: Schema.Struct({ value: Schema.String }),
  message: SearchMessage
}).make({
  init: () => ({ value: "" }),
  update: { UpdatedQuery: ($, { value }) => $.evolve({ value }) },
  view: (h, model) =>
    h.form(
      QueryInput(h, {
        props: { value: model.value, fields, name: "q" },
        onEmit: {
          Updated: ({ value, issues }) => SearchMessage.UpdatedQuery({ value, issues }),
          Picked: () => undefined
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
                queryInput.input(h.input.attr("aria-label", "Search releases"))
              ),
            queryInput
              .positioner(h.div)
              .children(
                queryInput
                  .popup(h.div)
                  .children(
                    queryInput.empty(h.div).children("No suggestions"),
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
              )
          )
      })
    )
})
```

**Parts.** You get every `Autocomplete` part. The `input` part is also wired to track the caret (`selectionchange`) and the scroll position. On top of those:

- `highlight`: an `aria-hidden` layer to stack under the input. It follows the input's horizontal scroll through `--query-input-scroll`.
- `token`: a `<span>` for each token, with `data-token` (`keyword`, `separator`, `value`, `operator`, `combinator`, `open`, `close`, `text`, `whitespace`), `data-keyword` and `data-invalid`.
- `tokens`, `parsed`, `suggestions`: the values to draw from. Each suggestion has `kind`, `label`, `description`, `image` and `keyword`. While the popup closes, `suggestions` keeps what it showed, so an exit animation doesn't change its contents.

**Events.**

- `Updated { value, ast, issues }`: sent on every edit. Treat `ast` as valid only when `issues` is empty.
- `Picked { suggestion }`: sent when a suggestion is picked.

**Behaviour.**

- Picking a keyword fills in `key:` and, when the field has `options`, keeps the popup open for them.
- Picking a value or a combinator adds a trailing space and moves the caret past it.
- Enter submits the form unless a suggestion is highlighted (with the arrow keys, or always with `autoHighlight`), in which case it picks that suggestion.

**Styling.** `styles.css` stacks the highlight under an input whose text is transparent, and colours each token kind through `--query-input-*` custom properties (`--query-input-padding-block`, `--query-input-padding-inline` and `--query-input-border` set the box). Give the input and the highlight the same font and padding. The overlay is ordinary DOM, so it renders on the server and works in every browser. It doesn't need the CSS Custom Highlight API or `OpaqueRange`.

## Not in this package

rich-input reads its keywords from `<datalist>` children. Here, keywords come from the `fields` Schema, so the same definitions drive validation, suggestions and SQL. To suggest values fetched while the user types, load them in your component (for example with a query keyed on the field) and pass them in as `options`.
