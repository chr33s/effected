export type SqlDialect = "sqlite" | "postgres" | "mysql"

export type SqlToken = {
  readonly kind: "word" | "quoted" | "symbol" | "comment"
  readonly text: string
  readonly start: number
  readonly end: number
}

/** SQL tokens with source ranges; optionally retain comments for schema-file directives. */
export function* sqlTokens(
  sql: string,
  dialect: SqlDialect = "sqlite",
  comments = false
): Generator<SqlToken> {
  for (let index = 0; index < sql.length;) {
    const start = index
    const ch = sql[index]

    if (/\s/u.test(ch)) {
      index++
      continue
    }

    if (
      (sql.startsWith("--", index) &&
        (dialect !== "mysql" || /\s/u.test(sql[index + 2] ?? "\n"))) ||
      (dialect === "mysql" && ch === "#")
    ) {
      const end = sql.indexOf("\n", index)
      index = end < 0 ? sql.length : end + 1

      if (comments) {
        yield { kind: "comment", text: sql.slice(start, index), start, end: index }
      }
      continue
    }

    if (sql.startsWith("/*", index)) {
      const executable = dialect === "mysql" && sql[index + 2] === "!"
      let depth = 1
      index += 2

      while (index < sql.length && depth > 0) {
        if (dialect === "postgres" && sql.startsWith("/*", index)) {
          depth++
          index += 2
        } else if (sql.startsWith("*/", index)) {
          depth--
          index += 2
        } else {
          index++
        }
      }

      if (comments) {
        yield { kind: "comment", text: sql.slice(start, index), start, end: index }
      } else if (executable) {
        const prefix = /^\/\*!\d*\s*/u.exec(sql.slice(start))![0].length
        const offset = start + prefix
        const body = sql.slice(offset, depth === 0 ? index - 2 : index)

        for (const token of sqlTokens(body, dialect)) {
          yield { ...token, start: token.start + offset, end: token.end + offset }
        }
      }

      continue
    }

    const escaped = dialect === "postgres" && /^[eE]'/.test(sql.slice(index, index + 2))
    const quote = escaped ? "'" : ch

    if (
      quote === "'" ||
      quote === '"' ||
      quote === "`" ||
      (dialect === "sqlite" && quote === "[")
    ) {
      const close = quote === "[" ? "]" : quote
      const backslash = escaped || (dialect === "mysql" && quote !== "`")
      index += escaped ? 2 : 1

      while (index < sql.length) {
        if (backslash && sql[index] === "\\") {
          index += 2
        } else if (sql[index++] === close) {
          if (quote !== "[" && sql[index] === close) {
            index++
          } else {
            break
          }
        }
      }

      yield { kind: "quoted", text: sql.slice(start, index), start, end: index }
      continue
    }

    if (ch === "$" && dialect !== "mysql") {
      const tag = /^\$(?:[A-Za-z_][\w]*)?\$/u.exec(sql.slice(index))?.[0]

      if (tag !== undefined) {
        const end = sql.indexOf(tag, index + tag.length)
        index = end < 0 ? sql.length : end + tag.length
        yield { kind: "quoted", text: sql.slice(start, index), start, end: index }
        continue
      }
    }

    if (/[A-Za-z_]/u.test(ch)) {
      while (/[\w$]/u.test(sql[++index] ?? "")) {
        /* identifier */
      }

      yield { kind: "word", text: sql.slice(start, index), start, end: index }
    } else {
      index++
      yield { kind: "symbol", text: ch, start, end: index }
    }
  }
}
