# @chr33s/effected-toml

[TOML 1.0](https://toml.io/en/v1.0.0) for [Effect](https://effect.website), modeled on [smol-toml](https://github.com/squirrelchat/smol-toml). Parsing, validation, and printing share one Effect `Schema` codec.

| smol-toml          | `@chr33s/effected-toml`                                              |
| ------------------ | -------------------------------------------------------------------- |
| `parse(text)`      | `Toml.parse(text)`: `Effect<Table, SchemaError>`                     |
| `stringify(value)` | `Toml.stringify(value)`: `Effect<string, SchemaError>`               |
| `integersAsBigInt` | `Toml.Int` (`bigint`) or `Toml.SafeInt` (`number`)                   |
| `numbersAsFloat`   | `Toml.Float` (prints `1.0`) or `Toml.Number` (prints `1`)            |
| `TomlDate`         | `DateTime`, `Toml.LocalDateTime`, `Toml.LocalDate`, `Toml.LocalTime` |
| `TomlError`        | `SchemaError` ending in `at line L, column C`                        |

## Install

```sh
npm install @chr33s/effected-toml effect
```

Requires `effect` 4.2+ as a peer dependency.

## Usage

Decode and encode through a schema with `Toml.document(schema)`:

```ts
import { Effect, Schema } from "effect"
import { Toml } from "@chr33s/effected-toml"

const Config = Schema.Struct({
  port: Toml.SafeInt,
  ratio: Toml.Float,
  name: Schema.String,
  since: Schema.optional(Toml.LocalDateFromToml),
  tags: Schema.Array(Schema.String),
  server: Schema.Struct({ host: Schema.String })
})

const ConfigToml = Toml.document(Config)

const program = Effect.gen(function* () {
  const config = yield* Schema.decodeEffect(ConfigToml)(`
port = 8080
ratio = 1.0
name = "api"
tags = ["a", "b"]

[server]
host = "localhost"
`)
  return yield* Schema.encodeEffect(ConfigToml)(config)
})
```

For untyped documents, `Toml.parse` / `Toml.stringify` use the lossless `Toml.Table` schema (integers are `bigint`, floats are `number`).

## Leaf schemas

| Schema                       | TOML             | Type                              |
| ---------------------------- | ---------------- | --------------------------------- |
| `Toml.Int`                   | integer          | `bigint` (full 64-bit)            |
| `Toml.SafeInt`               | integer          | `number` (safe range)             |
| `Toml.Float`                 | float            | `number` (incl. `inf`, `nan`)     |
| `Toml.Number`                | integer or float | `number`                          |
| `Toml.OffsetDateTime`        | offset date-time | `DateTime.Utc` / `DateTime.Zoned` |
| `Toml.LocalDateTimeFromToml` | local date-time  | `Toml.LocalDateTime`              |
| `Toml.LocalDateFromToml`     | local date       | `Toml.LocalDate`                  |
| `Toml.LocalTimeFromToml`     | local time       | `Toml.LocalTime`                  |

Use plain `Schema` combinators for strings, booleans, arrays, and tables.

## Key differences from smol-toml

- Rejects impossible dates (e.g. `2023-02-30`), lone surrogates, and nesting deeper than 500 levels, both when parsing and when printing. Tables from headers and dotted keys count as levels too.
- Every table header repeats the keys of its parents, so printing fails when headers take up more than 16,777,216 characters in total. Set another limit with `Toml.document(schema, { maxHeaderLength })`.
- `Toml.parse` returns `bigint` for integers; datetimes keep millisecond precision.
- Printer skips empty table headers and `undefined`, and rejects `null`, `Date`, `Map`, class instances, out-of-range ints/years, and lone surrogates.
- Passes the [toml-test](https://github.com/toml-lang/toml-test) TOML 1.0 suite except invalid-UTF-8 cases (`string` input cannot express them).
