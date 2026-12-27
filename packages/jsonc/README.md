# @chr33s/effected-jsonc

JSONC (JSON with Comments) for [Effect](https://effect.website), modeled on [microsoft/node-jsonc-parser](https://github.com/microsoft/node-jsonc-parser). Includes a fault-tolerant scanner and parser, AST navigation, SAX visitor, comment-preserving formatter and editor, and Effect `Schema` codecs.

| node-jsonc-parser               | `@chr33s/effected-jsonc`                                                              |
| ------------------------------- | ------------------------------------------------------------------------------------- |
| `parse(text, errors, opts)`     | `Jsonc.parse(text, opts)`: `Effect<Value, ParseErrors>` (or `Jsonc.parseWithErrors`)  |
| `parseTree(text, errors, opts)` | `Jsonc.parseTree(text, opts)`: `Effect<Node, ParseErrors>` (or `parseTreeWithErrors`) |
| `createScanner(text, trivia)`   | `Jsonc.createScanner`, `Jsonc.tokenize`, `Jsonc.tokenStream` (`Stream<Token>`)        |
| `findNodeAtLocation / Offset`   | Returns `Option<Node>`                                                                |
| `getLocation(text, pos)`        | `Jsonc.getLocation(text, pos)` (`previousNode: Option<Node>`)                         |
| `visit(text, visitor, opts)`    | `Jsonc.visit(text, visitor, opts)`                                                    |
| `stripComments(text, ch)`       | `Jsonc.stripComments(text, ch)`                                                       |
| `format(text, range, opts)`     | `Jsonc.format`, `Jsonc.formatDocument`                                                |
| `modify / applyEdits`           | `Jsonc.modify`, `Jsonc.applyEdits`, `Jsonc.applyEditsEffect`, `Jsonc.update`/`remove` |
| —                               | `Jsonc.document(schema, opts)` Effect `Schema` codec                                  |

## Install

```sh
npm install @chr33s/effected-jsonc effect
```

Requires `effect` 4.2+ as a peer dependency.

## Usage

### Schema-validated JSONC documents

Decode and encode typed schemas directly from JSONC strings with `Jsonc.document(schema)`:

```ts
import { Effect, Schema } from "effect"
import { Jsonc } from "@chr33s/effected-jsonc"

const TsConfig = Schema.Struct({
  compilerOptions: Schema.Struct({
    target: Schema.String,
    strict: Schema.Boolean
  }),
  include: Schema.Array(Schema.String)
})

const TsConfigJsonc = Jsonc.document(TsConfig)

const program = Effect.gen(function* () {
  const config = yield* Schema.decodeEffect(TsConfigJsonc)(`{
    // Comments and trailing commas are allowed
    "compilerOptions": {
      "target": "ES2023",
      "strict": true,
    },
    "include": ["src"],
  }`)
  return config
})
```

### Comment-preserving edits

```ts
import { Jsonc } from "@chr33s/effected-jsonc"

const text = `{
  // Keep this comment
  "name": "app",
  "version": "1.0.0"
}`

const updated = Jsonc.update(text, ["version"], "2.0.0", {
  formattingOptions: { insertSpaces: true, tabSize: 2 }
})
```

### Fault-tolerant parsing & AST inspection

```ts
import { Option } from "effect"
import { Jsonc } from "@chr33s/effected-jsonc"

const { root, errors } = Jsonc.parseTreeWithErrors('{ "a": 1 "b": 2 }')
if (Option.isSome(root)) {
  const node = Jsonc.findNodeAtLocation(root.value, ["b"])
  // Option.some({ type: "number", value: 2, ... })
}
```

## Limits

The defaults keep untrusted documents from overflowing the stack or exhausting memory:

| Option                                | Default                                                         | Beyond it                                                                                    |
| ------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `ParseOptions.maxDepth`               | 500 nested arrays and objects                                   | `NestingTooDeep` parse error; the fault-tolerant functions read the deeper value as empty    |
| `FormattingOptions.maxInsertedLength` | 16,777,216 characters, or 16 times the document if that is more | `format` returns no edits, so `formatDocument`, `update` and `remove` leave text unformatted |

`modify`, `update`, `remove` and `getLocation` always use the default `maxDepth`, and do not edit inside a value nested deeper than that.
