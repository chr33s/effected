/**
 * Reylo 0.12 Type Defs types and helpers. Leaf module with no Node imports.
 */
import { Predicate } from "effect"

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<JsonValue>
  | { readonly [key: string]: JsonValue }

/** The engine's canonical JSON Schema of a JSON value. */
export type JsonSchema = boolean | { readonly [key: string]: JsonValue }

export interface BaseType {
  readonly label?: string
  readonly comment?: string
  readonly title?: string
}

export interface Size {
  readonly exact?: number
  readonly min?: number
  readonly max?: number
}

export interface Slot {
  readonly type: EngineType
  readonly nullable?: true
}

export interface Field extends Slot {
  readonly name: string
  readonly optional?: true
  readonly default?: string
  readonly comment?: string
  readonly title?: string
  readonly read_only?: true
  readonly write_only?: true
}

/** A struct's slot for every key `pattern` (ECMA-262 `/u`, unanchored) matches. */
export interface PatternField extends Slot {
  readonly pattern: string
  readonly comment?: string
  readonly title?: string
}

/** Whether a struct field covers a pattern's keys rather than naming one. */
export const isPatternField = (field: Field | PatternField): field is PatternField =>
  "pattern" in field && !("name" in field)

export interface SortKey {
  readonly column: string
  readonly desc?: true
  readonly nulls: "first" | "last"
}

export interface Capabilities {
  readonly tables: Readonly<Record<string, "read" | "readlock" | "write">> | "unknown"
  readonly ddl?: true
  readonly transaction?: true
  readonly session?: true
  readonly external?: true
}

/** One value of an enum, in its type's canonical text, with the name generated code gives it, if any. */
export interface EnumValue {
  readonly value: string
  readonly name?: string
}

export type EngineType =
  | (BaseType & { readonly kind: "boolean" })
  | (BaseType & {
      readonly kind: "integer"
      /** Absent where the source states no width: any whole number. */
      readonly bits?: number
      readonly unsigned?: true
      readonly min?: string
      readonly max?: string
      readonly multiple_of?: string
    })
  | (BaseType & {
      readonly kind: "float"
      readonly exponent_bits: number
      readonly mantissa_bits: number
      readonly infinity?: true
      readonly nan?: true
    })
  | (BaseType & {
      readonly kind: "decimal"
      readonly precision?: number
      readonly min_scale?: number
      readonly max_scale?: number
      readonly infinity?: true
      readonly nan?: true
    })
  | (BaseType & {
      readonly kind: "string"
      readonly size?: Size & { readonly unit?: "code_unit" | "byte" }
      /** ECMA-262 `/u`, matching anywhere in the value unless anchored. */
      readonly pattern?: string
      readonly format?: string
    })
  | (BaseType & { readonly kind: "bytes"; readonly size?: Size })
  | (BaseType & { readonly kind: "uuid"; readonly versions?: ReadonlyArray<number> })
  | (BaseType & {
      readonly kind: "enum"
      readonly type: EngineType
      readonly values: ReadonlyArray<EnumValue>
    })
  | (BaseType & {
      readonly kind: "literal"
      readonly type: EngineType
      readonly value: string
      readonly name?: string
    })
  | (BaseType & { readonly kind: "date"; readonly infinity?: true })
  | (BaseType & { readonly kind: "time"; readonly tick?: string; readonly offset?: true })
  | (BaseType & { readonly kind: "datetime"; readonly tick?: string; readonly infinity?: true })
  | (BaseType & { readonly kind: "instant"; readonly tick?: string; readonly infinity?: true })
  | (BaseType & {
      readonly kind: "zoned_datetime"
      readonly tick?: string
      readonly offset_only?: true
      readonly infinity?: true
    })
  | (BaseType & { readonly kind: "duration"; readonly max?: string; readonly tick?: string })
  | (BaseType & {
      readonly kind: "array"
      readonly element: Slot
      readonly distinct?: true
      readonly size?: Size
    })
  | (BaseType & {
      readonly kind: "tuple"
      readonly elements: ReadonlyArray<Slot>
      readonly optional_elements?: ReadonlyArray<Slot>
      readonly rest?: Slot
    })
  | (BaseType & {
      readonly kind: "struct"
      /** Named fields first, then pattern fields. */
      readonly fields: ReadonlyArray<Field | PatternField>
      readonly extra?: Slot
    })
  | (BaseType & {
      readonly kind: "map"
      readonly key: Slot
      readonly value: Slot
      readonly size?: Size
    })
  | (BaseType & {
      readonly kind: "table"
      readonly cardinality: "one" | "at_most_one" | "many" | "none"
      readonly columns: ReadonlyArray<Field>
      readonly unique?: ReadonlyArray<ReadonlyArray<string>>
      readonly order?: ReadonlyArray<SortKey>
    })
  | (BaseType & {
      readonly kind: "json"
      readonly content?: Slot
      readonly schema?: { readonly $schema: string; readonly [keyword: string]: JsonValue }
    })
  | (BaseType & { readonly kind: "union"; readonly members: ReadonlyArray<EngineType> })
  | (BaseType & { readonly kind: "intersection"; readonly members: ReadonlyArray<EngineType> })
  | (BaseType & {
      readonly kind: "tagged_union"
      readonly alternatives: ReadonlyArray<Slot & { readonly tag: string }>
    })
  | (BaseType & { readonly kind: "range"; readonly subtype: EngineType })
  | (BaseType & { readonly kind: "multirange"; readonly subtype: EngineType })
  | (BaseType & {
      readonly kind: "geometry"
      readonly model?: "planar" | "geodetic"
      readonly srid?: number
      readonly subtype?: string
    })
  | (BaseType & { readonly kind: "xml"; readonly fragment?: boolean })
  | { readonly kind: "null" }
  | (BaseType & { readonly kind: "opaque"; readonly label: string })
  | { readonly kind: "unknown" }
  | { readonly kind: "ref"; readonly ref: string }
  | { readonly kind: "never" }

/**
 * A JSON type's JSON Schema in the engine's canonical form, without `$schema`, restoring `true`
 * and `false` from `{}` and `{ not: {} }`.
 */
export function jsonSchemaOf(type: EngineType): JsonSchema | undefined {
  if (type.kind !== "json" || type.schema === undefined) {
    return undefined
  }
  const { $schema: _, ...keywords } = type.schema
  const keys = Object.keys(keywords)

  if (keys.length === 0) {
    return true
  }

  if (keys.length === 1 && keys[0] === "not" && isEmptyJsonObject(keywords.not)) {
    return false
  }

  return keywords
}

function isEmptyJsonObject(value: JsonValue | undefined): boolean {
  return Predicate.isObject(value) && !Array.isArray(value) && Object.keys(value).length === 0
}

/** A type's name without its schema qualifier: `vector` of `public.vector`, unquoted. */
export function bareName(type: EngineType): string {
  const name = "label" in type ? (type.label ?? "") : ""
  const last = /(?:^|\.)("(?:[^"]|"")*"|[^."]*)$/u.exec(name)?.[1] ?? name

  return last.startsWith('"') ? last.slice(1, -1).replaceAll('""', '"') : last
}

/** Whether a type is a MySQL `SET`. */
export function isMysqlSet(type: EngineType): boolean {
  return type.kind === "array" && type.distinct === true && type.label === "set"
}

/** Replace each domain label with its base type label from `analysis.domains`. */
export function withBases(
  type: EngineType,
  domains: Readonly<Record<string, string>> | undefined
): EngineType {
  if (domains === undefined || Object.keys(domains).length === 0) {
    return type
  }

  const mappedLabel =
    "label" in type && type.label !== undefined && Object.hasOwn(domains, type.label)
      ? domains[type.label]
      : undefined
  // SAFETY: replacing `label` with another string preserves the discriminated union variant.
  const named: EngineType =
    "label" in type && mappedLabel !== undefined ? { ...type, label: mappedLabel } : type

  const slot = <S extends { readonly type: EngineType }>(entry: S): S => ({
    ...entry,
    type: withBases(entry.type, domains)
  })

  switch (named.kind) {
    case "enum":
    case "literal":
      return { ...named, type: withBases(named.type, domains) }
    case "array":
      return { ...named, element: slot(named.element) }
    case "struct":
      return named.extra === undefined
        ? { ...named, fields: named.fields.map(slot) }
        : { ...named, fields: named.fields.map(slot), extra: slot(named.extra) }
    case "table":
      return { ...named, columns: named.columns.map(slot) }
    case "tuple": {
      const tuple: Extract<EngineType, { readonly kind: "tuple" }> = {
        ...named,
        elements: named.elements.map(slot)
      }

      if (named.optional_elements !== undefined) {
        return named.rest !== undefined
          ? {
              ...tuple,
              optional_elements: named.optional_elements.map(slot),
              rest: slot(named.rest)
            }
          : { ...tuple, optional_elements: named.optional_elements.map(slot) }
      }

      return named.rest !== undefined ? { ...tuple, rest: slot(named.rest) } : tuple
    }

    case "json":
      return named.content === undefined ? named : { ...named, content: slot(named.content) }
    case "union":
    case "intersection":
      return { ...named, members: named.members.map((member) => withBases(member, domains)) }
    case "tagged_union":
      return { ...named, alternatives: named.alternatives.map(slot) }
    case "map":
      return { ...named, key: slot(named.key), value: slot(named.value) }
    case "range":
    case "multirange":
      return { ...named, subtype: withBases(named.subtype, domains) }
    default:
      return named
  }
}

/** An analysis's parameters and columns with each domain resolved to its base type. */
export function analysisWithBases<
  A extends {
    readonly params: ReadonlyArray<{ readonly type: EngineType }>
    readonly columns: ReadonlyArray<{ readonly type: EngineType }>
    readonly domains?: Readonly<Record<string, string>>
  }
>(analysis: A): A {
  if (analysis.domains === undefined) {
    return analysis
  }

  return {
    ...analysis,
    params: analysis.params.map((param) => ({
      ...param,
      type: withBases(param.type, analysis.domains)
    })),
    columns: analysis.columns.map((column) => ({
      ...column,
      type: withBases(column.type, analysis.domains)
    }))
  }
}
