import { Cache, Duration, Effect, Equal, Exit, Hash, Option, Result, Schema } from "effect"
import type { ReyloError, Session } from "./analysis.ts"
import { analyzeContract, sha256, withEntry, hashedField } from "./emit-contract.ts"
import type { Contract, SeenEntry, SqlDiagnostic } from "./emit-contract.ts"
import type { Described } from "./reylo.ts"
import { admits, arrayOf, codec, nullOr } from "./schema-ir.ts"
import { statementCompiler } from "./statement-program.ts"
import type { StatementPart } from "./statement-program.ts"
import { sqlTokens } from "./sql-tokens.ts"
import type { SqlDialect } from "./sql-tokens.ts"

const TEXT = codec("Text")

const NATIVE_ARGUMENT = codec("NativePgJsonArgument")

const reject = (message: string, start = 0, length = 1) => ({
  ok: false as const,
  diagnostics: [{ message, start, length, code: 30 }]
})

/** A declaration error at the directive that caused it. */
class NativeError extends Error {
  readonly start: number
  readonly length: number

  constructor(message: string, start = 0, length = 1) {
    super(message)
    this.start = start
    this.length = length
  }
}

const family = [0, 16, 23, 20, 701, 1009, 1000, 1007, 1016, 1022]
const failure = Schema.Struct({ code: Schema.String, message: Schema.String })
const rowKey = (contract: Contract) => JSON.stringify(contract.row)

const tokenText = (sql: string) =>
  JSON.stringify([...sqlTokens(sql, "postgres")].map((token) => token.text))

// `\b` keeps unrelated comments such as `/* @pg-index */` or `/* @pg-inline-hint */` ordinary.
const DIRECTIVE = /^(?:\/\*|--)\s*@pg-(?:native|in)\b/u

/** Only explicitly declared native PostgreSQL argument families use this path. */
export const hasNativeJson = (source: string, dialect: SqlDialect = "postgres") =>
  [...sqlTokens(source, dialect, true)].some(
    (token) => token.kind === "comment" && DIRECTIVE.test(token.text)
  )

const parse = (source: string) => {
  const byteSpan = (start: number, end: number): readonly [number, number] => [
    Buffer.byteLength(source.slice(0, start), "utf8"),
    Math.max(1, Buffer.byteLength(source.slice(start, end), "utf8"))
  ]

  const comments = [...sqlTokens(source, "postgres", true)].filter((t) => t.kind === "comment")
  const line = comments.find((t) => t.text.startsWith("--") && DIRECTIVE.test(t.text))

  if (line) {
    throw new NativeError(
      "Native directives must be block comments, such as /* @pg-native-json name */",
      ...byteSpan(line.start, line.end)
    )
  }

  const declarations = comments.filter((t) => /^\/\*\s*@pg-native-json\b/u.test(t.text))

  if (declarations.length !== 1) {
    const extra = declarations[1]

    throw new NativeError(
      "Exactly one @pg-native-json declaration is required",
      ...(extra ? byteSpan(extra.start, extra.end) : ([0, 1] as const))
    )
  }
  const declaration = declarations[0]

  if (declaration === undefined) {
    throw new NativeError("Exactly one @pg-native-json declaration is required")
  }
  const at = byteSpan(declaration.start, declaration.end)

  const match =
    /^\/\*\s*@pg-native-json\s+([A-Za-z_]\w*(?:\[\])?(?:\s+[A-Za-z_]\w*(?:\[\])?)*)\s*\*\/$/u.exec(
      declaration.text
    )

  if (!match || match[1] === undefined) {
    throw new NativeError("Invalid @pg-native-json declaration", ...at)
  }
  const names = match[1].trim().split(/\s+/u)

  if (new Set(names).size !== names.length) {
    throw new NativeError("Duplicate native argument declaration", ...at)
  }
  const lists = comments.filter((t) => /^\/\*\s*@pg-in\b/u.test(t.text))

  if (lists.length > 1) {
    const extra = lists[1]

    throw new NativeError(
      "Only one independent @pg-in predicate is supported",
      ...(extra ? byteSpan(extra.start, extra.end) : ([0, 1] as const))
    )
  }
  const marker = lists[0]

  const listMatch =
    marker && /^\/\*\s*@pg-in\s+([A-Za-z_]\w*)\s+:([A-Za-z_]\w*)\s*\*\/$/u.exec(marker.text)

  if (marker && !listMatch) {
    throw new NativeError("Invalid @pg-in predicate", ...byteSpan(marker.start, marker.end))
  }

  const list =
    marker && listMatch && listMatch[1] !== undefined && listMatch[2] !== undefined
      ? { ...marker, column: listMatch[1], name: listMatch[2] }
      : undefined

  const scalar = names.filter((name) => !name.endsWith("[]"))
  const listNames = names.filter((name) => name.endsWith("[]"))

  if (listNames.length !== (list ? 1 : 0) || (list && listNames[0] !== `${list.name}[]`)) {
    throw new NativeError("Each @pg-in requires one matching name[] admission declaration", ...at)
  }

  if (list && scalar.length) {
    throw new NativeError("Native list and scalar admissions cannot be combined", ...at)
  }

  if (names.some((name) => /^(?:__proto__|constructor|prototype)(?:\[\])?$/u.test(name))) {
    throw new NativeError("Reserved native admission name", ...at)
  }

  if (comments.some((t) => /^\/\*\s*@(?:repeat|case|endcase)\b/u.test(t.text))) {
    throw new NativeError("Native admission cannot be mixed with boolean repeated expressions")
  }

  // Runtime compiles the same parts, so the analyzed sample is the statement that is sent.
  const program: Array<StatementPart> = list
    ? [
        source.slice(0, list.start),
        { in: { column: list.column, parameter: list.name } },
        source.slice(list.end)
      ]
    : []

  const alias = (index: number) => `__pg_native_${list?.name ?? ""}_${index}`

  const replacement = (count: number) =>
    count && list
      ? ` ${list.column} IN (${Array.from({ length: count }, (_, i) => `:${alias(i)}`).join(",")}) `
      : " 1=0 "

  const sample = (count: number) =>
    list ? source.slice(0, list.start) + replacement(count) + source.slice(list.end) : source

  /** A sample diagnostic at its authored source, naming the declared list, not its aliases. */
  const locate = (count: number, diagnostic: SqlDiagnostic): SqlDiagnostic => {
    const message = diagnostic.message.replaceAll(/__pg_native_([A-Za-z_]\w*?)_\d+\b/gu, "$1")

    if (!list) {
      return { ...diagnostic, message }
    }
    const listStart = Buffer.byteLength(source.slice(0, list.start), "utf8")
    const listEnd = Buffer.byteLength(source.slice(0, list.end), "utf8")
    const replaced = Buffer.byteLength(replacement(count), "utf8")
    const shift = replaced - (listEnd - listStart)

    const origin = (offset: number, last: boolean) =>
      offset < listStart
        ? offset
        : offset < listStart + replaced
          ? last
            ? listEnd - 1
            : listStart
          : offset - shift

    const start = origin(diagnostic.start, false)
    const end = origin(diagnostic.start + Math.max(1, diagnostic.length) - 1, true)

    return { ...diagnostic, message, start, length: Math.max(1, end - start + 1) }
  }

  return { source, scalar, list, alias, sample, locate, program }
}

const identifier = (text: string | undefined) => /^[A-Za-z_]\w*$/u.test(text ?? "")

const parameters = (parts: ReadonlyArray<string>) =>
  parts.flatMap((t, i) => {
    const next = parts[i + 1]

    return t === ":" && parts[i - 1] !== ":" && next !== undefined && next !== ":" ? [next] : []
  })

const split = (parts: ReadonlyArray<string>) => {
  const out: Array<Array<string>> = [[]]
  let depth = 0

  for (const token of parts) {
    if (token === "(") {
      depth++
    }

    if (token === ")") {
      depth--
    }

    if (token === "," && depth === 0) {
      out.push([])
    } else {
      out.at(-1)?.push(token)
    }
  }

  return out
}

const isScalarTerm = (term: ReadonlyArray<string>) => {
  const first = term[0]

  if (
    term.length === 1 &&
    first !== undefined &&
    (/^(?:NULL|TRUE|FALSE|DEFAULT)$/iu.test(first) || first.startsWith("'"))
  ) {
    return true
  }

  // Numbers tokenize as one-character symbols: digits, a sign and a decimal point.
  if (term.every((t) => t.length === 1) && /^-?(?:\d+(?:\.\d*)?|\.\d+)$/u.test(term.join(""))) {
    return true
  }

  return /^: [A-Za-z_]\w*(?: : : (?:text|bigint|double precision))*$/iu.test(term.join(" "))
}

/** A deliberately small token AST proves native parameters never share a typed expression. */
const independent = (source: string, names: ReadonlyArray<string>) => {
  const tokens = [...sqlTokens(source, "postgres")].map((t) => t.text)

  // A statement terminator is not a suffix.
  while (tokens.at(-1) === ";") {
    tokens.pop()
  }
  const upper = tokens.map((t) => t.toUpperCase())

  const close = (start: number) => {
    let depth = 1

    for (let i = start + 1; i < tokens.length; i++) {
      if (tokens[i] === "(") {
        depth++
      }

      if (tokens[i] === ")" && --depth === 0) {
        return i
      }
    }

    throw new Error("Unclosed native argument context")
  }

  const uses = new Map<string, string>()

  const register = (name: string, context: string) => {
    if (!names.includes(name)) {
      return
    }

    if (uses.has(name)) {
      throw new Error("Each native argument requires one direct use")
    }
    uses.set(name, context)
  }

  const scalar = isScalarTerm

  const setters = (parts: ReadonlyArray<string>, native: boolean) => {
    for (const term of split(parts)) {
      if (!identifier(term[0]) || term[1] !== "=" || !scalar(term.slice(2))) {
        throw new Error("Native setters require a simple column and scalar")
      }

      for (const name of parameters(term)) {
        if (names.includes(name)) {
          if (!native || term.length !== 4 || term[2] !== ":") {
            throw new Error("Native UPDATE requires one direct setter")
          }
          register(name, `UPDATE ${term[0]}`)
        }
      }
    }
  }

  if (upper[0] === "INSERT" && upper[1] === "INTO") {
    const open = tokens.indexOf("("),
      end = close(open),
      values = upper.indexOf("VALUES", end)

    if (open !== 3 || !identifier(tokens[2]) || values !== end + 1 || tokens[values + 1] !== "(") {
      throw new Error("Native INSERT requires one table and direct VALUES")
    }
    const valueEnd = close(values + 1)

    const columns = split(tokens.slice(open + 1, end)),
      terms = split(tokens.slice(values + 2, valueEnd))

    if (columns.length !== terms.length) {
      throw new Error("Native INSERT arity differs")
    }
    columns.forEach((column, i) => {
      if (column.length !== 1 || !identifier(column[0])) {
        throw new Error("Native INSERT target must be a simple column")
      }
      const term = terms[i]

      if (term === undefined || !scalar(term)) {
        throw new Error("Native INSERT requires scalar terms")
      }

      for (const name of parameters(term)) {
        if (names.includes(name)) {
          if (term.length !== 2 || term[0] !== ":") {
            throw new Error("Native arguments cannot occur in expressions")
          }
          register(name, `INSERT ${column[0]}`)
        }
      }
    })

    if (valueEnd + 1 < tokens.length) {
      const conflict = valueEnd + 1

      if (
        upper[conflict] !== "ON" ||
        upper[conflict + 1] !== "CONFLICT" ||
        tokens[conflict + 2] !== "("
      ) {
        throw new Error("Additional VALUES rows or INSERT suffixes are unsupported")
      }
      const conflictEnd = close(conflict + 2)

      if (
        !split(tokens.slice(conflict + 3, conflictEnd)).every(
          (column) => column.length === 1 && identifier(column[0])
        ) ||
        upper[conflictEnd + 1] !== "DO" ||
        upper[conflictEnd + 2] !== "UPDATE" ||
        upper[conflictEnd + 3] !== "SET"
      ) {
        throw new Error("Native conflict requires a simple column target and direct setters")
      }
      setters(tokens.slice(conflictEnd + 4), false)
    }
  } else if (upper[0] === "UPDATE") {
    const set = upper.indexOf("SET"),
      where = upper.indexOf("WHERE", set)

    if (set !== 2 || !identifier(tokens[1]) || where < 0) {
      throw new Error("Native UPDATE requires one table, SET and WHERE")
    }
    setters(tokens.slice(set + 1, where), true)
    const predicate = tokens.slice(where + 1)

    if (
      predicate.length !== 4 ||
      !identifier(predicate[0]) ||
      predicate[1] !== "=" ||
      predicate[2] !== ":" ||
      !identifier(predicate[3])
    ) {
      throw new Error("Native UPDATE requires a direct key predicate")
    }
  } else if (upper[0] === "SELECT") {
    const from = upper.indexOf("FROM"),
      where = upper.indexOf("WHERE")

    if (
      from < 0 ||
      where !== from + 2 ||
      !identifier(tokens[from + 1]) ||
      !split(tokens.slice(1, from)).every((column) => column.length === 1 && identifier(column[0]))
    ) {
      throw new Error(
        "Native IN requires a plain column SELECT from one table; aggregates, windows and expressions are unsupported"
      )
    }
    const body = tokens.slice(where + 1)
    const members = names.flatMap((name, i) => (i ? [",", ":", name] : [":", name]))
    const expected: Array<string> = [body[0] ?? "", "IN", "(", ...members, ")"]
    const suffix = body.slice(expected.length)

    if (
      !/^[A-Za-z_]\w*$/u.test(body[0] ?? "") ||
      (suffix.length &&
        (suffix.length !== 4 ||
          suffix[0]?.toUpperCase() !== "AND" ||
          !/^[A-Za-z_]\w*$/u.test(suffix[1] ?? "") ||
          suffix[2]?.toUpperCase() !== "IS" ||
          suffix[3]?.toUpperCase() !== "NULL"))
    ) {
      throw new Error(
        "Native list context must be an isolated IN predicate with an optional IS NULL filter"
      )
    }
    expected.push(...suffix)

    if (
      JSON.stringify(body.map((t) => t.toUpperCase())) !==
      JSON.stringify(expected.map((t) => t.toUpperCase()))
    ) {
      throw new Error("Native list context must be an isolated IN predicate")
    }

    for (const name of names) {
      register(name, `${body[0]} IN member`)
    }
  } else {
    throw new Error("Unsupported native admission statement context")
  }

  for (const name of names) {
    if (!uses.has(name) || parameters(tokens).filter((n) => n === name).length !== 1) {
      throw new Error(`Unsupported or repeated native argument :${name}`)
    }
  }

  return Object.fromEntries(uses)
}

type Description =
  | { readonly ok: true; readonly columns: Described["columns"] }
  | {
      readonly ok: false
      readonly message: string
      readonly error: Option.Option<typeof failure.Type>
    }

/** Cache identity is the entry and OIDs; the describe call rides along for the lookup. */
class DescribeKey implements Equal.Equal {
  readonly id: string
  readonly run: Effect.Effect<Description>

  constructor(id: string, run: Effect.Effect<Description>) {
    this.id = id
    this.run = run
  }

  [Equal.symbol](that: Equal.Equal): boolean {
    return that instanceof DescribeKey && that.id === this.id
  }

  [Hash.symbol](): number {
    return Hash.string(this.id)
  }
}

/** Only server answers repeat: a connection failure is tried again next time. */
const repeats = (exit: Exit.Exit<Description>) =>
  Exit.isSuccess(exit) && (exit.value.ok || Option.isSome(exit.value.error))

/**
 * Describe results by analysis entry and OIDs; an entry already fixes the SQL and schema.
 * Process-wide, like the analysis sessions, and concurrent identical describes share one call.
 */
const descriptions = Effect.runSync(
  Cache.makeWith((key: DescribeKey) => key.run, {
    capacity: 4096,
    timeToLive: (exit) => (repeats(exit) ? Duration.infinity : Duration.zero)
  })
)

const describeOnce = (
  describe: (sql: string, oids: ReadonlyArray<number>) => Effect.Effect<Described, ReyloError>,
  entry: string | undefined,
  sql: string,
  oids: ReadonlyArray<number>
): Effect.Effect<Description> => {
  const run = Effect.map(Effect.result(describe(sql, oids)), (described): Description =>
    Result.isSuccess(described)
      ? { ok: true, columns: described.success.columns }
      : {
          ok: false,
          message: described.failure.message,
          error: Schema.decodeUnknownOption(failure)(described.failure.cause)
        }
  )

  if (entry === undefined) {
    return run
  }

  return Cache.get(descriptions, new DescribeKey(`${entry}\0${oids.join(",")}`, run))
}

/** Check native OID alternatives independently, recording failures instead of calling them TEXT. */
export const nativeJsonContract = (source: string, owned: Session) =>
  withEntry((seen) => checkNative(source, owned, seen))

const checkNative = Effect.fn("Emit.nativeJsonContract")(function* (
  source: string,
  owned: Session,
  seen: SeenEntry
) {
  if (owned.project.dialect !== "postgres") {
    return reject("Native JSON arguments require PostgreSQL")
  }
  const describe = owned.describeParameters

  if (!describe) {
    return reject(
      "Native JSON arguments require schema-file PostgreSQL analysis with explicit OID support"
    )
  }

  const parsed = yield* Effect.result(
    Effect.try({
      try: () => parse(source),
      catch: (e) => (e instanceof NativeError ? e : new NativeError("Invalid native declaration"))
    })
  )

  if (Result.isFailure(parsed)) {
    return reject(parsed.failure.message, parsed.failure.start, parsed.failure.length)
  }
  const query = parsed.success
  const contracts: Array<Contract> = []
  const admissions: Array<{ oids: ReadonlyArray<number>; code: string | null }> = []

  for (const count of query.list ? [0, 1, 2] : [1]) {
    const sql = query.sample(count)

    const names = query.list
      ? Array.from({ length: count }, (_, i) => query.alias(i))
      : query.scalar

    if (count) {
      const proof = yield* Effect.result(
        Effect.try({
          try: () => independent(sql, names),
          catch: (e) => (e instanceof Error ? e.message : "Invalid native use")
        })
      )

      if (Result.isFailure(proof)) {
        return reject(proof.failure)
      }
    }

    const mapped = yield* analyzeContract(sql, owned)
    seen.entry = mapped.entry ?? seen.entry

    if (!mapped.ok) {
      return {
        ok: false as const,
        diagnostics: mapped.diagnostics.map((diagnostic) => query.locate(count, diagnostic))
      }
    }

    const contract = mapped.value

    if (query.list) {
      const sent = statementCompiler({ root: query.program, groups: [] })({
        [query.list.name]: Array.from({ length: count }, () => null)
      })

      if (tokenText(sent.text) !== tokenText(contract.sql)) {
        return reject("Native IN does not support SQL requiring structural parameter rewrites")
      }
    }

    contracts.push(contract)

    for (const name of names) {
      const field = contract.input.find((f) => f.name === name)

      if (!field || !admits(nullOr(TEXT), field.schema)) {
        return reject(
          `Native argument :${query.list ? query.list.name : name} must have an analyzed TEXT context`
        )
      }
    }

    const baseline = yield* describeOnce(
      describe,
      mapped.entry,
      contract.sql,
      contract.order.map(() => 0)
    )

    if (!baseline.ok) {
      return reject(baseline.message)
    }
    const columnKey = JSON.stringify(baseline.columns)

    const vectors =
      query.list && count === 2
        ? family.flatMap((first) => family.map((second) => [first, second]))
        : names.flatMap((name) => family.map((oid) => ({ name, oid })))

    for (const variant of vectors) {
      const oids = Array.isArray(variant)
        ? contract.order.map((name) => variant[names.indexOf(name)] ?? 0)
        : contract.order.map((name) => (name === variant.name ? variant.oid : 0))

      // All-TEXT is the baseline, already described.
      if (oids.every((oid) => oid === 0)) {
        continue
      }
      const described = yield* describeOnce(describe, mapped.entry, contract.sql, oids)

      if (!described.ok) {
        if (
          !query.list ||
          Option.isNone(described.error) ||
          described.error.value.code !== "42883"
        ) {
          return reject(`Native OID variant is unsupported: ${described.message}`)
        }
        admissions.push({ oids, code: described.error.value.code })
      } else {
        if (query.list) {
          return reject("Native IN gained an unexpected non-TEXT success variant")
        }

        if (JSON.stringify(described.columns) !== columnKey) {
          return reject("Native OID alternatives change the result contract")
        }
        admissions.push({ oids, code: null })
      }
    }
  }

  const base = contracts.at(-1)

  if (!base) {
    return reject("Native analysis produced no contract")
  }
  // The fixed empty-list predicate is 1=0, so its nullable annotations cannot describe a returned row.
  const returning = query.list ? contracts.slice(1) : contracts

  if (returning.some((contract) => rowKey(contract) !== rowKey(base))) {
    return reject("Native list changes the analyzed Row contract")
  }
  const aliases = query.list ? [0, 1].map(query.alias) : []

  const input = base.input
    .filter((field) => !aliases.includes(field.name))
    .map((field) =>
      query.scalar.includes(field.name)
        ? { ...field, schema: NATIVE_ARGUMENT, optional: true }
        : field
    )

  if (query.list) {
    input.push({ name: query.list.name, schema: arrayOf(NATIVE_ARGUMENT) })
  }

  const value: Contract = {
    ...base,
    identity: sha256(source),
    input,
    order: query.list ? input.map((field) => field.name) : base.order,
    cardinality: query.list ? "many" : base.cardinality,
    program: query.list ? { root: query.program, groups: [] } : undefined,
    // The checked OID outcomes, by SQLSTATE: server wording does not change the contract.
    contractHash: sha256(
      JSON.stringify([
        base.contractHash,
        source,
        input.map((field) => hashedField(field)),
        query.program,
        admissions,
        "pg-native-json/2"
      ])
    )
  }

  return { ok: true as const, value }
})
