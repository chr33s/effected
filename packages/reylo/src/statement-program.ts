import { Predicate } from "effect"

/** Encoded values the SQL execution boundary accepts. */
export type StatementValue =
  | string
  | number
  | bigint
  | boolean
  | Date
  | Uint8Array
  | ArrayBuffer
  | null
  | undefined
  | ReadonlyArray<StatementValue>
  | StatementRecord

export interface StatementRecord {
  readonly [column: string]: StatementValue
}

/**
 * Whether a record carries a key an `@effect/sql-*` driver brands its own objects with, such as
 * sql-pg's typed `Parameter`. The brand is a plain string, so parsed JSON can forge one and pick
 * the parameter's OID and codec.
 */
export const hasDriverBrand = (value: object): boolean =>
  Object.keys(value).some((key) => key.startsWith("~@effect/sql"))

const isList = (value: StatementValue): value is ReadonlyArray<StatementValue> =>
  Array.isArray(value)

const isRecord = (value: StatementValue): value is StatementRecord =>
  Predicate.isReadonlyObject(value) &&
  !isList(value) &&
  !(value instanceof Date) &&
  !(value instanceof Uint8Array) &&
  !(value instanceof ArrayBuffer)

/** A checked statement assembled only from authored SQL and encoded parameter values. */
export type StatementProgram = {
  readonly root: ReadonlyArray<StatementPart>
  readonly groups: ReadonlyArray<ExpressionGroup>
}

export type StatementPart =
  | string
  | { readonly parameter: string }
  | { readonly in: { readonly column: string; readonly parameter: string } }
  | { readonly repeat: string; readonly group: string; readonly join: "AND" | "OR" }

export type ExpressionGroup = {
  readonly name: string
  readonly cases: ReadonlyArray<{
    readonly tag: string
    readonly parts: ReadonlyArray<StatementPart>
  }>
}

/** Compile a previously checked program; input values can never become statement text. */
export const statementCompiler = (
  program: StatementProgram,
  dialect: "postgres" | "sqlite" = "postgres"
) => {
  const groups = new Map(program.groups.map((group) => [group.name, group]))
  const active = new Set<string>()
  const visited = new Set<string>()

  const verify = (parts: ReadonlyArray<StatementPart>) => {
    for (const part of parts) {
      if (Predicate.isString(part) || "parameter" in part) {
        continue
      }

      if ("in" in part) {
        if (!/^[A-Za-z_]\w*$/u.test(part.in.column)) {
          throw new Error("Invalid checked IN column")
        }
        continue
      }

      if (part.join !== "AND" && part.join !== "OR") {
        throw new Error("Invalid checked expression join")
      }

      const group = groups.get(part.group)

      if (!group) {
        throw new Error(`Missing checked expression group: ${part.group}`)
      }

      if (active.has(group.name)) {
        throw new Error(`Cyclic checked expression group: ${group.name}`)
      }

      if (new Set(group.cases.map((branch) => branch.tag)).size !== group.cases.length) {
        throw new Error(`Duplicate checked expression case: ${group.name}`)
      }

      if (visited.has(group.name)) {
        continue
      }
      active.add(group.name)

      for (const branch of group.cases) {
        verify(branch.parts)
      }
      active.delete(group.name)
      visited.add(group.name)
    }
  }

  if (groups.size !== program.groups.length) {
    throw new Error("Duplicate checked expression group")
  }
  verify(program.root)

  return (input: StatementRecord) => {
    const text: Array<string> = []
    const parameters: Array<StatementValue> = []

    const append = (parts: ReadonlyArray<StatementPart>, scope: StatementRecord) => {
      for (const part of parts) {
        if (Predicate.isString(part)) {
          text.push(part)
        } else if ("parameter" in part) {
          if (!Object.hasOwn(scope, part.parameter)) {
            throw new Error(`Missing encoded SQL parameter: ${part.parameter}`)
          }
          parameters.push(scope[part.parameter])
          text.push(dialect === "sqlite" ? "?" : `$${parameters.length}`)
        } else if ("in" in part) {
          if (!Object.hasOwn(scope, part.in.parameter)) {
            throw new Error(`Missing encoded SQL parameter: ${part.in.parameter}`)
          }
          const values = scope[part.in.parameter]

          if (!isList(values)) {
            throw new Error(`Expected checked IN argument list: ${part.in.parameter}`)
          }

          // Spaced, so the predicate never joins a neighbouring keyword or number.
          if (!values.length) {
            text.push(" 1=0 ")
          } else {
            text.push(` ${part.in.column} IN (`)

            for (const [index, value] of values.entries()) {
              if (index) {
                text.push(",")
              }
              parameters.push(value)
              text.push(dialect === "sqlite" ? "?" : `$${parameters.length}`)
            }

            text.push(") ")
          }
        } else {
          if (!Object.hasOwn(scope, part.repeat)) {
            throw new Error(`Missing encoded expression list: ${part.repeat}`)
          }
          const values = scope[part.repeat]

          if (!isList(values)) {
            throw new Error(`Expected encoded expression list: ${part.repeat}`)
          }
          const group = groups.get(part.group)

          if (!group) {
            throw new Error(`Missing checked expression group: ${part.group}`)
          }
          text.push("(")

          if (!values.length) {
            text.push(part.join === "AND" ? "TRUE" : "FALSE")
          }

          for (const [index, value] of values.entries()) {
            if (!isRecord(value)) {
              throw new Error(`Expected encoded expression record: ${part.repeat}`)
            }
            if (!Object.hasOwn(value, "_tag")) {
              throw new Error("Unknown checked expression case")
            }
            const tag = value._tag
            const branch = group.cases.find((candidate) => candidate.tag === tag)

            if (!branch) {
              throw new Error("Unknown checked expression case")
            }

            if (index) {
              text.push(`\n${part.join}\n`)
            }
            text.push("(")
            append(branch.parts, value)
            text.push("\n)")
          }

          text.push("\n)")
        }
      }
    }

    append(program.root, input)

    return { text: text.join(""), parameters }
  }
}
