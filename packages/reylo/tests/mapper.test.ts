import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { after, describe, it } from "node:test"
import { DatabaseSync } from "node:sqlite"
import { releaseAnalysis, resolveNodeModule, tempProject } from "./helpers.ts"
import type { Project } from "./helpers.ts"

const projects: Array<Project> = []

after(async () => {
  await releaseAnalysis()

  for (const project of projects) {
    await project.cleanup()
  }
})

const tsc = resolveNodeModule("typescript/bin/tsc")

function compile(dir: string, extra: ReadonlyArray<string> = []) {
  return new Promise<{ code: number; output: string }>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [tsc, "--runExternalCode", "--pretty", "false", ...extra],
      { cwd: dir }
    )

    let output = ""
    child.stdout.on("data", (chunk) => {
      output += chunk
    })
    child.stderr.on("data", (chunk) => {
      output += chunk
    })
    child.on("error", reject)
    child.on("close", (code) => resolve({ code: code ?? 1, output }))
  })
}

/** Unvalidated content-mapper options as written in tsconfig. */
type MapperOptions = { readonly target: string }

function writeProject(
  dir: string,
  options?: MapperOptions,
  include: ReadonlyArray<string> = ["*.ts", "*.sql"]
) {
  // JSON.stringify omits `options` when it is undefined.
  const entry = { package: "@chr33s/effected-reylo", extensions: [".sql"], options }
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          strict: true,
          noEmit: true,
          module: "nodenext",
          moduleResolution: "nodenext",
          target: "es2023",
          skipLibCheck: true
        },
        contentMappers: [entry],
        include
      },
      null,
      2
    )
  )
}

describe("content mapper", () => {
  it("typechecks a .sql import and rejects an input that breaks the value contract", async () => {
    const project = tempProject({
      schemaSql: "create table accounts (id integer primary key, name text not null, bio text);\n"
    })

    projects.push(project)
    writeProject(project.dir)
    writeFileSync(
      join(project.dir, "find_user.sql"),
      "select id, name, bio from accounts where id = :id\n"
    )
    writeFileSync(
      join(project.dir, "app.ts"),
      `
import findUser, { Input, Row } from "./find_user.sql"
const input: (typeof Input)["Type"] = { id: 1n }
const query = findUser(input)
const row: (typeof Row)["Type"] = { id: 1n, name: "Ada", bio: null }
void query
void row
`
    )
    const good = await compile(project.dir)
    assert.equal(good.code, 0, good.output)

    writeFileSync(
      join(project.dir, "wrong.ts"),
      `
import findUser from "./find_user.sql"
findUser({ id: "nope" })
`
    )
    const bad = await compile(project.dir)
    assert.notEqual(bad.code, 0)
    assert.match(bad.output, /wrong\.ts/)
    assert.match(bad.output, /string/)
  })

  it("preserves an unsupported-query diagnostic", async () => {
    const project = tempProject({
      schemaSql: "create table accounts (id integer primary key);\n"
    })

    projects.push(project)
    writeProject(project.dir)
    writeFileSync(join(project.dir, "bare.sql"), "select :id as id\n")
    writeFileSync(join(project.dir, "app.ts"), `import bare from "./bare.sql"\nvoid bare\n`)
    const result = await compile(project.dir)
    assert.notEqual(result.code, 0)
    assert.match(result.output, /bare\.sql/)
    assert.match(result.output, /unsupported/)
    assert.match(result.output, /@chr33s\/effected-reylo/)
  })

  it("reports content-mapper options instead of reading them", async () => {
    const project = tempProject({
      schemaSql: "create table accounts (id integer primary key, name text not null);\n"
    })

    projects.push(project)
    writeProject(project.dir, { target: "nope" })
    writeFileSync(join(project.dir, "find.sql"), "select name from accounts where id = :id\n")
    writeFileSync(
      join(project.dir, "app.ts"),
      `import find from "./find.sql"\nvoid find({ id: 1n })\n`
    )
    const result = await compile(project.dir)
    assert.notEqual(result.code, 0)
    assert.match(result.output, /tsconfig\.json/)
    assert.match(result.output, /\.reylo\.yaml/)
    assert.match(result.output, /target/)
  })

  it("invalidates an incremental check when the analyzed schema changes", async () => {
    const project = tempProject({
      schemaSql: "create table accounts (id integer primary key, name text not null);\n"
    })

    projects.push(project)
    writeProject(project.dir)
    writeFileSync(join(project.dir, "all.sql"), "select * from accounts where id = :id\n")
    writeFileSync(
      join(project.dir, "app.ts"),
      `
import { Row } from "./all.sql"
const row: typeof Row.Type = { id: 1n, name: "Ada" }
void row
`
    )
    const first = await compile(project.dir, ["--incremental"])
    assert.equal(first.code, 0, first.output)

    const database = new DatabaseSync(project.db)
    database.exec("alter table accounts add column bio text")
    database.close()
    const second = await compile(project.dir, ["--incremental"])
    assert.notEqual(second.code, 0, second.output)
    assert.match(second.output, /bio/)
  })

  it("types a schema-file project and skips the schema file itself", async () => {
    const dir = tempProject()
    projects.push(dir)
    mkdirSync(dir.dir, { recursive: true })
    writeFileSync(
      join(dir.dir, ".reylo.yaml"),
      "schema:\n  - schema.sql\ndirect_url: file:./unused.db\n"
    )
    writeFileSync(
      join(dir.dir, "schema.sql"),
      "create table accounts (id integer primary key, name text not null);\n"
    )
    writeProject(dir.dir)
    writeFileSync(join(dir.dir, "by_name.sql"), "select id from accounts where name = :name\n")
    writeFileSync(
      join(dir.dir, "app.ts"),
      `
import byName, { Input } from "./by_name.sql"
const input: (typeof Input)["Type"] = { name: "Ada" }
void byName(input)
`
    )
    const result = await compile(dir.dir)
    assert.equal(result.code, 0, result.output)
  })

  it("types a nested project against its own database and skips its schema file", async () => {
    const project = tempProject({ schemaSql: "create table accounts (id integer primary key);\n" })
    projects.push(project)
    const reports = join(project.dir, "reports")
    mkdirSync(join(reports, "migrations"), { recursive: true })
    writeFileSync(
      join(reports, ".reylo.yaml"),
      "schema:\n  - migrations/*.sql\ndirect_url: file:./unused.db\n"
    )
    writeFileSync(
      join(reports, "migrations", "001.sql"),
      "create table totals (day text not null, amount real not null);\n"
    )
    writeProject(project.dir, undefined, ["**/*.ts", "**/*.sql"])
    writeFileSync(join(project.dir, "find_user.sql"), "select id from accounts where id = :id\n")
    writeFileSync(join(reports, "by_day.sql"), "select amount from totals where day = :day\n")
    writeFileSync(
      join(project.dir, "app.ts"),
      `
import findUser from "./find_user.sql"
import byDay, { Row } from "./reports/by_day.sql"
const row: (typeof Row)["Type"] = { amount: 1.5 }
void findUser({ id: 1n })
void byDay({ day: "2026-01-01" })
void row
`
    )
    const result = await compile(project.dir)
    assert.equal(result.code, 0, result.output)

    writeFileSync(
      join(project.dir, "wrong.ts"),
      `
import byDay from "./reports/by_day.sql"
void byDay({ day: 1 })
`
    )
    const bad = await compile(project.dir)
    assert.notEqual(bad.code, 0)
    assert.match(bad.output, /wrong\.ts/)
    assert.doesNotMatch(bad.output, /001\.sql/)
  })

  it("types a workspace member against its root's project file", async () => {
    const project = tempProject({
      reylo: "schema:\n  - migrations/*.sql\ndirect_url: file:./unused.db\n"
    })

    projects.push(project)
    writeFileSync(
      join(project.dir, "package.json"),
      JSON.stringify({ name: "root", type: "module", workspaces: ["packages/*"] })
    )
    mkdirSync(join(project.dir, "migrations"))
    writeFileSync(
      join(project.dir, "migrations", "001.sql"),
      "create table accounts (id integer primary key, name text not null);\n"
    )
    const domain = join(project.dir, "packages", "domain")
    mkdirSync(domain, { recursive: true })
    writeFileSync(join(domain, "package.json"), JSON.stringify({ name: "domain", type: "module" }))
    writeProject(domain)
    writeFileSync(join(domain, "by_name.sql"), "select id from accounts where name = :name\n")
    writeFileSync(
      join(domain, "app.ts"),
      `
import byName from "./by_name.sql"
void byName({ name: "Ada" })
`
    )
    const result = await compile(domain)
    assert.equal(result.code, 0, result.output)

    writeFileSync(
      join(domain, "wrong.ts"),
      `
import byName from "./by_name.sql"
void byName({ name: 1 })
`
    )
    const bad = await compile(domain)
    assert.notEqual(bad.code, 0)
    assert.match(bad.output, /wrong\.ts/)
  })

  it("answers for a nested project whose configuration is broken", async () => {
    const project = tempProject({ schemaSql: "create table accounts (id integer primary key);\n" })
    projects.push(project)
    const broken = join(project.dir, "broken")
    mkdirSync(broken)
    writeFileSync(join(broken, ".reylo.yaml"), "direct_url: ${REYLO_EFFECT_UNSET_URL}\n")
    writeProject(project.dir, undefined, ["**/*.ts", "**/*.sql"])
    writeFileSync(join(project.dir, "find_user.sql"), "select id from accounts where id = :id\n")
    writeFileSync(join(broken, "fail.sql"), "select id from accounts\n")
    writeFileSync(
      join(project.dir, "app.ts"),
      `
import findUser from "./find_user.sql"
import fail from "./broken/fail.sql"
void findUser({ id: 1n })
void fail
`
    )

    const result = await Promise.race([
      compile(project.dir),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("the content mapper hung")), 60_000)
      })
    ])

    assert.notEqual(result.code, 0, result.output)
    assert.match(result.output, /fail\.sql/)
    assert.doesNotMatch(result.output, /find_user\.sql/)
  })
})
