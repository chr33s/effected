import { Match } from "effect"
import type { Analysis, Described, Dialect, EngineIo } from "./reylo-engine.ts"

/**
 * Per result column, whether the table column it reads is declared nullable: `null` for an
 * expression, or when the host cannot tell. Never rejects; MySQL is not traced.
 */
export async function originsOf(
  io: EngineIo,
  dialect: Dialect,
  analysis: Analysis
): Promise<Array<boolean | null>> {
  const unknown = analysis.columns.map(() => null)

  if (analysis.columns.length === 0) {
    return unknown
  }

  try {
    const origins = await Match.value(dialect).pipe(
      Match.when("postgres", () => postgresOrigins(io, analysis.rewritten.sql)),
      Match.when("sqlite", () => sqliteOrigins(io, analysis.rewritten.sql)),
      Match.orElse(() => Promise.resolve(unknown))
    )

    return origins.length === analysis.columns.length ? origins : unknown
  } catch {
    return unknown
  }
}

/** Describe reports each column's table OID and attribute number; `pg_attribute` their NOT NULL. */
async function postgresOrigins(io: EngineIo, sql: string) {
  // SAFETY: a Postgres connection's describe answers with Postgres metadata, never MySQL's.
  const { columns } = (await io.describe(sql)) as Described

  const tables = [...new Set(columns.map((column) => column.table))].filter(
    (table) => Number.isSafeInteger(table) && table > 0
  )

  if (tables.length === 0) {
    return columns.map(() => null)
  }

  const rows = await io.query(
    `select attrelid::int8::text, attnum::int8::text, case when attnotnull then 0 else 1 end from pg_catalog.pg_attribute where attrelid in (${tables.join(", ")}) and attnum > 0`,
    []
  )

  const nullable = new Map(
    rows.map(([table, attnum, flag]) => [
      `${String(table)}.${String(attnum)}`,
      String(flag) === "1"
    ])
  )

  return columns.map((column) => nullable.get(`${column.table}.${column.attnum}`) ?? null)
}

/** `sqlite3_column_origin_name` per column; `table_info` for NOT NULL, and INTEGER PRIMARY KEY (the rowid). */
async function sqliteOrigins(io: EngineIo, sql: string) {
  const origins = await io.columnOrigins?.(sql)

  if (origins === undefined) {
    throw new Error("SQLite column origins are unavailable")
  }

  const tables = new Map<string, Map<string, boolean>>()

  for (const table of new Set(origins.flatMap((origin) => (origin ? [origin.table] : [])))) {
    const rows = await io.query(`select name, "notnull", pk, type from pragma_table_xinfo(?)`, [
      table
    ])
    const indexes = await io.query(`select origin from pragma_index_list(?)`, [table])
    // A true rowid-alias `INTEGER PRIMARY KEY` has no autoindex with origin = 'pk';
    // `INTEGER PRIMARY KEY DESC` creates one and permits NULL.
    const hasPkIndex = indexes.some(([origin]) => String(origin) === "pk")

    const pkCount = rows.filter(([, , pk]) => Number(pk) > 0).length

    tables.set(
      table,
      new Map(
        rows.map(([name, notNull, pk, type]) => [
          String(name),
          Number(notNull) === 0 &&
            !(pkCount === 1 && !hasPkIndex && Number(pk) > 0 && /^integer$/iu.test(String(type)))
        ])
      )
    )
  }

  return origins.map((origin) =>
    origin === null ? null : (tables.get(origin.table)?.get(origin.column) ?? null)
  )
}
