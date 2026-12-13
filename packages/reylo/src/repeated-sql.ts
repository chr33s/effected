import { splitSql } from "./split-sql.ts"
import { sqlTokens } from "./sql-tokens.ts"
import type { SqlToken, SqlDialect } from "./sql-tokens.ts"
import type { SqlDiagnostic } from "./emit-contract.ts"
import type { StatementPart, StatementProgram } from "./statement-program.ts"

type TextPart = { readonly text: string; readonly start: number }

type ParameterPart = { readonly parameter: string; readonly start: number; readonly end: number }

type RepeatPart = {
  readonly repeat: string
  readonly group: string
  readonly join: "AND" | "OR"
  readonly start: number
  readonly end: number
}

export type SourcePart = TextPart | ParameterPart | RepeatPart

export type SourceCase = {
  readonly tag: string
  readonly parts: ReadonlyArray<SourcePart>
  readonly start: number
}

export type SourceGroup = { readonly name: string; readonly cases: ReadonlyArray<SourceCase> }

export type RepeatedSql = {
  readonly source: string
  readonly root: ReadonlyArray<SourcePart>
  readonly groups: ReadonlyArray<SourceGroup>
  readonly program: StatementProgram
}

export type RepeatedBinding = {
  readonly alias: string
  readonly scope: string
  readonly name: string
  readonly start: number
  readonly end: number
}

export type RepeatedSample = {
  readonly sql: string
  readonly positional: string
  readonly bindings: ReadonlyArray<RepeatedBinding>
  readonly origins: ReadonlyArray<number>
}

const repeatPattern =
  /^\/\*\s*@repeat\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([A-Za-z_][A-Za-z0-9_]*)\s+(AND|OR)\s*\*\/$/u

const casePattern = /^\/\*\s*@case\s+([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\s*\*\/$/u
const endPattern = /^\/\*\s*@endcase\s*\*\/$/u
const directive = /^\/\*\s*@(repeat|case|endcase)\b/u
const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/u
const reserved = new Set(["__proto__", "constructor", "prototype"])
const bytes = (source: string, index: number) => Buffer.byteLength(source.slice(0, index))

const problem = (
  source: string,
  message: string,
  start: number,
  end = start + 1
): SqlDiagnostic => ({
  message,
  start: bytes(source, start),
  length: Math.max(1, Buffer.byteLength(source.slice(start, end))),
  code: 30
})

export const bindingScope = (group?: string, tag?: string) =>
  group === undefined ? "root" : JSON.stringify([group, tag])

const toRuntimeParts = (parts: ReadonlyArray<SourcePart>): Array<StatementPart> =>
  parts.map((part) =>
    "text" in part
      ? part.text
      : "parameter" in part
        ? { parameter: part.parameter }
        : { repeat: part.repeat, group: part.group, join: part.join }
  )

/** Definitions are footer expressions, never independent statements or unchecked SQL strings. */
export function parseRepeatedSql(source: string, dialect: SqlDialect = "postgres") {
  const tokens = [...sqlTokens(source, dialect, true)]
  const marked = tokens.filter((token) => token.kind === "comment" && directive.test(token.text))

  if (!marked.length) {
    return { ok: true as const, value: undefined }
  }
  const diagnostics: Array<SqlDiagnostic> = []

  const definitions: Array<{
    group: string
    tag: string
    start: number
    body: number
    end: number
    close: number
  }> = []

  let open: { group: string; tag: string; start: number; body: number } | undefined
  let footer = source.length

  for (const token of marked) {
    const branch = casePattern.exec(token.text)

    if (branch) {
      if (open) {
        diagnostics.push(
          problem(source, "Expression cases cannot be nested", token.start, token.end)
        )
      } else {
        footer = Math.min(footer, token.start)
        open = {
          group: branch[1] ?? "",
          tag: branch[2] ?? "",
          start: token.start,
          body: token.end
        }
      }
    } else if (endPattern.test(token.text)) {
      if (!open) {
        diagnostics.push(problem(source, "Unexpected @endcase", token.start, token.end))
      } else {
        definitions.push({ ...open, end: token.start, close: token.end })
        open = undefined
      }
    } else if (repeatPattern.test(token.text)) {
      if (!open && token.start >= footer) {
        diagnostics.push(
          problem(
            source,
            "Only expression definitions may follow the query",
            token.start,
            token.end
          )
        )
      }
    } else {
      diagnostics.push(
        problem(source, "Malformed repeated-expression directive", token.start, token.end)
      )
    }
  }

  if (open) {
    diagnostics.push(problem(source, "Expression case is missing @endcase", open.start))
  }

  for (const token of tokens) {
    if (token.start < footer || token.kind === "comment") {
      continue
    }

    if (
      !definitions.some(
        (definition) => token.start >= definition.body && token.end <= definition.end
      )
    ) {
      diagnostics.push(
        problem(source, "Only expression definitions may follow the query", token.start, token.end)
      )
    }
  }

  const pieces = (start: number, end: number, tagged: boolean) => {
    const parts: Array<SourcePart> = []
    const local = tokens.filter((token) => token.start >= start && token.end <= end)
    let cursor = start

    const flush = (until: number) => {
      if (until > cursor) {
        parts.push({ text: source.slice(cursor, until), start: cursor })
      }
    }

    for (const [index, token] of local.entries()) {
      const repeat = token.kind === "comment" ? repeatPattern.exec(token.text) : null

      if (repeat) {
        const name = repeat[1] ?? ""

        if (reserved.has(name) || (tagged && name === "_tag")) {
          diagnostics.push(
            problem(source, "Reserved expression-list parameter name", token.start, token.end)
          )
        }
        flush(token.start)
        parts.push({
          repeat: name,
          group: repeat[2] ?? "",
          join: repeat[3] === "AND" ? "AND" : "OR",
          start: token.start,
          end: token.end
        })
        cursor = token.end
        continue
      }

      const next = local[index + 1]
      const previous = local[index - 1]

      if (
        token.kind !== "symbol" ||
        token.text !== ":" ||
        !next ||
        next.kind !== "word" ||
        next.start !== token.end ||
        (previous?.text === ":" && previous.end === token.start)
      ) {
        continue
      }
      const name = next.text

      if (!identifier.test(name) || reserved.has(name) || (tagged && name === "_tag")) {
        diagnostics.push(
          problem(source, "Unsupported repeated-expression parameter name", token.start, next.end)
        )
      }
      flush(token.start)
      parts.push({ parameter: name, start: token.start, end: next.end })
      cursor = next.end
    }

    flush(end)

    return parts
  }

  if (splitSql(source.slice(0, footer), dialect).length !== 1) {
    diagnostics.push(problem(source, "Repeated expressions require exactly one statement", 0))
  }
  const root = pieces(0, footer, false)
  const groups = new Map<string, Array<SourceCase>>()

  for (const definition of definitions) {
    const bodyTokens = tokens.filter(
      (token) =>
        token.start >= definition.body &&
        token.end <= definition.end &&
        (token.kind !== "comment" || repeatPattern.test(token.text))
    )

    const stack: Array<SqlToken> = []

    for (const token of bodyTokens) {
      if (token.kind !== "symbol") {
        continue
      }

      if (token.text === ";") {
        diagnostics.push(
          problem(source, "Expression cases cannot contain statements", token.start, token.end)
        )
      }

      if (token.text === "(" || token.text === "[") {
        stack.push(token)
      } else if (token.text === ")" || token.text === "]") {
        const first = stack.pop()

        if (!first || (first.text === "(" ? token.text !== ")" : token.text !== "]")) {
          diagnostics.push(problem(source, "Unbalanced expression case", token.start, token.end))
        }
      }
    }

    if (stack.length || !bodyTokens.length) {
      diagnostics.push(
        problem(
          source,
          "Expression case must contain a balanced expression",
          definition.body,
          definition.end
        )
      )
    }
    const cases = groups.get(definition.group) ?? []

    if (cases.some((branch) => branch.tag === definition.tag)) {
      diagnostics.push(problem(source, "Duplicate expression case", definition.start))
    }
    cases.push({
      tag: definition.tag,
      parts: pieces(definition.body, definition.end, true),
      start: definition.start
    })
    groups.set(definition.group, cases)
  }

  const active = new Set<string>()
  const reached = new Set<string>()

  const visit = (parts: ReadonlyArray<SourcePart>) => {
    const names = new Map<string, string>()

    for (const part of parts) {
      if ("text" in part) {
        continue
      }
      const name = "parameter" in part ? part.parameter : part.repeat
      const parameterKind = "parameter" in part ? "scalar" : part.group
      const found = names.get(name)

      if (found !== undefined && found !== parameterKind) {
        diagnostics.push(
          problem(
            source,
            "A parameter cannot have conflicting expression shapes",
            part.start,
            part.end
          )
        )
      }
      names.set(name, parameterKind)

      if ("parameter" in part) {
        continue
      }
      const cases = groups.get(part.group)

      if (!cases) {
        diagnostics.push(
          problem(source, `Unknown expression group: ${part.group}`, part.start, part.end)
        )
        continue
      }

      if (active.has(part.group)) {
        diagnostics.push(
          problem(source, "Expression groups cannot be recursive", part.start, part.end)
        )
        continue
      }

      if (reached.has(part.group)) {
        continue
      }
      active.add(part.group)

      for (const branch of cases) {
        visit(branch.parts)
      }
      active.delete(part.group)
      reached.add(part.group)
    }
  }

  visit(root)

  for (const [name, cases] of groups) {
    if (!reached.has(name)) {
      diagnostics.push(problem(source, `Unused expression group: ${name}`, cases[0]?.start ?? 0))
    }
  }

  if (diagnostics.length) {
    return { ok: false as const, diagnostics }
  }

  const sourceGroups = [...groups].map(([name, cases]) => ({ name, cases }))

  return {
    ok: true as const,
    value: {
      source,
      root,
      groups: sourceGroups,
      program: {
        root: toRuntimeParts(root),
        groups: sourceGroups.map((group) => ({
          name: group.name,
          cases: group.cases.map((branch) => ({
            tag: branch.tag,
            parts: toRuntimeParts(branch.parts)
          }))
        }))
      }
    } satisfies RepeatedSql
  }
}

/** Empty and doubled-case probes check branch types and closure under boolean composition. */
export function repeatedSamples(query: RepeatedSql, dialect: SqlDialect = "postgres") {
  const groups = new Map(query.groups.map((group) => [group.name, group]))

  const build = (empty: boolean, selected?: { group: string; tag: string }) => {
    const sql: Array<string> = []
    const positional: Array<string> = []
    const origins: Array<number> = []
    const bindings: Array<RepeatedBinding> = []
    let nodes = 0

    const append = (text: string, start: number, end?: number) => {
      sql.push(text)
      const origin = bytes(query.source, start)
      const length = Buffer.byteLength(text)

      const width =
        end === undefined ? length : Math.max(1, Buffer.byteLength(query.source.slice(start, end)))

      for (let index = 0; index < length; index++) {
        origins.push(origin + Math.min(index, width - 1))
      }
    }

    const render = (parts: ReadonlyArray<SourcePart>, scope: string) => {
      for (const part of parts) {
        if (++nodes > 4096) {
          return false
        }

        if ("text" in part) {
          append(part.text, part.start)
          positional.push(part.text)
        } else if ("parameter" in part) {
          const alias = `__repeated_${bindings.length}`
          bindings.push({
            alias,
            scope,
            name: part.parameter,
            start: bytes(query.source, part.start),
            end: bytes(query.source, part.end)
          })
          append(`:${alias}`, part.start, part.end)
          positional.push(dialect === "sqlite" ? "?" : `$${bindings.length}`)
        } else {
          append("(", part.start, part.end)
          positional.push("(")
          const group = groups.get(part.group)

          const cases =
            empty || !group
              ? []
              : group.cases.flatMap((branch) =>
                  selected?.group !== part.group || selected.tag === branch.tag
                    ? [branch, branch]
                    : []
                )

          if (!cases.length) {
            const value = part.join === "AND" ? "TRUE" : "FALSE"
            append(value, part.start, part.end)
            positional.push(value)
          }

          for (const [index, branch] of cases.entries()) {
            if (index) {
              const separator = `\n${part.join}\n`
              append(separator, part.start, part.end)
              positional.push(separator)
            }

            append("(", branch.start)
            positional.push("(")

            if (!render(branch.parts, bindingScope(part.group, branch.tag))) {
              return false
            }
            append("\n)", branch.start)
            positional.push("\n)")
          }

          append("\n)", part.start)
          positional.push("\n)")
        }
      }

      return true
    }

    if (!render(query.root, bindingScope())) {
      return undefined
    }

    return {
      sql: sql.join(""),
      positional: positional.join(""),
      bindings,
      origins
    } satisfies RepeatedSample
  }

  const samples = [
    build(true),
    build(false),
    ...query.groups.flatMap((group) =>
      group.cases.map((branch) => build(false, { group: group.name, tag: branch.tag }))
    )
  ]

  if (samples.some((sample) => sample === undefined)) {
    return {
      ok: false as const,
      diagnostics: [
        problem(
          query.source,
          "Expression definitions expand beyond the analysis limit; split the groups",
          0
        )
      ]
    }
  }

  return { ok: true as const, samples: samples.filter((sample) => sample !== undefined) }
}

export function repeatedLocation(sample: RepeatedSample, diagnostic: SqlDiagnostic): SqlDiagnostic {
  const start = sample.origins[diagnostic.start] ?? 0
  const end = sample.origins[diagnostic.start + Math.max(1, diagnostic.length) - 1] ?? start

  return { ...diagnostic, start, length: Math.max(1, end - start + 1) }
}
