import { Data } from "effect"

/**
 * The Effect Schema a contract field emits, as data. Lowering builds it from engine facts; only
 * {@link printSchema} turns it into TypeScript, so comparisons and rewrites never parse text.
 */
export type SchemaIR = Data.TaggedEnum<{
  /** A codec exported by `@chr33s/effected-reylo/runtime`, such as `Integer` or `Text`. */
  Codec: { readonly name: string }
  /** A schema exported by `effect`'s `Schema` namespace. */
  Schema: { readonly name: "Int" | "Boolean" | "Date" | "Unknown" | "Null" }
  /** A schema the module declares itself, such as a repeated-predicate case union. */
  Ref: { readonly identifier: string }
  Literal: { readonly value: LiteralValue }
  Literals: { readonly values: ReadonlyArray<LiteralValue> }
  NullOr: { readonly item: SchemaIR }
  Array: { readonly item: SchemaIR }
  Tuple: { readonly items: ReadonlyArray<SchemaIR> }
  Struct: { readonly fields: ReadonlyArray<SchemaFieldIR> }
  Union: { readonly members: ReadonlyArray<SchemaIR> }
  /** `Json(item)`: JSON text at the boundary, `item` in JavaScript. */
  Json: { readonly item: SchemaIR }
}>

export type LiteralValue = string | number | boolean

export type SchemaFieldIR = {
  readonly name: string
  readonly schema: SchemaIR
  readonly optional?: boolean | undefined
}

export const SchemaIR = Data.taggedEnum<SchemaIR>()

export const codec = (name: string): SchemaIR => SchemaIR.Codec({ name })

export const effectSchema = (
  name: Extract<SchemaIR, { readonly _tag: "Schema" }>["name"]
): SchemaIR => SchemaIR.Schema({ name })

export const nullOr = (item: SchemaIR, nullable = true): SchemaIR =>
  nullable ? SchemaIR.NullOr({ item }) : item

export const arrayOf = (item: SchemaIR): SchemaIR => SchemaIR.Array({ item })

export const json = (item: SchemaIR): SchemaIR => SchemaIR.Json({ item })

export const union = (members: ReadonlyArray<SchemaIR>): SchemaIR => SchemaIR.Union({ members })

export const struct = (fields: ReadonlyArray<SchemaFieldIR>): SchemaIR =>
  SchemaIR.Struct({ fields })

/** The schema without a top-level `NullOr`, when it has one. */
export function nonNull(schema: SchemaIR): SchemaIR | undefined {
  return SchemaIR.$is("NullOr")(schema) ? schema.item : undefined
}

export function sameSchema(left: SchemaIR, right: SchemaIR): boolean {
  return printSchema(left) === printSchema(right)
}

/** Whether `wider` is `narrower` itself or `narrower` made nullable. */
export function admits(wider: SchemaIR, narrower: SchemaIR): boolean {
  const inner = nonNull(wider)

  return sameSchema(wider, narrower) || (inner !== undefined && sameSchema(inner, narrower))
}

/** TypeScript for the schema, against `Schema` from `effect` and the runtime's codecs. */
export const printSchema: (schema: SchemaIR) => string = SchemaIR.$match({
  Codec: ({ name }) => name,
  Schema: ({ name }) => `Schema.${name}`,
  Ref: ({ identifier }) => identifier,
  Literal: ({ value }) => `Schema.Literal(${JSON.stringify(value)})`,
  Literals: ({ values }) =>
    `Schema.Literals([${values.map((value) => JSON.stringify(value)).join(", ")}])`,
  NullOr: ({ item }) => `Schema.NullOr(${printSchema(item)})`,
  Array: ({ item }) => `Schema.Array(${printSchema(item)})`,
  Tuple: ({ items }) => `Schema.Tuple([${items.map(printSchema).join(", ")}])`,
  Struct: ({ fields }) =>
    fields.length === 0 ? "Schema.Struct({})" : `Schema.Struct({ ${printFields(fields)} })`,
  Union: ({ members }) => `Schema.Union([${members.map(printSchema).join(", ")}])`,
  Json: ({ item }) => `Json(${printSchema(item)})`
})

/** `name: schema` pairs, for a struct body or a module's `Input` and `Row`. */
export function printFields(fields: ReadonlyArray<SchemaFieldIR>): string {
  return fields.map((field) => `${schemaIdent(field.name)}: ${printField(field)}`).join(", ")
}

/** The field's schema, wrapped in `Schema.optionalKey` when the key may be absent. */
export function printField(field: SchemaFieldIR): string {
  const printed = printSchema(field.schema)

  return field.optional === true ? `Schema.optionalKey(${printed})` : printed
}

/** TypeScript for the schema with `/* @__PURE__ *\/` on every call so bundlers can tree-shake unused exports. */
export const printPureSchema: (schema: SchemaIR) => string = SchemaIR.$match({
  Codec: ({ name }) => name,
  Schema: ({ name }) => `Schema.${name}`,
  Ref: ({ identifier }) => identifier,
  Literal: ({ value }) => `/* @__PURE__ */ Schema.Literal(${JSON.stringify(value)})`,
  Literals: ({ values }) =>
    `/* @__PURE__ */ Schema.Literals([${values.map((value) => JSON.stringify(value)).join(", ")}])`,
  NullOr: ({ item }) => `/* @__PURE__ */ Schema.NullOr(${printPureSchema(item)})`,
  Array: ({ item }) => `/* @__PURE__ */ Schema.Array(${printPureSchema(item)})`,
  Tuple: ({ items }) => `/* @__PURE__ */ Schema.Tuple([${items.map(printPureSchema).join(", ")}])`,
  Struct: ({ fields }) =>
    fields.length === 0
      ? "/* @__PURE__ */ Schema.Struct({})"
      : `/* @__PURE__ */ Schema.Struct({ ${printPureFields(fields)} })`,
  Union: ({ members }) =>
    `/* @__PURE__ */ Schema.Union([${members.map(printPureSchema).join(", ")}])`,
  Json: ({ item }) => `/* @__PURE__ */ Json(${printPureSchema(item)})`
})

/** `name: schema` pairs with `/* @__PURE__ *\/` call annotations. */
export function printPureFields(fields: ReadonlyArray<SchemaFieldIR>): string {
  return fields.map((field) => `${schemaIdent(field.name)}: ${printPureField(field)}`).join(", ")
}

/** The field's schema with `/* @__PURE__ *\/` call annotations. */
export function printPureField(field: SchemaFieldIR): string {
  const printed = printPureSchema(field.schema)

  return field.optional === true ? `/* @__PURE__ */ Schema.optionalKey(${printed})` : printed
}

const none = (): Array<string> => []

/** Runtime codecs the schema names, in the order they appear (repeats kept). */
export const schemaBindings: (schema: SchemaIR) => Array<string> = SchemaIR.$match({
  Codec: ({ name }) => [name],
  Schema: none,
  Ref: none,
  Literal: none,
  Literals: none,
  NullOr: ({ item }) => schemaBindings(item),
  Array: ({ item }) => schemaBindings(item),
  Json: ({ item }) => ["Json", ...schemaBindings(item)],
  Tuple: ({ items }) => items.flatMap(schemaBindings),
  Union: ({ members }) => members.flatMap(schemaBindings),
  Struct: ({ fields }) => fields.flatMap((field) => schemaBindings(field.schema))
})

/** Identifier text for an emitted schema field. Reserved or odd names are quoted. */
export function schemaIdent(name: string): string {
  if (name === "__proto__") {
    return '["__proto__"]'
  }

  return /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name)
}
