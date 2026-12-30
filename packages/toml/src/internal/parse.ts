import { DateTime, Option, Result, SchemaIssue } from "effect"
import {
  BARE_KEY,
  ESCAPES,
  FloatLeaf,
  IntegerLeaf,
  isInt64,
  isTable,
  isValidDate,
  isValidTime,
  LocalDateLeaf,
  LocalDateTimeLeaf,
  LocalTimeLeaf,
  LONE_SURROGATE,
  MAX_DEPTH,
  OffsetDateTimeLeaf,
  put,
  TOO_DEEP
} from "./tree.ts"
import type { Leaf, Table } from "./tree.ts"

type Parse<A> = Result.Result<A, SchemaIssue.Issue>

// implicit: [a.b] created a, a later [a] may define it; dotted: only dotted keys may extend it;
// inline: nothing may extend it
type Origin = "implicit" | "header" | "dotted" | "tableArray" | "inline"

interface Cursor {
  readonly text: string
  pos: number
  readonly origins: WeakMap<object, Origin>
  // Tables and arrays around the current position, not counting the root table
  depth: number
}

const ok: Parse<void> = Result.succeed(undefined)

const fail = (c: Cursor, message: string, at = c.pos): Parse<never> => {
  const before = c.text.slice(0, at)
  const line = before.split("\n").length
  const column = at - before.lastIndexOf("\n")
  return Result.fail(
    new SchemaIssue.InvalidValue({ message: `${message} at line ${line}, column ${column}` })
  )
}

const peek = (c: Cursor, offset = 0): string => c.text.charAt(c.pos + offset)

const eat = (c: Cursor, re: RegExp): string | undefined => {
  re.lastIndex = c.pos
  const match = re.exec(c.text)
  if (match === null) {
    return undefined
  }
  c.pos = re.lastIndex
  return match[0]
}

const match = (c: Cursor, re: RegExp): RegExpExecArray | null => {
  re.lastIndex = c.pos
  const result = re.exec(c.text)
  if (result !== null) {
    c.pos = re.lastIndex
  }
  return result
}

const WS = /[ \t]*/y
const NEWLINE = /\r?\n/y
const COMMENT = /#(?:[^\p{Cc}]|[\t\u0080-\u009f])*/uy

const skipWs = (c: Cursor): void => {
  eat(c, WS)
}

const skipComment = (c: Cursor): Parse<void> => {
  if (peek(c) !== "#") {
    return ok
  }
  eat(c, COMMENT)
  return c.pos < c.text.length && peek(c) !== "\n" && !c.text.startsWith("\r\n", c.pos)
    ? fail(c, "Control character in comment")
    : ok
}

const skipBlank = (c: Cursor): Parse<void> =>
  Result.gen(function* () {
    for (;;) {
      skipWs(c)
      yield* skipComment(c)
      if (eat(c, NEWLINE) === undefined) {
        return
      }
    }
  })

const endOfLine = (c: Cursor): Parse<void> =>
  Result.gen(function* () {
    skipWs(c)
    yield* skipComment(c)
    if (c.pos < c.text.length && eat(c, NEWLINE) === undefined) {
      return yield* fail(c, "Expected a newline")
    }
  })

const ESCAPE_CHARS = new Map(ESCAPES)

const UNICODE_ESCAPES = new Map([
  ["u", /[0-9A-Fa-f]{4}/y],
  ["U", /[0-9A-Fa-f]{8}/y]
])

const escape = (c: Cursor): Parse<string> => {
  const start = c.pos
  const ch = peek(c, 1)
  c.pos += 2
  const simple = ESCAPE_CHARS.get(ch)
  if (simple !== undefined) {
    return Result.succeed(simple)
  }
  const digits = UNICODE_ESCAPES.get(ch)
  const hex = digits === undefined ? undefined : eat(c, digits)
  if (hex === undefined) {
    return fail(c, "Invalid escape sequence", start)
  }
  const code = Number.parseInt(hex, 16)
  return code > 0x10_ff_ff || (code >= 0xd8_00 && code <= 0xdf_ff)
    ? fail(c, "Escape is not a Unicode scalar value", start)
    : Result.succeed(String.fromCodePoint(code))
}

const BASIC_CHARS = /(?:[^\p{Cc}"\\]|[\t\u0080-\u009f])+/uy
const LITERAL_CHARS = /(?:[^\p{Cc}']|[\t\u0080-\u009f])*/uy
const ML_BASIC_CHARS = /(?:[^\p{Cc}"\\]|[\t\n\u0080-\u009f]|\r\n)+/uy
const ML_LITERAL_CHARS = /(?:[^\p{Cc}']|[\t\n\u0080-\u009f]|\r\n)+/uy
const LINE_CONTINUATION = /\\[ \t]*\r?\n(?:[ \t]|\r?\n)*/y
const QUOTES = (q: string) => new RegExp(`${q}{3,5}`, "y")
const ML_BASIC_QUOTES = QUOTES('"')
const ML_LITERAL_QUOTES = QUOTES("'")

const isLineEnd = (ch: string): boolean => ch === "" || ch === "\n" || ch === "\r"

const basicString = (c: Cursor): Parse<string> =>
  Result.gen(function* () {
    c.pos += 1
    let out = ""
    for (;;) {
      out += eat(c, BASIC_CHARS) ?? ""
      const ch = peek(c)
      if (ch === '"') {
        c.pos += 1
        return out
      }
      if (ch !== "\\") {
        return yield* fail(c, isLineEnd(ch) ? "Unterminated string" : "Control character in string")
      }
      out += yield* escape(c)
    }
  })

const literalString = (c: Cursor): Parse<string> => {
  c.pos += 1
  const out = eat(c, LITERAL_CHARS) ?? ""
  if (peek(c) !== "'") {
    return fail(c, isLineEnd(peek(c)) ? "Unterminated string" : "Control character in string")
  }
  c.pos += 1
  return Result.succeed(out)
}

const multiline = (
  c: Cursor,
  chars: RegExp,
  closing: RegExp,
  quote: string,
  onBackslash: Option.Option<(c: Cursor) => Parse<string>>
): Parse<string> =>
  Result.gen(function* () {
    const start = c.pos
    c.pos += 3
    eat(c, NEWLINE)
    let out = ""
    for (;;) {
      out += eat(c, chars) ?? ""
      const ch = peek(c)
      if (ch === quote) {
        const run = eat(c, closing)
        if (run === undefined) {
          out += ch
          c.pos += 1
          continue
        }
        return out + run.slice(3)
      }
      if (ch === "\\" && Option.isSome(onBackslash)) {
        out += yield* onBackslash.value(c)
        continue
      }
      return yield* fail(
        c,
        ch === "" ? "Unterminated multi-line string" : "Control character in string",
        ch === "" ? start : c.pos
      )
    }
  })

const mlBackslash = (c: Cursor): Parse<string> =>
  eat(c, LINE_CONTINUATION) === undefined ? escape(c) : Result.succeed("")

const string = (c: Cursor): Parse<string> =>
  c.text.startsWith('"""', c.pos)
    ? multiline(c, ML_BASIC_CHARS, ML_BASIC_QUOTES, '"', Option.some(mlBackslash))
    : c.text.startsWith("'''", c.pos)
      ? multiline(c, ML_LITERAL_CHARS, ML_LITERAL_QUOTES, "'", Option.none())
      : peek(c) === '"'
        ? basicString(c)
        : literalString(c)

const BARE_KEY_STICKY = new RegExp(BARE_KEY, "y")

const simpleKey = (c: Cursor): Parse<string> => {
  const ch = peek(c)
  if (ch === '"') {
    return basicString(c)
  }
  if (ch === "'") {
    return literalString(c)
  }
  const bare = eat(c, BARE_KEY_STICKY)
  return bare === undefined ? fail(c, "Expected a key") : Result.succeed(bare)
}

const key = (c: Cursor): Parse<ReadonlyArray<string>> =>
  Result.gen(function* () {
    const parts = [yield* simpleKey(c)]
    for (;;) {
      skipWs(c)
      if (peek(c) !== ".") {
        return parts
      }
      c.pos += 1
      skipWs(c)
      parts.push(yield* simpleKey(c))
    }
  })

const DATE_TIME =
  /(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2}):(\d{2})(\.\d+)?(?:([Zz])|([+-])(\d{2}):(\d{2}))?)?/y
const TIME = /(\d{2}):(\d{2}):(\d{2})(\.\d+)?/y
const SPECIAL_FLOAT = /[+-]?(?:inf|nan)/y
const PREFIXED_INT = /0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*/y
const DECIMAL = /[+-]?(?:0|[1-9](?:_?\d)*)(\.\d(?:_?\d)*)?([eE][+-]?\d(?:_?\d)*)?/y

const toMillisecond = (fraction: string): number =>
  fraction === "" ? 0 : Number(fraction.slice(1, 4).padEnd(3, "0"))

const dateTime = (c: Cursor, m: RegExpExecArray, start: number): Parse<Leaf> => {
  const [, y, mo, d, h, mi = "", s = "", frac = "", z, sign, oh = "", om = ""] = m
  const date = { year: Number(y), month: Number(mo), day: Number(d) }
  if (!isValidDate(date)) {
    return fail(c, "Invalid date", start)
  }
  if (h === undefined) {
    return Result.succeed(new LocalDateLeaf(date))
  }
  const time = {
    hour: Number(h),
    minute: Number(mi),
    second: Number(s),
    millisecond: toMillisecond(frac)
  }
  if (!isValidTime(time)) {
    return fail(c, "Invalid time", start)
  }
  const parts = { ...date, ...time }
  if (z === undefined && sign === undefined) {
    return Result.succeed(new LocalDateTimeLeaf(parts))
  }
  if (Number(oh) >= 24 || Number(om) >= 60) {
    return fail(c, "Invalid time offset", start)
  }
  const offset = (sign === "-" ? -1 : 1) * (Number(oh) * 60 + Number(om)) * 60_000
  const instant: Option.Option<DateTime.DateTime> =
    z === undefined
      ? DateTime.makeZoned(parts, {
          timeZone: DateTime.zoneMakeOffset(offset),
          adjustForTimeZone: true
        })
      : DateTime.make(parts)
  return Option.match(instant, {
    onNone: () => fail(c, "Invalid date-time", start),
    onSome: (value) => Result.succeed(new OffsetDateTimeLeaf({ value }))
  })
}

const SPECIAL_FLOATS = new Map([
  ["inf", Infinity],
  ["+inf", Infinity],
  ["-inf", -Infinity],
  ["nan", Number.NaN],
  ["+nan", Number.NaN],
  ["-nan", Number.NaN]
])

const scalar = (c: Cursor): Parse<unknown> => {
  const start = c.pos
  const dt = match(c, DATE_TIME)
  if (dt !== null) {
    return dateTime(c, dt, start)
  }
  const time = match(c, TIME)
  if (time !== null) {
    const [, h, mi, s, frac = ""] = time
    const parts = {
      hour: Number(h),
      minute: Number(mi),
      second: Number(s),
      millisecond: toMillisecond(frac)
    }
    return isValidTime(parts)
      ? Result.succeed(new LocalTimeLeaf(parts))
      : fail(c, "Invalid time", start)
  }
  if (eat(c, /true/y) !== undefined) {
    return Result.succeed(true)
  }
  if (eat(c, /false/y) !== undefined) {
    return Result.succeed(false)
  }
  const special = eat(c, SPECIAL_FLOAT)
  if (special !== undefined) {
    return Result.succeed(new FloatLeaf({ value: SPECIAL_FLOATS.get(special) ?? Number.NaN }))
  }
  const prefixed = eat(c, PREFIXED_INT)
  const decimal = prefixed === undefined ? match(c, DECIMAL) : null
  if (prefixed === undefined && decimal === null) {
    return fail(c, "Expected a value", start)
  }
  const text = (prefixed ?? decimal?.[0] ?? "").replaceAll("_", "")
  if (decimal !== null && (decimal[1] !== undefined || decimal[2] !== undefined)) {
    return Result.succeed(new FloatLeaf({ value: Number(text) }))
  }
  const value = BigInt(text)
  return isInt64(value)
    ? Result.succeed(new IntegerLeaf({ value }))
    : fail(c, "Integer does not fit in 64 bits", start)
}

const originOf = (c: Cursor, value: unknown): Origin | undefined =>
  typeof value === "object" && value !== null ? c.origins.get(value) : undefined

const table = (c: Cursor, origin: Origin): Table => {
  const t: Table = {}
  c.origins.set(t, origin)
  return t
}

const freeze = (c: Cursor, value: Array<unknown> | Table): void => {
  c.origins.set(value, "inline")
  if (isTable(value)) {
    for (const child of Object.values(value)) {
      if (isTable(child) && originOf(c, child) === "dotted") {
        freeze(c, child)
      }
    }
  }
}

const nested = <A>(c: Cursor, parse: () => Parse<A>): Parse<A> => {
  if (c.depth >= MAX_DEPTH) {
    return fail(c, TOO_DEEP)
  }
  c.depth += 1
  const result = parse()
  c.depth -= 1
  return result
}

const assign = (
  c: Cursor,
  target: Table,
  path: ReadonlyArray<string>,
  value: unknown,
  at: number
): Parse<void> =>
  Result.gen(function* () {
    let current = target
    for (const part of path.slice(0, -1)) {
      if (!Object.hasOwn(current, part)) {
        const next = table(c, "dotted")
        put(current, part, next)
        current = next
        continue
      }
      const next = current[part]
      const origin = originOf(c, next)
      if (!isTable(next) || (origin !== "dotted" && origin !== "implicit")) {
        return yield* fail(c, `Cannot extend key "${part}" with a dotted key`, at)
      }
      if (origin === "implicit") {
        c.origins.set(next, "dotted")
      }
      current = next
    }
    const last = path.at(-1) ?? ""
    if (Object.hasOwn(current, last)) {
      return yield* fail(c, `Duplicate key "${last}"`, at)
    }
    put(current, last, value)
  })

const descend = (c: Cursor, root: Table, path: ReadonlyArray<string>, at: number): Parse<Table> =>
  Result.gen(function* () {
    let current = root
    c.depth = 0
    for (const part of path.slice(0, -1)) {
      c.depth += 1
      if (c.depth > MAX_DEPTH) {
        return yield* fail(c, TOO_DEEP, at)
      }
      if (!Object.hasOwn(current, part)) {
        const next = table(c, "implicit")
        put(current, part, next)
        current = next
        continue
      }
      const value = current[part]
      const inArray = Array.isArray(value) && originOf(c, value) === "tableArray"
      const next: unknown = inArray ? value.at(-1) : value
      c.depth += inArray ? 1 : 0
      if (!isTable(next) || originOf(c, next) === "inline") {
        return yield* fail(c, `Cannot define a table under key "${part}"`, at)
      }
      current = next
    }
    return current
  })

const header = (c: Cursor, root: Table): Parse<Table> =>
  Result.gen(function* () {
    const at = c.pos
    const isArray = c.text.startsWith("[[", c.pos)
    c.pos += isArray ? 2 : 1
    skipWs(c)
    const path = yield* key(c)
    skipWs(c)
    if (!c.text.startsWith(isArray ? "]]" : "]", c.pos)) {
      return yield* fail(c, isArray ? 'Expected "]]"' : 'Expected "]"')
    }
    c.pos += isArray ? 2 : 1
    const parent = yield* descend(c, root, path, at)
    c.depth += isArray ? 2 : 1
    if (c.depth > MAX_DEPTH) {
      return yield* fail(c, TOO_DEEP, at)
    }
    const last = path.at(-1) ?? ""
    const existing = parent[last]
    const exists = Object.hasOwn(parent, last)

    if (isArray) {
      const element = table(c, "header")
      if (!exists) {
        const array = [element]
        c.origins.set(array, "tableArray")
        put(parent, last, array)
        return element
      }
      if (!Array.isArray(existing) || originOf(c, existing) !== "tableArray") {
        return yield* fail(c, `Key "${last}" is not an array of tables`, at)
      }
      existing.push(element)
      return element
    }

    if (!exists) {
      const defined = table(c, "header")
      put(parent, last, defined)
      return defined
    }
    if (!isTable(existing) || originOf(c, existing) !== "implicit") {
      return yield* fail(c, `Table "${path.join(".")}" is already defined`, at)
    }
    c.origins.set(existing, "header")
    return existing
  })

const array = (c: Cursor): Parse<Array<unknown>> =>
  Result.gen(function* () {
    c.pos += 1
    const items: Array<unknown> = []
    for (;;) {
      yield* skipBlank(c)
      if (peek(c) === "]") {
        break
      }
      items.push(yield* value(c))
      yield* skipBlank(c)
      if (peek(c) === ",") {
        c.pos += 1
        continue
      }
      if (peek(c) !== "]") {
        return yield* fail(c, 'Expected "," or "]"')
      }
      break
    }
    c.pos += 1
    freeze(c, items)
    return items
  })

const inlineTable = (c: Cursor): Parse<Table> =>
  Result.gen(function* () {
    c.pos += 1
    const result: Table = {}
    skipWs(c)
    if (peek(c) === "}") {
      c.pos += 1
      freeze(c, result)
      return result
    }
    for (;;) {
      yield* keyValue(c, result)
      skipWs(c)
      if (peek(c) === "}") {
        c.pos += 1
        freeze(c, result)
        return result
      }
      if (peek(c) !== ",") {
        return yield* fail(c, 'Expected "," or "}"')
      }
      c.pos += 1
      skipWs(c)
    }
  })

const value = (c: Cursor): Parse<unknown> => {
  const ch = peek(c)
  if (ch === '"' || ch === "'") {
    return string(c)
  }
  if (ch === "[") {
    return nested(c, () => array(c))
  }
  if (ch === "{") {
    return nested(c, () => inlineTable(c))
  }
  return scalar(c)
}

const keyValue = (c: Cursor, target: Table): Parse<void> =>
  Result.gen(function* () {
    const at = c.pos
    const path = yield* key(c)
    skipWs(c)
    if (peek(c) !== "=") {
      return yield* fail(c, 'Expected "="')
    }
    c.pos += 1
    skipWs(c)
    const depth = c.depth
    c.depth += path.length - 1
    if (c.depth > MAX_DEPTH) {
      return yield* fail(c, TOO_DEEP, at)
    }
    const v = yield* value(c)
    c.depth = depth
    yield* assign(c, target, path, v, at)
  })

export const parseTree = (text: string): Parse<Table> =>
  Result.gen(function* () {
    const c: Cursor = {
      text,
      pos: text.startsWith("\uFEFF") ? 1 : 0,
      origins: new WeakMap(),
      depth: 0
    }
    const surrogate = LONE_SURROGATE.exec(text)
    if (surrogate !== null) {
      return yield* fail(c, "Lone surrogate", surrogate.index)
    }
    const root: Table = {}
    let current = root
    while (c.pos < text.length) {
      skipWs(c)
      const ch = peek(c)
      if (ch === "[") {
        current = yield* header(c, root)
      } else if (ch !== "#" && ch !== "\n" && ch !== "\r" && ch !== "") {
        yield* keyValue(c, current)
      }
      yield* endOfLine(c)
    }
    return root
  })
