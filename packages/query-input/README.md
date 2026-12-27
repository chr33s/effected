# @chr33s/effected-query-input

Structured search input built on [Effect](https://effect.website) and `effect/ui`, inspired by [rich-input](https://github.com/bramus/rich-input). Parses queries such as `(label:"Running Back" OR year:2026) -style:"Acid House"`.

- **`@chr33s/effected-query-input/query`** — Pure query language (no UI, server-safe): tokenize, parse, validate, print, suggest, and compile to SQL.
- **`QueryInput`** — Headless component built on `Autocomplete` from `effect/ui/kit` with caret-aware completion and a DOM highlight overlay.

## Install

```sh
npm install @chr33s/effected-query-input effect
```

Requires `effect` 4.2+ as a peer dependency. Optional stylesheet: `import "@chr33s/effected-query-input/styles.css"`.

## Query language

```ts
import { Effect } from "effect"
import { decodeQuery, parseQuery, toSqlWhere } from "@chr33s/effected-query-input/query"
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

const where =
  yield *
  toSqlWhere(yield * decodeQuery('label:"Running Back"', { fields }), {
    columns: { label: "label", year: "year", style: "style" },
    textColumns: ["title", "artist"]
    // placeholder: (n) => `$${n}`, like: "ILIKE", maxParams: 256
  })
```

| Syntax                   | Meaning                                                            |
| ------------------------ | ------------------------------------------------------------------ |
| `key:value`, `key:"a b"` | Filter (escape `\"` and `\\`)                                      |
| `word`, `"a b"`          | Free text                                                          |
| `a b`, `a AND b`         | Logical AND (binds tighter than OR)                                |
| `a OR b`                 | Logical OR                                                         |
| `-term`                  | Prefix operator (`toSqlWhere` compiles `-` as `(...) IS NOT TRUE`) |
| `( ... )`                | Group                                                              |

Customize syntax via `QuerySyntax` (`operators`, `and`, `or`, `delimiters`, `separator`).

- `parseQuery` never fails; returns `{ tokens, ast, issues }` (`formatIssue` describes issues).
- `decodeQuery` fails with `QueryParseError` if there are any issues.
- `printQuery(ast, syntax)` round-trips back to text (throws `QueryPrintError` if unrepresentable).
- `QueryFromString(options)` is an Effect `Schema` between query text and AST.
- `suggest({ text, caret, fields })` returns completions for the token at the caret.
- `foldQuery(ast, folder)` folds the AST bottom-up.
- `toSqlWhere` parameterizes all values, escapes `LIKE` wildcards (`ESCAPE '!'`), and fails with `QueryCompileError` for unmapped keywords or unknown operators. Column names must come from trusted code.
- `toSqlWhere` also fails (`reason: "TooManyParams"`) when the query needs more than `maxParams` SQL parameters, 256 by default: one per filter, and one per text column for each free-text term. Raise it for large generated queries; lower it if your tables are big or your database allows fewer (D1 allows 100).

## Component (`QueryInput`)

```ts
import { QueryInput, QueryIssue } from "@chr33s/effected-query-input"
import "@chr33s/effected-query-input/styles.css"

QueryInput(h, {
  props: { value: model.value, fields, name: "q" },
  onEmit: {
    Updated: ({ value, issues }) => Message.UpdatedQuery({ value, issues }),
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
          queryInput.input(h.input.attr("aria-label", "Search"))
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
                  queryInput.suggestions.map((s) =>
                    queryInput.item({ element: h.div, value: s.id }).children(s.label)
                  )
                )
            )
        )
    )
})
```

Includes every `Autocomplete` part plus `highlight`, `token` (`data-token`, `data-keyword`, `data-invalid`), `tokens`, `parsed`, and `suggestions`. Emits `Updated { value, ast, issues }` and `Picked { suggestion }`.

Style with `--query-input-*` CSS custom properties; give `input` and `highlight` matching font and padding. Keywords come from the `fields` schema (not `<datalist>`).
