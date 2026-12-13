import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, it } from "node:test"
import { projectDirectory } from "../src/analysis.ts"
import { emitModule, releaseAnalysis, tempProject } from "./helpers.ts"
import type { Project } from "./helpers.ts"

const projects: Array<Project> = []

after(async () => {
  await releaseAnalysis()

  for (const project of projects) {
    await project.cleanup()
  }
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "reylo-workspace-"))
  projects.push({
    dir,
    db: "",
    async cleanup() {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  return dir
}

function write(path: string, text: string) {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, text)
}

function member(root: string, path: string) {
  write(join(root, path, "package.json"), JSON.stringify({ name: path, type: "module" }))
  mkdirSync(join(root, path, "src"), { recursive: true })

  return join(root, path)
}

it("configures a workspace member without a project file from its root's", () => {
  const root = scratch()
  write(
    join(root, "package.json"),
    JSON.stringify({ name: "root", workspaces: ["./packages/*/", "!packages/excluded"] })
  )
  const domain = member(root, "packages/domain")
  const excluded = member(root, "packages/excluded")
  const outside = member(root, "tools/cli")
  const own = member(root, "packages/own")
  write(join(own, ".reylo.yaml"), "direct_url: file:./own.db\n")

  // Without a root project file, a member is still its own project.
  assert.equal(projectDirectory(join(domain, "src")), domain)

  write(join(root, ".reylo.yaml"), "direct_url: file:./dev.db\n")
  assert.equal(projectDirectory(join(domain, "src")), root)
  assert.equal(projectDirectory(join(excluded, "src")), excluded)
  assert.equal(projectDirectory(join(outside, "src")), outside)
  assert.equal(projectDirectory(join(own, "src")), own)

  // A nested project file inside a member still configures the queries under it.
  const adapters = join(domain, "src", "adapters")
  write(join(adapters, ".reylo.yml"), "direct_url: file:./adapters.db\n")
  assert.equal(projectDirectory(join(adapters, "d1")), adapters)
  assert.equal(projectDirectory(join(domain, "src")), root)
})

it("reads Yarn's workspaces object and pnpm-workspace.yaml", () => {
  const yarn = scratch()
  write(join(yarn, "package.json"), JSON.stringify({ workspaces: { packages: ["apps/*"] } }))
  write(join(yarn, ".reylo.yaml"), "direct_url: file:./dev.db\n")
  assert.equal(projectDirectory(join(member(yarn, "apps/web"), "src")), yarn)

  const pnpm = scratch()
  write(join(pnpm, "package.json"), JSON.stringify({ name: "root" }))
  write(join(pnpm, "pnpm-workspace.yaml"), "packages:\n  - 'apps/**'\n  - '!apps/legacy'\n")
  write(join(pnpm, ".reylo.yaml"), "direct_url: file:./dev.db\n")
  assert.equal(projectDirectory(join(member(pnpm, "apps/web/client"), "src")), pnpm)

  const legacy = member(pnpm, "apps/legacy")
  assert.equal(projectDirectory(join(legacy, "src")), legacy)

  // pnpm-workspace.yaml without packages lists no member, whatever package.json says.
  write(join(pnpm, "package.json"), JSON.stringify({ workspaces: ["apps/*"] }))
  write(join(pnpm, "pnpm-workspace.yaml"), "catalog:\n  effect: 4.2.0\n")
  const web = join(pnpm, "apps", "web")
  assert.equal(projectDirectory(join(web, "client", "src")), join(web, "client"))
})

it("types a member's query against the root's schema files, and a nested one against its own", async () => {
  const project = tempProject({
    reylo: "schema:\n  - migrations/*.sql\ndirect_url: file:./unused.db\n"
  })

  projects.push(project)
  write(
    join(project.dir, "package.json"),
    JSON.stringify({ name: "root", type: "module", workspaces: ["packages/*"] })
  )
  write(
    join(project.dir, "migrations", "001_accounts.sql"),
    "create table accounts (id integer primary key, name text not null);\n"
  )
  const domain = member(project.dir, "packages/domain")
  const reports = join(domain, "src", "reports")
  write(join(reports, ".reylo.yaml"), "schema:\n  - schema.sql\ndirect_url: file:./unused.db\n")
  write(join(reports, "schema.sql"), "create table totals (day text not null, amount real);\n")

  const find = join(domain, "src", "find_account.sql")
  const findSql = "select name from accounts where id = :id\n"
  write(find, findSql)
  const found = await emitModule(find, findSql)
  assert.equal(found.ok, true, found.diagnostics.map((item) => item.message).join("\n"))
  assert.match(found.code, /name: Text/)

  const byDay = join(reports, "by_day.sql")
  const byDaySql = "select amount from totals where day = :day\n"
  write(byDay, byDaySql)
  const totals = await emitModule(byDay, byDaySql)
  assert.equal(totals.ok, true, totals.diagnostics.map((item) => item.message).join("\n"))
  assert.match(totals.code, /amount: Schema\.NullOr/)

  const crossed = join(reports, "accounts.sql")
  const crossedSql = "select name from accounts\n"
  write(crossed, crossedSql)
  assert.equal((await emitModule(crossed, crossedSql)).ok, false)

  assert.equal(existsSync(join(project.dir, "unused.db")), false)
  assert.equal(existsSync(join(domain, "unused.db")), false)
})
