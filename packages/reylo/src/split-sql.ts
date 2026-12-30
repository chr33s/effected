import { sqlTokens } from "./sql-tokens.ts"
import type { SqlDialect } from "./sql-tokens.ts"

const STATEMENT_START = /^(?:select|insert|update|delete|replace|with|values|end)\b/iu

/** `END IF` closes a compound statement. It does not close the routine that contains it. */
const COMPOUND_END = new Set(["IF", "LOOP", "WHILE", "REPEAT", "FOREACH", "CASE"])

const ATTACHED_PREFIX = new Set([".", ":", "@", "$"])
const SINGLE_STATEMENT_BODY = new Set([
  "SET",
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "REPLACE",
  "RETURN",
  "CALL",
  "DO"
])

/**
 * Split on semicolons outside quotes, comments, routine/trigger bodies, and `CASE` expressions.
 * A SQLite trigger `BEGIN` opens a body only when a statement follows it. MySQL triggers,
 * procedures, and functions count nested `BEGIN`/`END` (including `DECLARE`/`SET` bodies);
 * `END` closes a block only as its own statement, so `END IF` and a column named `end` don't.
 * Transaction `BEGIN`/`COMMIT`/`ROLLBACK` stay separate statements.
 */
export function splitSql(sql: string, dialect?: SqlDialect): Array<string> {
  const statements: Array<string> = []
  const tokens = [...sqlTokens(sql, dialect)]
  let start = 0
  let hasSql = false
  let caseDepth = 0
  let parenDepth = 0
  let mode: "sql" | "create" | "create-definer" | "trigger" | "routine" = "sql"
  let body = 0
  let routineDepth = 0
  let statementStart = true

  for (const [index, token] of tokens.entries()) {
    if (token.kind === "symbol" && token.text === ";") {
      if (body === 0 && routineDepth === 0 && caseDepth === 0) {
        if (hasSql) {
          statements.push(sql.slice(start, token.start).trim())
        }
        start = token.end
        hasSql = false
        mode = "sql"
        parenDepth = 0
      }

      statementStart = true
      continue
    }

    hasSql = true
    const initial = statementStart
    statementStart = false

    if (token.kind === "symbol") {
      if (token.text === "(") {
        parenDepth++
      } else if (token.text === ")" && parenDepth > 0) {
        parenDepth--
      }
      continue
    }

    if (token.kind !== "word") {
      continue
    }

    const prev = tokens[index - 1]
    if (prev?.kind === "symbol" && prev.end === token.start && ATTACHED_PREFIX.has(prev.text)) {
      continue
    }

    const upper = token.text.toUpperCase()
    const next = tokens[index + 1]
    const nextWord = next?.kind === "word" ? next.text.toUpperCase() : ""

    if (mode === "routine") {
      // Branches and loops can open a block without a preceding semicolon.
      // CASE expressions also contain THEN/ELSE, but their values are not statements.
      if (upper === "CASE" && (!initial || caseDepth > 0) && prev?.text.toUpperCase() !== "END") {
        caseDepth++
      } else if (upper === "END" && caseDepth > 0) {
        caseDepth--
        continue
      }

      if (caseDepth === 0 && ["THEN", "ELSE", "DO", "LOOP", "REPEAT"].includes(upper)) {
        statementStart = true
      }

      // A single-statement MySQL trigger or routine body (e.g. `SET NEW.begin = 1` or `SELECT begin ...`) has no BEGIN/END block.
      // Exclude trigger event keywords (`BEFORE|AFTER INSERT|UPDATE|DELETE`).
      const prevUpper = prev?.kind === "word" ? prev.text.toUpperCase() : ""
      if (
        dialect === "mysql" &&
        routineDepth === 0 &&
        parenDepth === 0 &&
        prevUpper !== "BEFORE" &&
        prevUpper !== "AFTER" &&
        SINGLE_STATEMENT_BODY.has(upper)
      ) {
        mode = "sql"
        continue
      }

      // The opening BEGIN follows the parameter list; a later one nests at statement start or after a label (`lbl: BEGIN`).
      const labeled = prev?.kind === "symbol" && prev.text === ":"
      const opensRoutine =
        parenDepth === 0 &&
        (routineDepth === 0 ? dialect !== "postgres" || nextWord === "ATOMIC" : initial || labeled)

      if (upper === "BEGIN" && opensRoutine) {
        routineDepth++
        statementStart = true
      } else if (upper === "END" && routineDepth > 0 && initial && !COMPOUND_END.has(nextWord)) {
        routineDepth--
      }
    } else if (upper === "CASE") {
      caseDepth++
    } else if (upper === "END") {
      if (caseDepth > 0) {
        caseDepth--
      } else if (body > 0 && initial) {
        body = 0
      }
    } else if (upper === "BEGIN" && mode === "trigger" && STATEMENT_START.test(nextWord)) {
      body = 1
      statementStart = true
    } else if (initial && upper === "CREATE") {
      mode = "create"
    } else if (mode === "create" || mode === "create-definer") {
      // TEMP, OR, REPLACE, AGGREGATE, and MySQL DEFINER = user@host may sit between CREATE and TRIGGER/PROCEDURE/FUNCTION.
      if (upper === "TRIGGER") {
        mode = dialect === "mysql" ? "routine" : "trigger"
      } else if (upper === "PROCEDURE" || upper === "FUNCTION") {
        mode = "routine"
      } else if (dialect === "mysql" && upper === "DEFINER") {
        mode = "create-definer"
      } else if (mode === "create-definer") {
        if (upper === "VIEW" || upper === "EVENT" || upper === "TABLE") {
          mode = "sql"
        }
      } else if (
        upper !== "TEMP" &&
        upper !== "TEMPORARY" &&
        upper !== "OR" &&
        upper !== "REPLACE" &&
        upper !== "AGGREGATE"
      ) {
        mode = "sql"
      }
    }
  }

  if (hasSql) {
    statements.push(sql.slice(start).trim())
  }

  return statements
}

/** Conservatively exclude writes, including data-modifying CTEs, from repeated execution. */
export function isSingleRead(sql: string, dialect: SqlDialect | undefined = "sqlite"): boolean {
  const tokens = [...sqlTokens(sql, dialect)]
  const firstWord = tokens.find((token) => token.kind === "word")?.text.toLowerCase() ?? ""

  if (!["select", "with", "values"].includes(firstWord)) {
    return false
  }

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]

    if (token?.kind !== "word") {
      continue
    }

    const word = token.text.toLowerCase()

    if (["insert", "update", "delete", "merge", "into"].includes(word)) {
      return false
    }

    // `REPLACE(...)` is a scalar string function; `REPLACE INTO` / `OR REPLACE` is a write.
    if (word === "replace") {
      const next = tokens[i + 1]

      if (!(next?.kind === "symbol" && next.text === "(")) {
        return false
      }
    }
  }

  return splitSql(sql, dialect).length === 1
}
