import { Array as Arr, Predicate, Record, Result, SchemaIssue } from "effect"
import {
  BARE_KEY,
  child,
  ESCAPES,
  formatLeaf,
  IntegerLeaf,
  isInt64,
  isLeaf,
  isTable,
  isValidLeaf,
  LONE_SURROGATE,
  MAX_DEPTH,
  numberLeaf,
  ROOT,
  TOO_DEEP,
  toSegments
} from "./tree.ts"
import type { Path, Table } from "./tree.ts"

type Print<A> = Result.Result<A, SchemaIssue.Issue>

export interface PrintOptions {
  /**
   * Most characters that table headers may take up in total. Every header repeats the keys of its
   * parents, so nested tables can print far larger than they are. Default 16,777,216.
   */
  readonly maxHeaderLength?: number
}

const MAX_HEADER_LENGTH = 16 * 1024 * 1024

const unrepresentable = (path: Path, value: unknown, reason?: string): Print<never> =>
  Result.fail(
    new SchemaIssue.Pointer(
      toSegments(path),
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

const isTableArray = (u: unknown): u is ReadonlyArray<Table> => {
  if (!Array.isArray(u) || u.length === 0) {
    return false
  }
  for (let i = 0; i < u.length; i++) {
    if (!Object.hasOwn(u, i) || !isTable(u[i])) {
      return false
    }
  }
  return true
}

const entriesOf = (table: Table) =>
  Record.toEntries(table).filter(([, value]) => !Predicate.isUndefined(value))

const pair = (key: string, value: unknown, path: Path): Print<string> =>
  Result.gen(function* () {
    const keyPath = child(path, key)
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
    return isValidLeaf(value)
      ? Result.succeed(formatLeaf(value))
      : unrepresentable(path, value, `Invalid ${value._tag}`)
  }
  if (path.depth > MAX_DEPTH && (Array.isArray(value) || isTable(value))) {
    return unrepresentable(path, value, TOO_DEEP)
  }
  if (Array.isArray(value)) {
    return Result.all(Array.from(value, (item: unknown, i) => inline(item, child(path, i)))).pipe(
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

interface Output {
  readonly blocks: Array<string>
  readonly maxHeaderLength: number
  headerLength: number
}

interface Header {
  readonly name: string
  readonly isArray: boolean
}

const section = (out: Output, table: Table, path: Path, header: Header | undefined): Print<void> =>
  Result.gen(function* () {
    if (path.depth > MAX_DEPTH) {
      return yield* unrepresentable(path, table, TOO_DEEP)
    }
    const [pairs, nested] = Arr.partition(entriesOf(table), ([key, value]) =>
      isTable(value) || isTableArray(value)
        ? Result.fail([key, value] as const)
        : Result.succeed([key, value] as const)
    )
    const own = yield* Result.all(pairs.map(([key, value]) => pair(key, value, path)))
    if (header !== undefined && (header.isArray || own.length > 0 || nested.length === 0)) {
      const line = header.isArray ? `[[${header.name}]]` : `[${header.name}]`
      out.headerLength += line.length
      if (!(out.headerLength <= out.maxHeaderLength)) {
        return yield* unrepresentable(
          path,
          table,
          `Table headers take up more than ${out.maxHeaderLength} characters`
        )
      }
      own.unshift(line)
    }
    if (own.length > 0) {
      out.blocks.push(own.join("\n"))
    }

    for (const [key, value] of nested) {
      const keyPath = child(path, key)
      const last = yield* formatKey(key, keyPath)
      const name = header === undefined ? last : `${header.name}.${last}`
      if (isTable(value)) {
        yield* section(out, value, keyPath, { name, isArray: false })
        continue
      }
      for (const [i, element] of value.entries()) {
        yield* section(out, element, child(keyPath, i), { name, isArray: true })
      }
    }
  })

export const printTree = (tree: unknown, options: PrintOptions = {}): Print<string> => {
  if (!isTable(tree)) {
    return Result.fail(
      new SchemaIssue.InvalidValue({ message: "A TOML document must be a table" }, tree)
    )
  }
  const out: Output = {
    blocks: [],
    maxHeaderLength: options.maxHeaderLength ?? MAX_HEADER_LENGTH,
    headerLength: 0
  }
  return section(out, tree, ROOT, undefined).pipe(
    Result.map(() => (out.blocks.length === 0 ? "" : `${out.blocks.join("\n\n")}\n`))
  )
}
