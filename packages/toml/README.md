# @chr33s/effected-toml

[TOML 1.0](https://toml.io/en/v1.0.0) for [Effect](https://effect.website), modeled on [smol-toml](https://github.com/squirrelchat/smol-toml). Documents decode and encode through Effect Schema, so parsing, validation and printing are one codec, and smol-toml's options become a choice of schema.

| smol-toml                           | `@chr33s/effected-toml`                                              |
| ----------------------------------- | -------------------------------------------------------------------- |
| `parse(text)`                       | `Toml.parse(text)`: `Effect<Table, SchemaError>`                     |
| `stringify(value)`                  | `Toml.stringify(value)`: `Effect<string, SchemaError>`               |
| `parse(text, { integersAsBigInt })` | `Toml.Int` (`bigint`) or `Toml.SafeInt` (`number`)                   |
| `stringify(v, { numbersAsFloat })`  | `Toml.Float` always prints `1.0`; `Toml.Number` prints `1`           |
| `TomlDate`                          | `DateTime`, `Toml.LocalDateTime`, `Toml.LocalDate`, `Toml.LocalTime` |
| `TomlError` with `line`/`column`    | `SchemaError` whose message ends `at line L, column C`               |
| validate the result yourself        | `Schema.decodeUnknownEffect(Toml.document(MySchema))`                |

## Install

```sh
npm install @chr33s/effected-toml effect
```

`effect` 4.2 or later is a peer dependency.

## Decode into a schema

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
  // TOML again, with `ratio` printed as 1.0
  return yield* Schema.encodeEffect(ConfigToml)(config)
})
```

Strings, booleans, arrays and tables use the plain `Schema` combinators. Numbers and dates use the leaf schemas, because TOML keeps them apart and a schema has to say which one it wants:

| Schema                       | TOML             | Type                                                        |
| ---------------------------- | ---------------- | ----------------------------------------------------------- |
| `Toml.Int`                   | integer          | `bigint`, full 64-bit range                                 |
| `Toml.SafeInt`               | integer          | `number`, fails past `MAX_SAFE_INTEGER`                     |
| `Toml.Float`                 | float            | `number`, with `inf` and `nan`                              |
| `Toml.Number`                | integer or float | `number`                                                    |
| `Toml.OffsetDateTime`        | offset date-time | `DateTime.Utc` for `Z`, else `DateTime.Zoned` in its offset |
| `Toml.LocalDateTimeFromToml` | local date-time  | `Toml.LocalDateTime`                                        |
| `Toml.LocalDateFromToml`     | local date       | `Toml.LocalDate`                                            |
| `Toml.LocalTimeFromToml`     | local time       | `Toml.LocalTime`                                            |

A mismatch names the field and both types: `Expected an integer, got a float at ["port"]`.

## Parse anything

`Toml.parse` decodes with `Toml.Table`, a record of `Toml.Value`. It is lossless: integers are `bigint`, floats are `number`, and dates use the types above, so `Toml.stringify(yield* Toml.parse(text))` prints the same values back.

```ts
const value = yield * Toml.parse("a = 1\nb = 1.0\nwhen = 1979-05-27")
// { a: 1n, b: 1, when: LocalDate { year: 1979, month: 5, day: 27 } }
yield * Toml.stringify(value)
// a = 1
// b = 1.0
// when = 1979-05-27
```

## How it works

`Toml.Tree` is `Schema.Codec<unknown, string>`: it parses text into a tree of plain tables and arrays, strings, booleans, and tagged leaves for the other scalars, and prints a tree back. `Toml.document(schema)` is `Toml.Tree.pipe(Schema.decodeTo(schema))`, and each leaf schema is `Schema.Unknown.pipe(Schema.decodeTo(...))` from a leaf to its type. `Toml.Value` and `Toml.Table` walk the whole tree in one transformation, so a bad value fails once, at its own path.

The printer writes key/value pairs first, then `[tables]` and `[[arrays of tables]]`. It skips headers with nothing of their own (`{ a: { b: { c: 1 } } }` prints `[a.b]`), skips `undefined` like `JSON.stringify`, and fails with the path on anything TOML cannot hold or its parser would reject: `null`, a `Date`, `Map` or class instance, an integer outside 64 bits, a year outside 0000–9999, or a string with a lone surrogate.

## Differences from smol-toml

- Impossible dates such as `2023-02-30` fail instead of rolling over to March.
- Integers are `bigint` in `Toml.parse`. Use `Toml.SafeInt` or `Toml.Number` in a schema to get a `number`.
- Datetimes keep millisecond precision, as JavaScript dates do.
- Arrays and inline tables nest at most 500 levels deep; deeper input fails with a parse error instead of overflowing the stack.
- Input is a `string`. Lone surrogates fail. Decode bytes with `TextDecoder("utf-8", { fatal: true })` to reject invalid UTF-8.
- Parsing is several times slower than smol-toml, which is fine for configuration files and not tuned for multi-megabyte documents.

The parser passes the [toml-test](https://github.com/toml-lang/toml-test) suite for TOML 1.0, apart from the invalid-UTF-8 cases, which a `string` input cannot express.
