import { Effect, FileSystem, Path } from "effect"
import * as Migrator from "effect/sql/Migrator"
import * as SqlClient from "effect/sql/SqlClient"
import { splitSql } from "./split-sql.ts"
import { sqlTokens } from "./sql-tokens.ts"
import type { SqlDialect } from "./sql-tokens.ts"

const FILE = /^(\d+)_(.+)\.sql$/u

/**
 * Apply pending `N_name.sql` files from `directory`, recording ids in `reylo_migrations`.
 * Files are read through the `FileSystem` and `Path` services (`NodeServices.layer` from
 * `@effect/platform-node`). A missing directory fails as `MigrationError` (`Failed`).
 */
export function migrate(directory: string) {
  return Migrator.make({})({ loader: loadFiles(directory), table: "reylo_migrations" }).pipe(
    Effect.withSpan("migrate", { attributes: { directory } })
  )
}

const loadFiles = Effect.fn("migrate.loadFiles")(function* (directory: string) {
  const sql = yield* SqlClient.SqlClient
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  const dialect = sql.onDialectOrElse({
    sqlite: () => "sqlite" as const,
    pg: () => "postgres" as const,
    mysql: () => "mysql" as const,
    orElse: () => "sqlite" as const
  })

  const names = yield* Effect.mapError(
    fs.readDirectory(directory),
    (cause) =>
      new Migrator.MigrationError({
        kind: "Failed",
        cause,
        message: "Failed to read migrations directory"
      })
  )

  const migrations = names
    .flatMap((name) => {
      const match = FILE.exec(name)

      if (match === null) {
        return []
      }

      return [{ id: Number(match[1]), title: match[2] ?? name, name }]
    })
    .sort((left, right) => left.id - right.id)

  return yield* Effect.forEach(migrations, ({ id, title, name }) =>
    Effect.map(
      Effect.mapError(
        fs.readFileString(path.join(directory, name)),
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
