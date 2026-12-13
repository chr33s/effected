import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import * as esbuild from "esbuild"
import plugin from "../src/esbuild.ts"
import { rootNodeModules, tempProject, workspace } from "./helpers.ts"

it("rebuilds successful contracts immediately and discovers new globbed migrations in watch mode", async () => {
  const project = tempProject({
    reylo: "schema: migrations/**/*.sql\ndirect_url: file:./unused.db\n"
  })

  const migrations = join(project.dir, "migrations")
  mkdirSync(migrations)
  const schema = join(migrations, "1_create.sql")
  writeFileSync(schema, "create table t (id integer);")
  const query = join(project.dir, "query.sql")
  writeFileSync(query, "select * from t")
  let onBuild: ((result: esbuild.BuildResult) => void) | undefined

  const context = await esbuild.context({
    absWorkingDir: project.dir,
    entryPoints: [query],
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    write: false,
    logLevel: "silent",
    plugins: [
      plugin(),
      {
        name: "observe",
        setup(build) {
          build.onEnd((result) => {
            onBuild?.(result)
          })
        }
      }
    ]
  })

  try {
    const initial = await context.rebuild()
    assert.match(initial.outputFiles[0]?.text ?? "", /id:/u)
    writeFileSync(schema, "create table t (id integer, name text);")
    const rebuilt = await context.rebuild()
    assert.match(rebuilt.outputFiles[0]?.text ?? "", /name: Schema.NullOr\(Text\)/u)

    const waitFor = (field: string) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`No watch rebuild containing ${field}`)),
          10_000
        )

        onBuild = (result) => {
          if (result.errors.length > 0) {
            clearTimeout(timer)
            reject(new Error(JSON.stringify(result.errors)))
          }

          if (result.outputFiles?.[0]?.text.includes(`${field}:`)) {
            clearTimeout(timer)
            resolve()
          }
        }
      })

    const started = waitFor("name")
    await context.watch()
    await started
    const discovered = waitFor("extra")
    mkdirSync(join(migrations, "nested"))
    writeFileSync(join(migrations, "nested/2_add.sql"), "alter table t add extra text;")
    await discovered
    const nested = waitFor("another")
    writeFileSync(join(migrations, "nested/3_add.sql"), "alter table t add another text;")
    await nested
  } finally {
    await context.dispose()
    await project.cleanup()
  }
})

it("builds from a checkout path containing spaces and URL-escaped characters", () => {
  const dir = mkdtempSync(join(tmpdir(), "reylo build # % "))

  try {
    for (const path of ["src", "scripts", "package.json"]) {
      cpSync(join(workspace, path), join(dir, path), { recursive: true })
    }
    symlinkSync(rootNodeModules, join(dir, "node_modules"))

    const built = spawnSync(process.execPath, [join(dir, "scripts/build.ts")], {
      cwd: dir,
      encoding: "utf8"
    })

    assert.equal(built.status, 0, `${built.stdout}\n${built.stderr}`)
    assert.equal(existsSync(join(dir, "dist/index.js")), true)
    assert.equal(existsSync(join(dir, "dist/index.d.ts")), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
