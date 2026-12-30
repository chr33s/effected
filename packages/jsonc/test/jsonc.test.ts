import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Effect, Option, Schema, Stream } from "effect"
import { Jsonc } from "../src/index.ts"

const parse = (text: string, options?: Jsonc.ParseOptions) =>
  Effect.runSync(Jsonc.parse(text, options))

const parseError = (text: string, options?: Jsonc.ParseOptions) =>
  Effect.runSync(Effect.flip(Jsonc.parse(text, options)))

const parseTree = (text: string, options?: Jsonc.ParseOptions) =>
  Effect.runSync(Jsonc.parseTree(text, options))

const timed = <A>(run: () => A): { readonly result: A; readonly ms: number } => {
  const start = performance.now()
  const result = run()
  return { result, ms: performance.now() - start }
}

const spaces: Jsonc.FormattingOptions = { insertSpaces: true, tabSize: 2 }

describe("scanner", () => {
  it("tokenizes punctuation, literals, and comments with line/column info", () => {
    const input = `// header\n{\n  "a": [1, -2.5e+2, true, false, null] /* tail */\n}`
    const tokens = Jsonc.tokenize(input, { ignoreTrivia: true })
    assert.deepEqual(
      tokens.map((t) => [t.kind, t.value]),
      [
        ["LineCommentTrivia", "// header"],
        ["OpenBraceToken", ""],
        ["StringLiteral", "a"],
        ["ColonToken", ""],
        ["OpenBracketToken", ""],
        ["NumericLiteral", "1"],
        ["CommaToken", ""],
        ["NumericLiteral", "-2.5e+2"],
        ["CommaToken", ""],
        ["TrueKeyword", "true"],
        ["CommaToken", ""],
        ["FalseKeyword", "false"],
        ["CommaToken", ""],
        ["NullKeyword", "null"],
        ["CloseBracketToken", ""],
        ["BlockCommentTrivia", "/* tail */"],
        ["CloseBraceToken", ""]
      ]
    )
    assert.equal(tokens[2]?.startLine, 2)
    assert.equal(tokens[2]?.startCharacter, 2)
  })

  it("streams tokens lazily via tokenStream", () => {
    const tokens = Effect.runSync(
      Stream.runCollect(Jsonc.tokenStream('{"k": 42}', { ignoreTrivia: true }))
    )
    assert.deepEqual(
      Array.from(tokens, (t) => t.kind),
      ["OpenBraceToken", "StringLiteral", "ColonToken", "NumericLiteral", "CloseBraceToken"]
    )
  })

  it("decodes string escapes and reports scan errors", () => {
    const ok = Jsonc.tokenize(String.raw`"a\nb\tc\"\\\/\b\f\r\u00e9"`)
    assert.equal(ok[0]?.value, 'a\nb\tc"\\/\b\f\r\u00e9')
    assert.equal(ok[0]?.error, "None")

    assert.equal(Jsonc.tokenize("/* unclosed")[0]?.error, "UnexpectedEndOfComment")
    assert.equal(Jsonc.tokenize('"unclosed')[0]?.error, "UnexpectedEndOfString")
    assert.equal(Jsonc.tokenize("1.")[0]?.error, "UnexpectedEndOfNumber")
    assert.equal(Jsonc.tokenize("1e+")[0]?.error, "UnexpectedEndOfNumber")
    assert.equal(Jsonc.tokenize(String.raw`"\u123"`)[0]?.error, "InvalidUnicode")
    assert.equal(Jsonc.tokenize(String.raw`"\x"`)[0]?.error, "InvalidEscapeCharacter")
    assert.equal(Jsonc.tokenize('"\u0001"')[0]?.error, "InvalidCharacter")
  })

  it("supports setPosition on createScanner", () => {
    const scanner = Jsonc.createScanner('{"a": 1, "b": 2}', true)
    scanner.setPosition(9)
    assert.equal(scanner.scan(), "StringLiteral")
    assert.equal(scanner.getTokenValue(), "b")
  })
})

describe("parse", () => {
  it("parses JSONC with line comments, block comments, and trailing commas", () => {
    const input = `
    // Leading comment
    {
      /* block
         comment */
      "name": "effected",
      "versions": [1, 2, 3,],
      "enabled": true,
      "empty": null,
    }
    `
    assert.deepEqual(parse(input, { allowTrailingComma: true }), {
      name: "effected",
      versions: [1, 2, 3],
      enabled: true,
      empty: null
    })
  })

  it("rejects comments when disallowComments is true", () => {
    const err = parseError("{ /* nope */ }", { disallowComments: true })
    assert.equal(err._tag, "@chr33s/effected-jsonc/ParseErrors")
    assert.equal(err.errors[0]?.error, "InvalidCommentToken")
    assert.match(err.message, /InvalidCommentToken at line 1, column 3/)
  })

  it("rejects trailing commas by default with a single error", () => {
    const err = parseError('{"a": 1,}')
    assert.equal(err.errors.length, 1)
    assert.equal(err.errors[0]?.error, "PropertyNameExpected")
  })

  it("supports allowEmptyContent via parseOption", () => {
    const empty = Effect.runSync(
      Jsonc.parseOption("  // just a comment\n", { allowEmptyContent: true })
    )
    assert.ok(Option.isNone(empty))

    const err = parseError("")
    assert.equal(err.errors[0]?.error, "ValueExpected")
  })

  it("returns partial values and errors in fault-tolerant parseWithErrors", () => {
    const res = Jsonc.parseWithErrors('{ "a": 1 "b": 2 }')
    assert.ok(Option.isSome(res.value))
    assert.deepEqual(res.value.value, { a: 1, b: 2 })
    assert.equal(res.errors.length, 1)
    assert.equal(res.errors[0]?.error, "CommaExpected")
  })

  it("reports nesting deeper than maxDepth instead of overflowing the stack", () => {
    assert.ok(parse("[".repeat(500) + "]".repeat(500)))
    for (const open of ["[", '{"a":']) {
      const text = open.repeat(100_000)
      assert.equal(parseError(text).errors[0]?.error, "NestingTooDeep")
      assert.equal(Jsonc.parseWithErrors(text).errors[0]?.error, "NestingTooDeep")
      assert.equal(Jsonc.parseTreeWithErrors(text).errors[0]?.error, "NestingTooDeep")
      assert.equal(Jsonc.getLocation(text, text.length).path.length, 501)
    }
    assert.deepEqual(parse("[[1]]", { maxDepth: 2 }), [[1]])
    assert.equal(parseError("[[1]]", { maxDepth: 1 }).message, "NestingTooDeep at line 1, column 2")
  })

  it("reads a value nested too deeply as empty and carries on after it", () => {
    const { value, errors } = Jsonc.parseWithErrors('{"a": [{"x": [1]}, 2], "b": 3}', {
      maxDepth: 2
    })
    assert.deepEqual(Option.getOrNull(value), { a: [{}, 2], b: 3 })
    assert.deepEqual(
      errors.map((e) => e.error),
      ["NestingTooDeep"]
    )
  })

  it("cannot bypass maxDepth via mismatched brackets inside deep containers", () => {
    const evil = "[".repeat(500) + '{],"a":'.repeat(5000)
    const { errors } = Jsonc.parseWithErrors(evil)
    assert.equal(errors[0]?.error, "NestingTooDeep")
  })

  it("safely handles __proto__ keys without prototype pollution", () => {
    const parsed = parse('{"__proto__": {"polluted": true}}')
    assert.ok(typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
    assert.equal(Object.hasOwn(parsed, "__proto__"), true)
    assert.equal(Object.hasOwn(Object.prototype, "polluted"), false)
  })
})

describe("AST and navigation", () => {
  it("parses tree, finds nodes by location/offset, and computes paths and values", () => {
    const text = `{
  "compilerOptions": {
    "target": "ES2023",
    "lib": ["ES2023", "DOM"]
  }
}`
    const root = parseTree(text)
    assert.equal(root.type, "object")

    const libDom = Jsonc.findNodeAtLocation(root, ["compilerOptions", "lib", 1])
    assert.ok(Option.isSome(libDom))
    assert.equal(libDom.value.type, "string")
    assert.equal(libDom.value.value, "DOM")
    assert.deepEqual(Jsonc.getNodePath(libDom.value), ["compilerOptions", "lib", 1])

    const missing = Jsonc.findNodeAtLocation(root, ["compilerOptions", "nope"])
    assert.ok(Option.isNone(missing))

    const byOffset = Jsonc.findNodeAtOffset(root, libDom.value.offset + 2)
    assert.ok(Option.isSome(byOffset))
    assert.equal(byOffset.value, libDom.value)

    const atRightBound = Jsonc.findNodeAtOffset(
      root,
      libDom.value.offset + libDom.value.length,
      true
    )
    assert.ok(Option.isSome(atRightBound))
    assert.equal(atRightBound.value, libDom.value)

    assert.deepEqual(Jsonc.getNodeValue(root), {
      compilerOptions: {
        target: "ES2023",
        lib: ["ES2023", "DOM"]
      }
    })
  })

  it("prefers the last property when duplicate keys exist", () => {
    const root = parseTree('{"a": 1, "a": 2}')
    const node = Jsonc.findNodeAtLocation(root, ["a"])
    assert.ok(Option.isSome(node))
    assert.equal(node.value.value, 2)
  })

  it("computes Location and matches patterns with wildcards", () => {
    const text = `{ "a": [ { "b": 1 } ] }`
    const bOffset = text.indexOf('"b"') + 1
    const locKey = Jsonc.getLocation(text, bOffset)
    assert.deepEqual(locKey.path, ["a", 0, "b"])
    assert.equal(locKey.isAtPropertyKey, true)
    assert.equal(locKey.matches(["a", "*", "b"]), true)
    assert.equal(locKey.matches(["a", 0, "b"]), true)
    assert.equal(locKey.matches(["a", "b"]), false)

    const valOffset = text.indexOf("1")
    const locVal = Jsonc.getLocation(text, valOffset)
    assert.deepEqual(locVal.path, ["a", 0, "b"])
    assert.equal(locVal.isAtPropertyKey, false)
    assert.equal(locVal.matches(["**", "b"]), true)
    assert.equal(locVal.matches(["a", "**", "b"]), true)
    assert.equal(locVal.matches(["a", "**"]), true)
    assert.equal(locVal.matches(["**", "c"]), false)

    const afterNestedObj = `{ "a": {}  }`
    const locAfter = Jsonc.getLocation(afterNestedObj, afterNestedObj.indexOf("}") + 2)
    assert.equal(locAfter.isAtPropertyKey, false)

    // Repeated `**` wildcards match in polynomial time without backtracking blowup.
    const deepText = '{"a":'.repeat(30) + "1" + "}".repeat(30)
    const deepLoc = Jsonc.getLocation(deepText, deepText.indexOf("1"))
    const { result, ms } = timed(() =>
      deepLoc.matches(["**", "**", "**", "**", "**", "**", "**", "nope"])
    )
    assert.equal(result, false)
    assert.ok(ms < 100, `took ${ms} ms`)
  })

  it("returns the root object with valid length in parseTreeWithErrors even when unclosed", () => {
    const input = '{ "a": 1'
    const { root, errors } = Jsonc.parseTreeWithErrors(input)
    assert.ok(Option.isSome(root))
    assert.equal(root.value.type, "object")
    assert.equal(root.value.length, input.length)
    assert.equal(errors[0]?.error, "CloseBraceExpected")

    const found = Jsonc.findNodeAtOffset(root.value, input.indexOf("1"))
    assert.ok(Option.isSome(found))
    assert.equal(found.value.value, 1)
  })
})

describe("visit", () => {
  it("invokes SAX callbacks and allows skipping subtrees", () => {
    const seen: Array<string> = []
    Jsonc.visit('{"keep": {"x": 1}, "skip": {"y": 2}, "z": 3}', {
      onObjectProperty: (prop, _o, _l, _sl, _sc, path) => {
        seen.push(`${path().join(".")}:${prop}`)
      },
      onObjectBegin: (_o, _l, _sl, _sc, path) => {
        if (path()[0] === "skip") {
          return false
        }
      },
      onLiteralValue: (val, _o, _l, _sl, _sc, path) => {
        seen.push(`${path().join(".")}=${String(val)}`)
      }
    })
    assert.deepEqual(seen, [":keep", "keep:x", "keep.x=1", ":skip", ":z", "z=3"])
  })
})

describe("stripComments and format", () => {
  it("strips comments completely or replaces with spaces preserving line breaks", () => {
    const input = `{\n  // line\n  "a": /* block\ncomment */ 1\n}`
    assert.equal(Jsonc.stripComments(input), `{\n  \n  "a":  1\n}`)

    const replaced = Jsonc.stripComments(input, " ")
    assert.equal(replaced.split("\n").length, input.split("\n").length)
    assert.equal(replaced.length, input.length)
    assert.deepEqual(JSON.parse(replaced), { a: 1 })
  })

  it("formats JSONC documents while preserving comments", () => {
    const input = `{// c1\n"a":[1,2],"b":true}`
    const formatted = Jsonc.formatDocument(input, { insertSpaces: true, tabSize: 2 })
    assert.equal(formatted, `{ // c1\n  "a": [\n    1,\n    2\n  ],\n  "b": true\n}`)
  })

  it("supports insertFinalNewline and keepLines", () => {
    const formatted = Jsonc.formatDocument('{"a":1}', {
      insertSpaces: true,
      tabSize: 2,
      insertFinalNewline: true
    })
    assert.equal(formatted, '{\n  "a": 1\n}\n')

    const kept = Jsonc.formatDocument('{"a": 1, "b": 2}', {
      insertSpaces: true,
      tabSize: 2,
      keepLines: true
    })
    assert.equal(kept, '{ "a": 1, "b": 2 }')

    const keptLeading = Jsonc.formatDocument('\n\n{"a": 1}', {
      insertSpaces: true,
      tabSize: 2,
      keepLines: true
    })
    assert.equal(keptLeading, '\n\n{ "a": 1 }')
  })

  it("formats large minified documents in linear time", () => {
    const values = Array.from({ length: 200_000 }, () => 1)
    const { result, ms } = timed(() => Jsonc.formatDocument(JSON.stringify(values), spaces))
    assert.equal(result, JSON.stringify(values, null, 2))
    assert.ok(ms < 3000, `took ${ms} ms`)
  })

  it("leaves a document unformatted when indenting it would insert too much", () => {
    const deep = "[".repeat(30_000)
    const { result, ms } = timed(() => Jsonc.formatDocument(deep))
    assert.equal(result === deep, true)
    assert.ok(ms < 3000, `took ${ms} ms`)

    assert.equal(Jsonc.formatDocument("[1]", { ...spaces, maxInsertedLength: 4 }), "[\n  1\n]")
    assert.equal(Jsonc.formatDocument("[1]", { ...spaces, maxInsertedLength: 3 }), "[1]")
  })

  it("does not insert a final newline mid-document when formatting a sub-range", () => {
    const input = `{\n  "a":1,\n  "b":2\n}`
    const aStart = input.indexOf('"a"')
    const edits = Jsonc.format(
      input,
      { offset: aStart, length: 6 },
      { insertSpaces: true, tabSize: 2, insertFinalNewline: true }
    )
    const result = Jsonc.applyEdits(input, edits)
    assert.equal(result, `{\n  "a": 1,\n  "b":2\n}`)

    // Guard against tabSize <= 0 during range formatting
    const zeroTabEdits = Jsonc.format(
      input,
      { offset: aStart, length: 6 },
      { insertSpaces: true, tabSize: 0 }
    )
    assert.equal(Jsonc.applyEdits(input, zeroTabEdits), `{\n  "a": 1,\n  "b":2\n}`)
  })
})

describe("modify and applyEdits", () => {
  it("updates, inserts, and removes properties while preserving comments", () => {
    const input = `{
  // important comment
  "name": "app",
  "version": "1.0.0"
}`
    const updated = Jsonc.update(input, ["version"], "2.0.0", {
      formattingOptions: { insertSpaces: true, tabSize: 2 }
    })
    assert.ok(updated.includes("// important comment"))
    assert.deepEqual(parse(updated), { name: "app", version: "2.0.0" })

    const inserted = Jsonc.update(updated, ["private"], true, {
      formattingOptions: { insertSpaces: true, tabSize: 2 }
    })
    assert.ok(inserted.includes("// important comment"))
    assert.deepEqual(parse(inserted), { name: "app", version: "2.0.0", private: true })

    const removed = Jsonc.remove(inserted, ["name"], {
      formattingOptions: { insertSpaces: true, tabSize: 2 }
    })
    assert.deepEqual(parse(removed), { version: "2.0.0", private: true })
  })

  it("creates nested objects and supports array append, insert, replace, and remove", () => {
    const created = Jsonc.update("{}", ["a", "b", "c"], 42, {
      formattingOptions: { insertSpaces: true, tabSize: 2 }
    })
    assert.deepEqual(parse(created), { a: { b: { c: 42 } } })

    const appended = Jsonc.update("[1, 2]", [-1], 3)
    assert.deepEqual(parse(appended), [1, 2, 3])

    const inserted = Jsonc.update("[1, 3]", [1], 2, { isArrayInsertion: true })
    assert.deepEqual(parse(inserted), [1, 2, 3])

    const replaced = Jsonc.update("[1, 2, 3]", [1], 20)
    assert.deepEqual(parse(replaced), [1, 20, 3])

    const removed = Jsonc.remove("[1, 2, 3]", [1])
    assert.deepEqual(parse(removed), [1, 3])
  })

  it("supports getInsertionIndex for custom key ordering", () => {
    const result = Jsonc.update('{"a": 1, "c": 3}', ["b"], 2, {
      getInsertionIndex: (keys) => keys.indexOf("c")
    })
    const parsed = parse(result)
    assert.ok(typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
    assert.deepEqual(Object.keys(parsed), ["a", "b", "c"])
  })

  it("preserves neighboring comments when removing properties", () => {
    const firstRemoved = Jsonc.remove('{"a": 1, /* keep */ "b": 2}', ["a"])
    assert.ok(firstRemoved.includes("/* keep */"))
    assert.deepEqual(parse(firstRemoved), { b: 2 })

    const secondRemoved = Jsonc.remove('{\n  "a": 1, // keep\n  "b": 2\n}', ["b"])
    assert.ok(secondRemoved.includes("// keep"))
    assert.deepEqual(parse(secondRemoved), { a: 1 })

    const middleRemoved = Jsonc.remove('{\n  "a": 1, // keep\n  "b": 2,\n  "c": 3\n}', ["b"])
    assert.ok(middleRemoved.includes("// keep"))
    assert.deepEqual(parse(middleRemoved), { a: 1, c: 3 })

    // Single-line block comments before the removed last entry do not produce overlapping edits.
    const singleLineObj = Jsonc.remove('{ "a": 1, /* keep */ "b": 2 }', ["b"])
    assert.ok(singleLineObj.includes("/* keep */"))
    assert.deepEqual(parse(singleLineObj), { a: 1 })

    const singleLineArr = Jsonc.remove("[ 1, /* keep */ 2 ]", [1])
    assert.ok(singleLineArr.includes("/* keep */"))
    assert.deepEqual(parse(singleLineArr), [1])

    // Trailing comma on the removed last entry is removed rather than pulled into the preceding comment.
    const trailingWithComment = Jsonc.remove('{\n  "a": 1, // keep\n  "b": 2,\n}', ["b"])
    assert.equal(trailingWithComment, '{\n  "a": 1 // keep\n}')
    assert.deepEqual(parse(trailingWithComment), { a: 1 })

    // Updating a malformed property that already has a colon does not insert a duplicate colon.
    const fixedColon = Jsonc.update('{"a": }', ["a"], 2)
    assert.deepEqual(parse(fixedColon), { a: 2 })
  })

  it("ignores non-JSON values in modify without corrupting the document", () => {
    const input = '{"a": 1}'
    assert.deepEqual(Jsonc.modify(input, ["b"], Symbol("x")), [])
    assert.deepEqual(
      Jsonc.modify(input, ["b"], () => {}),
      []
    )
  })

  it("edits large minified documents with formatting in linear time", () => {
    const a = Array.from({ length: 200_000 }, () => 1)
    const { result, ms } = timed(() =>
      Jsonc.update(JSON.stringify({ a }), ["id"], 7, { formattingOptions: spaces })
    )
    assert.equal(result, JSON.stringify({ a, id: 7 }, null, 2))
    assert.ok(ms < 3000, `took ${ms} ms`)
  })

  it("edits around a value nested too deeply without changing it", () => {
    const deep = "[".repeat(10_000) + "]".repeat(10_000)
    const text = `{"a":${deep},"b":1}`
    assert.equal(Jsonc.update(text, ["b"], 2) === `{"a":${deep},"b":2}`, true)
    assert.equal(Jsonc.update(text, ["c"], 3) === `{"a":${deep},"b":1,"c": 3}`, true)
    const inside = ["a", ...Array.from({ length: 600 }, () => 0)]
    assert.deepEqual(Jsonc.modify(text, inside, 1), [])
  })

  it("applies edits at the same offset in order", () => {
    const edits = [
      { offset: 1, length: 1, content: "X" },
      { offset: 1, length: 0, content: "1" },
      { offset: 1, length: 0, content: "2" }
    ]
    assert.equal(Jsonc.applyEdits("abc", edits), "a12Xc")
  })

  it("fails with EditError on overlapping edits via applyEditsEffect", () => {
    const err = Effect.runSync(
      Effect.flip(
        Jsonc.applyEditsEffect("abcdef", [
          { offset: 1, length: 3, content: "X" },
          { offset: 2, length: 2, content: "Y" }
        ])
      )
    )
    assert.equal(err._tag, "@chr33s/effected-jsonc/EditError")

    const negLenErr = Effect.runSync(
      Effect.flip(Jsonc.applyEditsEffect("abcdef", [{ offset: 2, length: -1, content: "X" }]))
    )
    assert.equal(negLenErr._tag, "@chr33s/effected-jsonc/EditError")
  })
})

describe("Schema integration", () => {
  const TsConfig = Schema.Struct({
    compilerOptions: Schema.Struct({
      target: Schema.String,
      strict: Schema.Boolean
    }),
    include: Schema.Array(Schema.String)
  })

  const TsConfigJsonc = Jsonc.document(TsConfig)

  it("decodes and encodes typed schemas through Jsonc.document", () => {
    const input = `{
  // TypeScript config
  "compilerOptions": {
    "target": "ES2023",
    "strict": true,
  },
  "include": ["src"],
}`
    const decoded = Schema.decodeSync(TsConfigJsonc)(input)
    assert.deepEqual(decoded, {
      compilerOptions: { target: "ES2023", strict: true },
      include: ["src"]
    })

    const encoded = Schema.encodeSync(TsConfigJsonc)(decoded)
    assert.deepEqual(JSON.parse(encoded), decoded)
  })

  it("fails schema decoding on invalid JSONC syntax", () => {
    const err = Effect.runSync(Effect.flip(Schema.decodeEffect(TsConfigJsonc)("{ bad")))
    assert.match(err.message, /InvalidSymbol/)
  })
})
