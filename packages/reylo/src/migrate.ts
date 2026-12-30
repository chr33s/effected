import { Effect, FileSystem, Path } from "effect"
import * as Migrator from "effect/sql/Migrator"
import * as SqlClient from "effect/sql/SqlClient"
import { splitSql } from "./split-sql.ts"
import { sqlTokens } from "./sql-tokens.ts"
import type { SqlDialect } from "./sql-tokens.ts"

const FILE = /^(\d+)_(.+)\.sql$/u
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/u

export interface MigrateOptions {
  /** Postgres schema whose `reylo_migrations` ledger is used (`set local search_path`). */
  readonly schema?: string
  /** Name of the migrations ledger table. Defaults to `reylo_migrations`. */
  readonly table?: string
}

export interface MigrationFile {
  readonly name: string
  readonly sql: string
}

/**
 * Apply pending `N_name.sql` files from `directory`, recording ids in `reylo_migrations`.
 * Files are read through the `FileSystem` and `Path` services (`NodeServices.layer` from
 * `@effect/platform-node`). A missing directory fails as `MigrationError` (`Failed`).
 */
export function migrate(directory: string, options?: MigrateOptions) {
  return runMigrator(loadFiles(directory), options).pipe(
    Effect.withSpan("migrate", { attributes: { directory } })
  )
}

/**
 * Apply pending `N_name.sql` entries from memory without needing `FileSystem` or `Path`.
 */
export function migrateFiles(files: ReadonlyArray<MigrationFile>, options?: MigrateOptions) {
  return runMigrator(loadInMemory(files), options).pipe(Effect.withSpan("migrateFiles"))
}

function runMigrator<R>(loader: Migrator.Loader<R>, options?: MigrateOptions) {
  const table = options?.table ?? "reylo_migrations"
  const schema = options?.schema
  const run = Migrator.make({})({ loader, table })

  if (schema === undefined) {
    return run
  }

  if (!IDENTIFIER.test(schema)) {
    return Effect.fail(
      new Migrator.MigrationError({
        kind: "Failed",
        message: `Invalid migration schema "${schema}"`
      })
    )
  }

  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    if (dialectOf(sql) !== "postgres") {
      return yield* new Migrator.MigrationError({
        kind: "Failed",
        message: 'Migration "schema" option is only supported on Postgres'
      })
    }

    // Pre-create the ledger table outside the outer migration transaction so a concurrent
    // CREATE TABLE race cannot abort the outer transaction (PostgreSQL 25P02).
    const setSearchPath = sql.unsafe(`set local search_path to "${schema}"`).withoutTransform
    yield* sql
      .withTransaction(
        Effect.andThen(
          setSearchPath,
          sql`CREATE TABLE IF NOT EXISTS ${sql(table)} (
            migration_id integer primary key,
            created_at timestamp with time zone not null default now(),
            name text not null
          )`.withoutTransform
        )
      )
      .pipe(
        Effect.catch((error) =>
          sql
            .withTransaction(
              Effect.andThen(
                setSearchPath,
                sql`select 1 where to_regclass(${table}) is not null`.withoutTransform
              )
            )
            .pipe(Effect.flatMap((rows) => (rows.length > 0 ? Effect.void : Effect.fail(error))))
        )
      )

    return yield* sql.withTransaction(Effect.andThen(setSearchPath, run))
  })
}

const dialectOf = (sql: SqlClient.SqlClient): SqlDialect =>
  sql.onDialectOrElse({
    sqlite: () => "sqlite" as const,
    pg: () => "postgres" as const,
    mysql: () => "mysql" as const,
    orElse: () => "sqlite" as const
  })

function parseEntries<T extends { readonly name: string }>(entries: ReadonlyArray<T>) {
  return entries
    .flatMap((entry) => {
      if (/\.down\.sql$/iu.test(entry.name)) {
        return []
      }

      const match = FILE.exec(entry.name)

      if (match === null) {
        return []
      }

      return [{ id: Number(match[1]), title: match[2] ?? entry.name, entry }]
    })
    .sort((left, right) => left.id - right.id)
}

const loadInMemory = Effect.fn("migrate.loadInMemory")(function* (
  files: ReadonlyArray<MigrationFile>
) {
  const sql = yield* SqlClient.SqlClient
  const dialect = dialectOf(sql)

  return parseEntries(files).map(({ id, title, entry }) =>
    resolve(id, title, splitSql(entry.sql, dialect), dialect)
  )
})

const loadFiles = Effect.fn("migrate.loadFiles")(function* (directory: string) {
  const sql = yield* SqlClient.SqlClient
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dialect = dialectOf(sql)

  const names = yield* Effect.mapError(
    fs.readDirectory(directory),
    (cause) =>
      new Migrator.MigrationError({
        kind: "Failed",
        cause,
        message: "Failed to read migrations directory"
      })
  )

  const migrations = parseEntries(names.map((name) => ({ name })))

  return yield* Effect.forEach(migrations, ({ id, title, entry }) =>
    Effect.map(
      Effect.mapError(
        fs.readFileString(path.join(directory, entry.name)),
        (cause) =>
          new Migrator.MigrationError({
            kind: "Failed",
            cause,
            message: `Failed to read migration "${id}_${title}"`
          })
      ),
      (text) => resolve(id, title, splitSql(text, dialect), dialect)
    )
  )
})

/** The migrator's entry: the loader fails on transaction control so the error reaches the caller unwrapped. */
function resolve(
  id: number,
  title: string,
  statements: ReadonlyArray<string>,
  dialect: SqlDialect
): Migrator.ResolvedMigration {
  const control = statements.find((statement) => isTransactionControl(statement, dialect))

  if (control !== undefined) {
    return [
      id,
      title,
      Effect.fail(
        new Migrator.MigrationError({
          kind: "Failed",
          message: `Migration "${id}_${title}" contains a transaction statement (${control.trim()}). The migrator already runs this file inside a transaction.`
        })
      )
    ]
  }

  const apply = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    for (const statement of statements) {
      yield* sql.unsafe(statement).withoutTransform
    }
  })

  return [id, title, Effect.succeed(apply)]
}

/** Transaction control belongs to the migrator; savepoints are allowed. */
function isTransactionControl(statement: string, dialect: SqlDialect): boolean {
  const words = [...sqlTokens(statement, dialect)].map((token) => token.text.toLowerCase())
  const head = words[0]

  if (head === "rollback") {
    return (
      words[1] !== "to" && !(["work", "transaction"].includes(words[1] ?? "") && words[2] === "to")
    )
  }

  if (["begin", "commit", "end", "abort"].includes(head ?? "")) {
    return true
  }

  if (head === "start" && words[1] === "transaction") {
    return true
  }

  if (head === "prepare" && words[1] === "transaction") {
    return true
  }

  if (head === "set" && words.some((word) => word === "autocommit")) {
    return true
  }

  return head === "xa"
}
