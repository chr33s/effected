import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { after, describe, it } from "node:test"
import { Effect, Option } from "effect"
import type * as SqlClient from "effect/sql/SqlClient"
import { emitModule, loadModule, provideDb, tempProject } from "./helpers.ts"
import type { Project } from "./helpers.ts"

const projects: Array<Project> = []

after(async () => {
  for (const project of projects) {
    await project.cleanup()
  }
})

const schemaSql =
  "create table accounts (id integer primary key, name text not null, flag boolean);\n"

function project(reylo: string): Project {
  const created = tempProject({ schemaSql, reylo })
  projects.push(created)

  return created
}

async function emit(dir: string, name: string, sql: string) {
  const path = join(dir, name)
  writeFileSync(path, sql)

  return emitModule(path, sql)
}

describe("integers: number", () => {
  it("removes both extension keys without shifting Unicode YAML offsets", async () => {
    for (const filename of ["café.sql", "schema-😀.sql"]) {
      for (const settings of [
        `schema: ${filename}\nintegers: number\n`,
        `integers: number\nschema: ${filename}\n`,
        // A flow mapping is blanked in place with each key's separating comma.
        `{ schema: ${JSON.stringify(filename)}, integers: number, `
      ]) {
        const configured = project(
          settings.startsWith("{")
            ? `${settings}direct_url: "file:./dev.db" }\n`
            : `${settings}direct_url: file:./dev.db\n`
        )

        writeFileSync(join(configured.dir, filename), schemaSql)
        const result = await emit(configured.dir, "q.sql", "select id from accounts")
        assert.equal(result.ok, true, JSON.stringify(result.diagnostics))
        assert.match(result.code, /id: SafeInteger/)
      }
    }
  })

  it("places a configuration error in a flow mapping at its column in the file", async () => {
    const configured = project(
      '{ schema: "accounts.sql", integers: number, allow_untyped_params: 1 }\n'
    )

    writeFileSync(join(configured.dir, "accounts.sql"), schemaSql)
    const result = await emit(configured.dir, "q.sql", "select id from accounts")

    assert.equal(result.ok, false)
    assert.match(
      result.diagnostics.map((diagnostic) => diagnostic.message).join("\n"),
      /\.reylo\.yaml:1:67: allow_untyped_params/u
    )
  })

  it("emits safe-integer number schemas and a different contract", async () => {
    const numbers = project("direct_url: file:./dev.db\nintegers: number\n")
    const bigints = project("direct_url: file:./dev.db\nintegers: bigint\n")

    const sql =
      "select id, json_array(1, 2) as pair, typeof(name) as kind, id + 0.5 as half from accounts where id = :id\n"

    const number = await emit(numbers.dir, "find.sql", sql)
    const bigint = await emit(bigints.dir, "find.sql", sql)

    assert.equal(number.ok, true, number.diagnostics.map((d) => d.message).join("\n"))
    assert.equal(bigint.ok, true)
    assert.match(number.code, /from "@chr33s\/effected-reylo\/runtime"/)
    assert.match(number.code, /integers: "number"/)
    assert.match(number.code, /id: SafeInteger/)
    assert.match(number.code, /Json\(Schema\.Tuple\(\[SafeInteger, SafeInteger\]\)\)/)
    assert.match(number.code, /half: Real/)
    assert.doesNotMatch(number.code, /\bInteger\b|JsonInteger|\bBool\b/)
    assert.match(bigint.code, /id: Integer/)
    assert.doesNotMatch(bigint.code, /integers:/)

    const numberHash = /contractHash: "([^"]+)"/.exec(number.code)?.[1]
    const bigintHash = /contractHash: "([^"]+)"/.exec(bigint.code)?.[1]

    assert.notEqual(numberHash, bigintHash)
  })

  it("reads and binds numbers through a SQLite client without SafeIntegers", async () => {
    const numbers = project("direct_url: file:./dev.db\nintegers: number\n")

    const insert = await emit(
      numbers.dir,
      "insert.sql",
      "insert into accounts (id, name, flag) values (:id, :name, :flag)\n"
    )

    const find = await emit(
      numbers.dir,
      "find.sql",
      "select id, name, flag from accounts where id = :id\n"
    )

    assert.equal(insert.ok, true)
    assert.equal(find.ok, true)

    type Account = { readonly id: number; readonly name?: string; readonly flag?: number }

    type Query = (input: Account) => Effect.Effect<unknown, unknown, SqlClient.SqlClient>

    // SAFETY: both modules default-export a query that reads only SqlClient.
    const insertAccount = (await loadModule(numbers.dir, insert.code, "insert.js")).default as Query
    // SAFETY: as above.
    const findAccount = (await loadModule(numbers.dir, find.code, "find.js")).default as Query

    const row = await Effect.runPromise(
      provideDb(
        numbers.db,
        Effect.gen(function* () {
          yield* insertAccount({ id: 7, name: "Ada", flag: 1 })

          return yield* findAccount({ id: 7 })
        })
      )
    )

    // SAFETY: find.sql is a maybeOne read, so its result is an Option.
    assert.deepEqual(Option.getOrThrow(row as Option.Option<unknown>), {
      id: 7,
      name: "Ada",
      flag: true
    })
  })

  it("rejects a non-SQLite project and an unknown value", async () => {
    const postgres = project("direct_url: postgres://localhost/app\nintegers: number\n")
    const unknown = project("direct_url: file:./dev.db\nintegers: nope\n")

    const pg = await emit(postgres.dir, "q.sql", "select 1 as one\n")
    const bad = await emit(unknown.dir, "q.sql", "select 1 as one\n")

    assert.equal(pg.ok, false)
    assert.match(pg.diagnostics[0]?.message ?? "", /applies to SQLite/)
    assert.equal(bad.ok, false)
    assert.match(bad.diagnostics[0]?.message ?? "", /"bigint" or "number"/)
  })

  it("reports config errors at their place in the file and keeps Reylo's own error", async () => {
    const typo = project("integers: number\ndirect_url: file:./dev.db\nbogus: 1\n")
    const unset = project("direct_url: file:${REYLO_EFFECT_UNSET}\nintegers: number\n")

    const placed = await emit(typo.dir, "q.sql", "select 1 as one\n")
    const missing = await emit(unset.dir, "q.sql", "select 1 as one\n")

    assert.equal(placed.ok, false)
    assert.match(placed.diagnostics[0]?.message ?? "", /\.reylo\.yaml:3:1: unknown field `bogus`/)
    assert.equal(missing.ok, false)
    assert.match(missing.diagnostics[0]?.message ?? "", /REYLO_EFFECT_UNSET/)
    assert.doesNotMatch(missing.diagnostics[0]?.message ?? "", /applies to SQLite/)
  })
})
