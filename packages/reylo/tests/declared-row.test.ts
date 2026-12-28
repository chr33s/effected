import assert from "node:assert/strict"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { after, it } from "node:test"
import { emitModule, resolveNodeModule, tempProject } from "./helpers.ts"
import type { Project } from "./helpers.ts"

const projects: Array<Project> = []

after(() => Promise.all(projects.map((project) => project.cleanup())))

const SCHEMA = `create table lists (id text primary key not null, name text not null);
create table prices (id text primary key not null, list_id text, amount integer not null, note text, qty integer);
`

const QUERY = `select p.id, p.list_id, p.amount, upper(p.list_id) as up, l.name
from prices p left join lists l on l.id = p.list_id
where p.list_id = :list and p.note is not null
`

/** Both emitted row schemas, by field. */
async function rows(project: Project, sql = QUERY) {
  const emitted = await emitModule(join(project.dir, "query.sql"), sql)

  assert.equal(emitted.ok, true, emitted.diagnostics.map((d) => d.message).join("\n"))

  const fields = (name: string) => {
    const body =
      emitted.code
        .match(
          new RegExp(
            `export const ${name} = /\\* @__PURE__ \\*/ Schema\\.Struct\\(\\{ (.*) \\}\\);`
          )
        )?.[1]
        ?.replaceAll("/* @__PURE__ */ ", "") ?? ""

    return Object.fromEntries(body.split(/, (?=\w+: )/).map((field) => field.split(": ")))
  }

  return { row: fields("Row"), declared: fields("DeclaredRow") }
}

function schemaProject(dialect: "postgres" | "sqlite") {
  const url = dialect === "postgres" ? "postgres://localhost/app" : "file:./dev.db"
  const project = tempProject({ reylo: `schema:\n  - schema.sql\ndirect_url: ${url}\n` })

  projects.push(project)
  mkdirSync(join(project.dir, "node_modules/@electric-sql"), { recursive: true })
  symlinkSync(
    resolveNodeModule("@electric-sql/pglite"),
    join(project.dir, "node_modules/@electric-sql/pglite")
  )
  writeFileSync(join(project.dir, "schema.sql"), SCHEMA)

  return project
}

for (const dialect of ["postgres", "sqlite"] as const) {
  it(`widens predicate-narrowed ${dialect} table columns in DeclaredRow only`, async () => {
    const { row, declared } = await rows(schemaProject(dialect))

    assert.equal(row.list_id, "Text")
    assert.equal(declared.list_id, "Schema.NullOr(Text)")

    // NOT NULL columns, expressions, and outer-join nullability are kept as analyzed.
    for (const name of ["id", "amount", "up", "name"]) {
      assert.equal(declared[name], row[name])
    }
    assert.match(row.name, /NullOr/)
  })
}

it("traces column origins against a live SQLite database", async () => {
  const project = tempProject({ schemaSql: SCHEMA })

  projects.push(project)

  const { row, declared } = await rows(project)

  assert.equal(row.list_id, "Text")
  assert.equal(declared.list_id, "Schema.NullOr(Text)")
})

it("keeps an SQLite INTEGER PRIMARY KEY and a type-changing Postgres cast as analyzed", async () => {
  const sqlite = tempProject({
    schemaSql: "create table items (id integer primary key, label text);\n"
  })

  projects.push(sqlite)

  const items = await rows(sqlite, "select id, label from items where label = :label\n")

  assert.deepEqual(items.declared, { ...items.row, label: "Schema.NullOr(Text)" })

  // A converting cast is an expression, with no table column to trace; a same-type cast is not.
  const casts = await rows(
    schemaProject("postgres"),
    "select qty::text as qty, list_id::text as list_id from prices where qty = 1 and list_id = :list\n"
  )

  assert.deepEqual(casts.declared, { ...casts.row, list_id: "Schema.NullOr(Text)" })
})
