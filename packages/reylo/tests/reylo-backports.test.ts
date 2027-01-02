import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { after, describe, it } from "node:test"
import { Predicate, Schema } from "effect"
import { anyEngine, packageDir, readEnvFile, resolveNativeProject } from "../src/reylo.ts"
import rolldownPlugin from "../src/rolldown.ts"
import rollupPlugin from "../src/rollup.ts"
import vitePlugin from "../src/vite.ts"
import { resolveNodeModule, tempProject, workspace } from "./helpers.ts"
import type { Project } from "./helpers.ts"

const projects: Array<Project> = []

after(async () => {
  for (const project of projects) {
    await project.cleanup()
  }
})

const tsc = resolveNodeModule("typescript/bin/tsc")

function compile(dir: string) {
  return new Promise<{ readonly code: number; readonly output: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [tsc, "--runExternalCode", "--pretty", "false"], {
      cwd: dir
    })

    let output = ""
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8")
    })
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8")
    })
    child.on("error", reject)
    child.on("close", (code) => resolve({ code: code ?? 1, output }))
  })
}

describe("Reylo 0.8.3 backports and Rolldown/Rollup compatibility", () => {
  it("declares content mapper extensions in both package manifests", () => {
    const Manifest = Schema.Struct({
      typescript: Schema.Struct({
        contentMapper: Schema.Struct({
          extensions: Schema.Array(Schema.String)
        })
      })
    })

    for (const rel of ["package.json", "tooling/package.json"]) {
      const manifest = Schema.decodeUnknownSync(Manifest)(
        JSON.parse(readFileSync(join(workspace, rel), "utf8"))
      )

      assert.deepEqual(manifest.typescript.contentMapper.extensions, [
        ".sql",
        ".reylo.yaml",
        ".reylo.yml"
      ])
    }
  })

  it("reports tsc type errors alongside a .sql error via expect directives", async () => {
    const project = tempProject({
      schemaSql: "create table items (id integer primary key, name text not null);\n"
    })

    projects.push(project)
    writeFileSync(join(project.dir, "broken.sql"), "select id, nope from items\n")
    writeFileSync(
      join(project.dir, "app.ts"),
      `import broken from "./broken.sql"\nconst count: number = "not a number"\nvoid broken\nvoid count\n`
    )
    writeFileSync(
      join(project.dir, "tsconfig.json"),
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
          contentMappers: [{ package: "@chr33s/effected-reylo", extensions: [".sql"] }],
          include: ["*.ts", "*.sql"]
        },
        null,
        2
      )
    )

    const result = await compile(project.dir)
    assert.notEqual(result.code, 0)
    assert.match(result.output, /broken\.sql/)
    assert.match(result.output, /nope/)
    assert.match(result.output, /app\.ts.*TS2322/)
  })

  it("compiles .sql modules with the hook-filtered Rolldown and Rollup plugins", async () => {
    const project = tempProject({
      schemaSql: "create table users (id integer primary key, name text not null);\n"
    })

    projects.push(project)
    const sqlFile = join(project.dir, "get_user.sql")
    const appFile = join(project.dir, "app.ts")
    writeFileSync(sqlFile, "select id, name from users where id = :id\n")
    writeFileSync(appFile, 'import getUser from "./get_user.sql"\nexport default getUser\n')

    for (const make of [rolldownPlugin, rollupPlugin]) {
      const plugin = make()
      assert.equal(plugin.resolveId.order, "pre")
      assert.equal(plugin.resolveId.filter.id.test("get_user.sql"), true)
      assert.equal(plugin.resolveId.filter.id.test("app.ts"), false)
      assert.equal(plugin.load.filter.id.test(sqlFile), true)

      const resolved = await plugin.resolveId.handler.call(
        { resolve: async () => null },
        "./get_user.sql",
        appFile
      )

      assert.equal(resolved, sqlFile)

      const watched: Array<string> = []

      const loaded = await plugin.load.handler.call(
        {
          meta: { watchMode: false },
          addWatchFile: (id) => watched.push(id),
          error: (err) => {
            throw new Error(Predicate.isString(err) ? err : err.message)
          }
        },
        sqlFile
      )

      assert.ok(loaded !== null)
      assert.match(loaded.code, /makeQuery/)
      assert.match(loaded.code, /name: Text/)
      assert.ok(watched.includes(sqlFile))
      await plugin.buildEnd()
      await plugin.closeBundle()
    }
  })

  it("disables Vitest fsModuleCache for .sql modules", () => {
    const plugin = vitePlugin()
    let registered: ((mod: { readonly id: string }) => string | false | undefined) | undefined

    plugin.configureVitest?.({
      defineCacheKeyGenerator: (fn) => {
        registered = fn
      }
    })

    assert.ok(registered !== undefined)
    assert.equal(registered({ id: "/project/query.sql" }), false)
    assert.equal(registered({ id: "/project/app.ts" }), undefined)
  })

  it("parses .env files with dotenv comment and quoting rules", () => {
    const project = tempProject()
    projects.push(project)
    const envFile = join(project.dir, ".env")

    writeFileSync(
      envFile,
      [
        "# full-line comment",
        "PLAIN=file:./dev.db # inline comment",
        'QUOTED="postgres://user:p#ss@host/db" # after quote',
        "SINGLE='value # kept'",
        String.raw`MULTILINE="line1\nline2"`
      ].join("\n")
    )

    const vars = readEnvFile(envFile)
    assert.equal(vars.get("PLAIN"), "file:./dev.db")
    assert.equal(vars.get("QUOTED"), "postgres://user:p#ss@host/db")
    assert.equal(vars.get("SINGLE"), "value # kept")
    assert.equal(vars.get("MULTILINE"), "line1\nline2")
  })

  it("stops packageDir traversal at the user home directory", () => {
    const project = tempProject()
    projects.push(project)
    const fakeHome = join(project.dir, "home")
    const nested = join(fakeHome, "work", "app")
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(fakeHome, "package.json"), "{}\n")

    assert.equal(packageDir(nested, { HOME: fakeHome }), nested)
  })

  it("expands $(command) secrets in direct_url and exposes refreshUrl", async () => {
    const project = tempProject({
      reylo: "direct_url: \"file:$(node -e 'process.stdout.write(process.argv[1])' ./dev.db)\"\n"
    })

    projects.push(project)
    const host = await anyEngine(project.dir)
    const resolved = resolveNativeProject(host, project.dir, {
      ...process.env,
      REYLO_ALLOW_COMMANDS: "1"
    })

    assert.equal(resolved.error, undefined)
    assert.equal(resolved.url, "file:./dev.db")
    assert.equal(resolved.dialect, "sqlite")
    assert.equal(Predicate.isFunction(resolved.refreshUrl), true)
    assert.equal(resolved.refreshUrl?.(), "file:./dev.db")
  })
})
