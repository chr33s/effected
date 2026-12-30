import { Effect } from "effect"
import type { Session } from "./analysis.ts"
import {
  analyzeContract,
  sha256,
  TARGET,
  withEntry,
  hashedField,
  printDeclaration
} from "./emit-contract.ts"
import type { Contract, Declaration, Field, SeenEntry } from "./emit-contract.ts"
import {
  admits,
  arrayOf,
  sameSchema,
  schemaBindings,
  struct,
  union,
  SchemaIR
} from "./schema-ir.ts"
import { bindingScope, repeatedLocation, repeatedSamples } from "./repeated-sql.ts"
import type { RepeatedSql, SourcePart } from "./repeated-sql.ts"
import { sqlTokens } from "./sql-tokens.ts"
import type { SqlDialect } from "./sql-tokens.ts"

const reject = (message: string, start = 0, length = 1) => ({
  ok: false as const,
  diagnostics: [{ message, start, length, code: 30 }]
})

const tokens = (sql: string, dialect: SqlDialect) =>
  JSON.stringify([...sqlTokens(sql, dialect)].map((token) => token.text))

const compatible = (left: SchemaIR, right: SchemaIR) => admits(left, right) || admits(right, left)

/** The stricter (non-nullable) one of two compatible parameter schemas. */
const narrower = (left: SchemaIR, right: SchemaIR) => (admits(left, right) ? right : left)

/** Each expression case is analyzed in its query context and doubled to prove boolean closure. */
export const repeatedContract = (query: RepeatedSql, owned: Session) =>
  withEntry((seen) => checkRepeated(query, owned, seen))

const checkRepeated = Effect.fn("Emit.repeatedContract")(function* (
  query: RepeatedSql,
  owned: Session,
  seen: SeenEntry
) {
  const dialect = owned.project.dialect

  if (dialect !== "postgres" && dialect !== "sqlite") {
    return reject("Repeated expressions require Postgres or SQLite")
  }
  const expanded = repeatedSamples(query, dialect)

  if (!expanded.ok) {
    return expanded
  }
  const checked: Array<Contract> = []
  const fields = new Map<string, Map<string, Field>>()

  for (const sample of expanded.samples) {
    const mapped = yield* analyzeContract(sample.sql, owned)
    seen.entry = mapped.entry ?? seen.entry

    if (!mapped.ok) {
      return {
        ok: false as const,
        diagnostics: mapped.diagnostics.map((diagnostic) => repeatedLocation(sample, diagnostic))
      }
    }

    // Runtime expands only these checked scalar bindings. Native structural lowering needs a separate program instruction.
    if (tokens(mapped.value.sql, dialect) !== tokens(sample.positional, dialect)) {
      return reject(
        "Repeated expressions do not support SQL requiring structural parameter rewrites"
      )
    }
    checked.push(mapped.value)
    const byAlias = new Map(mapped.value.input.map((field) => [field.name, field]))

    if (
      byAlias.size !== sample.bindings.length ||
      [...byAlias.keys()].some(
        (alias) => !sample.bindings.some((binding) => binding.alias === alias)
      )
    ) {
      return reject("Repeated expressions require authored :name bindings for every parameter")
    }

    for (const binding of sample.bindings) {
      const field = byAlias.get(binding.alias)

      if (!field) {
        return reject(
          `Missing analyzed expression parameter: ${binding.name}`,
          binding.start,
          binding.end - binding.start
        )
      }
      const scope = fields.get(binding.scope) ?? new Map<string, Field>()
      const previous = scope.get(binding.name)

      if (previous && !compatible(previous.schema, field.schema)) {
        return reject(
          `Expression parameter :${binding.name} has incompatible storage types in its query contexts`,
          binding.start,
          binding.end - binding.start
        )
      }
      scope.set(binding.name, {
        ...field,
        name: binding.name,
        schema: previous ? narrower(field.schema, previous.schema) : field.schema,
        optional: previous
          ? previous.optional === true && field.optional === true
            ? true
            : undefined
          : field.optional
      })
      fields.set(binding.scope, scope)
    }
  }

  const full = checked[1]

  if (full === undefined) {
    return reject("Repeated expression analysis produced no full sample")
  }
  const row = full.row.map((field) => ({ ...field }))
  const declaredRow = full.declared.map((field) => ({ ...field }))

  for (const contract of checked) {
    if (contract.row.length !== row.length) {
      return reject("Repeated expressions must retain a consistent result shape")
    }

    for (const [index, field] of contract.declared.entries()) {
      const currentDeclared = declaredRow[index]

      if (currentDeclared !== undefined && admits(field.schema, currentDeclared.schema)) {
        declaredRow[index] = field
      }
    }

    for (const [index, field] of contract.row.entries()) {
      const previous = row[index]

      if (previous === undefined) {
        return reject("Repeated expressions must retain consistent result columns")
      }

      if (field.name !== previous.name || field.storageName !== previous.storageName) {
        return reject("Repeated expressions must retain consistent result columns")
      }

      if (!compatible(field.schema, previous.schema)) {
        return reject(
          `Result column ${field.name} has incompatible expression-dependent storage types`
        )
      }

      if (!sameSchema(field.schema, previous.schema) && admits(field.schema, previous.schema)) {
        row[index] = field
      }
    }
  }

  const cardinalities = new Set(checked.map((contract) => contract.cardinality))

  if (cardinalities.has("none") && cardinalities.size > 1) {
    return reject("Repeated expressions cannot change whether a statement returns rows")
  }

  const cardinality = cardinalities.has("many")
    ? "many"
    : cardinalities.has("maybeOne")
      ? "maybeOne"
      : full.cardinality

  const groups = new Map(
    query.groups.map((group, index) => [
      group.name,
      { ...group, identifier: `__ReyloGroup${index}` }
    ])
  )

  const declarations: Array<Declaration> = []
  const declared = new Set<string>()
  const allBindings = new Set<string>()

  const inputFieldsFor = (parts: ReadonlyArray<SourcePart>, scope: string): Array<Field> => {
    const inputFields = new Map(fields.get(scope))

    for (const part of parts) {
      if (!("repeat" in part)) {
        continue
      }
      const group = groups.get(part.group)

      if (!group) {
        continue
      }
      declare(group.name)
      inputFields.set(part.repeat, {
        name: part.repeat,
        schema: arrayOf(SchemaIR.Ref({ identifier: group.identifier }))
      })
    }

    for (const field of inputFields.values()) {
      for (const binding of schemaBindings(field.schema)) {
        allBindings.add(binding)
      }
    }

    return [...inputFields.values()]
  }

  const declare = (name: string) => {
    if (declared.has(name)) {
      return
    }
    const group = groups.get(name)

    if (!group) {
      return
    }

    const cases = group.cases.map((branch) => {
      const branchFields = inputFieldsFor(branch.parts, bindingScope(name, branch.tag))

      return struct([
        { name: "_tag", schema: SchemaIR.Literal({ value: branch.tag }) },
        ...branchFields.map((field) => ({
          name: field.name,
          schema: field.schema,
          optional: field.optional === true
        }))
      ])
    })

    const singleCase = cases.length === 1 ? cases[0] : undefined

    declarations.push({
      identifier: group.identifier,
      schema: singleCase ?? union(cases)
    })
    declared.add(name)
  }

  const input = inputFieldsFor(query.root, bindingScope())

  const identity = sha256(query.source)

  const contractHash = sha256(
    JSON.stringify({
      target: TARGET,
      identity,
      program: query.program,
      // Every input field once carried every binding the module imports.
      input: input.map((field) => hashedField(field, [...allBindings])),
      row: row.map((field) => hashedField(field)),
      declarations: declarations.map(printDeclaration),
      cardinality,
      integers: full.integers,
      postgresNumbers: owned.project.postgresNumbers,
      retryReads: full.retryReads
    })
  )

  return {
    ok: true as const,
    value: {
      ...full,
      identity,
      contractHash,
      cardinality,
      input,
      row,
      declared: declaredRow,
      order: input.map((field) => field.name),
      program: query.program,
      declarations
    } satisfies Contract
  }
})
