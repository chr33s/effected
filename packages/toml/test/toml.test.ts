import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { DateTime, Effect, Option, Schema } from "effect"
import { Toml } from "../src/index.ts"

const parse = (text: string) => Effect.runSync(Toml.parse(text))
const stringify = (value: typeof Toml.Table.Type) => Effect.runSync(Toml.stringify(value))
const expectType = <S extends Schema.Top>(schema: S, u: unknown): S["Type"] => {
  assert.ok(Schema.is(schema)(u))
  return u
}

const parseError = (text: string) => Effect.runSync(Effect.flip(Toml.parse(text))).message

const stringifyError = (value: unknown) =>
  Effect.runSync(Effect.flip(Schema.encodeUnknownEffect(Toml.document(Toml.Table))(value))).message

const timed = <A>(run: () => A): { readonly result: A; readonly ms: number } => {
  const start = performance.now()
  const result = run()
  return { result, ms: performance.now() - start }
}

const fastestStringify = (value: typeof Toml.Table.Type): number =>
  Math.min(...Array.from({ length: 3 }, () => timed(() => stringify(value)).ms))

const nestedTables = (depth: number, innermost: typeof Toml.Table.Type): typeof Toml.Table.Type => {
  let table = innermost
  for (let i = 0; i < depth; i++) {
    table = { a: table }
  }
  return table
}

const decode = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  Schema.decodeSync(Toml.document(schema))
const encode = <S extends Schema.Top & { readonly EncodingServices: never }>(schema: S) =>
  Schema.encodeSync(Toml.document(schema))

describe("parse", () => {
  it("reads every value type losslessly", () => {
    const value = parse(`
str = "tab\\there \\u00e9 \\U0001F600"
lit = 'C:\\Users'
ml = """
one \\
    two"""
mllit = '''
raw \\n'''
int = 1_000
big = 9_223_372_036_854_775_807
hex = 0xdead_BEEF
oct = 0o755
bin = 0b1101
float = -6.626e-34
inf = +inf
nan = -nan
bool = false
odt = 1979-05-27T00:32:00.999999-07:00
utc = 1979-05-27 07:32:00z
ldt = 1979-05-27t07:32:00
ld = 1979-05-27
lt = 07:32:00.5
`)
    assert.equal(value.str, "tab\there é 😀")
    assert.equal(value.lit, String.raw`C:\Users`)
    assert.equal(value.ml, "one two")
    assert.equal(value.mllit, String.raw`raw \n`)
    assert.equal(value.int, 1000n)
    assert.equal(value.big, 9_223_372_036_854_775_807n)
    assert.equal(value.hex, 0xde_ad_be_efn)
    assert.equal(value.oct, 0o755n)
    assert.equal(value.bin, 0b1101n)
    assert.equal(value.float, -6.626e-34)
    assert.equal(value.inf, Infinity)
    assert.ok(Number.isNaN(value.nan))
    assert.equal(value.bool, false)

    assert.ok(DateTime.isDateTime(value.odt) && DateTime.isZoned(value.odt))
    assert.equal(DateTime.formatIsoOffset(value.odt), "1979-05-27T00:32:00.999-07:00")
    assert.ok(DateTime.isDateTime(value.utc) && DateTime.isUtc(value.utc))
    assert.equal(DateTime.formatIso(value.utc), "1979-05-27T07:32:00.000Z")

    assert.equal(String(expectType(Toml.LocalDateTime, value.ldt)), "1979-05-27T07:32:00")
    const ld = expectType(Toml.LocalDate, value.ld)
    assert.deepEqual([ld.year, ld.month, ld.day], [1979, 5, 27])
    assert.equal(String(expectType(Toml.LocalTime, value.lt)), "07:32:00.500")
  })

  it("builds tables from headers, dotted keys and arrays of tables", () => {
    const value = parse(`
a.b.c = 1
"quoted key".x = 2
[owner]
name = "Tom"
[fruit]
apple.color = "red"
[fruit.apple.texture]
smooth = true
[[products]]
name = "Hammer"
[[products]]
name = "Nail"
[products.dims]
w = 1.0
[x.y.z.w]
[x]
`)
    assert.deepEqual(value, {
      a: { b: { c: 1n } },
      "quoted key": { x: 2n },
      owner: { name: "Tom" },
      fruit: { apple: { color: "red", texture: { smooth: true } } },
      products: [{ name: "Hammer" }, { name: "Nail", dims: { w: 1 } }],
      x: { y: { z: { w: {} } } }
    })
  })

  it("keeps __proto__ as an own key", () => {
    const value = parse("[__proto__]\nx = 1\n[a]\n__proto__.y = 2")
    assert.equal(Object.getPrototypeOf(value), Object.prototype)
    assert.deepEqual(Object.getOwnPropertyDescriptor(value, "__proto__")?.value, { x: 1n })
    assert.ok(Object.hasOwn(expectType(Toml.Table, value.a), "__proto__"))
  })

  it("reports the line and column of syntax errors", () => {
    assert.equal(parseError('a = 1\nb = "x'), "Unterminated string at line 2, column 7")
    assert.match(parseError("a = 01"), /line 1, column 6/)
    assert.match(parseError("a = 1 b = 2"), /Expected a newline at line 1, column 7/)
  })

  for (const [name, text] of [
    ["duplicate keys", "a = 1\na = 2"],
    ["redefined tables", "[a]\n[a]"],
    ["header over a dotted table", "[a]\nb.c = 1\n[a.b]"],
    ["dotted key into a header table", "[a.b.c]\nz = 9\n[a]\nb.c.t = 1"],
    ["extending an inline table", "a = { b = 1 }\n[a.c]"],
    ["dotted key into an inline table", "a = { b = 1 }\na.c = 2"],
    ["[[a]] over a static array", "a = []\n[[a]]"],
    ["[a] over an array of tables", "[[a]]\n[a]"],
    ["impossible dates", "a = 2023-02-30"],
    ["out of range times", "a = 24:00:00"],
    ["integers beyond 64 bits", "a = 9223372036854775808"],
    ["leading zeros", "a = 007"],
    ["signed prefixed integers", "a = +0x1"],
    ["trailing commas in inline tables", "a = { b = 1, }"],
    ["newlines in inline tables", "a = { b = 1,\nc = 2 }"],
    ["control characters", 'a = "\u0001"'],
    ["lone carriage returns", "a = 1\r"],
    ["surrogate escapes", String.raw`a = "\uD800"`],
    ["unknown escapes", String.raw`a = "\q"`],
    ["six closing quotes", 'a = """x""""""'],
    ["a bare carriage return after a line continuation", 'a = """x\\\n\r y"""'],
    ["lone surrogates", 'a = "\ud800"'],
    ["values nested deeper than 500 levels", `a = ${"[".repeat(501)}${"]".repeat(501)}`],
    ["inline tables nested deeper than 500 levels", `a = ${"{b=".repeat(501)}1${"}".repeat(501)}`],
    ["dotted keys nested deeper than 500 levels", `${"a.".repeat(501)}a = 1`],
    ["dotted keys far too deep for the stack", `${"a.".repeat(50_000)}a = 1`],
    ["dotted keys in inline tables too deep for the stack", `x = {${"a.".repeat(50_000)}a = 1}`],
    ["table headers nested deeper than 500 levels", `[${"a.".repeat(500)}a]`],
    ["table headers far too deep for the stack", `[${"a.".repeat(50_000)}a]`],
    [
      "arrays of tables nested deeper than 500 levels",
      `[[${"a.".repeat(499)}a]]\n[[${"a.".repeat(499)}a.a]]`
    ],
    [
      "headers, dotted keys and values that add up to more than 500 levels",
      `[${"a.".repeat(199)}a]\n${"b.".repeat(200)}b = ${"[".repeat(101)}${"]".repeat(101)}`
    ]
  ] as const) {
    it(`rejects ${name}`, () => {
      assert.match(parseError(text), /at line \d+, column \d+$/)
    })
  }

  it("accepts values nested 500 levels deep", () => {
    assert.ok(parse(`a = ${"[".repeat(500)}${"]".repeat(500)}`))
  })

  it("accepts headers and dotted keys nested 500 levels deep", () => {
    assert.ok(parse(`[${"a.".repeat(499)}a]\nb = 1`))
    assert.ok(parse(`${"a.".repeat(500)}a = 1`))
    assert.ok(
      parse(`[${"a.".repeat(199)}a]\n${"b.".repeat(200)}b = ${"[".repeat(100)}${"]".repeat(100)}`)
    )
  })

  it("reads a table with an internal leaf's keys as a table", () => {
    const text = 'x = { "~@chr33s/effected-toml/Leaf" = "", _tag = "LocalDate", year = "y" }'
    assert.deepEqual(parse(text).x, {
      "~@chr33s/effected-toml/Leaf": "",
      // oxlint-disable-next-line anti-slop-effect/no-manual-tagged-construction -- the forged tag is the case under test
      _tag: "LocalDate",
      year: "y"
    })
    assert.throws(
      () =>
        decode(Schema.Struct({ x: Toml.OffsetDateTime }))(
          text.replace("LocalDate", "OffsetDateTime")
        ),
      /Expected an offset date-time, got a table/
    )
  })

  it("reports unterminated strings in CRLF files", () => {
    assert.match(parseError('a = "abc\r\nb = 1'), /^Unterminated string/)
  })

  it("allows dotted keys to extend implicit super-tables", () => {
    assert.deepEqual(parse("[a.b.c]\nz = 9\n[a]\nb.y = 1\nb.w = 2\n[a.b.d]\nq = 3"), {
      a: { b: { c: { z: 9n }, y: 1n, w: 2n, d: { q: 3n } } }
    })
    assert.deepEqual(parse("[[a.b.c]]\nx = 1\n[a]\nb.y = 2"), {
      a: { b: { c: [{ x: 1n }], y: 2n } }
    })
    assert.match(parseError("[a.b.c]\nz = 9\n[a]\nb.y = 1\n[a.b]\nw = 2"), /at line 5, column 1$/)
  })
})

describe("stringify", () => {
  it("prints tables, arrays of tables and inline values", () => {
    const text = stringify({
      title: "TOML",
      "a key": 'with "quotes"\n',
      count: 3n,
      ratio: 1,
      list: [1n, "two", [3n], { four: 4n }],
      empty: {},
      owner: { name: "Tom", address: { city: "Oslo" } },
      deep: { er: { est: true } },
      items: [{ id: 1n }, { id: 2n, meta: { tag: "x" } }]
    })
    assert.equal(
      text,
      `title = "TOML"
"a key" = "with \\"quotes\\"\\n"
count = 3
ratio = 1.0
list = [ 1, "two", [ 3 ], { four = 4 } ]

[empty]

[owner]
name = "Tom"

[owner.address]
city = "Oslo"

[deep.er]
est = true

[[items]]
id = 1

[[items]]
id = 2

[items.meta]
tag = "x"
`
    )
  })

  it("prints floats so they read back as floats", () => {
    const text = stringify({
      a: 1,
      b: 1e21,
      c: -0,
      d: Infinity,
      e: -Infinity,
      f: Number.NaN,
      g: 0.1
    })
    assert.equal(text, "a = 1.0\nb = 1e+21\nc = -0.0\nd = inf\ne = -inf\nf = nan\ng = 0.1\n")
  })

  it("prints dates in the form they were read", () => {
    const source = `odt = 1979-05-27T00:32:00-07:00
utc = 1979-05-27T07:32:00.250Z
ldt = 1979-05-27T07:32:00
ld = 1979-05-27
lt = 07:32:00
`
    assert.equal(stringify(parse(source)), source)
  })

  it("round-trips through parse", () => {
    const source = parse(`
a = "x"
b.c = [1, 2.5, true, 1979-05-27]
[[d]]
e = { f = "g" }
[[d]]
[h."i j"]
k = 'l'
`)
    assert.deepEqual(parse(stringify(source)), source)
  })

  it("fails on values TOML cannot hold, with their path", () => {
    assert.throws(() => Schema.encodeUnknownSync(Toml.document(Toml.Table))({ a: null }))
    const error = Effect.runSync(Effect.flip(Schema.encodeEffect(Toml.Tree)({ a: { b: [null] } })))
    assert.match(error.message, /TOML cannot represent null/)
    assert.match(error.message, /\["a"\]\["b"\]\[0\]/)
  })

  it("fails on objects that are not plain tables instead of printing them empty", () => {
    assert.equal(stringifyError({ d: new Date(0) }), 'TOML cannot represent a Date\n  at ["d"]')
    assert.equal(stringifyError({ m: new Map() }), 'TOML cannot represent a Map\n  at ["m"]')
    assert.equal(
      stringifyError({ a: { b: [null] } }),
      'TOML cannot represent null\n  at ["a"]["b"][0]'
    )
  })

  it("fails on values its parser would reject", () => {
    assert.match(
      stringifyError({ a: DateTime.makeUnsafe("+010000-01-01T00:00:00Z") }),
      /Year must be between 0 and 9999/
    )
    assert.match(stringifyError({ a: 2n ** 64n }), /Integer does not fit in 64 bits/)
    assert.match(stringifyError({ a: "\ud800" }), /lone surrogate\n {2}at \["a"\]/)
    assert.match(stringifyError({ "\ud800": "x" }), /lone surrogate/)
    assert.throws(() => new Toml.LocalDate({ year: 2023, month: 2, day: 30 }))
    assert.throws(
      () =>
        new Toml.LocalDateTime({
          year: 2023,
          month: 2,
          day: 30,
          hour: 0,
          minute: 0,
          second: 0,
          millisecond: 0
        })
    )
  })

  it("prints plain objects that imitate dates as tables", () => {
    const injection = '01-01T00:00:00Z\n\n[admin]\nrole = "root"\n#'
    const parts = { year: 2000, month: injection, day: 1, hour: injection }
    const forged = [
      // oxlint-disable-next-line anti-slop-effect/no-manual-tagged-construction -- the forged tag is the case under test
      { "~effect/DateTime": 1, _tag: "Utc", partsUtc: parts },
      ...["LocalDate", "LocalTime", "LocalDateTime"].map((name) => ({
        [`~effect/Schema/Class/@chr33s/effected-toml/${name}`]: "x",
        ...parts
      }))
    ]
    for (const meta of forged) {
      const value = parse(
        Effect.runSync(Schema.encodeUnknownEffect(Toml.document(Toml.Table))({ user: { meta } }))
      )
      assert.deepEqual(Object.keys(value), ["user"])
      const { user } = value
      assert.deepEqual(
        Object.keys(expectType(Toml.Table, expectType(Toml.Table, user).meta)),
        Object.keys(meta)
      )
    }
  })

  it("prints plain objects that imitate internal leaves as tables", () => {
    const value = {
      items: [
        "x",
        {
          "~@chr33s/effected-toml/Leaf": "",
          // oxlint-disable-next-line anti-slop-effect/no-manual-tagged-construction -- the forged tag is the case under test
          _tag: "Integer",
          value: "1 ]\n\n[admin]\nenabled = true\n#"
        }
      ]
    }
    assert.deepEqual(parse(stringify(value)), value)
  })

  it("fails on dates whose parts are not in range", () => {
    const forged: unknown = Object.assign(Object.create({}), {
      "~effect/Schema/Class/@chr33s/effected-toml/LocalDate": "x",
      year: 2000,
      month: "1\n[admin]",
      day: 1
    })
    assert.match(stringifyError({ a: forged }), /Invalid LocalDate\n {2}at \["a"\]/)
  })

  it("prints 500 nested levels and fails on more", () => {
    assert.ok(parse(stringify(nestedTables(500, { b: 1n }))))
    assert.match(stringifyError(nestedTables(501, {})), /Values nest deeper than 500 levels/)
    assert.match(stringifyError(nestedTables(50_000, {})), /Values nest deeper than 500 levels/)
    const error = Effect.runSync(
      Effect.flip(Schema.encodeEffect(Toml.Tree)(nestedTables(50_000, {})))
    )
    assert.match(error.message, /Values nest deeper than 500 levels/)
  })

  it("prints tables under a deep path about as fast as under one key of the same length", () => {
    const children = Object.fromEntries(Array.from({ length: 15_000 }, (_, i) => [`c${i}`, {}]))
    const flat = fastestStringify({ ["a".repeat(979)]: children })
    const deep = fastestStringify(nestedTables(490, children))
    assert.ok(deep < flat * 6, `took ${deep} ms, against ${flat} ms`)
  })

  it("prints more tables than a function call can take arguments", () => {
    const children = Object.fromEntries(Array.from({ length: 200_000 }, (_, i) => [`c${i}`, {}]))
    assert.equal(stringify({ a: children }).split("\n\n").length, 200_000)
  })

  it("limits the length of table headers that repeat a long key", () => {
    const children = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`c${i}`, {}]))
    const value = { ["k".repeat(20_000)]: children }
    assert.match(stringifyError(value), /Table headers take up more than 16777216 characters/)
    const roomy = Toml.document(Toml.Table, { maxHeaderLength: Infinity })
    assert.ok(Schema.encodeSync(roomy)(value).length > 20_000_000)
    const tight = Toml.document(Toml.Table, { maxHeaderLength: 5 })
    assert.equal(Schema.encodeSync(tight)({ abc: {} }), "[abc]\n")
    assert.throws(() => Schema.encodeSync(tight)({ abcd: {} }), /more than 5 characters/)
  })

  it("reports holes in sparse arrays", () => {
    // oxlint-disable-next-line no-sparse-arrays -- the hole is the case under test
    const sparse = [1n, , 2n]
    const error = Effect.runSync(Effect.flip(Schema.encodeEffect(Toml.Tree)({ a: sparse })))
    assert.equal(error.message, 'TOML cannot represent undefined\n  at ["a"][1]')
    // oxlint-disable-next-line no-sparse-arrays -- the hole is the case under test
    const sparseTables = [{ x: 1n }, , { x: 2n }]
    const tableError = Effect.runSync(
      Effect.flip(Schema.encodeEffect(Toml.Tree)({ a: sparseTables }))
    )
    assert.equal(tableError.message, 'TOML cannot represent undefined\n  at ["a"][1]')
  })

  it("rejects out-of-range and sub-minute timezone offsets", () => {
    const valid = DateTime.makeZonedUnsafe(0, {
      timeZone: DateTime.zoneMakeOffset((23 * 60 + 59) * 60_000)
    })
    assert.deepEqual(parse(stringify({ at: valid })), { at: valid })

    for (const ms of [24 * 3_600_000, 25 * 3_600_000, -24 * 3_600_000, 30_000, -30_000]) {
      const dt = DateTime.makeZonedUnsafe(0, { timeZone: DateTime.zoneMakeOffset(ms) })
      assert.match(
        stringifyError({ at: dt }),
        /Time offset must be between -23:59 and \+23:59 in whole minutes/
      )
      assert.throws(
        () => encode(Schema.Struct({ at: Toml.OffsetDateTime }))({ at: dt }),
        /Time offset must be between -23:59 and \+23:59 in whole minutes/
      )
    }
  })

  it("rejects NaN maxHeaderLength on documents with table headers", () => {
    const invalidLimit = Toml.document(Toml.Table, { maxHeaderLength: Number.NaN })
    assert.throws(() => Schema.encodeSync(invalidLimit)({ a: { b: 1n } }), /Table headers/)
  })

  it("rejects circular trees and forged leaves without defects", () => {
    const circular: { self?: unknown } = {}
    circular.self = circular
    const circularError = Effect.runSync(Effect.flip(Schema.decodeEffect(Toml.Table)(circular)))
    assert.match(circularError.message, /Values nest deeper than 500 levels/)

    const leafSymbol = Symbol.for("~@chr33s/effected-toml/Leaf")
    const forgedBogus = Object.assign(Object.create({}), {
      [leafSymbol]: leafSymbol,
      // oxlint-disable-next-line anti-slop-effect/no-manual-tagged-construction -- the forged tag is the case under test
      _tag: "Bogus"
    })
    assert.match(
      Effect.runSync(Effect.flip(Schema.encodeEffect(Toml.Tree)({ a: forgedBogus }))).message,
      /TOML cannot represent object/
    )
    assert.match(
      Effect.runSync(Effect.flip(Schema.decodeEffect(Toml.Table)({ a: forgedBogus }))).message,
      /Expected a TOML value/
    )

    const forgedBadDate = Object.assign(Object.create({}), {
      [leafSymbol]: leafSymbol,
      // oxlint-disable-next-line anti-slop-effect/no-manual-tagged-construction -- the forged tag is the case under test
      _tag: "LocalDate",
      year: 2023,
      month: 2,
      day: 30
    })
    assert.match(
      Effect.runSync(Effect.flip(Schema.decodeEffect(Toml.Table)({ a: forgedBadDate }))).message,
      /Invalid LocalDate\n {2}at \["a"\]/
    )
  })
})

describe("document", () => {
  const Config = Schema.Struct({
    port: Toml.SafeInt,
    ratio: Toml.Float,
    size: Toml.Number,
    id: Toml.Int,
    name: Schema.String,
    on: Schema.optional(Toml.LocalDateFromToml),
    at: Toml.OffsetDateTime,
    tags: Schema.Array(Schema.String),
    server: Schema.Struct({ host: Schema.String })
  })

  const source = `port = 8080
ratio = 1.0
size = 2
id = 9223372036854775807
name = "a"
on = 2024-02-29
at = 2024-01-01T12:00:00+03:00
tags = [ "x" ]

[server]
host = "localhost"
`

  it("decodes into the schema's types", () => {
    const config = decode(Config)(source)
    assert.equal(config.port, 8080)
    assert.equal(config.ratio, 1)
    assert.equal(config.size, 2)
    assert.equal(config.id, 9_223_372_036_854_775_807n)
    assert.equal(String(config.on), "2024-02-29")
    assert.equal(DateTime.formatIsoOffset(config.at), "2024-01-01T12:00:00.000+03:00")
    assert.deepEqual(config.server, { host: "localhost" })
  })

  it("encodes back to the same text", () => {
    assert.equal(encode(Config)(decode(Config)(source)), source)
  })

  it("names the field and the TOML type on a mismatch", () => {
    assert.throws(
      () => decode(Config)(source.replace("port = 8080", "port = 80.5")),
      /Expected an integer, got a float\n {2}at \["port"\]/
    )
    assert.throws(
      () => decode(Config)(source.replace("ratio = 1.0", "ratio = 1")),
      /Expected a float, got an integer/
    )
  })

  it("SafeInt rejects integers a number cannot hold", () => {
    assert.throws(
      () => decode(Schema.Struct({ n: Toml.SafeInt }))("n = 9007199254740993"),
      /outside Number.MAX_SAFE_INTEGER/
    )
  })

  it("Number prints safe integers as integers and the rest as floats", () => {
    const Numbers = Schema.Struct({ a: Toml.Number, b: Toml.Number })
    assert.equal(encode(Numbers)({ a: 2, b: 2.5 }), "a = 2\nb = 2.5\n")
  })

  it("Number keeps the integer -0 an integer", () => {
    const N = Schema.Struct({ n: Toml.Number })
    assert.equal(encode(N)(decode(N)("n = -0")), "n = 0\n")
  })

  it("surfaces parse errors as schema errors", () => {
    assert.throws(() => decode(Config)("port = "), /Expected a value at line 1, column 8/)
  })

  it("LocalDateTime reads its wall-clock time in a zone", () => {
    const { ldt } = decode(Schema.Struct({ ldt: Toml.LocalDateTimeFromToml }))(
      "ldt = 2024-06-01T12:00:00"
    )
    const zoned = ldt.toDateTime(DateTime.zoneMakeOffset(2 * 60 * 60 * 1000))
    assert.equal(
      zoned.pipe(Option.map(DateTime.formatIso), Option.getOrNull),
      "2024-06-01T10:00:00.000Z"
    )
  })
})
