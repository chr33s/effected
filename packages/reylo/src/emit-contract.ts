import { createHash } from "node:crypto"
import { basename } from "node:path"
import { Effect, Result, String } from "effect"
import type { ResolvedProject, Session } from "./analysis.ts"
import { analysisWithBases } from "./reylo.ts"
import type { Analysis, EngineType, Lexed } from "./reylo.ts"
import type { Cardinality } from "./query.ts"
import { FRESH_QUERY_MYSQL, FRESH_QUERY_POSTGRES } from "./fingerprint.ts"
import { applyCast, emitContext, schemaOf } from "./map.ts"
import type { SqlDialect } from "./map.ts"
import {
  printField,
  printFields,
  printPureFields,
  printPureSchema,
  printSchema,
  schemaBindings
} from "./schema-ir.ts"
import type { SchemaIR } from "./schema-ir.ts"
import { isSingleRead } from "./split-sql.ts"
import type { StatementProgram } from "./statement-program.ts"

/** This target's emission version. It is part of the contract hash, not a cache key. */
export const TARGET = "effect-sql/5"

export type SqlDiagnostic = {
  readonly message: string
  readonly start: number
  readonly length: number
  readonly code: number
}

const UNSUPPORTED = 30

export type Contract = {
  readonly identity: string
  readonly sql: string
  readonly sqlHash: string
  readonly contractHash: string
  readonly cardinality: Cardinality
  readonly order: ReadonlyArray<string>
  readonly input: ReadonlyArray<Field>
  readonly row: ReadonlyArray<Field>
  /** `row` at the declared nullability of the table columns it reads; never narrower. */
  readonly declared: ReadonlyArray<Field>
  readonly fresh?:
    | { readonly query: string; readonly rows: ReadonlyArray<ReadonlyArray<string>> }
    | undefined
  readonly dialect: SqlDialect
  readonly integers?: "number" | undefined
  readonly retryReads?: boolean | undefined
  /** Checked statement parts a repeated-predicate module expands at runtime. */
  readonly program?: StatementProgram | undefined
  /** Module-level schemas emitted before `Input`, such as tagged case unions. */
  readonly declarations?: ReadonlyArray<Declaration> | undefined
}

export type Field = {
  readonly name: string
  /** The SQL column name, when `result_names` renamed it. */
  readonly storageName?: string | undefined
  readonly schema: SchemaIR
  /** An input key the caller may omit. */
  readonly optional?: boolean | undefined
}

/** `const identifier = schema;`, referenced from fields as a `Ref`. */
export type Declaration = { readonly identifier: string; readonly schema: SchemaIR }

/**
 * A field as contract hashes have always serialized it: printed schema and runtime codecs. Hashes
 * keep this shape so the IR changes no existing contract hash.
 */
export function hashedField(
  field: Field,
  bindings: ReadonlyArray<string> = schemaBindings(field.schema)
) {
  const expr = printField(field)

  // Key order is part of the hash: a renamed column has always carried its storage name second.
  if (field.storageName === undefined) {
    return { name: field.name, expr, bindings }
  }

  return { name: field.name, storageName: field.storageName, expr, bindings }
}

export function printDeclaration(declaration: Declaration): string {
  return `const ${declaration.identifier} = ${printSchema(declaration.schema)};`
}

function printPureDeclaration(declaration: Declaration): string {
  return `const ${declaration.identifier} = ${printPureSchema(declaration.schema)};`
}

/** The `.reylo.yaml` settings that shape a contract. */
export type ContractSettings = Pick<
  ResolvedProject,
  "integers" | "postgresNumbers" | "retryReads" | "resultNames"
>

/** A statement's contract, or why it has none, with the analysis cache entry either way. */
export type AnalyzedContract =
  | { readonly ok: true; readonly value: Contract; readonly entry: string | undefined }
  | {
      readonly ok: false
      readonly diagnostics: ReadonlyArray<SqlDiagnostic>
      readonly entry: string | undefined
    }

/** Analyses seen so far by a check over several samples. */
export type SeenEntry = { entry?: string | undefined }

/** Runs a check over several samples; its result carries the last analysis entry, failed or not. */
export const withEntry = <E, R>(
  check: (
    seen: SeenEntry
  ) => Effect.Effect<
    | { readonly ok: true; readonly value: Contract }
    | { readonly ok: false; readonly diagnostics: ReadonlyArray<SqlDiagnostic> },
    E,
    R
  >
): Effect.Effect<AnalyzedContract, E, R> =>
  Effect.suspend(() => {
    const seen: SeenEntry = {}

    return Effect.map(check(seen), (checked) => ({ ...checked, entry: seen.entry }))
  })

const refusedContract = (message: string, code: number) => ({
  ok: false as const,
  diagnostics: [{ message, start: 0, length: 1, code }],
  entry: undefined
})

export const analyzeContract = Effect.fn("Emit.analyzeContract")(function* (
  sql: string,
  owned: Session
): Effect.fn.Return<AnalyzedContract> {
  const refused = refusedContract

  const lexed = yield* Effect.result(owned.lex(sql))

  if (Result.isFailure(lexed)) {
    return refused(lexed.failure.message, 1)
  }

  // A refusal can be a fingerprint still inside its TTL, taken before a migration.
  // Reylo's loader reads the schema again in that case and analyzes once more.
  let outcome = yield* owned.analyze(sql)

  if (
    outcome.ok &&
    outcome.analysis.diagnostics.some((diagnostic) => diagnostic.code === 6) &&
    (yield* owned.recheck)
  ) {
    outcome = yield* owned.analyze(sql)
  }

  if (!outcome.ok) {
    return refused(outcome.message, outcome.code)
  }

  const diagnostics = outcome.analysis.diagnostics.map((diagnostic) => ({
    message: diagnostic.message,
    start: diagnostic.start,
    length: diagnostic.length,
    code: diagnostic.code
  }))

  if (diagnostics.length > 0) {
    return { ok: false, diagnostics, entry: outcome.entry }
  }

  const contract = contractOf(
    sql,
    outcome.analysis,
    lexed.success,
    owned.project.dialect,
    owned.project
  )

  return { ...contract, entry: outcome.entry }
})

export function contractOf(
  source: string,
  rawAnalysis: Analysis,
  lexed: Lexed | undefined,
  dialect: SqlDialect,
  settings: ContractSettings
): { ok: true; value: Contract } | { ok: false; diagnostics: Array<SqlDiagnostic> } {
  const analysis = analysisWithBases(rawAnalysis)
  const { postgresNumbers, retryReads, resultNames } = settings
  const integers = settings.integers ?? "bigint"
  const diagnostics: Array<SqlDiagnostic> = []

  const reject = (message: string, name?: string) => {
    const span = name === undefined ? { start: 0, length: 1 } : spanOf(lexed, name, source)
    diagnostics.push({ message, start: span.start, length: span.length, code: UNSUPPORTED })
  }

  // Row key -> the SQL column that produced it.
  const names = new Map<string, string>()
  const row: Array<Field> = []
  const declared: Array<Field> = []

  for (const structured of analysis.structured ?? []) {
    const param = analysis.params.find((entry) => entry.name === structured.name)
    const rowFields = structuredFieldsOf(param?.type)

    if (
      rowFields !== undefined &&
      rowFields.some((field) => "optional" in field && field.optional === true)
    ) {
      reject(
        `Parameter :${structured.name} is unsupported: MySQL structured inserts with optional fields require runtime column omission to preserve database defaults. Use an explicit INSERT column list instead.`,
        structured.name
      )
    }
  }

  for (const [index, column] of analysis.columns.entries()) {
    const name = resultNames === "camelCase" ? String.snakeToCamel(column.name) : column.name
    const earlier = names.get(name)

    if (name === "" && resultNames === "camelCase") {
      reject(`Column \`${column.name}\` has no camelCase name under result_names: camelCase.`)
      continue
    }

    if (earlier !== undefined) {
      reject(
        earlier === column.name
          ? `Column \`${name}\` is duplicated; a row is an object keyed by column name.`
          : `Columns \`${earlier}\` and \`${column.name}\` both become \`${name}\` under result_names: camelCase.`
      )
      continue
    }

    names.set(name, column.name)

    const nullable = column.nullable === true

    const mapped = schemaOf(
      column.type,
      nullable,
      emitContext({ dialect, integers, postgresNumbers })
    )

    if (!mapped.ok) {
      reject(`Column \`${column.name}\` is unsupported: ${mapped.reason}.`)
      continue
    }

    const field = { name, storageName: name === column.name ? undefined : column.name }
    row.push({ ...field, schema: mapped.schema })

    // A predicate such as `WHERE x = :x` narrows `x`; its table column may still hold NULL.
    const widened =
      !nullable && analysis.origins?.[index] === true
        ? schemaOf(column.type, true, emitContext({ dialect, integers, postgresNumbers }))
        : mapped

    declared.push({ ...field, schema: widened.ok ? widened.schema : mapped.schema })
  }

  const byName = new Map(analysis.params.map((param) => [param.name, param]))
  const input: Array<Field> = []

  const seen = new Set<string>()

  for (const name of analysis.rewritten.order) {
    if (seen.has(name)) {
      continue
    }

    seen.add(name)

    const param = byName.get(name)

    if (param === undefined) {
      reject(`Parameter :${name} is in the binding order but has no analyzed type.`, name)
      continue
    }

    if (param.type.kind === "unknown") {
      reject(
        `Parameter :${name} is unsupported: nothing in the statement gives it a storage class. Cast it, as in :${name}::text.`,
        name
      )
      continue
    }

    const nullable = param.nullable === true

    const parameter = emitContext({
      dialect,
      integers,
      postgresNumbers,
      role: "parameter",
      jsonText:
        dialect !== "sqlite" &&
        (param.type.kind === "json" || structuredFieldsOf(param.type) !== undefined)
    })

    const mapped = applyCast(
      schemaOf(param.type, nullable, parameter),
      param.cast,
      nullable,
      dialect,
      integers
    )

    if (!mapped.ok) {
      reject(`Parameter :${name} is unsupported: ${mapped.reason}.`, name)
      continue
    }

    input.push({
      name,
      schema: mapped.schema,
      optional: param.optional === true ? true : undefined
    })
  }

  for (const param of analysis.params) {
    if (!analysis.rewritten.order.includes(param.name)) {
      reject(
        `Parameter :${param.name} was analyzed but is missing from the binding order.`,
        param.name
      )
    }
  }

  if (diagnostics.length > 0) {
    return { ok: false, diagnostics }
  }

  const cardinality: Cardinality =
    analysis.cardinality === "at_most_one" ? "maybeOne" : analysis.cardinality

  const sql = analysis.rewritten.sql
  const order = analysis.rewritten.order

  const hashed = {
    target: TARGET,
    dialect,
    cardinality,
    sql,
    order,
    input: input.map((field) => [field.name, printField(field)]),
    row: row.map((field) =>
      field.storageName === undefined
        ? [field.name, printSchema(field.schema)]
        : [field.name, printSchema(field.schema), field.storageName]
    ),
    // JSON drops an undefined setting, so contracts without it keep their hash.
    postgresNumbers,
    retryReads
  }

  // Omitted for bigint so existing contracts keep their hash.
  const contractHash = sha256(
    JSON.stringify(integers === "bigint" ? hashed : { ...hashed, integers })
  )

  const fresh =
    analysis.fresh === undefined
      ? undefined
      : { query: analysis.fresh.query, rows: analysis.fresh.rows }

  return {
    ok: true,
    value: {
      identity: sha256(source),
      sql,
      sqlHash: sha256(sql),
      contractHash,
      cardinality,
      order,
      input,
      row,
      declared,
      fresh,
      dialect,
      integers: integers === "number" ? integers : undefined,
      retryReads
    }
  }
}

export function render(path: string, contract: Contract): string {
  const name = basename(path).replace(/\.sql$/i, "") || "query"

  const freshBinding =
    contract.fresh === undefined
      ? undefined
      : contract.fresh.query === FRESH_QUERY_POSTGRES
        ? "FRESH_QUERY_POSTGRES"
        : contract.fresh.query === FRESH_QUERY_MYSQL
          ? "FRESH_QUERY_MYSQL"
          : undefined

  const bindings = [
    ...new Set([
      ...(freshBinding === undefined ? [] : [freshBinding]),
      ...[
        ...(contract.declarations ?? []),
        ...contract.input,
        ...contract.row,
        ...contract.declared
      ].flatMap((entry) => schemaBindings(entry.schema))
    ])
  ].sort()

  const imported = ["makeQuery", ...bindings].join(", ")

  // Pairs, not an object literal: a `__proto__` key would set the prototype.
  const renamed = contract.row.flatMap((field) =>
    field.storageName === undefined ? [] : [[field.storageName, field.name]]
  )

  const lines = [
    `import { Schema } from "effect";`,
    `import { ${imported} } from "@chr33s/effected-reylo/runtime";`,
    ``,
    ...(contract.declarations ?? []).map(printPureDeclaration),
    `export const Input = /* @__PURE__ */ Schema.Struct({ ${printPureFields(contract.input)} });`,
    `export const Row = /* @__PURE__ */ Schema.Struct({ ${printPureFields(contract.row)} });`,
    `export const DeclaredRow = /* @__PURE__ */ Schema.Struct({ ${printPureFields(contract.declared)} });`,
    ``,
    `export default /* @__PURE__ */ makeQuery({`,
    `  name: ${JSON.stringify(name)},`,
    `  identity: ${JSON.stringify(contract.identity)},`,
    `  sql: ${JSON.stringify(contract.sql)},`,
    `  sqlHash: ${JSON.stringify(contract.sqlHash)},`,
    `  contractHash: ${JSON.stringify(contract.contractHash)},`,
    `  cardinality: ${JSON.stringify(contract.cardinality)},`,
    `  order: ${JSON.stringify(contract.order)},`,
    `  dialect: ${JSON.stringify(contract.dialect)},`,
    `  isSingleRead: ${JSON.stringify(isSingleRead(contract.sql, contract.dialect))},`,
    `  input: () => Schema.Struct({ ${printFields(contract.input)} }),`,
    `  row: () => Schema.Struct({ ${printFields(contract.row)} }),`
  ]

  if (contract.program !== undefined) {
    lines.push(`  program: ${JSON.stringify(contract.program)},`)
  }

  if (contract.fresh !== undefined) {
    lines.push(
      freshBinding !== undefined
        ? `  fresh: { query: ${freshBinding}, rows: ${JSON.stringify(contract.fresh.rows)} },`
        : `  fresh: ${JSON.stringify(contract.fresh)},`
    )
  }

  if (contract.integers !== undefined) {
    lines.push(`  integers: ${JSON.stringify(contract.integers)},`)
  }

  if (renamed.length > 0) {
    lines.push(`  rowNames: ${JSON.stringify(renamed)},`)
  }

  if (contract.retryReads !== undefined) {
    lines.push(`  retryReads: ${JSON.stringify(contract.retryReads)},`)
  }

  lines.push(`});`, ``)

  return lines.join("\n")
}

function spanOf(lexed: Lexed | undefined, name: string, source: string) {
  const placeholder = lexed?.placeholders.find((item) => item.name === name)

  if (placeholder === undefined) {
    return { start: 0, length: 1 }
  }

  const written = Buffer.from(source, "utf8")
    .subarray(placeholder.start, placeholder.end)
    .toString("utf8")
    .replace(/\s*::[\s\S]*$/, "")

  return { start: placeholder.start, length: Math.max(1, Buffer.byteLength(written)) }
}

function structuredFieldsOf(type: EngineType | undefined) {
  if (type === undefined) {
    return undefined
  }

  if (type.kind === "struct" && type.label === undefined) {
    return type.fields
  }

  if (
    type.kind === "array" &&
    type.element.type.kind === "struct" &&
    type.element.type.label === undefined
  ) {
    return type.element.type.fields
  }

  return undefined
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}
