import { Array as Arr, Predicate, Record, Result, SchemaIssue } from "effect"
import {
  BARE_KEY,
  ESCAPES,
  formatLeaf,
  IntegerLeaf,
  isInt64,
  isLeaf,
  isTable,
  LONE_SURROGATE,
  numberLeaf
} from "./tree.ts"
import type { Table } from "./tree.ts"

type Print<A> = Result.Result<A, SchemaIssue.Issue>
type Path = ReadonlyArray<string | number>

const unrepresentable = (path: Path, value: unknown, reason?: string): Print<never> =>
  Result.fail(
    new SchemaIssue.Pointer(
      path,
      new SchemaIssue.InvalidValue(
        {
          message: reason ?? `TOML cannot represent ${value === null ? "null" : typeof value}`
        },
        value
      )
    )
  )

const ESCAPE_SEQUENCES = new Map(ESCAPES.map(([escape, char]) => [char, `\\${escape}`]))

const quote = (s: string, path: Path): Print<string> =>
  LONE_SURROGATE.test(s)
    ? unrepresentable(path, s, "TOML cannot represent a lone surrogate")
    : Result.succeed(
        `"${s.replaceAll(
          /[\p{Cc}"\\]/gu,
          (ch) =>
            ESCAPE_SEQUENCES.get(ch) ??
            String.raw`\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`
        )}"`
      )

const BARE_KEY_EXACT = new RegExp(`^${BARE_KEY}$`)

const formatKey = (key: string, path: Path): Print<string> =>
  BARE_KEY_EXACT.test(key) ? Result.succeed(key) : quote(key, path)

const formatPath = (path: ReadonlyArray<string>): Print<string> =>
  Result.all(path.map((key, i) => formatKey(key, path.slice(0, i + 1)))).pipe(
    Result.map((keys) => keys.join("."))
  )

const isTableArray = (u: unknown): u is ReadonlyArray<Table> =>
  Array.isArray(u) && Arr.isReadonlyArrayNonEmpty(u) && u.every(isTable)

const entriesOf = (table: Table) =>
  Record.toEntries(table).filter(([, value]) => !Predicate.isUndefined(value))

const pair = (key: string, value: unknown, path: Path): Print<string> =>
  Result.gen(function* () {
    const keyPath = [...path, key]
    return `${yield* formatKey(key, keyPath)} = ${yield* inline(value, keyPath)}`
  })

const inline = (value: unknown, path: Path): Print<string> => {
  if (Predicate.isString(value)) {
    return quote(value, path)
  }
  if (Predicate.isBoolean(value)) {
    return Result.succeed(String(value))
  }
  if (Predicate.isBigInt(value)) {
    return isInt64(value)
      ? Result.succeed(formatLeaf(new IntegerLeaf({ value })))
      : unrepresentable(path, value, "Integer does not fit in 64 bits")
  }
  if (Predicate.isNumber(value)) {
    return Result.succeed(formatLeaf(numberLeaf(value)))
  }
  if (isLeaf(value)) {
    return Result.succeed(formatLeaf(value))
  }
  if (Array.isArray(value)) {
    return Result.all(Array.from(value, (item: unknown, i) => inline(item, [...path, i]))).pipe(
      Result.map((items) => (items.length === 0 ? "[]" : `[ ${items.join(", ")} ]`))
    )
  }
  if (isTable(value)) {
    return Result.all(entriesOf(value).map(([key, item]) => pair(key, item, path))).pipe(
      Result.map((pairs) => (pairs.length === 0 ? "{}" : `{ ${pairs.join(", ")} }`))
    )
  }
  return unrepresentable(path, value)
}

const section = (
  table: Table,
  path: ReadonlyArray<string>,
  header: string | undefined,
  force: boolean
): Print<Array<string>> =>
  Result.gen(function* () {
    const [pairs, nested] = Arr.partition(entriesOf(table), ([key, value]) =>
      isTable(value) || isTableArray(value)
        ? Result.fail([key, value] as const)
        : Result.succeed([key, value] as const)
    )
    const lines = yield* Result.all(pairs.map(([key, value]) => pair(key, value, path)))
    const head =
      header === undefined || (!force && lines.length === 0 && nested.length > 0) ? [] : [header]
    const own = [...head, ...lines]
    const blocks = own.length === 0 ? [] : [own.join("\n")]

    for (const [key, value] of nested) {
      const keyPath = [...path, key]
      const name = yield* formatPath(keyPath)
      if (isTable(value)) {
        blocks.push(...(yield* section(value, keyPath, `[${name}]`, false)))
        continue
      }
      for (const element of value) {
        blocks.push(...(yield* section(element, keyPath, `[[${name}]]`, true)))
      }
    }
    return blocks
  })

export const printTree = (tree: unknown): Print<string> =>
  isTable(tree)
    ? section(tree, [], undefined, false).pipe(
        Result.map((blocks) => (blocks.length === 0 ? "" : `${blocks.join("\n\n")}\n`))
      )
    : Result.fail(
        new SchemaIssue.InvalidValue({ message: "A TOML document must be a table" }, tree)
      )
