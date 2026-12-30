import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Effect, Exit, Result, Schema } from "effect"
import {
  And,
  Filter,
  Operator,
  Or,
  QueryFromString,
  Text,
  decodeQuery,
  parseQuery,
  printQuery,
  quote,
  suggest,
  toSqlWhere,
  foldQuery,
  tokenize,
  defaultSyntax
} from "../src/query.ts"
import type { QueryField, QueryNode } from "../src/query.ts"

const fields: ReadonlyArray<QueryField> = [
  {
    key: "label",
    label: "Label",
    options: [
      { value: "We Play House Recordings", label: "We Play House" },
      { value: "Running Back" }
    ]
  },
  { key: "year", type: "number" },
  { key: "style", options: [{ value: "Acid House" }, { value: "Deep House" }], strict: true }
]

const kinds = (text: string) => tokenize(text, defaultSyntax).map((t) => `${t.kind}:${t.text}`)

const show = (node: QueryNode | null): string =>
  node === null
    ? "null"
    : foldQuery(node, {
        Filter: ({ keyword, value }) => `${keyword}=${typeof value}:${value}`,
        Text: ({ value }) => `text:${value}`,
        Operator: (operator, operand) => `${operator}${operand}`,
        And: (nodes) => `And(${nodes.join(", ")})`,
        Or: (nodes) => `Or(${nodes.join(", ")})`
      })

const tags = (text: string) => parseQuery(text, { fields }).issues.map((i) => i._tag)

const labels = (text: string, caret = text.length) =>
  suggest({ text, caret, fields }).map((s) => `${s.kind}:${s.label}`)

const compile = (text: string, placeholder?: (n: number) => string) =>
  Effect.runPromise(
    toSqlWhere(parseQuery(text, { fields }).ast, {
      columns: { label: "label", year: "year", style: "style" },
      textColumns: ["title", "artist"],
      placeholder
    })
  )

const compileTerms = (terms: number, maxParams?: number) =>
  Effect.runPromise(
    Effect.result(
      toSqlWhere(parseQuery(Array.from({ length: terms }, (_, i) => `t${i}`).join(" OR ")).ast, {
        columns: {},
        textColumns: ["title", "artist"],
        maxParams
      })
    )
  )

describe("tokenize", () => {
  it("splits keywords, quoted values, operators, combinators and groups", () => {
    assert.deepEqual(kinds('(label:"We Play" OR year:2026) -style:acid foo'), [
      "open:(",
      "keyword:label",
      "separator::",
      'value:"We Play"',
      "whitespace: ",
      "combinator:OR",
      "whitespace: ",
      "keyword:year",
      "separator::",
      "value:2026",
      "close:)",
      "whitespace: ",
      "operator:-",
      "keyword:style",
      "separator::",
      "value:acid",
      "whitespace: ",
      "text:foo"
    ])
  })

  it("covers every character exactly once", () => {
    const text = String.raw`  -(a:"b \" c" OR "x y") d:`
    const tokens = tokenize(text, defaultSyntax)
    assert.equal(tokens.map((t) => t.text).join(""), text)
    tokens.forEach((t, i) => assert.equal(t.start, i === 0 ? 0 : tokens[i - 1]?.end))
  })

  it("marks unterminated quotes", () => {
    const [, , value] = tokenize('label:"open', defaultSyntax)
    assert.equal(value?.unterminated, true)
  })

  it("treats a lone operator before whitespace as text", () => {
    assert.deepEqual(kinds("a - b"), ["text:a", "whitespace: ", "text:-", "whitespace: ", "text:b"])
  })

  it("matches longest overlapping operator first and ignores empty separator/operator in quote", () => {
    const syntax = { ...defaultSyntax, operators: ["-", "--", ""], separator: "" }
    assert.deepEqual(
      tokenize("--foo", syntax).map((t) => `${t.kind}:${t.text}`),
      ["operator:--", "text:foo"]
    )
    assert.equal(quote("plain", syntax), "plain")
  })
})

describe("parseQuery", () => {
  it("builds a typed tree with AND binding tighter than OR", () => {
    const { ast, issues } = parseQuery('label:"Running Back" year:2026 OR -style:"Acid House"', {
      fields
    })
    assert.deepEqual(issues, [])
    assert.equal(
      show(ast),
      "Or(And(label=string:Running Back, year=number:2026), -style=string:Acid House)"
    )
  })

  it("parses groups and explicit AND", () => {
    const { ast, issues } = parseQuery("(year:1 OR year:2) AND foo", { fields })
    assert.deepEqual(issues, [])
    assert.equal(show(ast), "And(Or(year=number:1, year=number:2), text:foo)")
  })

  it("reports issues with spans and keeps the rest of the tree", () => {
    const text = "nope:1 year:abc style:Techno label: ) (foo -"
    const { ast, issues } = parseQuery(text, { fields })
    assert.deepEqual(
      issues.map((i) => `${i._tag}@${text.slice(i.start, i.end)}`),
      [
        "UnknownKeyword@nope",
        "InvalidNumber@abc",
        "UnknownOption@Techno",
        "MissingValue@label:",
        "UnmatchedClose@)",
        "UnmatchedOpen@(",
        "DanglingOperator@-"
      ]
    )
    assert.equal(show(ast), "And(nope=string:1, year=string:abc, style=string:Techno, text:foo)")
  })

  it("reports misplaced combinators and empty groups", () => {
    const { issues } = parseQuery("OR a AND () b OR", { fields })
    assert.deepEqual(
      issues.map((i) => i._tag),
      ["MisplacedCombinator", "EmptyGroup", "MisplacedCombinator"]
    )
  })

  it("reports a failed term in a group once, and only a group with nothing in it as empty", () => {
    assert.deepEqual(tags("(label:)"), ["MissingValue"])
    assert.deepEqual(tags("(-)"), ["DanglingOperator"])
    assert.deepEqual(tags("()"), ["EmptyGroup"])
  })

  it("matches a strict number field's options by value", () => {
    const strict: ReadonlyArray<QueryField> = [
      { key: "year", type: "number", strict: true, options: [{ value: "2026" }] }
    ]
    for (const text of ["year:2026", "year:2026.0", "year:+2026", "year:2.026e3"]) {
      assert.deepEqual(parseQuery(text, { fields: strict }).issues, [], text)
    }
    assert.deepEqual(
      parseQuery("year:2025", { fields: strict }).issues.map((i) => i._tag),
      ["UnknownOption"]
    )
    // Non-numeric input on a strict number field reports InvalidNumber only, not UnknownOption too.
    assert.deepEqual(
      parseQuery("year:abc", { fields: strict }).issues.map((i) => i._tag),
      ["InvalidNumber"]
    )
  })

  it("reads a field given twice by its first definition", () => {
    const twice: ReadonlyArray<QueryField> = [
      { key: "style", options: [{ value: "Acid" }], strict: true },
      { key: "style", options: [{ value: "Deep" }], strict: true }
    ]
    assert.deepEqual(parseQuery("style:Acid", { fields: twice }).issues, [])
    assert.deepEqual(
      suggest({ text: "style:", caret: 6, fields: twice }).map((s) => s.id),
      ["value:style:Acid"]
    )
  })

  it("returns null for an empty query", () => {
    assert.equal(parseQuery("   ").ast, null)
  })

  it("reports deep nesting instead of overflowing the stack", () => {
    for (const text of ["(".repeat(5000) + "a", "-".repeat(5000) + "a"]) {
      const { issues } = parseQuery(text)
      assert.deepEqual(
        issues.map((i) => i._tag),
        ["NestingTooDeep"]
      )
    }
    assert.throws(() => Schema.decodeSync(QueryFromString())("(".repeat(5000) + "a"), /Nested/)
    assert.equal(parseQuery("(".repeat(60) + "a" + ")".repeat(60)).issues.length, 0)
  })

  it("parses long operator chains in linear time", () => {
    const started = performance.now()
    parseQuery("-a ".repeat(20_000))
    assert.ok(performance.now() - started < 1000)
  })

  it("reports a failed term once, not the operator or combinator around it", () => {
    assert.deepEqual(tags("-year:"), ["MissingValue"])
    assert.deepEqual(tags("label: OR b"), ["MissingValue"])
    assert.deepEqual(tags("label: AND b"), ["MissingValue"])
  })

  it("reads number fields as decimals only", () => {
    for (const text of ["year:0x7E8", "year:0b11", 'year:" 12 "', "year:1e999"]) {
      assert.deepEqual(tags(text), ["InvalidNumber"], text)
    }
    assert.equal(show(parseQuery("year:-1.5e2", { fields }).ast), "year=number:-150")
  })

  it("keeps text after a closing quote", () => {
    assert.equal(show(parseQuery('label:"abc"def', { fields }).ast), "label=string:abcdef")
    assert.equal(show(parseQuery('a"b c"d').ast), "text:ab cd")
  })

  it("reads non-ASCII keywords", () => {
    const année: ReadonlyArray<QueryField> = [{ key: "année" }]
    assert.equal(show(parseQuery("année:2026", { fields: année }).ast), "année=string:2026")
  })

  it("doesn't read a separator cut short by the end of a word", () => {
    const syntax = { ...defaultSyntax, separator: ": " }
    const tokens = tokenize("a: b", syntax)
    assert.deepEqual(
      tokens.map((t) => `${t.kind}:${t.start}-${t.end}`),
      ["text:0-2", "whitespace:2-3", "text:3-4"]
    )
  })

  it("ignores empty delimiters instead of looping", () => {
    const syntax = { ...defaultSyntax, delimiters: { open: "", close: "" } }
    assert.deepEqual(
      tokenize("(a)", syntax).map((t) => t.kind),
      ["text"]
    )
  })
})

describe("printQuery", () => {
  it("round-trips through parseQuery", () => {
    for (const text of [
      'label:"We Play House Recordings" (year:2026 OR year:2025) -style:"Acid House"',
      '-(foo OR "bar baz") year:1',
      String.raw`a:"quote \" inside"`
    ]) {
      const once = parseQuery(text, { fields }).ast
      const printed = printQuery(once)
      assert.equal(show(parseQuery(printed, { fields }).ast), show(once), printed)
    }
  })

  it("fails on trees the syntax can't write", () => {
    const or = parseQuery("a OR b").ast
    assert.throws(() => printQuery(or, { ...defaultSyntax, or: [] }), /no OR/)
    const bang = Operator.make({
      operator: "!",
      operand: Text.make({ value: "a", span: { start: 0, end: 0 } })
    })
    assert.throws(() => printQuery(bang), /no operator "!"/)
    const twoFa = Filter.make({ keyword: "2fa", value: "x", span: { start: 0, end: 0 } })
    assert.throws(() => printQuery(twoFa), /keyword/)
  })

  it("fails to encode a tree that wouldn't decode back", () => {
    const schema = QueryFromString({ fields })
    const numberOnString = Filter.make({
      keyword: "label",
      value: 2026,
      span: { start: 0, end: 0 }
    })
    assert.throws(() => Schema.encodeSync(schema)(numberOnString), /same query/)
  })

  it("fails on a tree that needs a group when there are no delimiters", () => {
    const syntax = { ...defaultSyntax, delimiters: null }
    const { ast } = parseQuery("(a OR b) c")
    assert.throws(() => printQuery(ast, syntax), /delimiters/)
    assert.throws(() => Schema.encodeSync(QueryFromString({ syntax }))(ast), /delimiters/)
    assert.equal(printQuery(parseQuery("a OR b c", { syntax }).ast, syntax), "a OR b c")
  })
})

describe("decodeQuery and QueryFromString", () => {
  it("fails with every issue", async () => {
    const exit = await Effect.runPromiseExit(decodeQuery("nope:1 (", { fields }))
    assert.ok(Exit.isFailure(exit))
    const error = await Effect.runPromise(Effect.flip(decodeQuery("nope:1 (", { fields })))
    assert.equal(error._tag, "@chr33s/effected-query-input/QueryParseError")
    assert.deepEqual(
      error.issues.map((i) => i._tag),
      ["UnknownKeyword", "UnmatchedOpen"]
    )
    assert.match(error.message, /Unknown keyword "nope"/)
  })

  it("decodes and encodes as a Schema", () => {
    const schema = QueryFromString({ fields })
    const ast = Schema.decodeSync(schema)("year:2026 foo")
    assert.equal(show(ast), "And(year=number:2026, text:foo)")
    assert.equal(Schema.encodeSync(schema)(ast), "year:2026 foo")
    assert.throws(() => Schema.decodeSync(schema)("year:x"), /expects a number/)
  })
})

describe("suggest", () => {
  it("suggests every keyword at a gap", () => {
    assert.deepEqual(labels(""), ["keyword:Label", "keyword:year", "keyword:style"])
    assert.deepEqual(labels("foo -"), ["keyword:Label", "keyword:year", "keyword:style"])
  })

  it("filters keywords by the word at the caret, prefix matches first", () => {
    assert.deepEqual(labels("ye"), ["keyword:year"])
    assert.deepEqual(labels("l"), ["keyword:Label", "keyword:style"])
  })

  it("completes a keyword and leaves the caret after the separator", () => {
    const [first] = suggest({ text: "foo la bar", caret: 6, fields })
    assert.equal(first?.text, "foo label: bar")
    assert.equal(first?.caret, 10)
  })

  it("suggests and quotes values", () => {
    assert.deepEqual(labels("label:"), ["value:We Play House", "value:Running Back"])
    const [first] = suggest({ text: "label:we", caret: 8, fields })
    assert.equal(first?.text, 'label:"We Play House Recordings" ')
    assert.equal(first?.caret, first?.text.length)
  })

  it("replaces a keyword in place, keeping its value", () => {
    const [first] = suggest({ text: "sty:Acid", caret: 2, fields })
    assert.equal(first?.text, "style:Acid")
  })

  it("offers combinators after a term", () => {
    assert.deepEqual(labels("year:1 O"), ["combinator:OR"])
    const s = suggest({ text: "year:1 O", caret: 8, fields }).at(0)
    assert.equal(s?.text, "year:1 OR ")
  })

  it("keeps the text after an unterminated quote when completing it", () => {
    const [value] = suggest({ text: 'label:"Ru year:2026 foo', caret: 9, fields })
    assert.equal(value?.text, 'label:"Running Back" year:2026 foo')
    const [keyword] = suggest({ text: 'ye"x foo bar', caret: 2, fields })
    assert.equal(keyword?.text, 'year:"x foo bar')
  })

  it("suggests an option value given twice once", () => {
    const dup: ReadonlyArray<QueryField> = [
      {
        key: "label",
        options: [
          { value: "Dial", label: "A" },
          { value: "Dial", label: "B" }
        ]
      }
    ]
    assert.deepEqual(
      suggest({ text: "label:", caret: 6, fields: dup }).map((s) => s.id),
      ["value:label:Dial"]
    )
  })

  it("doesn't suggest keys that can't be typed", () => {
    const odd: ReadonlyArray<QueryField> = [{ key: "2fa" }, { key: "année" }]
    assert.deepEqual(
      suggest({ text: "", caret: 0, fields: odd }).map((s) => s.id),
      ["keyword:année"]
    )
  })

  it("suggests nothing inside quoted text or for number fields", () => {
    assert.deepEqual(labels('"foo'), [])
    assert.deepEqual(labels("year:"), [])
  })

  it("deduplicates combinator suggestions and does not split multi-char delimiters or operators", () => {
    const syntax = {
      ...defaultSyntax,
      and: ["AND", "AND", ""],
      or: ["OR", "OR"],
      delimiters: { open: "((", close: "))" },
      operators: ["~~"]
    }
    assert.deepEqual(
      suggest({ text: "year:1 AN", caret: 9, fields, syntax }).map((s) => s.id),
      ["combinator:AND"]
    )
    assert.deepEqual(suggest({ text: "((foo))", caret: 1, fields, syntax }), [])
    assert.deepEqual(suggest({ text: "~~foo", caret: 1, fields, syntax }), [])
  })
})

describe("toSqlWhere", () => {
  it("writes parameterized SQL", async () => {
    assert.deepEqual(await compile('(label:"Running Back" OR year:2026) -style:"Acid House" 50%'), {
      sql: "((label = ? OR year = ?) AND (style = ?) IS NOT TRUE AND (title LIKE ? ESCAPE '!' OR artist LIKE ? ESCAPE '!'))",
      params: ["Running Back", 2026, "Acid House", "%50!%%", "%50!%%"]
    })
  })

  it("numbers Postgres placeholders", async () => {
    const { sql } = await compile("year:1 year:2", (n) => `$${n}`)
    assert.equal(sql, "(year = $1 AND year = $2)")
  })

  it("matches everything for an empty query", async () => {
    assert.deepEqual(await compile(""), { sql: "1 = 1", params: [] })
    assert.deepEqual(
      await Effect.runPromise(toSqlWhere(And.make({ nodes: [] }), { columns: {} })),
      { sql: "1 = 1", params: [] }
    )
    assert.deepEqual(await Effect.runPromise(toSqlWhere(Or.make({ nodes: [] }), { columns: {} })), {
      sql: "1 = 0",
      params: []
    })
  })

  it("fails on unmapped keywords", async () => {
    const error = await Effect.runPromise(
      Effect.flip(toSqlWhere(parseQuery("year:1").ast, { columns: {} }))
    )
    assert.equal(error.reason, "UnmappedKeyword")
  })

  it("fails on queries that need more than maxParams parameters", async () => {
    const allowed = await compileTerms(128)
    assert.ok(Result.isSuccess(allowed))
    assert.equal(allowed.success.params.length, 256)

    const denied = await compileTerms(129)
    assert.ok(Result.isFailure(denied))
    assert.equal(denied.failure.reason, "TooManyParams")
    assert.equal(denied.failure.message, "The query needs more than 256 SQL parameters")

    assert.ok(Result.isSuccess(await compileTerms(2000, 4000)))
    assert.ok(Result.isFailure(await compileTerms(2, 3)))
  })
})
