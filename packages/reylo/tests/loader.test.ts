import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { it } from "node:test"
import { pathToFileURL } from "node:url"
import { TOOLING_VERSION } from "../src/tooling.ts"
import { tempProject, workspace } from "./helpers.ts"

it("uses Node resolution for escaped SQL URLs, package exports, and extensionless parents", async () => {
  const project = tempProject({ schemaSql: "create table numbers(n integer)" })

  try {
    const name = "query #100%.sql"
    const query = join(project.dir, name)
    writeFileSync(query, "select n from numbers")
    const dependency = join(project.dir, "node_modules", "sql-fixture")
    mkdirSync(dependency)
    writeFileSync(
      join(dependency, "package.json"),
      JSON.stringify({ exports: { "./read.sql": "./read.sql" } })
    )
    writeFileSync(
      join(dependency, ".reylo.yaml"),
      "schema: schema.sql\ndirect_url: file:./unused.db\n"
    )
    writeFileSync(join(dependency, "schema.sql"), "create table numbers(n integer)")
    writeFileSync(join(dependency, "read.sql"), "select n from numbers")

    const imports = [
      `./${encodeURIComponent(name)}`,
      `${pathToFileURL(query).href}?version=1#query`,
      "sql-fixture/read.sql"
    ]

    // A preload that imports `.sql` itself must not run again in the compiler's worker.
    writeFileSync(
      join(project.dir, "preload.mjs"),
      `await import(${JSON.stringify(pathToFileURL(query).href)})`
    )
    writeFileSync(join(project.dir, "broken.sql"), "select missing from numbers")

    writeFileSync(
      join(project.dir, "entry"),
      `
      import assert from "node:assert/strict"
      for (const specifier of ${JSON.stringify(imports)}) {
        const module = await import(specifier)
        assert.equal(typeof module.default, "function")
        assert.ok(module.Input)
        assert.ok(module.Row)
      }
      await assert.rejects(import("./broken.sql"), /broken\\.sql[^]*missing/)
      assert.ok((await import("./broken.sql").catch(() => import(${JSON.stringify(imports[0])}))).Row)
    `
    )

    const result = spawnSync(
      process.execPath,
      [
        "--throw-deprecation",
        "--import",
        "@chr33s/effected-reylo/register",
        "--import",
        "./preload.mjs",
        "entry"
      ],
      {
        cwd: project.dir,
        encoding: "utf8",
        timeout: 20_000
      }
    )

    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(result.stderr, /DEP0205/)
  } finally {
    await project.cleanup()
  }
})

it("names @chr33s/effected-reylo-tooling when the compiler is not installed", async () => {
  const project = tempProject()

  try {
    // A real install of @chr33s/effected-reylo alone, without the workspace's tooling link beside it.
    const installed = join(project.dir, "node_modules", "@chr33s/effected-reylo")
    unlinkSync(installed)
    mkdirSync(installed)
    cpSync(join(workspace, "dist"), join(installed, "dist"), { recursive: true })
    cpSync(join(workspace, "package.json"), join(installed, "package.json"))
    writeFileSync(join(project.dir, "entry.js"), "")

    const result = spawnSync(
      process.execPath,
      ["--import", "@chr33s/effected-reylo/register", "entry.js"],
      {
        cwd: project.dir,
        encoding: "utf8",
        timeout: 20_000
      }
    )

    assert.notEqual(result.status, 0)
    assert.ok(
      result.stderr.includes(`npm install -D @chr33s/effected-reylo-tooling@${TOOLING_VERSION}`)
    )
  } finally {
    await project.cleanup()
  }
})
