/**
 * A React-free runtime for code compiled by `@nkzw/fbtee-compiler`.
 *
 * The compiler rewrites `fbs("Hello", "desc")` into
 * `fbs._(table, args, { hk })` calls. This module implements that compiled
 * surface (`_`, `_param`, `_plural`, `_enum`, `_name`, `_pronoun`,
 * `_subject`, `_list`, `_implicitParam`) over fbtee's catalog format, so
 * `fbtee collect` / `prepare-translations` / `translate` work unchanged.
 *
 * Ported from fbtee (MIT, Nakazawa Tech / Meta) without the React element
 * handling: rich `fbt` results are arrays of @effect/ui content instead.
 * Substituted values go through the locale's phonological rewrites
 * (`./rewrites.ts`).
 */
import type { View } from "@effect/ui"
import type { Catalog, FbtTable, Gender, Pattern } from "../domain/schema.ts"
import { availableLocaleChain, localeHierarchy, localeIdentity, sameLocale } from "./locale.ts"
import { TOKEN_MARKER, applyPhonologicalRules } from "./rewrites.ts"
import type { FallbackOptions } from "./locale.ts"

// ---------------------------------------------------------------------------
// Constants shared with the compiler's output
// ---------------------------------------------------------------------------

export const IntlVariations = {
  GENDER_MALE: 1,
  GENDER_FEMALE: 2,
  GENDER_UNKNOWN: 3,
  NUMBER_ONE: 4,
  NUMBER_TWO: 8,
  NUMBER_MANY: 12,
  NUMBER_ZERO: 16,
  NUMBER_FEW: 20,
  NUMBER_OTHER: 24,
  BITMASK_NUMBER: 28
} as const
export type IntlGender = 1 | 2 | 3

export const GenderConst = {
  NOT_A_PERSON: 0,
  FEMALE_SINGULAR: 1,
  MALE_SINGULAR: 2,
  UNKNOWN_SINGULAR: 7,
  UNKNOWN_PLURAL: 11
} as const
export type GenderConst = (typeof GenderConst)[keyof typeof GenderConst]

const intlGenders: Readonly<Record<Gender, IntlGender>> = { male: 1, female: 2, unknown: 3 }

export const toIntlGender = (gender: Gender): IntlGender => intlGenders[gender]

const asIntlGender = (value: number | undefined): IntlGender =>
  value === 1 || value === 2 ? value : 3

// ---------------------------------------------------------------------------
// Compiled-call shapes
// ---------------------------------------------------------------------------

type Key = string | number
/** A substituted value: text, a number, or @effect/ui content (rich `fbt` only). */
export type TokenValue = string | number | ViewContent | View.Children<unknown, unknown>
/** Any @effect/ui element or node, whatever messages it sends. */
export type ViewContent = View.Content<unknown, unknown>
type Substitution = ReadonlyMap<string, TokenValue>
/** `[table keys to try, substitutions]`, as the compiled `fbt._*` helpers return. */
export type TableArg = readonly [ReadonlyArray<Key> | null, Substitution | null]

export interface MissingTranslation {
  readonly hashKey: string
  readonly locale: string
  readonly sourceLocale: string
}

// ---------------------------------------------------------------------------
// Source-level API (what you write before compiling)
// ---------------------------------------------------------------------------

export type Conjunction = "and" | "none" | "or"
export type Delimiter = "bullet" | "comma" | "semicolon"
type PronounUsage = "object" | "possessive" | "reflexive" | "subject"

interface Api<Output, ParamInput> {
  (
    text: string | ReadonlyArray<string>,
    description: string,
    options?: { author?: string; project?: string; subject?: IntlGender }
  ): Output
  c(text: string): Output
  enum(value: string, range: ReadonlyArray<string> | Readonly<Record<string, string>>): string
  list(
    name: string,
    items: ReadonlyArray<ParamInput | null | undefined>,
    conjunction?: Conjunction,
    delimiter?: Delimiter
  ): string
  name(name: string, value: string, gender: IntlGender): string
  param(
    name: string,
    value: ParamInput,
    options?: { gender?: IntlGender; number?: boolean | number }
  ): string
  plural(
    label: string,
    count: number,
    options?: {
      many?: string
      name?: string
      showCount?: "ifMany" | "no" | "yes"
      value?: ParamInput
    }
  ): string
  pronoun(
    usage: PronounUsage,
    gender: GenderConst,
    options?: { capitalize?: boolean; human?: boolean }
  ): string
  sameParam(name: string): string
}

/** What the compiler emits calls to. Not for hand-written code. */
export interface Compiled<Output> {
  _(
    table: FbtTable,
    args?: ReadonlyArray<TableArg> | null,
    options?: { hk?: string } | null
  ): Output
  _enum(value: Key, range?: ReadonlyArray<string> | Readonly<Record<string, string>>): TableArg
  _implicitParam(label: string, value: TokenValue, variations?: ReadonlyArray<number>): TableArg
  _list(
    label: string,
    items: ReadonlyArray<TokenValue | null | undefined>,
    conjunction?: Conjunction,
    delimiter?: Delimiter
  ): TableArg
  _name(label: string, value: TokenValue, gender: IntlGender): TableArg
  _param(label: string, value: TokenValue, variations?: ReadonlyArray<number>): TableArg
  _plural(count: number, label?: string | null, value?: TokenValue | null): TableArg
  _pronoun(usage: number, gender: GenderConst, options?: { human?: boolean | number }): TableArg
  _subject(value: IntlGender): TableArg
}

/** Rich text: strings interleaved with the @effect/ui content passed as params. */
export type Rich = string | View.Children<never, never>

/** What a rich `fbt` param accepts: text, a number, or content sending `M`. */
export type FbtParam<M> = string | number | View.Content<M, unknown> | View.Children<M, unknown>

/** Plain-string translator. Use for attributes, titles, `aria-*`, toasts. */
export type FbsAPI = Api<string, string | number> & Compiled<string>
/**
 * Rich translator. Params may be @effect/ui content (`h.a(...)`,
 * `h.strong(...)`) whose handlers send `M`, the reading component's message:
 * content sending anything else fails to compile.
 */
export type FbtAPI<M = never> = Api<Rich, FbtParam<M>> & Compiled<Rich>

/**
 * A translator bound to one locale and viewer gender. Annotate destructured
 * bindings with this type so the fbtee compiler rewrites the calls:
 *
 * ```ts
 * const { fbs, fbt }: FbteeRuntime<MyMessage> = runtime(h.reads.locale)
 * ```
 *
 * `M` is the message type of content passed to `fbt.param`; leave it out
 * when the component only uses `fbs` or plain-text params.
 */
export interface FbteeRuntime<M = never> {
  readonly locale: string
  readonly gender: Gender
  readonly fbs: FbsAPI
  readonly fbt: FbtAPI<M>
  readonly list: (
    items: ReadonlyArray<TokenValue | null | undefined>,
    conjunction?: Conjunction,
    delimiter?: Delimiter,
    options?: { serialComma?: boolean }
  ) => Rich
}

// ---------------------------------------------------------------------------
// Variations
// ---------------------------------------------------------------------------

const categoryToVariation = new Map<Intl.LDMLPluralRule, number>([
  ["zero", 16],
  ["one", 4],
  ["two", 8],
  ["few", 20],
  ["many", 12],
  ["other", 24]
])

const pluralRules = new Map<string, Intl.PluralRules | null>()
const getPluralRules = (locale: string): Intl.PluralRules | null => {
  if (!pluralRules.has(locale)) {
    const supported = localeHierarchy(locale).find((tag) => {
      try {
        return Intl.PluralRules.supportedLocalesOf([tag]).length > 0
      } catch {
        return false
      }
    })
    pluralRules.set(locale, supported === undefined ? null : new Intl.PluralRules(supported))
  }
  return pluralRules.get(locale) ?? null
}

const numberVariations = (n: number, locale: string): ReadonlyArray<Key> => {
  const variation = categoryToVariation.get(getPluralRules(locale)?.select(n) ?? "other") ?? 24
  return n === 1 ? ["_1", variation, "*"] : [variation, "*"]
}

const genderVariations = (gender: IntlGender): ReadonlyArray<Key> => [gender, "*"]

const pronounGenderKey = (usage: number, gender: GenderConst): number => {
  // usage: 0 object, 1 possessive, 2 reflexive, 3 subject
  switch (gender) {
    case 0: {
      return usage === 0 || usage === 2 ? 0 : 11
    }
    case 7: {
      return usage === 2 ? 0 : 11
    }
    default: {
      return gender
    }
  }
}

const numberFormats = new Map<string, Intl.NumberFormat>()
const formatNumber = (value: number, locale: string): string => {
  let format = numberFormats.get(locale)
  if (format === undefined) {
    try {
      format = new Intl.NumberFormat(locale)
    } catch {
      format = new Intl.NumberFormat("en-US")
    }
    numberFormats.set(locale, format)
  }
  return format.format(value)
}

// ---------------------------------------------------------------------------
// Table access and substitution
// ---------------------------------------------------------------------------

const numberArgs = new WeakMap<TableArg, number>()

const isPair = (table: FbtTable | number): table is readonly [string, string] =>
  Array.isArray(table)
const isPattern = (table: FbtTable | number): table is Pattern =>
  typeof table === "string" || isPair(table)
const isBranch = (table: FbtTable | number): table is Exclude<FbtTable, Pattern> =>
  typeof table === "object" && !isPair(table)

function access(
  table: FbtTable | number,
  args: ReadonlyArray<TableArg>,
  index: number
): Pattern | null {
  const arg = args[index]
  if (arg === undefined) {
    return isPattern(table) ? table : null
  }
  const [keys] = arg
  if (keys === null) {
    return access(table, args, index + 1)
  }
  if (!isBranch(table)) {
    return null
  }
  for (const key of keys) {
    const sub = table[key]
    if (sub === undefined || typeof sub === "number") {
      continue
    }
    const found = access(sub, args, index + 1)
    if (found !== null) {
      return found
    }
  }
  return null
}

function collectSubstitutions(args: ReadonlyArray<TableArg>): Map<string, TokenValue> | null {
  let out: Map<string, TokenValue> | null = null
  for (const [, substitution] of args) {
    if (substitution === null) {
      continue
    }
    for (const [name, value] of substitution) {
      out ??= new Map()
      if (out.has(name)) {
        throw new Error(`fbtee: token "${name}" substituted more than once`)
      }
      out.set(name, value)
    }
  }
  return out
}

const PLACEHOLDER = "\u0017"
// Each sentence-final mark and the stop it counts as; also the marks a
// `{token}` may be followed by.
const stopClass = new Map<string, string>([
  ["!", "!"],
  ["！", "!"],
  ["?", "?"],
  ["？", "?"],
  [".", "."],
  ["।", "."],
  ["။", "."],
  ["。", "."],
  ["．", "."],
  ["…", "…"],
  ["ฯ", "…"],
  ["ຯ", "…"],
  ["᠁", "…"]
])
const tokenPattern = new RegExp(String.raw`\{([^}]+)\}([${[...stopClass.keys()].join("")}]*)`, "g")
const redundant = new Map<string, string>([
  ["!", "!?."],
  ["?", "?.!…"],
  [".", ".!"],
  ["…", "….!"]
])
const dedupeStops = (value: string, punctuation: string): string => {
  const prefix = stopClass.get(value.at(-1) ?? "")
  const suffix = stopClass.get(punctuation[0] ?? "")
  return prefix !== undefined &&
    suffix !== undefined &&
    redundant.get(prefix)?.includes(suffix) === true
    ? ""
    : punctuation
}

/**
 * View content or children. @effect/ui's bare builders (`h.br`) are callable,
 * so functions count as content too.
 */
const isRichValue = (value: TokenValue): value is Exclude<TokenValue, string | number> =>
  typeof value === "object" || typeof value === "function"

/** Replace `{tokens}`. View content is kept as separate pieces. */
function substitute(
  template: string,
  values: Map<string, TokenValue>,
  locale: string
): ReadonlyArray<TokenValue> {
  const objects: Array<Exclude<TokenValue, string | number>> = []
  const strings = template
    .replaceAll(tokenPattern, (_match, name: string, punctuation: string) => {
      const value = values.get(name)
      if (value === undefined) {
        return `{${name}}${punctuation}`
      }
      if (isRichValue(value)) {
        objects.push(value)
        return PLACEHOLDER + punctuation
      }
      // The placeholder and marker are internal delimiters; a value can't carry them.
      const text = String(value).replaceAll(PLACEHOLDER, "").replaceAll(TOKEN_MARKER, "")
      return TOKEN_MARKER + text + TOKEN_MARKER + dedupeStops(text, punctuation)
    })
    .split(PLACEHOLDER)
    .map((text) => applyPhonologicalRules(text, locale))
  const pieces: Array<TokenValue> = []
  strings.forEach((text, i) => {
    if (text !== "") {
      pieces.push(text)
    }
    const object = objects[i]
    if (object !== undefined) {
      pieces.push(object)
    }
  })
  return pieces
}

type Piece = string | number | ViewContent

const isChildren = (value: TokenValue): value is View.Children<unknown, unknown> =>
  Array.isArray(value)

const flatten = (
  pieces: ReadonlyArray<TokenValue | false | null | undefined>
): ReadonlyArray<Piece> =>
  pieces.flatMap((piece): ReadonlyArray<Piece> => {
    if (piece === false || piece === null || piece === undefined) {
      return []
    }
    return isChildren(piece) ? flatten(piece) : [piece]
  })

const toFbs = (pieces: ReadonlyArray<TokenValue>): string =>
  flatten(pieces)
    .map((piece) => {
      if (isRichValue(piece)) {
        throw new TypeError("fbs: params must be strings or numbers; use fbt for rich content")
      }
      return String(piece)
    })
    .join("")

const isContent = (piece: Piece): piece is View.Content<never, never> => isRichValue(piece)

const toFbt = (pieces: ReadonlyArray<TokenValue>): Rich => {
  const flat = flatten(pieces)
  if (!flat.some(isRichValue)) {
    return flat.join("")
  }
  return flat.map((piece) => (isContent(piece) ? piece : String(piece)))
}

const localizeArgs = (args: ReadonlyArray<TableArg>, locale: string): ReadonlyArray<TableArg> =>
  args.map((arg) => {
    const n = numberArgs.get(arg)
    return n === undefined ? arg : [numberVariations(n, locale), arg[1]]
  })

const uncompiled = (): never => {
  throw new Error(
    "fbtee: source must be compiled with @nkzw/fbtee-compiler (Vite plugin or Oxc transform)"
  )
}

/** Source-level helpers exist only for the compiler; at runtime they throw. */
const sourceApi = {
  c: uncompiled,
  enum: uncompiled,
  list: uncompiled,
  name: uncompiled,
  param: uncompiled,
  plural: uncompiled,
  pronoun: uncompiled,
  sameParam: uncompiled
}

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

export interface RuntimeOptions extends FallbackOptions {
  readonly locale: string
  readonly gender?: Gender | undefined
  /** Catalogs by canonical locale. Read on every lookup, so a registry can grow. */
  readonly catalogs: () => ReadonlyMap<string, Catalog>
  /**
   * Changes whenever the set of catalog locales changes, so the fallback
   * chain is recomputed only then. Without it the chain is recomputed when
   * the number of catalogs changes.
   */
  readonly version?: (() => number) | undefined
  readonly onMissingTranslation?: ((missing: MissingTranslation) => void) | undefined
}

interface Resolved {
  /** The locale whose catalog supplied the table (or the source locale). */
  readonly locale: string
  readonly table: FbtTable
  readonly args: ReadonlyArray<TableArg> | null
}

export function createRuntime<M = never>(options: RuntimeOptions): FbteeRuntime<M> {
  const { gender = "unknown", catalogs, sourceLocale = "en-US", onMissingTranslation } = options
  const locale = localeIdentity(options.locale)
  const viewerGender = toIntlGender(gender)
  const reported = new Set<string>()
  const isSourceLocale = localeHierarchy(sourceLocale).includes(locale)
  const sourceIsLocale = sameLocale(locale, sourceLocale)
  const version = options.version ?? (() => catalogs().size)

  // The chain of catalog locales to try, with whether each is `locale`
  // itself; recomputed only when the catalog set changes.
  let chainVersion = Number.NaN
  let chain: ReadonlyArray<{ readonly id: string; readonly same: boolean }> = []
  const currentChain = () => {
    const current = version()
    if (current !== chainVersion) {
      chainVersion = current
      chain = availableLocaleChain(locale, catalogs().keys(), options).map((id) => ({
        id,
        same: sameLocale(id, locale)
      }))
    }
    return chain
  }

  const lookup = (
    source: FbtTable,
    args: ReadonlyArray<TableArg> | null,
    hk: string | undefined
  ): Resolved => {
    if (hk !== undefined) {
      const all = catalogs()
      for (const { id, same } of currentChain()) {
        const table = all.get(id)?.[hk]
        if (table !== undefined) {
          const localized = args && !same ? localizeArgs(args, id) : args
          return { locale: id, table, args: localized }
        }
      }
      if (onMissingTranslation && !isSourceLocale) {
        const key = `${locale}\u0000${hk}`
        if (!reported.has(key)) {
          reported.add(key)
          onMissingTranslation({ hashKey: hk, locale, sourceLocale })
        }
      }
    }
    const localized = args && !sourceIsLocale ? localizeArgs(args, sourceLocale) : args
    return { locale: sourceLocale, table: source, args: localized }
  }

  const numberResult = (count: number, substitution: Substitution | null): TableArg => {
    const result: TableArg = [numberVariations(count, locale), substitution]
    numberArgs.set(result, count)
    return result
  }

  const format = (value: TokenValue): TokenValue =>
    typeof value === "number" ? formatNumber(value, locale) : value

  const param = (
    label: string,
    value: TokenValue,
    variations?: ReadonlyArray<number>
  ): TableArg => {
    if (variations === undefined) {
      return [null, new Map([[label, value]])]
    }
    if (variations[0] === 0) {
      const n = variations[1] ?? value
      if (typeof n !== "number") {
        throw new TypeError(
          `fbtee: number param "${label}" needs a numeric value or an explicit count`
        )
      }
      return numberResult(n, new Map([[label, format(value)]]))
    }
    return [genderVariations(asIntlGender(variations[1])), new Map([[label, value]])]
  }

  const make = <Output>(finish: (pieces: ReadonlyArray<TokenValue>) => Output) => {
    const cache = new Map<string, Output>()
    const translate = (
      source: FbtTable,
      inputArgs?: ReadonlyArray<TableArg> | null,
      opts?: { hk?: string } | null
    ): Output => {
      const hk = opts?.hk
      const resolved = lookup(source, inputArgs ?? null, hk)
      let { args } = resolved
      if (isBranch(resolved.table) && resolved.table["__vcg"] === 1) {
        args = [[genderVariations(viewerGender), null], ...(args ?? [])]
      }
      const table =
        args && !isPattern(resolved.table)
          ? (access(resolved.table, args, 0) ?? resolved.table)
          : resolved.table
      const pattern = typeof table === "string" ? table : isPair(table) ? table[0] : null
      if (pattern === null) {
        throw new Error(`fbtee: table access did not yield a string for ${hk ?? "(no hash)"}`)
      }
      const substitutions = args ? collectSubstitutions(args) : null
      if (substitutions === null) {
        const cached = cache.get(pattern)
        if (cached !== undefined) {
          return cached
        }
        const result = finish([pattern])
        cache.set(pattern, result)
        return result
      }
      return finish(substitute(pattern, substitutions, resolved.locale))
    }
    const compiled: Compiled<Output> = {
      _: translate,
      _enum: (value) => [[value], null],
      _implicitParam: param,
      _list: (label, items, conjunction, delimiter) => [
        null,
        new Map([[label, list(items, conjunction, delimiter)]])
      ],
      _name: (label, value, g) => [genderVariations(g), new Map([[label, value]])],
      _param: param,
      _plural: (count, label, value) =>
        numberResult(
          count,
          label
            ? new Map([
                [
                  label,
                  value === null || value === undefined
                    ? formatNumber(count, locale)
                    : format(value)
                ]
              ])
            : null
        ),
      _pronoun: (usage, g, opts) => {
        // The compiler passes `human: 1`; hand-written calls may pass `true`.
        if (g === 0 && (opts?.human === true || opts?.human === 1)) {
          throw new Error("fbtee: NOT_A_PERSON cannot be human")
        }
        return [[pronounGenderKey(usage, g), "*"], null]
      },
      _subject: (value) => [genderVariations(value), null]
    }
    const callable = uncompiled.bind(undefined)
    // `fbs.name(...)` is part of the source API; `Function#name` is read-only.
    Object.defineProperty(callable, "name", { writable: true })
    return Object.assign(callable, sourceApi, compiled)
  }

  const fbt: FbtAPI<M> = make(toFbt)
  const fbs: FbsAPI = make(toFbs)

  // fbtee's built-in list strings, with the hashes its catalogs use.
  /** Pattern and hash for joining two non-final list items, per delimiter. */
  const listSeparators: Readonly<Record<Delimiter, readonly [pattern: string, hk: string]>> = {
    semicolon: ["{previous items}; {following items}", "3uo8du"],
    bullet: ["{previous items} • {following items}", "1UOVWD"],
    comma: ["{previous items}, {following items}", "4DAMgG"]
  }

  const pair = (
    pattern: string,
    hk: string,
    a: readonly [string, TokenValue],
    b: readonly [string, TokenValue]
  ): Rich => fbt._(pattern, [fbt._param(a[0], a[1]), fbt._param(b[0], b[1])], { hk })

  function list(
    input: ReadonlyArray<TokenValue | null | undefined>,
    conjunction: Conjunction = "and",
    delimiter: Delimiter = "comma",
    opts?: { serialComma?: boolean }
  ): Rich {
    const items = input.filter(
      (item): item is TokenValue => item !== null && item !== undefined && item !== ""
    )
    const [first] = items
    const last = items.at(-1)
    if (first === undefined || last === undefined) {
      return ""
    }
    if (items.length === 1) {
      return toFbt([first])
    }
    let output: TokenValue = first
    for (const item of items.slice(1, -1)) {
      const args = [
        ["previous items", output],
        ["following items", item]
      ] as const
      const [pattern, hk] = listSeparators[delimiter]
      output = pair(pattern, hk, ...args)
    }
    const serial = opts?.serialComma === true && delimiter === "comma" && items.length > 2
    const head = ["list of items", output] as const
    const tail = ["last item", last] as const
    switch (conjunction) {
      case "and": {
        return serial
          ? pair("{list of items}, and {last item}", "1C255", head, tail)
          : pair("{list of items} and {last item}", "17bm9d", head, tail)
      }
      case "or": {
        return serial
          ? pair("{list of items}, or {last item}", "phH4S", head, tail)
          : pair("{list of items} or {last item}", "3q8AmB", head, tail)
      }
      case "none": {
        if (delimiter === "semicolon") {
          return pair("{previous items}; {last item}", "4zJcb", ["previous items", output], tail)
        }
        return delimiter === "bullet"
          ? pair("{list of items} • {last item}", "1wKCx", head, tail)
          : pair("{list of items}, {last item}", "3Q0iaX", head, tail)
      }
    }
  }

  return { locale, gender, fbs, fbt, list }
}
