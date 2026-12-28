import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, it } from "node:test"
import { DatabaseSync } from "node:sqlite"
import { emitModule, releaseAnalysis, run, sessionFor, tempProject } from "./helpers.ts"
import type { Project } from "./helpers.ts"

const projects: Array<Project> = []

after(async () => {
  await releaseAnalysis()

  for (const project of projects) {
    rmSync(project.dir, { recursive: true, force: true })
  }
})

const schema = `
  create table accounts (
    id integer primary key,
    name text not null,
    bio text
  );
`

describe("emission", () => {
  it("emits a private descriptor and service-free schemas", async () => {
    const project = tempProject({ schemaSql: schema })
    projects.push(project)
    const path = join(project.dir, "find_user.sql")
    const sql = "select id, name, bio from accounts where id = :id\n"
    writeFileSync(path, sql)
    const emitted = await emitModule(path, sql)
    assert.equal(emitted.ok, true)
    assert.equal(emitted.diagnostics.length, 0)
    assert.match(emitted.code, /cardinality: "maybeOne"/)
    assert.match(emitted.code, /identity: "/)
    assert.match(emitted.code, /sqlHash: "/)
    assert.match(emitted.code, /contractHash: "/)
    assert.match(emitted.code, /sql: "select id, name, bio from accounts where id = \?\\n"/)
    assert.match(emitted.code, /order: \["id"\]/)
    assert.match(emitted.code, /id: Integer/)
    assert.match(emitted.code, /name: Text/)
    assert.match(emitted.code, /bio: Schema\.NullOr\(Text\)/)
    assert.doesNotMatch(
      emitted.code,
      /export const (sql|identity|cardinality|sqlHash|contractHash)\b/
    )
    assert.doesNotMatch(emitted.code, /vendor\/reylo|engine\.wasm|@reylosql/)
    assert.ok(emitted.entry)
    assert.ok(emitted.watch.includes(project.db))
  })

  it("preserves analyzer diagnostics and rejects unsupported shapes", async () => {
    const project = tempProject({ schemaSql: schema })
    projects.push(project)
    const missing = join(project.dir, "missing.sql")
    const missingSql = "select nope from accounts\n"
    writeFileSync(missing, missingSql)
    const refused = await emitModule(missing, missingSql)
    assert.equal(refused.ok, false)
    assert.equal(
      refused.diagnostics.some((diagnostic) => diagnostic.code === 6),
      true
    )
    assert.match(refused.code, /Schema\.Never/)
    assert.doesNotMatch(refused.code, /\bany\b/)

    const jsonPath = join(project.dir, "json_row.sql")
    const jsonSql = "select json_object('a', id) as j from accounts\n"
    writeFileSync(jsonPath, jsonSql)
    const json = await emitModule(jsonPath, jsonSql)
    assert.equal(json.ok, true, json.diagnostics.map((diagnostic) => diagnostic.message).join("\n"))
    assert.match(json.code, /Json\(Schema\.Struct\(\{ a: JsonInteger \}\)\)/)
    assert.match(json.code, /fresh:/)

    const arrayPath = join(project.dir, "json_array.sql")
    const arraySql = "select json_array(1, 2) as xs\n"
    const array = await emitModule(arrayPath, arraySql)
    assert.equal(
      array.ok,
      true,
      array.diagnostics.map((diagnostic) => diagnostic.message).join("\n")
    )
    assert.match(array.code, /Json\(Schema\.Tuple\(\[JsonInteger, JsonInteger\]\)\)/)

    const dated = await emitModule(join(project.dir, "dated.sql"), "select :d::date as d\n")
    assert.equal(
      dated.ok,
      true,
      dated.diagnostics.map((diagnostic) => diagnostic.message).join("\n")
    )
    assert.match(dated.code, /d: Instant/)

    const bare = join(project.dir, "bare.sql")
    const bareSql = "select :id as id\n"
    const untyped = await emitModule(bare, bareSql)
    assert.equal(untyped.ok, false)
    assert.match(untyped.diagnostics.map((diagnostic) => diagnostic.message).join("\n"), /:id/)

    const duplicate = await emitModule(
      join(project.dir, "duplicate.sql"),
      "select id, id from accounts\n"
    )

    assert.equal(duplicate.ok, false)
    // The engine reports a duplicated column name itself, placed on the columns.
    assert.equal(
      duplicate.diagnostics.some((diagnostic) => diagnostic.code === 14),
      true
    )
    assert.match(duplicate.code, /Schema\.Never/)
    assert.doesNotMatch(duplicate.code, /\bany\b/)

    const repeated = await emitModule(
      join(project.dir, "repeated.sql"),
      "select id from accounts where id = :id or id = :id\n"
    )

    // Since engine 0.12.0 a repeated `:name` binds one `?` per use, in the engine's order.
    assert.equal(
      repeated.ok,
      true,
      repeated.diagnostics.map((diagnostic) => diagnostic.message).join("\n")
    )
    assert.match(repeated.code, /order: \["id","id"\]/)

    // Engine 0.12.0 types a one-value constant as a `literal`, no longer an enum of one value.
    const literal = await emitModule(join(project.dir, "literal.sql"), "select 'user' as kind\n")
    assert.equal(literal.ok, true, literal.diagnostics.map((d) => d.message).join("\n"))
    assert.match(literal.code, /kind: Schema\.Literals\(\["user"\]\)/)

    // Engine 0.12.0 refuses a file that holds no statement.
    const empty = await emitModule(join(project.dir, "empty.sql"), "-- later\n")
    assert.equal(empty.ok, false)
    assert.match(empty.diagnostics.map((d) => d.message).join("\n"), /holds none/)

    const mixed = await emitModule(
      join(project.dir, "mixed.sql"),
      "select id from accounts where id = :id and name = ?\n"
    )

    assert.equal(mixed.ok, false)
    assert.equal(
      mixed.diagnostics.some((diagnostic) => diagnostic.code === 2),
      true
    )

    const cast = await emitModule(join(project.dir, "cast.sql"), "select :id::integer as id\n")
    assert.equal(cast.ok, true, cast.diagnostics.map((diagnostic) => diagnostic.message).join("\n"))
    assert.match(cast.code, /cardinality: "one"/)
    assert.match(cast.code, /order: \["id"\]/)
    assert.match(cast.code, /id: Integer/)
  })

  it("invalidates analysis when the schema or the SQL changes", async () => {
    const project = tempProject({ schemaSql: schema })
    projects.push(project)
    const path = join(project.dir, "all.sql")
    const sql = "select * from accounts where id = :id\n"
    writeFileSync(path, sql)
    const first = await emitModule(path, sql)
    assert.equal(first.ok, true)
    assert.doesNotMatch(first.code, /extra:/)
    await releaseAnalysis()
    const database = new DatabaseSync(project.db)
    database.exec("alter table accounts add column extra text")
    database.close()
    const session = await sessionFor(project.dir)
    const changed = await run(session.recheck)
    assert.equal(changed, true)
    const second = await emitModule(path, sql)
    assert.equal(second.ok, true)
    assert.match(second.code, /extra: Schema\.NullOr\(Text\)/)
    assert.notEqual(first.code, second.code)

    const missingColumn = "select added from accounts\n"
    const added = await emitModule(join(project.dir, "added.sql"), missingColumn)
    assert.equal(added.ok, false)
    assert.equal(
      added.diagnostics.some((diagnostic) => diagnostic.code === 6),
      true
    )
    const migrated = new DatabaseSync(project.db)
    migrated.exec("alter table accounts add column added text")
    migrated.close()
    const present = await emitModule(join(project.dir, "added.sql"), missingColumn)
    assert.equal(
      present.ok,
      true,
      present.diagnostics.map((diagnostic) => diagnostic.message).join("\n")
    )
    assert.match(present.code, /added: Schema\.NullOr\(Text\)/)

    const renamed = "select name from accounts where id = :id\n"
    writeFileSync(path, renamed)
    const third = await emitModule(path, renamed)
    assert.equal(third.ok, true)
    assert.match(third.code, /cardinality: "maybeOne"/)
    assert.doesNotMatch(third.code, /extra:/)
    assert.match(
      third.code,
      /export const Row = \/\* @__PURE__ \*\/ Schema\.Struct\(\{ name: Text \}\)/
    )
  })

  it("types queries from schema files without a second schema authority", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reylo-schema-"))
    projects.push({
      dir,
      db: "",
      async cleanup() {
        rmSync(dir, { recursive: true, force: true })
      }
    })
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "schema-app", type: "module" }))
    writeFileSync(
      join(dir, ".reylo.yaml"),
      "schema:\n  - schema.sql\ndirect_url: file:./unused.db\n"
    )
    writeFileSync(
      join(dir, "schema.sql"),
      "create table accounts (id integer primary key, name text not null);\n"
    )
    const path = join(dir, "by_name.sql")
    const sql = "select id from accounts where name = :name\n"
    writeFileSync(path, sql)
    const emitted = await emitModule(path, sql)
    assert.equal(
      emitted.ok,
      true,
      emitted.diagnostics.map((diagnostic) => diagnostic.message).join("\n")
    )
    assert.match(emitted.code, /name: Text/)
    assert.match(emitted.code, /id: Integer/)
    writeFileSync(
      join(dir, "schema.sql"),
      "create table accounts (id integer primary key, name text not null, bio text);\n"
    )
    const session = await sessionFor(dir)
    await run(session.recheck)
    const widened = "select * from accounts where name = :name\n"
    const next = await emitModule(path, widened)
    assert.equal(next.ok, true, next.diagnostics.map((diagnostic) => diagnostic.message).join("\n"))
    assert.match(next.code, /bio: Schema\.NullOr\(Text\)/)
    assert.equal(existsSync(join(dir, "unused.db")), false)
  })

  it("rejects a second statement", async () => {
    const project = tempProject({ schemaSql: schema })
    projects.push(project)
    const path = join(project.dir, "twice.sql")
    const sql = "select id from accounts; select name from accounts\n"
    writeFileSync(path, sql)
    const twice = await emitModule(path, sql)
    assert.equal(twice.ok, false)
    assert.equal(twice.diagnostics.length > 0, true)
    assert.match(twice.code, /Schema\.Never/)
  })
})
