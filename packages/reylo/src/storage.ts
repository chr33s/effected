// REAL storage deliberately admits infinities and NaN.
// @effect-diagnostics schemaNumber:off
import { Predicate, Schema, SchemaGetter } from "effect"
import { hasDriverBrand } from "./statement-program.ts"

/** Signed 64-bit bounds; values outside are rejected before a statement runs. */
export const INT64_MIN = -9_223_372_036_854_775_808n
export const INT64_MAX = 9_223_372_036_854_775_807n
export const UINT64_MAX = 18_446_744_073_709_551_615n

const SAFE_MIN = BigInt(Number.MIN_SAFE_INTEGER)
const SAFE_MAX = BigInt(Number.MAX_SAFE_INTEGER)

/** INTEGER storage, including row ids and declared BIGINT columns. */
export const Integer = Schema.BigInt.check(
  Schema.isBetweenBigInt({ minimum: INT64_MIN, maximum: INT64_MAX })
)

/** Numbers are not coerced to bigint. */
export const Real = Schema.Number

export const Text = Schema.String

/** Explicit native PostgreSQL JSON-source argument admission; never used for ordinary TEXT. */
export type NativePgJsonArgument =
  | undefined
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<NativePgJsonArgument>
  | { readonly [key: string]: NativePgJsonArgument }

const isNativePgJsonArgument = (
  value: unknown,
  path: WeakSet<object> = new WeakSet()
): value is NativePgJsonArgument => {
  if (
    Predicate.isNullish(value) ||
    Predicate.isBoolean(value) ||
    Predicate.isNumber(value) ||
    Predicate.isString(value)
  ) {
    return true
  }

  if (!(Array.isArray(value) || Predicate.isObject(value)) || Predicate.isFunction(value)) {
    return false
  }

  if (path.has(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)

  // Only arrays and plain records: a Date, Map or typed array is not reshaped into a record.
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) {
    return false
  }

  // The driver would read a branded record as a typed parameter instead of data.
  if (!Array.isArray(value) && hasDriverBrand(value)) {
    return false
  }
  path.add(value)
  const members = Array.isArray(value) ? value : Object.values(value)
  const valid = members.every((member) => isNativePgJsonArgument(member, path))
  path.delete(value)

  return valid
}

/**
 * Passed through unchanged, so own keys such as `__proto__` reach the driver as written. A record
 * that forges a driver's typed parameter is refused at any depth.
 */
export const NativePgJsonArgument = Schema.declare(
  (value: unknown): value is NativePgJsonArgument => isNativePgJsonArgument(value),
  { expected: "a native JSON argument" }
)

/** `Buffer` is a `Uint8Array`, so it satisfies this schema. */
export const Blob = Schema.Uint8Array

const PostgresByteaFrom = Schema.String.check(Schema.isPattern(/^\\x(?:[\da-f]{2})*$/iu))

/** PostgreSQL bytea inside JSON parameters uses hex text instead of a native binary binding. */
export const PostgresBytea = PostgresByteaFrom.pipe(
  Schema.decodeTo(Schema.Uint8ArrayFromHex, {
    decode: SchemaGetter.transform((value: string) => value.slice(2)),
    encode: SchemaGetter.transform((value: string) => `\\x${value}`)
  })
)

/** Arithmetic the analyzer cannot pin to INTEGER or REAL. */
export const IntegerOrReal = Schema.Union([Integer, Real])

/**
 * NUMERIC affinity: INTEGER, REAL, or TEXT. A column the analyzer types as
 * `bool` uses {@link Bool} instead of this union.
 */
export const Numeric = Schema.Union([Integer, Real, Text])

/** No established affinity: admits every SQLite storage class. NULL is added only when nullable. */
export const Dynamic = Schema.Union([Integer, Real, Text, Blob])

const Bit = Schema.Union([
  Schema.Boolean,
  Schema.Literals([0, 1]),
  Schema.BigInt.check(Schema.isBetweenBigInt({ minimum: 0n, maximum: 1n }))
])

function bit(encode: (value: boolean) => 0 | 1 | 0n | 1n) {
  return Bit.pipe(
    Schema.decodeTo<typeof Schema.Boolean, typeof Bit>(Schema.Boolean, {
      decode: SchemaGetter.transform(
        (value: boolean | 0 | 1 | bigint) => value === true || value === 1 || value === 1n
      ),
      encode: SchemaGetter.transform(encode)
    })
  )
}

/** Decodes `0`, `1`, `0n`, `1n`, or a boolean; encodes `1n` or `0n`. */
export const Bool = bit((value) => (value ? 1n : 0n))

/** A boolean inside JSON. Encoding writes `1` or `0` so `JSON.stringify` can keep it. */
export const JsonBool = bit((value) => (value ? 1 : 0))

const JsonIntegerFrom = Schema.Union([Schema.Int, Schema.BigIntFromString])

/** A JSON number, or a decimal string outside the safe-integer range, decoded as a bigint. */
export const JsonInteger = JsonIntegerFrom.pipe(
  Schema.decodeTo<typeof Integer, typeof JsonIntegerFrom>(Integer, {
    decode: SchemaGetter.transform((value: (typeof JsonIntegerFrom)["Type"]) =>
      Predicate.isBigInt(value) ? value : BigInt(value)
    ),
    encode: SchemaGetter.transform((value: bigint) =>
      value >= SAFE_MIN && value <= SAFE_MAX ? Number(value) : value
    )
  })
)

/**
 * INTEGER for a driver that carries it as a JS number, such as D1 or Durable Object SQLite
 * (`integers: number`). `Schema.Int` admits only safe integers, so a rounded value fails.
 */
export const SafeInteger = Schema.Int

/** Lossy-decimal driver policy, bounded to finite values in JavaScript's safe numeric range. */
export const PostgresNumeric = Schema.Finite.check(
  Schema.isBetween({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER })
)

/**
 * A number from a column that may hold INTEGER. A whole number past the safe range is
 * indistinguishable from a rounded INTEGER, so it fails.
 */
export const SafeReal = Schema.Number.check(
  Schema.makeFilter((value: number) => !Number.isInteger(value) || Number.isSafeInteger(value), {
    expected: "a fraction or a safe integer"
  })
)

const Byte = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))

const BlobFrom = Schema.Union([
  Schema.Uint8Array,
  Schema.instanceOf(ArrayBuffer),
  Schema.Array(Byte)
])

/**
 * BLOB from D1 (an array of bytes) or Durable Object SQLite (an `ArrayBuffer`), decoded as a
 * `Uint8Array`. Both bind a `Uint8Array`.
 */
export const SafeBlob = BlobFrom.pipe(
  Schema.decodeTo<typeof Blob, typeof BlobFrom>(Blob, {
    decode: SchemaGetter.transform((value: (typeof BlobFrom)["Type"]) =>
      Predicate.isUint8Array(value) ? value : new Uint8Array(value)
    ),
    encode: SchemaGetter.transform((value: Uint8Array) => value)
  })
)

/** {@link Numeric} for `integers: number`. */
export const SafeNumeric = Schema.Union([SafeInteger, SafeReal, Text])

/** {@link Dynamic} for `integers: number`. */
export const SafeDynamic = Schema.Union([SafeInteger, SafeReal, Text, SafeBlob])

/** ISO-8601 text decoded as a `Date`. */
export const Instant = Schema.DateFromString

const MysqlBigIntFrom = Schema.Union([Schema.Int, Schema.BigIntFromString])

/** mysql2 returns a safe BIGINT as a number and a wider one as a decimal string. */
export const MysqlBigInt = MysqlBigIntFrom.pipe(
  Schema.decodeTo<typeof Integer, typeof MysqlBigIntFrom>(Integer, {
    decode: SchemaGetter.transform((value: number | bigint) =>
      Predicate.isBigInt(value) ? value : BigInt(value)
    ),
    encode: SchemaGetter.transform((value: bigint) => value)
  })
)

const UnsignedInteger = Schema.BigInt.check(
  Schema.isBetweenBigInt({ minimum: 0n, maximum: UINT64_MAX })
)

/** mysql2 BIGINT UNSIGNED: `[0, 2^64 - 1]`. */
export const MysqlUnsignedBigInt = MysqlBigIntFrom.pipe(
  Schema.decodeTo<typeof UnsignedInteger, typeof MysqlBigIntFrom>(UnsignedInteger, {
    decode: SchemaGetter.transform((value: number | bigint) =>
      Predicate.isBigInt(value) ? value : BigInt(value)
    ),
    encode: SchemaGetter.transform((value: bigint) => value)
  })
)

/** Microseconds in a Postgres `time`: `00:00:00` through `24:00:00`. */
const MAX_TIME_MICROS = 86_400_000_000n
const MICROS_PER_SECOND = 1_000_000n

const TimeMicros = Integer.check(Schema.isBetweenBigInt({ minimum: 0n, maximum: MAX_TIME_MICROS }))

/** The text shape is checked before the transform so a malformed value names itself. */
const PostgresTimeText = Schema.String.check(
  Schema.isPattern(/^\d{1,2}:[0-5]\d:[0-5]\d(?:\.\d{1,6})?$/u, {
    expected: "a Postgres time HH:MM:SS[.ffffff]"
  })
)

/**
 * Microseconds since midnight, bound as `HH:MM:SS[.ffffff]` text.
 * `PgClient` would send a bigint as `int8`; untyped text casts to `time`.
 */
export const PostgresTime = PostgresTimeText.pipe(
  Schema.decodeTo<typeof TimeMicros, typeof PostgresTimeText>(TimeMicros, {
    decode: SchemaGetter.transform((value: string) => parsePostgresTime(value)),
    encode: SchemaGetter.transform((value: bigint) => formatPostgresTime(value))
  })
)

function formatPostgresTime(micros: bigint): string {
  const seconds = micros / MICROS_PER_SECOND
  const fraction = micros % MICROS_PER_SECOND
  const base = `${padTime(seconds / 3600n)}:${padTime((seconds / 60n) % 60n)}:${padTime(seconds % 60n)}`

  if (fraction === 0n) {
    return base
  }

  return `${base}.${fraction.toString().padStart(6, "0").replace(/0+$/u, "")}`
}

/** `PostgresTimeText` has already admitted the shape; `TimeMicros` bounds the hour. */
function parsePostgresTime(value: string): bigint {
  const [clock = "", fraction = ""] = value.split(".")
  const [hours = 0n, minutes = 0n, seconds = 0n] = clock.split(":").map(BigInt)

  return (
    (hours * 3600n + minutes * 60n + seconds) * MICROS_PER_SECOND +
    BigInt(fraction.padEnd(6, "0") || "0")
  )
}

function padTime(value: bigint): string {
  return value.toString().padStart(2, "0")
}

/** What `JSON.stringify` hands a replacer for an encoded JSON value: JSON data, or a bigint. */
type JsonEncoded =
  | string
  | number
  | boolean
  | null
  | undefined
  | bigint
  | ReadonlyArray<JsonEncoded>
  | { readonly [key: string]: JsonEncoded }

function jsonReplacer(_key: string, value: JsonEncoded): Exclude<JsonEncoded, bigint> {
  if (!Predicate.isBigInt(value)) {
    return value
  }

  if (value >= SAFE_MIN && value <= SAFE_MAX) {
    return Number(value)
  }

  return value.toString()
}

/** JSON text decoded through `schema`; bigints encode as numbers or decimal strings. */
export function Json<S extends Schema.Top>(schema: S) {
  return Schema.fromJsonString(schema, { replacer: jsonReplacer })
}

export const STORAGE = {
  integer: Integer,
  real: Real,
  text: Text,
  blob: Blob,
  integerOrReal: IntegerOrReal,
  numeric: Numeric,
  dynamic: Dynamic,
  bool: Bool,
  instant: Instant
} as const

export type StorageKind = keyof typeof STORAGE
