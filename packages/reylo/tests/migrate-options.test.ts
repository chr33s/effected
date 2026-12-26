import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { PgClient } from "@effect/sql-pg"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { PGlite } from "@electric-sql/pglite"
import { Effect, Stream } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as SqlClient from "effect/sql/SqlClient"
import type { Connection } from "effect/sql/SqlConnection"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import { migrateFiles } from "../src/migrate.ts"
import { anyEngine, resolveNativeProject } from "../src/reylo-engine.ts"

function pgliteClient(database: PGlite) {
  const exec = (sql: string, params: ReadonlyArray<unknown> = []) =>
    Effect.tryPromise({
      try: async () => (await database.query<object>(sql, [...params])).rows,
      catch: (cause) =>
        new SqlError({
          reason: new UnknownError({
            cause,
            message: cause instanceof Error ? cause.message : String(cause)
          })
        })
    })

  const execValues = (sql: string, params: ReadonlyArray<unknown> = []) =>
    exec(sql, params).pipe(Effect.map((rows) => rows.map((row) => Object.values(row))))

  const connection: Connection = {
    execute: (sql, params) => exec(sql, params),
    executeRaw: (sql, params) => exec(sql, params),
    executeValues: (sql, params) => execValues(sql, params),
    executeValuesUnprepared: (sql, params) => execValues(sql, params),
    executeUnprepared: (sql, params) => exec(sql, params),
    executeStream: (sql, params) => Stream.fromIterableEffect(exec(sql, params))
  }

  return SqlClient.make({
    acquirer: Effect.succeed(connection),
    compiler: PgClient.makeCompiler(),
    spanAttributes: [],
    driver: "pglite"
  }).pipe(Effect.provide(Reactivity.layer))
}

describe("migrateFiles and MigrateOptions", () => {
  it("applies in-memory migrations without FileSystem and supports custom table", async () => {
    const applied = await Effect.runPromise(
      Effect.gen(function* () {
        const first = yield* migrateFiles(
          [
            { name: "2_seed.sql", sql: "insert into items (name) values ('a')" },
            { name: "README.md", sql: "ignored" },
            { name: "1_init.sql", sql: "create table items (name text not null)" }
          ],
          { table: "custom_migrations" }
        )
        const second = yield* migrateFiles(
          [{ name: "1_init.sql", sql: "create table items (name text not null)" }],
          { table: "custom_migrations" }
        )
        const sql = yield* SqlClient.SqlClient
        const rows = yield* sql<{ readonly name: string }>`select name from items`
        const ledger = yield* sql<{ readonly name: string }>`select name from custom_migrations`
        return { first, second, rows, ledger }
      }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })))
    )

    assert.deepEqual(applied.first, [
      [1, "init"],
      [2, "seed"]
    ])
    assert.deepEqual(applied.second, [])
    assert.deepEqual(
      applied.rows.map((row) => row.name),
      ["a"]
    )
    assert.deepEqual(
      applied.ledger.map((row) => row.name),
      ["init", "seed"]
    )
  })

  it("rejects an invalid schema identifier", async () => {
    const error = await Effect.runPromise(
      migrateFiles([], { schema: "bad; drop table users" }).pipe(
        Effect.provide(SqliteClient.layer({ filename: ":memory:" })),
        Effect.flip
      )
    )
    assert.equal(error._tag, "MigrationError")
    assert.match(error.message, /Invalid migration schema/)
  })

  it("rejects schema option on non-Postgres dialects", async () => {
    const error = await Effect.runPromise(
      migrateFiles([], { schema: "tenant_a" }).pipe(
        Effect.provide(SqliteClient.layer({ filename: ":memory:" })),
        Effect.flip
      )
    )
    assert.equal(error._tag, "MigrationError")
    assert.match(error.message, /only supported on Postgres/)
  })

  it("isolates Postgres migrations per schema without leaking search_path", async () => {
    const database = await PGlite.create()
    try {
      await database.exec("create schema tenant_a; create schema tenant_b;")
      const sql = await Effect.runPromise(pgliteClient(database))
      const files = [
        { name: "1_init.sql", sql: "create table items (name text not null)" },
        { name: "2_seed.sql", sql: "insert into items (name) values ('a')" }
      ]

      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const initialPath = yield* sql<{ readonly search_path: string }>`show search_path`
          const firstA = yield* migrateFiles(files, { schema: "tenant_a" })
          const secondA = yield* migrateFiles(files, { schema: "tenant_a" })
          const firstB = yield* migrateFiles(files, {
            schema: "tenant_b",
            table: "custom_ledger"
          })
          const finalPath = yield* sql<{ readonly search_path: string }>`show search_path`
          const rowsA = yield* sql<{ readonly name: string }>`select name from tenant_a.items`
          const rowsB = yield* sql<{ readonly name: string }>`select name from tenant_b.items`
          const ledgerA = yield* sql<{
            readonly name: string
          }>`select name from tenant_a.reylo_migrations order by migration_id`
          const ledgerB = yield* sql<{
            readonly name: string
          }>`select name from tenant_b.custom_ledger order by migration_id`
          const publicItems = yield* sql<{
            readonly reg: string | null
          }>`select to_regclass('public.items') as reg`
          return {
            initialPath: initialPath[0]?.search_path,
            finalPath: finalPath[0]?.search_path,
            firstA,
            secondA,
            firstB,
            rowsA,
            rowsB,
            ledgerA,
            ledgerB,
            publicItems: publicItems[0]?.reg
          }
        }).pipe(Effect.provideService(SqlClient.SqlClient, sql))
      )

      assert.deepEqual(result.firstA, [
        [1, "init"],
        [2, "seed"]
      ])
      assert.deepEqual(result.secondA, [])
      assert.deepEqual(result.firstB, [
        [1, "init"],
        [2, "seed"]
      ])
      assert.equal(result.finalPath, result.initialPath)
      assert.deepEqual(
        result.rowsA.map((row) => row.name),
        ["a"]
      )
      assert.deepEqual(
        result.rowsB.map((row) => row.name),
        ["a"]
      )
      assert.deepEqual(
        result.ledgerA.map((row) => row.name),
        ["init", "seed"]
      )
      assert.deepEqual(
        result.ledgerB.map((row) => row.name),
        ["init", "seed"]
      )
      assert.equal(result.publicItems, null)
    } finally {
      await database.close()
    }
  })
})

describe("REYLO_DIRECT_URL", () => {
  it("overrides direct_url from .reylo.yaml", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reylo-direct-url-"))
    try {
      writeFileSync(
        join(dir, ".reylo.yaml"),
        "direct_url: postgres://user:pass@127.0.0.1:5418/app\n"
      )
      const host = await anyEngine(dir)
      const resolved = resolveNativeProject(host, dir, {
        REYLO_DIRECT_URL: "postgres://user:pass@127.0.0.1:5432/app"
      })
      assert.equal(resolved.url, "postgres://user:pass@127.0.0.1:5432/app")
      assert.equal(resolved.urlSource, "REYLO_DIRECT_URL")
      assert.equal(resolved.error, undefined)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("ignores blank REYLO_DIRECT_URL and falls back to direct_url", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reylo-direct-url-blank-"))
    try {
      writeFileSync(
        join(dir, ".reylo.yaml"),
        "direct_url: postgres://user:pass@127.0.0.1:5418/app\n"
      )
      const host = await anyEngine(dir)
      const resolved = resolveNativeProject(host, dir, {
        REYLO_DIRECT_URL: "   "
      })
      assert.equal(resolved.url, "postgres://user:pass@127.0.0.1:5418/app")
      assert.match(resolved.urlSource, /direct_url/)
      assert.equal(resolved.error, undefined)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
