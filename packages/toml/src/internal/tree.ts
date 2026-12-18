import { Data, DateTime, Match, Option, Predicate } from "effect"

const LeafTypeId = "~@chr33s/effected-toml/Leaf"

export interface DateParts {
  readonly year: number
  readonly month: number
  readonly day: number
}

export interface TimeParts {
  readonly hour: number
  readonly minute: number
  readonly second: number
  readonly millisecond: number
}

export class IntegerLeaf extends Data.TaggedClass("Integer")<{ readonly value: bigint }> {
  readonly [LeafTypeId] = LeafTypeId
}

export class FloatLeaf extends Data.TaggedClass("Float")<{ readonly value: number }> {
  readonly [LeafTypeId] = LeafTypeId
}

export class OffsetDateTimeLeaf extends Data.TaggedClass("OffsetDateTime")<{
  readonly value: DateTime.DateTime
}> {
  readonly [LeafTypeId] = LeafTypeId
}

export class LocalDateTimeLeaf extends Data.TaggedClass("LocalDateTime")<DateParts & TimeParts> {
  readonly [LeafTypeId] = LeafTypeId
}

export class LocalDateLeaf extends Data.TaggedClass("LocalDate")<DateParts> {
  readonly [LeafTypeId] = LeafTypeId
}

export class LocalTimeLeaf extends Data.TaggedClass("LocalTime")<TimeParts> {
  readonly [LeafTypeId] = LeafTypeId
}

export type Leaf =
  | IntegerLeaf
  | FloatLeaf
  | OffsetDateTimeLeaf
  | LocalDateTimeLeaf
  | LocalDateLeaf
  | LocalTimeLeaf

export type LeafKind = Leaf["_tag"]

export const isLeaf = (u: unknown): u is Leaf => Predicate.hasProperty(u, LeafTypeId)

// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- schemas decode the tree
export type Table = Record<string, unknown>

export const isTable = (u: unknown): u is Table => {
  if (!Predicate.isObject(u)) {
    return false
  }
  const proto: unknown = Object.getPrototypeOf(u)
  return proto === Object.prototype || proto === null
}

export const put = (table: Table, key: string, value: unknown): void => {
  Object.defineProperty(table, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true
  })
}

export const INT64 = { minimum: -(2n ** 63n), maximum: 2n ** 63n - 1n }

export const isInt64 = (n: bigint): boolean => n >= INT64.minimum && n <= INT64.maximum

export const YEAR = { minimum: 0, maximum: 9999 }

export const isValidDate = ({ year, month, day }: DateParts): boolean =>
  year >= YEAR.minimum &&
  year <= YEAR.maximum &&
  DateTime.make({ year, month, day }).pipe(
    Option.map(DateTime.toParts),
    Option.exists((parts) => parts.year === year && parts.month === month && parts.day === day)
  )

export const isValidTime = ({ hour, minute, second }: TimeParts): boolean =>
  hour < 24 && minute < 60 && second < 60

export const ESCAPES: ReadonlyArray<readonly [escape: string, char: string]> = [
  ["b", "\b"],
  ["t", "\t"],
  ["n", "\n"],
  ["f", "\f"],
  ["r", "\r"],
  ['"', '"'],
  ["\\", "\\"]
]

export const BARE_KEY = "[A-Za-z0-9_-]+"

export const LONE_SURROGATE = /\p{Cs}/u

export const numberLeaf = (n: number): IntegerLeaf | FloatLeaf =>
  Number.isSafeInteger(n) && !Object.is(n, -0)
    ? new IntegerLeaf({ value: BigInt(n) })
    : new FloatLeaf({ value: n })

export const formatFloat = (n: number): string => {
  if (Number.isNaN(n)) {
    return "nan"
  }
  if (!Number.isFinite(n)) {
    return n > 0 ? "inf" : "-inf"
  }
  if (Object.is(n, -0)) {
    return "-0.0"
  }
  const text = String(n)
  return /[.e]/.test(text) ? text : `${text}.0`
}

const pad = (n: number, width = 2) => String(n).padStart(width, "0")

export const formatDate = (d: DateParts): string =>
  `${pad(d.year, 4)}-${pad(d.month)}-${pad(d.day)}`

export const formatTime = (t: TimeParts): string =>
  `${pad(t.hour)}:${pad(t.minute)}:${pad(t.second)}${t.millisecond === 0 ? "" : `.${pad(t.millisecond, 3)}`}`

export const formatOffsetDateTime = (dt: DateTime.DateTime): string => {
  const parts = DateTime.toParts(dt)
  const offset = DateTime.isZoned(dt) ? DateTime.zonedOffsetIso(dt) : "Z"
  return `${formatDate(parts)}T${formatTime(parts)}${offset}`
}

export const formatLeaf: (leaf: Leaf) => string = Match.type<Leaf>().pipe(
  Match.tagsExhaustive({
    Integer: ({ value }) => String(value),
    Float: ({ value }) => formatFloat(value),
    OffsetDateTime: ({ value }) => formatOffsetDateTime(value),
    LocalDateTime: (dt) => `${formatDate(dt)}T${formatTime(dt)}`,
    LocalDate: formatDate,
    LocalTime: formatTime
  })
)
