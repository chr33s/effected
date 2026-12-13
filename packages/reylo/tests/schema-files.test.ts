import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, it } from "node:test"
import { Effect } from "effect"
import * as schema from "../src/schema-files.ts"
import { run } from "./helpers.ts"

const schemaFiles = (root: string, patterns: ReadonlyArray<string>) =>
  run(schema.schemaFiles(root, patterns))

const root = mkdtempSync(join(tmpdir(), "reylo-schema-glob-"))

after(() => rmSync(root, { recursive: true, force: true }))

for (const name of [
  "schema.sql",
  "migrations/10_add.sql",
  "migrations/2_add.sql",
  "migrations/3_add.down.sql",
  "migrations/.hidden.sql",
  "migrations/node_modules/package/4_add.sql"
]) {
  mkdirSync(dirname(join(root, name)), { recursive: true })
  writeFileSync(join(root, name), "select 1;")
}

mkdirSync(join(root, "migrations/directory.sql"))

symlinkSync(join(root, "schema.sql"), join(root, "migrations/1_link.sql"))

it("discovers only schema files, sorts numerically, and removes duplicate matches", async () => {
  assert.deepEqual(
    await schemaFiles(root, ["schema.sql", "migrations/**/*.sql", "migrations/2_add.sql"]),
    {
      files: [
        "schema.sql",
        "migrations/1_link.sql",
        "migrations/2_add.sql",
        "migrations/10_add.sql"
      ].map((name) => join(root, name))
    }
  )
})

it("supports braces, extglobs, absolute patterns, and explicit hidden files", async () => {
  assert.deepEqual(
    await schemaFiles(root, [
      "migrations/{2,10}_add.sql",
      "migrations/@(2|10)_add.sql",
      join(root, "migrations/[12]*_add.sql"),
      "migrations/.hidden.sql"
    ]),
    {
      files: ["migrations/2_add.sql", "migrations/10_add.sql", "migrations/.hidden.sql"].map(
        (name) => join(root, name)
      )
    }
  )
})

it("reports missing files and unmatched patterns with previously resolved files", async () => {
  assert.deepEqual(await schemaFiles(root, ["schema.sql", "missing.sql"]), {
    files: [join(root, "schema.sql")],
    error: '"schema" in .reylo.yaml names missing.sql, which does not exist'
  })
  assert.deepEqual(await schemaFiles(root, ["missing/*.sql"]), {
    files: [],
    error: '"schema" in .reylo.yaml names missing/*.sql, which matches no file'
  })
})

for (const dialect of ["sqlite", "postgres"] as const) {
  it(`preserves directive-like text inside ${dialect} literals and comments`, async () => {
    const path = join(root, `${dialect}-literals.sql`)

    const literal =
      "first\n-- migrate:down\n\\restrict keep\nCREATE TABLE sqlite_sequence(name,seq);\nlast"

    const value = dialect === "postgres" ? `$body$${literal}$body$` : `'${literal}'`
    writeFileSync(
      path,
      `
      /*
      -- +goose Down
      */
      create table literal_text(value text);
      insert into literal_text values (${value});
      -- +migrate Down
      drop table literal_text;
    `
    )

    const rows = await run(
      Effect.scoped(
        Effect.flatMap(schema.openSchemaDatabase(dialect, [path], root), (database) =>
          Effect.promise(() => database.query("select value from literal_text", []))
        )
      )
    )

    assert.deepEqual(rows, [[literal]])
  })
}

for (const dialect of ["sqlite", "postgres"] as const) {
  it(`names the ${dialect} schema file that fails to load`, async () => {
    const path = join(root, `${dialect}-broken.sql`)

    writeFileSync(path, "create table ok (id integer);\ncreate tabel broken (id integer);\n")

    const failure = await run(
      Effect.flip(Effect.scoped(schema.openSchemaDatabase(dialect, [path], root)))
    )

    assert.equal(failure._tag, "SchemaLoadError")
    assert.match(failure.message, new RegExp(`^Cannot load the schema: ${path}: `, "u"))
    assert.match(failure.message, /tabel|syntax/iu)
  })
}

it("refuses a mysql schema file", async () => {
  const failure = await run(
    Effect.flip(Effect.scoped(schema.openSchemaDatabase("mysql", [], root)))
  )

  assert.equal(failure._tag, "SchemaLoadError")
  assert.match(failure.message, /MySQL 8\.4 server/u)
})
