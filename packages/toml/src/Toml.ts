import {
  DateTime,
  Effect,
  Match,
  Predicate,
  Result,
  Schema,
  SchemaGetter,
  SchemaIssue
} from "effect"
import type { Option } from "effect"
import { parseTree } from "./internal/parse.ts"
import { printTree } from "./internal/print.ts"
import type { PrintOptions } from "./internal/print.ts"
import {
  child,
  FloatLeaf,
  isInt64,
  formatDate,
  formatTime,
  INT64,
  IntegerLeaf,
  isDateTime,
  isLeaf,
  isTable,
  isValidDate,
  isValidLeaf,
  isValidOffset,
  LocalDateLeaf,
  LocalDateTimeLeaf,
  LocalTimeLeaf,
  MAX_DEPTH,
  numberLeaf,
  OffsetDateTimeLeaf,
  put,
  ROOT,
  TOO_DEEP,
  toSegments,
  YEAR
} from "./internal/tree.ts"
import type {
  DateParts,
  Leaf,
  LeafKind,
  Path,
  Table as TreeTable,
  TimeParts
} from "./internal/tree.ts"

export type { PrintOptions }

const invalid = (message: string, input?: unknown) =>
  new SchemaIssue.InvalidValue({ message }, input)

const describe: Record<LeafKind, string> = {
  Integer: "an integer",
  Float: "a float",
  OffsetDateTime: "an offset date-time",
  LocalDateTime: "a local date-time",
  LocalDate: "a local date",
  LocalTime: "a local time"
}

const describeInput = (u: unknown): string => {
  if (isLeaf(u)) {
    return describe[u._tag]
  }
  if (Array.isArray(u)) {
    return "an array"
  }
  return typeof u === "object" && u !== null ? "a table" : `a ${typeof u}`
}

type LeafOf<K extends LeafKind> = Extract<Leaf, { readonly _tag: K }>

const leaf = <K extends LeafKind, To extends Schema.Top>(
  kinds: ReadonlyArray<K>,
  to: To,
  read: (leaf: LeafOf<K>) => Result.Result<To["Encoded"], SchemaIssue.Issue>,
  show: (value: To["Encoded"]) => Leaf
) => {
  const accepted: ReadonlyArray<LeafKind> = kinds
  const isKind = (u: unknown): u is LeafOf<K> => isLeaf(u) && accepted.includes(u._tag)
  const expected = `Expected ${kinds.map((kind) => describe[kind]).join(" or ")}`
  return Schema.Unknown.pipe(
    Schema.decodeTo(to, {
      decode: SchemaGetter.transformEffect((u: unknown) =>
        isKind(u)
          ? Effect.fromResult(read(u))
          : Effect.fail(invalid(`${expected}, got ${describeInput(u)}`, u))
      ),
      encode: SchemaGetter.transform(show)
    })
  )
}

const toSafeNumber = (n: bigint): Result.Result<number, SchemaIssue.Issue> =>
  n >= BigInt(globalThis.Number.MIN_SAFE_INTEGER) && n <= BigInt(globalThis.Number.MAX_SAFE_INTEGER)
    ? Result.succeed(globalThis.Number(n))
    : Result.fail(invalid(`${n} is outside Number.MAX_SAFE_INTEGER`))

const IntType = Schema.BigInt.check(Schema.isBetweenBigInt(INT64))

export const Int = leaf(
  ["Integer"],
  IntType,
  ({ value }) => Result.succeed(value),
  (value) => new IntegerLeaf({ value })
)

export const SafeInt = leaf(
  ["Integer"],
  Schema.Int,
  ({ value }) => toSafeNumber(value),
  (n) => new IntegerLeaf({ value: BigInt(n) })
)

export const Float = leaf(
  ["Float"],
  // @effect-diagnostics-next-line schemaNumber:off -- inf and nan are valid TOML floats
  Schema.Number,
  ({ value }) => Result.succeed(value),
  (value) => new FloatLeaf({ value })
)

export const Number = leaf(
  ["Integer", "Float"],
  // @effect-diagnostics-next-line schemaNumber:off -- inf and nan are valid TOML floats
  Schema.Number,
  Match.typeTags<IntegerLeaf | FloatLeaf>()({
    Integer: ({ value }) => toSafeNumber(value),
    Float: ({ value }) => Result.succeed(value)
  }),
  numberLeaf
)

const Year = Schema.Int.check(Schema.isBetween(YEAR))
const Month = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 }))
const Day = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 31 }))
const Hour = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 23 }))
const Minute = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 59 }))
const Millisecond = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 999 }))

const dateFields = { year: Year, month: Month, day: Day }
const timeFields = { hour: Hour, minute: Minute, second: Minute, millisecond: Millisecond }
const validDate = Schema.makeFilter(isValidDate, { message: "Invalid date" })

const dateOf = ({ year, month, day }: DateParts): DateParts => ({ year, month, day })
const timeOf = ({ hour, minute, second, millisecond }: TimeParts): TimeParts => ({
  hour,
  minute,
  second,
  millisecond
})

export class LocalDate extends Schema.Class<LocalDate, { readonly brand: unique symbol }>(
  "@chr33s/effected-toml/LocalDate"
)(Schema.Struct(dateFields).check(validDate)) {
  override toString(): string {
    return formatDate(this)
  }
}

export class LocalTime extends Schema.Class<LocalTime, { readonly brand: unique symbol }>(
  "@chr33s/effected-toml/LocalTime"
)(timeFields) {
  override toString(): string {
    return formatTime(this)
  }
}

export class LocalDateTime extends Schema.Class<LocalDateTime, { readonly brand: unique symbol }>(
  "@chr33s/effected-toml/LocalDateTime"
)(Schema.Struct({ ...dateFields, ...timeFields }).check(validDate)) {
  toDateTime(timeZone: DateTime.TimeZone): Option.Option<DateTime.Zoned> {
    return DateTime.makeZoned(this, { timeZone, adjustForTimeZone: true })
  }

  override toString(): string {
    return `${formatDate(this)}T${formatTime(this)}`
  }
}

export const LocalDateFromToml = leaf(
  ["LocalDate"],
  LocalDate,
  (d) => Result.succeed(dateOf(d)),
  (d) => new LocalDateLeaf(dateOf(d))
)

export const LocalTimeFromToml = leaf(
  ["LocalTime"],
  LocalTime,
  (t) => Result.succeed(timeOf(t)),
  (t) => new LocalTimeLeaf(timeOf(t))
)

export const LocalDateTimeFromToml = leaf(
  ["LocalDateTime"],
  LocalDateTime,
  (dt) => Result.succeed({ ...dateOf(dt), ...timeOf(dt) }),
  (dt) => new LocalDateTimeLeaf({ ...dateOf(dt), ...timeOf(dt) })
)

const isYearInRange = (dt: DateTime.DateTime): boolean => {
  const { year } = DateTime.toParts(dt)
  return year >= YEAR.minimum && year <= YEAR.maximum
}

const yearMessage = `Year must be between ${YEAR.minimum} and ${YEAR.maximum}`
const offsetMessage = "Time offset must be between -23:59 and +23:59 in whole minutes"

const OffsetDateTimeType = Schema.Union([Schema.DateTimeUtc, Schema.DateTimeZoned]).check(
  Schema.makeFilter((dt: DateTime.DateTime) => isDateTime(dt), { message: "Expected a DateTime" }),
  Schema.makeFilter(isYearInRange, { message: yearMessage }),
  Schema.makeFilter(isValidOffset, { message: offsetMessage })
)

export const OffsetDateTime = leaf(
  ["OffsetDateTime"],
  OffsetDateTimeType,
  ({ value }) => Result.succeed(value),
  (value) => new OffsetDateTimeLeaf({ value })
)

export type Value =
  | string
  | boolean
  | bigint
  | number
  | DateTime.DateTime
  | LocalDateTime
  | LocalDate
  | LocalTime
  | ReadonlyArray<Value>
  | { readonly [key: string]: Value }

type Convert<A> = Result.Result<A, SchemaIssue.Issue>

const failAt = (path: Path, message: string, input: unknown): Convert<never> =>
  Result.fail(new SchemaIssue.Pointer(toSegments(path), invalid(message, input)))

const describeValue = (u: unknown): string => {
  if (u === null || u === undefined) {
    return String(u)
  }
  const name: unknown = Predicate.isObject(u) ? u.constructor?.name : undefined
  return Predicate.isString(name) && name !== "" ? `a ${name}` : `a ${typeof u}`
}

const fromLeaf: (leaf: Leaf) => Value = Match.typeTags<Leaf>()({
  Integer: ({ value }) => value,
  Float: ({ value }) => value,
  OffsetDateTime: ({ value }) => value,
  LocalDateTime: (dt) => new LocalDateTime({ ...dateOf(dt), ...timeOf(dt) }),
  LocalDate: (d) => new LocalDate(dateOf(d)),
  LocalTime: (t) => new LocalTime(timeOf(t))
})

const mapTable = <A>(
  table: TreeTable,
  path: Path,
  f: (value: unknown, path: Path) => Convert<A>
): Convert<Record<string, A>> =>
  Result.all(
    Object.entries(table)
      .filter(([, value]) => !Predicate.isUndefined(value))
      .map(([key, value]) => f(value, child(path, key)).pipe(Result.map((a) => [key, a] as const)))
  ).pipe(
    Result.map((entries) => {
      const out: Record<string, A> = {}
      for (const [key, a] of entries) {
        put(out, key, a)
      }
      return out
    })
  )

const decodeValue = (u: unknown, path: Path): Convert<Value> => {
  if (Predicate.isString(u) || Predicate.isBoolean(u)) {
    return Result.succeed(u)
  }
  if (isLeaf(u)) {
    return isValidLeaf(u) ? Result.succeed(fromLeaf(u)) : failAt(path, `Invalid ${u._tag}`, u)
  }
  if (path.depth > MAX_DEPTH && (Array.isArray(u) || isTable(u))) {
    return failAt(path, TOO_DEEP, u)
  }
  if (Array.isArray(u)) {
    return Result.all(Array.from(u, (item: unknown, i) => decodeValue(item, child(path, i))))
  }
  if (isTable(u)) {
    return mapTable(u, path, decodeValue)
  }
  return failAt(path, `Expected a TOML value, got ${describeInput(u)}`, u)
}

const encodeValue = (u: unknown, path: Path): Convert<unknown> => {
  if (Predicate.isString(u) || Predicate.isBoolean(u)) {
    return Result.succeed(u)
  }
  if (Predicate.isBigInt(u)) {
    return isInt64(u)
      ? Result.succeed(new IntegerLeaf({ value: u }))
      : failAt(path, "Integer does not fit in 64 bits", u)
  }
  if (Predicate.isNumber(u)) {
    return Result.succeed(new FloatLeaf({ value: u }))
  }
  if (path.depth > MAX_DEPTH && (Array.isArray(u) || isTable(u))) {
    return failAt(path, TOO_DEEP, u)
  }
  // Before the date checks: they look for string keys, which a plain object can imitate
  if (isTable(u)) {
    return mapTable(u, path, encodeValue)
  }
  if (isDateTime(u)) {
    if (!isYearInRange(u)) {
      return failAt(path, yearMessage, u)
    }
    return isValidOffset(u)
      ? Result.succeed(new OffsetDateTimeLeaf({ value: u }))
      : failAt(path, offsetMessage, u)
  }
  if (Schema.is(LocalDateTime)(u)) {
    return Result.succeed(new LocalDateTimeLeaf({ ...dateOf(u), ...timeOf(u) }))
  }
  if (Schema.is(LocalDate)(u)) {
    return Result.succeed(new LocalDateLeaf(dateOf(u)))
  }
  if (Schema.is(LocalTime)(u)) {
    return Result.succeed(new LocalTimeLeaf(timeOf(u)))
  }
  if (Array.isArray(u)) {
    return Result.all(Array.from(u, (item: unknown, i) => encodeValue(item, child(path, i))))
  }
  return failAt(path, `TOML cannot represent ${describeValue(u)}`, u)
}

const isValue = (u: unknown): u is Value =>
  Predicate.isString(u) ||
  Predicate.isBoolean(u) ||
  Predicate.isBigInt(u) ||
  Predicate.isNumber(u) ||
  DateTime.isDateTime(u) ||
  Schema.is(LocalDateTime)(u) ||
  Schema.is(LocalDate)(u) ||
  Schema.is(LocalTime)(u) ||
  Array.isArray(u) ||
  isTable(u)

const codec = <A extends Value>(is: (u: unknown) => u is A, expected: string) =>
  Schema.Unknown.pipe(
    Schema.decodeTo(Schema.declare(is, { expected }), {
      decode: SchemaGetter.transformEffect((u: unknown) =>
        Effect.fromResult(
          decodeValue(u, ROOT).pipe(
            Result.filterOrFail(is, (value) =>
              invalid(`Expected ${expected}, got ${describeInput(value)}`, value)
            )
          )
        )
      ),
      encode: SchemaGetter.transformEffect((value: A) =>
        Effect.fromResult(encodeValue(value, ROOT))
      )
    })
  )

export const Value: Schema.Codec<Value, unknown> = codec(isValue, "a TOML value")

export const Table: Schema.Codec<{ readonly [key: string]: Value }, unknown> = codec(
  (u): u is { readonly [key: string]: Value } => isTable(u),
  "a TOML table"
)

const treeWith = (options?: PrintOptions): Schema.Codec<unknown, string> =>
  Schema.String.pipe(
    Schema.decodeTo(Schema.Unknown, {
      decode: SchemaGetter.transformEffect((text: string) => Effect.fromResult(parseTree(text))),
      encode: SchemaGetter.transformEffect((tree: unknown) =>
        Effect.fromResult(printTree(tree, options))
      )
    })
  )

export const Tree: Schema.Codec<unknown, string> = treeWith()

export const document = <S extends Schema.Top>(schema: S, options?: PrintOptions) =>
  (options === undefined ? Tree : treeWith(options)).pipe(Schema.decodeTo(schema))

const TableDocument = document(Table)

export const parse = Schema.decodeEffect(TableDocument)

export const stringify = Schema.encodeEffect(TableDocument)
