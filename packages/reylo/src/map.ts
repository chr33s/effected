import { Predicate } from "effect"
import type { StorageKind } from "./storage.ts"
import { bareName, isPatternField, jsonSchemaOf } from "./reylo.ts"
import type { EngineType, JsonSchema } from "./reylo.ts"
import { isMysqlSet } from "./reylo-types.ts"
import type { Field } from "./reylo-types.ts"
import { arrayOf, codec, effectSchema, json, nullOr, struct, union, SchemaIR } from "./schema-ir.ts"
import type { SchemaFieldIR } from "./schema-ir.ts"

export { schemaIdent } from "./schema-ir.ts"

export type StorageMapping =
  | { readonly ok: true; readonly storage: StorageKind }
  | { readonly ok: false; readonly reason: string }

export type SchemaMapping =
  | { readonly ok: true; readonly schema: SchemaIR }
  | { readonly ok: false; readonly reason: string }

export type SqlDialect = "sqlite" | "postgres" | "mysql"

/** Callers set `dialect`, `role`, and `jsonText`; {@link forChild} fills `insideJson`. */
export type Emit = {
  readonly dialect: SqlDialect
  /** A column uses the driver's result codec. A parameter uses the bind codec. */
  readonly role: "column" | "parameter"
  /** Inside JSON, whether parsed by the driver or by `Json()`. */
  readonly insideJson: boolean
  /**
   * Bind a Postgres or MySQL `json` / `rows` parameter as JSON text.
   * Those drivers already parse JSON results, so columns leave this false.
   */
  readonly jsonText: boolean
  /** SQLite INTEGER as `bigint`, or as a safe-integer `number` for D1 and Durable Objects. */
  readonly integers: "bigint" | "number"
  /** Match applications whose PostgreSQL int8/numeric driver codecs return numbers. */
  readonly postgresNumbers?: "number" | undefined
}

const SQLITE_COLUMN: Emit = {
  dialect: "sqlite",
  role: "column",
  insideJson: false,
  jsonText: false,
  integers: "bigint"
}

/** Defaults to a SQLite column. */
export function emitContext(over: Partial<Emit> = {}): Emit {
  return { ...SQLITE_COLUMN, ...over }
}

type Expr = SchemaIR

type ColumnDialect = Exclude<SqlDialect, "sqlite">

type StructField = {
  readonly name: string
  readonly type: EngineType
  readonly nullable?: boolean
  readonly optional?: boolean
}

const INT: Expr = effectSchema("Int")
const INTEGER: Expr = codec("Integer")
const REAL: Expr = codec("Real")
const TEXT: Expr = codec("Text")
const BLOB: Expr = codec("Blob")
const BOOLEAN: Expr = effectSchema("Boolean")
const DATE: Expr = effectSchema("Date")
const UNKNOWN: Expr = effectSchema("Unknown")
const INSTANT: Expr = codec("Instant")
const BOOL: Expr = codec("Bool")
const JSON_BOOL: Expr = codec("JsonBool")
const JSON_INTEGER: Expr = codec("JsonInteger")
const MYSQL_BIGINT: Expr = codec("MysqlBigInt")
const POSTGRES_TIME: Expr = codec("PostgresTime")
const DYNAMIC: Expr = codec("Dynamic")
const SAFE_INTEGER: Expr = codec("SafeInteger")
const SAFE_DYNAMIC: Expr = codec("SafeDynamic")

/** Bind codecs for opaque types that differ from the result table. */
const OPAQUE_PARAMETER_CODEC: Partial<Record<ColumnDialect, Readonly<Record<string, Expr>>>> = {
  postgres: { tid: TEXT }
}

/** Casts that replace the analyzed type, including `datetime` on Postgres and `timestamptz` on MySQL. */
const CAST: Record<SqlDialect, Readonly<Record<string, Expr>>> = {
  sqlite: {
    date: INSTANT,
    datetime: INSTANT,
    timestamp: INSTANT,
    timestamptz: INSTANT,
    bool: BOOL,
    boolean: BOOL
  },
  postgres: {
    date: TEXT,
    datetime: INSTANT,
    timestamp: DATE,
    timestamptz: DATE,
    time: POSTGRES_TIME,
    timetz: TEXT,
    bool: BOOLEAN,
    boolean: BOOLEAN
  },
  mysql: {
    date: DATE,
    datetime: DATE,
    timestamp: DATE,
    timestamptz: DATE,
    bool: JSON_BOOL,
    boolean: JSON_BOOL
  }
}

const BINDING: Readonly<Record<StorageKind, string>> = {
  integer: "Integer",
  real: "Real",
  text: "Text",
  blob: "Blob",
  integerOrReal: "IntegerOrReal",
  numeric: "Numeric",
  dynamic: "Dynamic",
  bool: "Bool",
  instant: "Instant"
}

const JSON_BINDING: Partial<Readonly<Record<StorageKind, string>>> = {
  integer: "JsonInteger",
  bool: "JsonBool"
}

/** `integers: number`: the driver returns and binds INTEGER as a number, in and out of JSON. */
const NUMBER_BINDING: Partial<Readonly<Record<StorageKind, string>>> = {
  integer: "SafeInteger",
  blob: "SafeBlob",
  integerOrReal: "SafeReal",
  numeric: "SafeNumeric",
  dynamic: "SafeDynamic",
  bool: "JsonBool"
}

const SQLITE_LABEL = {
  integer: "integer",
  int: "integer",
  int2: "integer",
  int4: "integer",
  int8: "integer",
  bigint: "integer",
  real: "real",
  float: "real",
  float4: "real",
  float8: "real",
  double: "real",
  text: "text",
  varchar: "text",
  char: "text",
  clob: "text",
  string: "text",
  blob: "blob",
  bytea: "blob",
  numeric: "numeric",
  decimal: "numeric",
  bool: "bool",
  boolean: "bool",
  date: "instant",
  datetime: "instant",
  timestamp: "instant",
  timestamptz: "instant"
} satisfies Readonly<Record<string, StorageKind>>

/** Map one Type Descriptor onto a SQLite storage class; structured kinds go to {@link schemaOf}. */
export function storageOf(type: EngineType): StorageMapping {
  const label = bareName(type).toLowerCase()

  if (
    label !== "" &&
    (type.kind === "union" ||
      type.kind === "integer" ||
      type.kind === "float" ||
      type.kind === "decimal" ||
      type.kind === "string" ||
      type.kind === "bytes" ||
      type.kind === "boolean") &&
    isKey(SQLITE_LABEL, label)
  ) {
    return { ok: true, storage: SQLITE_LABEL[label] }
  }

  switch (type.kind) {
    case "unknown":
      return { ok: true, storage: "dynamic" }
    case "boolean":
      return { ok: true, storage: "bool" }
    case "integer":
      return { ok: true, storage: "integer" }
    case "float":
      return { ok: true, storage: "real" }
    case "decimal":
      return { ok: true, storage: "numeric" }
    case "string":
    case "uuid":
    case "time":
    case "duration":
    case "zoned_datetime":
    case "xml":
      return { ok: true, storage: "text" }
    case "bytes":
      return { ok: true, storage: "blob" }
    case "date":
    case "datetime":
    case "instant":
      return { ok: true, storage: "instant" }
    case "union": {
      if (type.members.length === 0) {
        return { ok: false, reason: "the analyzer reported an empty union" }
      }

      const mapped: Array<StorageKind> = []

      for (const member of type.members) {
        const inner = storageOf(member)

        if (!inner.ok) {
          return inner
        }
        mapped.push(inner.storage)
      }

      const combined = combine(mapped)

      if (combined === undefined) {
        return {
          ok: false,
          reason: `SQLite union has no established storage representation`
        }
      }

      return { ok: true, storage: combined }
    }

    default:
      return { ok: false, reason: `${type.kind} results are not a single storage class` }
  }
}

function combine(parts: ReadonlyArray<StorageKind>): StorageKind | undefined {
  const set = new Set(parts)

  if (set.size === 1) {
    return parts[0]
  }
  const kinds = [...set]
  const only = (...allowed: ReadonlyArray<StorageKind>) =>
    kinds.every((kind) => allowed.includes(kind))

  if (only("integer", "real", "integerOrReal")) {
    return "integerOrReal"
  }

  if (only("integer", "real", "integerOrReal", "text", "numeric")) {
    return "numeric"
  }

  if (only("integer", "real", "integerOrReal", "text", "numeric", "blob", "dynamic")) {
    return "dynamic"
  }

  return undefined
}

/** Schema expression emitted for a SQLite column or parameter, plus the binding it needs. */
function schemaExpr(storage: StorageKind, nullable: boolean, emit: Emit): SchemaMapping {
  if (emit.insideJson && storage === "blob") {
    return withNull(TEXT, nullable)
  }

  const binding =
    (emit.integers === "number" ? NUMBER_BINDING[storage] : undefined) ??
    (emit.insideJson ? JSON_BINDING[storage] : undefined) ??
    BINDING[storage]

  return withNull(codec(binding), nullable)
}

export function schemaOf(
  type: EngineType,
  nullable: boolean,
  emit: Emit = SQLITE_COLUMN
): SchemaMapping {
  if (
    emit.dialect === "sqlite" &&
    (type.kind === "boolean" ||
      type.kind === "integer" ||
      type.kind === "float" ||
      type.kind === "decimal" ||
      type.kind === "string" ||
      type.kind === "bytes" ||
      type.kind === "date" ||
      type.kind === "time" ||
      type.kind === "datetime" ||
      type.kind === "instant" ||
      type.kind === "uuid" ||
      type.kind === "duration" ||
      type.kind === "zoned_datetime" ||
      type.kind === "xml")
  ) {
    const storage = storageOf(type)

    if (!storage.ok) {
      return storage
    }

    return schemaExpr(storage.storage, nullable, emit)
  }

  switch (type.kind) {
    case "boolean":
      return booleanExpr(nullable, emit)
    case "integer":
      return integerExpr(type, nullable, emit)
    case "float":
      return floatExpr(nullable, emit)
    case "decimal":
      return decimalExpr(nullable, emit)
    case "string":
    case "uuid":
    case "duration":
    case "zoned_datetime":
    case "xml":
      return textExpr(nullable, emit)
    case "bytes":
      return bytesExpr(nullable, emit)
    case "date":
      return dateExpr(nullable, emit)
    case "time":
      return timeExpr(type, nullable, emit)
    case "datetime":
    case "instant":
      return datetimeExpr(nullable, emit)
    case "null":
      return { ok: true, schema: effectSchema("Null") }
    case "unknown":
      return withNull(dynamicOf(emit), nullable)
    case "enum":
      return enumExpr(type, nullable, emit)
    case "literal":
      return literalExpr(type, nullable, emit)
    case "array":
      return arrayExpr(type, nullable, emit)
    case "tuple":
      return tupleExpr(type, nullable, emit)
    case "struct":
      return structKindExpr(type, nullable, emit)
    case "json":
      return jsonKindExpr(type, nullable, emit)
    case "union":
      return unionTypeExpr(type, nullable, emit)
    case "opaque":
      return opaqueExpr(type, nullable, emit)
    case "map":
    case "table":
    case "intersection":
    case "tagged_union":
    case "range":
    case "multirange":
    case "geometry":
      return { ok: false, reason: `${type.kind} results have no storage representation` }
    case "ref":
      return { ok: false, reason: `named type \`${type.ref}\` has no storage representation` }
    case "never":
      return { ok: false, reason: "the type holds no value" }
  }
}

/** A parameter cast this target knows replaces the analyzed type; other casts keep it. */
export function applyCast(
  mapped: SchemaMapping,
  cast: string | undefined,
  nullable: boolean,
  dialect: SqlDialect,
  integers: Emit["integers"] = "bigint"
): SchemaMapping {
  if (!mapped.ok || cast === undefined) {
    return mapped
  }
  const replacement = isKey(CAST[dialect], cast) ? CAST[dialect][cast] : undefined

  if (replacement === undefined) {
    return mapped
  }

  // `Bool` encodes 1n or 0n, which a number-integer driver cannot bind.
  return withNull(replacement === BOOL && integers === "number" ? JSON_BOOL : replacement, nullable)
}

function booleanExpr(nullable: boolean, emit: Emit): SchemaMapping {
  if (emit.dialect === "sqlite") {
    return schemaExpr("bool", nullable, emit)
  }

  if (emit.dialect === "postgres") {
    return withNull(BOOLEAN, nullable)
  }

  return withNull(JSON_BOOL, nullable)
}

function integerExpr(
  type: Extract<EngineType, { kind: "integer" }>,
  nullable: boolean,
  emit: Emit
): SchemaMapping {
  if (emit.dialect === "sqlite") {
    return schemaExpr("integer", nullable, emit)
  }

  if (type.bits !== undefined && type.bits <= 32) {
    return withNull(INT, nullable)
  }

  if (emit.insideJson && emit.role === "column") {
    return withNull(INT, nullable)
  }

  if (emit.dialect === "postgres") {
    if (emit.postgresNumbers === "number" && emit.role === "column") {
      return withNull(SAFE_INTEGER, nullable)
    }

    return withNull(INTEGER, nullable)
  }

  return withNull(type.unsigned === true ? codec("MysqlUnsignedBigInt") : MYSQL_BIGINT, nullable)
}

function floatExpr(nullable: boolean, emit: Emit): SchemaMapping {
  if (emit.dialect === "sqlite") {
    return schemaExpr("real", nullable, emit)
  }

  return withNull(REAL, nullable)
}

function decimalExpr(nullable: boolean, emit: Emit): SchemaMapping {
  if (emit.dialect === "sqlite") {
    return schemaExpr("numeric", nullable, emit)
  }

  if (emit.insideJson && emit.role === "column") {
    return withNull(REAL, nullable)
  }

  if (emit.dialect === "postgres" && emit.postgresNumbers === "number" && emit.role === "column") {
    return withNull(codec("PostgresNumeric"), nullable)
  }

  return withNull(TEXT, nullable)
}

function textExpr(nullable: boolean, emit: Emit): SchemaMapping {
  if (emit.dialect === "sqlite") {
    return schemaExpr("text", nullable, emit)
  }

  return withNull(TEXT, nullable)
}

function bytesExpr(nullable: boolean, emit: Emit): SchemaMapping {
  if (emit.dialect === "postgres" && emit.insideJson) {
    return withNull(emit.role === "parameter" ? codec("PostgresBytea") : TEXT, nullable)
  }

  if (emit.insideJson) {
    return withNull(TEXT, nullable)
  }

  if (emit.dialect === "sqlite") {
    return schemaExpr("blob", nullable, emit)
  }

  return withNull(BLOB, nullable)
}

function dateExpr(nullable: boolean, emit: Emit): SchemaMapping {
  if (emit.dialect === "sqlite") {
    return schemaExpr("instant", nullable, emit)
  }

  if (emit.dialect === "postgres") {
    return withNull(TEXT, nullable)
  }

  return withNull(emit.insideJson && emit.role === "column" ? TEXT : DATE, nullable)
}

function timeExpr(
  type: Extract<EngineType, { kind: "time" }>,
  nullable: boolean,
  emit: Emit
): SchemaMapping {
  if (emit.dialect === "sqlite") {
    return schemaExpr("text", nullable, emit)
  }

  if (emit.dialect === "mysql") {
    return withNull(TEXT, nullable)
  }

  if (type.offset === true) {
    return withNull(TEXT, nullable)
  }

  if (emit.insideJson && emit.role === "column") {
    return withNull(TEXT, nullable)
  }

  if (emit.role === "parameter") {
    return withNull(POSTGRES_TIME, nullable)
  }

  return withNull(INTEGER, nullable)
}

function datetimeExpr(nullable: boolean, emit: Emit): SchemaMapping {
  if (emit.dialect === "sqlite") {
    return schemaExpr("instant", nullable, emit)
  }

  if (emit.insideJson && emit.role === "column") {
    return withNull(TEXT, nullable)
  }

  return withNull(DATE, nullable)
}

function enumExpr(
  type: Extract<EngineType, { kind: "enum" }>,
  nullable: boolean,
  emit: Emit
): SchemaMapping {
  if (type.values.length === 0) {
    return { ok: false, reason: "the enum has no labels" }
  }

  // String enums (CREATE TYPE ... AS ENUM, MySQL ENUM, string literals) map to Schema.Literals.
  // Non-text constant enums (e.g. integer or boolean constants) keep their storage codec.
  if (type.type.kind === "string") {
    return withNull(SchemaIR.Literals({ values: type.values.map(({ value }) => value) }), nullable)
  }

  return schemaOf(type.type, nullable, emit)
}

/** One constant value: a string maps to its literal, as an enum of one value did before 0.12. */
function literalExpr(
  type: Extract<EngineType, { kind: "literal" }>,
  nullable: boolean,
  emit: Emit
): SchemaMapping {
  return enumExpr(
    {
      kind: "enum",
      type: type.type,
      values: [
        type.name === undefined ? { value: type.value } : { value: type.value, name: type.name }
      ]
    },
    nullable,
    emit
  )
}

function opaqueExpr(
  type: Extract<EngineType, { kind: "opaque" }>,
  nullable: boolean,
  emit: Emit
): SchemaMapping {
  const name = bareName(type)

  if (emit.dialect !== "sqlite" && emit.role === "parameter") {
    const overrides = OPAQUE_PARAMETER_CODEC[emit.dialect]
    const override = overrides !== undefined && isKey(overrides, name) ? overrides[name] : undefined

    if (override !== undefined) {
      return withNull(override, nullable)
    }
  }

  return {
    ok: false,
    reason: `${emit.dialect} type \`${type.label}\` has no established storage representation`
  }
}

function unionTypeExpr(
  type: Extract<EngineType, { kind: "union" }>,
  nullable: boolean,
  emit: Emit
): SchemaMapping {
  if (type.members.length === 0) {
    return { ok: false, reason: "the union has no members" }
  }

  if (emit.dialect === "sqlite") {
    const storage = storageOf(type)

    if (storage.ok) {
      return schemaExpr(storage.storage, nullable, emit)
    }
  }

  const mapped: Array<Expr> = []

  for (const member of type.members) {
    const inner = schemaOf(member, false, emit)

    if (!inner.ok) {
      return inner
    }
    mapped.push(inner.schema)
  }

  const single = mapped.length === 1 ? mapped[0] : undefined

  return withNull(single ?? union(mapped), nullable)
}

/** Own keys only: an analyzer type named `constructor` must not resolve through the prototype. */
function isKey<Table extends object>(
  table: Table,
  name: string
): name is Extract<keyof Table, string> {
  return Object.hasOwn(table, name)
}

/**
 * `jsonText` belongs to the json or rows value itself, not to its fields.
 * Object fields always use JSON codecs. Row fields also use them when that value is JSON text.
 * Array items and other fields keep the codec mode they were given.
 */
function forChild(emit: Emit, kind: "object" | "rows" | "keep"): Emit {
  const cleared: Emit = { ...emit, jsonText: false }

  if (kind === "object") {
    return { ...cleared, insideJson: true }
  }

  if (kind === "rows") {
    return { ...cleared, insideJson: emit.insideJson || emit.dialect === "sqlite" || emit.jsonText }
  }

  return cleared
}

/** SQLite objects, and JSON text parameters, are bound with `Json()`. */
function wrapsJson(emit: Emit, kind: "object" | "json" | "rows"): boolean {
  if (emit.insideJson) {
    return false
  }

  if (kind === "object") {
    return emit.dialect === "sqlite"
  }

  return emit.dialect === "sqlite" || emit.jsonText
}

function arrayExpr(
  type: Extract<EngineType, { kind: "array" }>,
  nullable: boolean,
  emit: Emit
): SchemaMapping {
  if (isMysqlSet(type)) {
    return { ok: false, reason: "MySQL SET has no storage representation" }
  }

  const isRowsParam =
    emit.role === "parameter" &&
    !emit.insideJson &&
    type.element.type.kind === "struct" &&
    type.element.type.label === undefined
  const childEmit = isRowsParam ? forChild(emit, "rows") : forChild(emit, "keep")
  const item = schemaOf(type.element.type, type.element.nullable === true, childEmit)

  if (!item.ok) {
    return item
  }

  const arr = { ok: true as const, schema: arrayOf(item.schema) }

  if (isRowsParam) {
    return jsonWrapped(arr, nullable, wrapsJson(emit, "rows"))
  }

  return { ok: true, schema: nullOr(arr.schema, nullable) }
}

function tupleExpr(
  type: Extract<EngineType, { kind: "tuple" }>,
  nullable: boolean,
  emit: Emit
): SchemaMapping {
  if (
    (type.optional_elements !== undefined && type.optional_elements.length > 0) ||
    type.rest !== undefined
  ) {
    return {
      ok: false,
      reason: "a tuple with optional or rest elements has no representation"
    }
  }

  const items: Array<Expr> = []
  const child = forChild(emit, "keep")

  for (const element of type.elements) {
    const mapped = schemaOf(element.type, element.nullable === true, child)

    if (!mapped.ok) {
      return mapped
    }
    items.push(mapped.schema)
  }

  return withNull(SchemaIR.Tuple({ items }), nullable)
}

function structKindExpr(
  type: Extract<EngineType, { kind: "struct" }>,
  nullable: boolean,
  emit: Emit
): SchemaMapping {
  const fields = type.fields.filter((field): field is Field => !isPatternField(field))

  if (type.extra !== undefined || fields.length !== type.fields.length) {
    return { ok: false, reason: "open JSON objects have no representation" }
  }

  // Named Postgres composites outside JSON have no storage codec.
  if (!emit.insideJson && type.label !== undefined) {
    return {
      ok: false,
      reason:
        emit.role === "column"
          ? "composite results have no storage representation"
          : "composite parameters have no storage representation"
    }
  }

  if (fields.length === 0 && emit.role === "parameter" && !emit.insideJson) {
    return { ok: false, reason: "row parameters have no fields" }
  }

  const kind = emit.role === "parameter" && !emit.insideJson ? "rows" : "object"
  const built = structExpr(fields, forChild(emit, kind))

  if (!built.ok) {
    return built
  }

  return jsonWrapped(built, nullable, wrapsJson(emit, kind))
}

function jsonKindExpr(
  type: Extract<EngineType, { kind: "json" }>,
  nullable: boolean,
  emit: Emit
): SchemaMapping {
  if (type.content !== undefined) {
    const inner = schemaOf(
      type.content.type,
      type.content.nullable === true,
      forChild(emit, "object")
    )

    if (!inner.ok) {
      return inner
    }

    return jsonWrapped(inner, nullable, wrapsJson(emit, "json"))
  }

  const schema = jsonSchemaOf(type)
  const built = schema === undefined ? withNull(UNKNOWN, false) : jsonSchemaExpr(schema, emit)

  if (!built.ok) {
    return built
  }

  return jsonWrapped(built, nullable, wrapsJson(emit, "json"))
}

function structExpr(fields: ReadonlyArray<StructField>, emit: Emit): SchemaMapping {
  const parts: Array<SchemaFieldIR> = []
  const child = forChild(emit, "keep")

  for (const field of fields) {
    const mapped = schemaOf(field.type, field.nullable === true, child)

    if (!mapped.ok) {
      return mapped
    }
    parts.push({ name: field.name, schema: mapped.schema, optional: field.optional === true })
  }

  return { ok: true, schema: struct(parts) }
}

function isFalseJsonSchema(schema: unknown): boolean {
  if (schema === false) {
    return true
  }

  if (!Predicate.isObject(schema) || Array.isArray(schema)) {
    return false
  }

  const keys = Object.keys(schema)
  if (keys.length !== 1 || keys[0] !== "not" || !Predicate.hasProperty(schema, "not")) {
    return false
  }

  const negated = schema.not
  return Predicate.isObject(negated) && !Array.isArray(negated) && Object.keys(negated).length === 0
}

function jsonSchemaExpr(schema: JsonSchema, emit: Emit): SchemaMapping {
  if (schema === true) {
    return withNull(UNKNOWN, false)
  }

  if (isFalseJsonSchema(schema)) {
    return { ok: false, reason: "the JSON schema admits no value" }
  }

  if (!Predicate.isObjectOrArray(schema)) {
    return { ok: false, reason: "the JSON schema is not an object" }
  }

  if (Array.isArray(schema.anyOf)) {
    return unionExpr(schema.anyOf.filter(isJsonSchema), emit)
  }

  if (Array.isArray(schema.enum)) {
    const literals = schema.enum.filter(
      (entry): entry is string | number | boolean | null =>
        entry === null ||
        Predicate.isString(entry) ||
        Predicate.isNumber(entry) ||
        Predicate.isBoolean(entry)
    )

    if (literals.length !== schema.enum.length || literals.length === 0) {
      return { ok: false, reason: "the JSON enum has no representable members" }
    }

    const hasNull = literals.includes(null)
    const nonNull = literals.filter((entry): entry is string | number | boolean => entry !== null)

    if (nonNull.length === 0) {
      return { ok: true, schema: effectSchema("Null") }
    }

    return { ok: true, schema: nullOr(SchemaIR.Literals({ values: nonNull }), hasNull) }
  }

  const type = schema.type

  if (Array.isArray(type)) {
    return unionExpr(
      type.map((name) => ({ ...schema, type: name })),
      emit
    )
  }

  if (type === "integer") {
    return withNull(jsonIntegerOf(emit), false)
  }

  if (type === "number") {
    return withNull(REAL, false)
  }

  if (type === "string") {
    return withNull(TEXT, false)
  }

  if (type === "boolean") {
    return withNull(BOOLEAN, false)
  }

  if (type === "null") {
    return { ok: true, schema: effectSchema("Null") }
  }

  if (type === "array") {
    return arraySchemaExpr(schema, emit)
  }

  if (type === "object" || schema.properties !== undefined) {
    return objectSchemaExpr(schema, emit)
  }

  if (type === undefined) {
    return withNull(UNKNOWN, false)
  }

  if (!Predicate.isString(type)) {
    return { ok: false, reason: "the JSON schema type is not a string" }
  }

  return { ok: false, reason: `JSON schema type \`${type}\` has no representation` }
}

function arraySchemaExpr(schema: Exclude<JsonSchema, boolean>, emit: Emit): SchemaMapping {
  const prefix = Array.isArray(schema.prefixItems) ? schema.prefixItems : undefined
  const items = schema.items

  if (prefix !== undefined) {
    return together(
      prefix.map((entry) => (isJsonSchema(entry) ? entry : false)),
      emit,
      (ok) => {
        if (!isFalseJsonSchema(items) && items !== undefined) {
          return {
            ok: false,
            reason: "a JSON array with both a prefix and additional items has no representation"
          }
        }

        return { ok: true, schema: SchemaIR.Tuple({ items: ok.map((entry) => entry.schema) }) }
      }
    )
  }

  if (isFalseJsonSchema(items)) {
    return { ok: true, schema: SchemaIR.Tuple({ items: [] }) }
  }

  if (isJsonSchema(items)) {
    const item = jsonSchemaExpr(items, emit)

    if (!item.ok) {
      return item
    }

    return { ok: true, schema: arrayOf(item.schema) }
  }

  return { ok: false, reason: "the JSON array schema has no item schema" }
}

function objectSchemaExpr(schema: Exclude<JsonSchema, boolean>, emit: Emit): SchemaMapping {
  const properties = schema.properties

  if (!Predicate.isObject(properties)) {
    return { ok: false, reason: "the JSON object schema has no properties" }
  }

  if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) {
    return { ok: false, reason: "open JSON objects have no representation" }
  }

  const required = new Set(
    Array.isArray(schema.required) ? schema.required.filter(Predicate.isString) : []
  )

  const parts: Array<SchemaFieldIR> = []

  for (const [name, property] of Object.entries(properties)) {
    const mapped = jsonSchemaExpr(isJsonSchema(property) ? property : false, emit)

    if (!mapped.ok) {
      return mapped
    }
    parts.push({ name, schema: mapped.schema, optional: !required.has(name) })
  }

  return { ok: true, schema: struct(parts) }
}

function unionExpr(members: ReadonlyArray<JsonSchema>, emit: Emit): SchemaMapping {
  if (members.length === 0) {
    return { ok: false, reason: "the JSON union has no members" }
  }

  return together(members, emit, (ok) => {
    const single = ok.length === 1 ? ok[0] : undefined

    if (single !== undefined) {
      return single
    }

    return { ok: true, schema: union(ok.map((entry) => entry.schema)) }
  })
}

function together(
  members: ReadonlyArray<JsonSchema>,
  emit: Emit,
  join: (ok: ReadonlyArray<Extract<SchemaMapping, { ok: true }>>) => SchemaMapping
): SchemaMapping {
  const built = members.map((member) => jsonSchemaExpr(member, emit))
  const failed = built.find((entry) => !entry.ok)

  if (failed !== undefined && !failed.ok) {
    return failed
  }

  return join(built.filter((entry): entry is Extract<SchemaMapping, { ok: true }> => entry.ok))
}

function isJsonSchema(value: unknown): value is JsonSchema {
  return Predicate.isBoolean(value) || Predicate.isObjectOrArray(value)
}

function dynamicOf(emit: Emit): Expr {
  return emit.dialect === "sqlite" && emit.integers === "number" ? SAFE_DYNAMIC : DYNAMIC
}

function jsonIntegerOf(emit: Emit): Expr {
  if (emit.dialect !== "sqlite") {
    return INT
  }

  return emit.integers === "number" ? SAFE_INTEGER : JSON_INTEGER
}

function withNull(schema: Expr, nullable: boolean): SchemaMapping {
  return { ok: true, schema: nullOr(schema, nullable) }
}

function jsonWrapped(
  inner: Extract<SchemaMapping, { ok: true }>,
  nullable: boolean,
  wrapJson: boolean
): SchemaMapping {
  return { ok: true, schema: nullOr(wrapJson ? json(inner.schema) : inner.schema, nullable) }
}
