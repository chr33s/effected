import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { it } from "node:test"
import { Predicate, Schema } from "effect"
import * as esbuild from "esbuild"
import { ENGINE_VERSION } from "../src/reylo.ts"
import { TOOLING_VERSION } from "../src/tooling.ts"
import {
  ADAPTERS,
  FORWARDING,
  HOST,
  NEUTRAL,
  neutralBuild,
  ROOT,
  root,
  runtimeBoundary,
  sourceFiles
} from "../scripts/boundary.ts"

const isEffect = (path: string) => path === "effect" || path.startsWith("effect/")

const neutralSources = new Set([...NEUTRAL, ...ADAPTERS].map((name) => `src/${name}`))

const built = async () => {
  const result = await esbuild.build({ ...neutralBuild, write: false, metafile: true })

  return result.metafile
}

it("classifies every file in src exactly once", () => {
  const listed: ReadonlyArray<string> = [...NEUTRAL, ...ADAPTERS, ...ROOT, ...FORWARDING, ...HOST]

  assert.equal(new Set(listed).size, listed.length, "a file is listed twice in scripts/boundary.ts")
  assert.deepEqual(
    sourceFiles().filter((name) => !listed.includes(name)),
    [],
    "classify new src files in scripts/boundary.ts"
  )
  assert.deepEqual(
    listed.filter((name) => !sourceFiles().includes(name)),
    [],
    "scripts/boundary.ts lists files that do not exist"
  )
})

it("keeps @chr33s/effected-reylo/runtime's external imports within effect", async () => {
  const metafile = await built()
  const output = metafile.outputs["dist/runtime.js"]

  assert.ok(output)
  const external = output.imports.filter((entry) => entry.external).map((entry) => entry.path)

  assert.ok(external.length > 0)
  assert.deepEqual(
    external.filter((path) => !isEffect(path)),
    []
  )
  assert.deepEqual(
    Object.keys(output.inputs).filter((input) => !neutralSources.has(input)),
    []
  )
})

it("keeps @chr33s/effected-reylo/d1's external imports within effect and @effect/sql-d1", async () => {
  const metafile = await built()
  const output = metafile.outputs["dist/d1.js"]

  assert.ok(output)
  const external = output.imports.filter((entry) => entry.external).map((entry) => entry.path)

  assert.deepEqual(
    external.filter(
      (path) => !isEffect(path) && path !== "@effect/sql-d1" && path !== "./runtime.js"
    ),
    []
  )
  assert.deepEqual(
    Object.keys(output.inputs).filter((input) => !neutralSources.has(input)),
    []
  )
})

it("imports only effect and other neutral files from neutral sources", () => {
  for (const name of [...NEUTRAL, ...ADAPTERS]) {
    const text = readFileSync(join(root, "src", name), "utf8")

    for (const [, specifier] of text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)) {
      if (specifier === undefined) {
        continue
      }
      const allowed =
        isEffect(specifier) ||
        (name === "d1.ts" && specifier === "@effect/sql-d1") ||
        [...NEUTRAL, ...ADAPTERS].some((file) => specifier === `./${file}`)

      assert.ok(allowed, `${name} imports ${specifier}`)
    }
  }
})

const rejects = async (contents: string, importer = "query.ts") => {
  const failure = await esbuild
    .build({
      absWorkingDir: root,
      bundle: true,
      write: false,
      platform: "neutral",
      format: "esm",
      packages: "external",
      logLevel: "silent",
      plugins: [runtimeBoundary],
      // An entry inside src stands in for a neutral file that gained the import.
      stdin: { contents, resolveDir: join(root, "src"), sourcefile: join(root, "src", importer) }
    })
    .then(
      () => undefined,
      (error: unknown) => error as esbuild.BuildFailure
    )

  assert.ok(failure, `${contents} built`)
  assert.match(failure.errors[0]?.text ?? "", /outside the runtime boundary/)
}

it("fails the neutral build on imports outside the boundary", async () => {
  await rejects(`import "node:fs"`)
  await rejects(`import { ENGINE_VERSION } from "../src/reylo.ts"
import { TOOLING_VERSION } from "../src/tooling.ts"
import { Buffer } from "buffer"; console.log(Buffer)`)
  await rejects(`import * as Pg from "@effect/sql-pg"; console.log(Pg)`)
  await rejects(`import * as Engine from "@reylosql/sqlite"; console.log(Engine)`)
  await rejects(`import { ENGINE_VERSION } from "../src/reylo.ts"
import { TOOLING_VERSION } from "../src/tooling.ts"
import { parse } from "yaml"; console.log(parse)`)
  await rejects(`import * as Node from "@effect/platform-node/NodeServices"; console.log(Node)`)
  await rejects(`import { ENGINE_VERSION } from "../src/reylo.ts"
import { TOOLING_VERSION } from "../src/tooling.ts"
import { host } from "./host.ts"; console.log(host)`)
  await rejects(`import { ENGINE_VERSION } from "../src/reylo.ts"
import { TOOLING_VERSION } from "../src/tooling.ts"
import { Session } from "./analysis.ts"; console.log(Session)`)
  await rejects(`import { ENGINE_VERSION } from "../src/reylo.ts"
import { TOOLING_VERSION } from "../src/tooling.ts"
import { D1Client } from "@effect/sql-d1"; console.log(D1Client)`)
})

it("built dist/runtime.js imports only effect", () => {
  const text = readFileSync(join(root, "dist/runtime.js"), "utf8")

  const specifiers = [...text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].flatMap(
    (match) => (match[1] !== undefined ? [match[1]] : [])
  )

  assert.deepEqual(
    specifiers.filter((path) => !isEffect(path)),
    [],
    `${relative(root, "dist/runtime.js")} imports outside effect`
  )
})

it("leaves Effect SQL adapters and database drivers to the application", () => {
  const manifest: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  const dependencies = Predicate.hasProperty(manifest, "dependencies") ? manifest.dependencies : {}

  assert.ok(Predicate.isObject(dependencies))

  for (const name of [
    "@effect/sql-pg",
    "@effect/sql-mysql2",
    "@effect/sql-sqlite-node",
    "pg",
    "mysql2"
  ]) {
    assert.ok(!Predicate.hasProperty(dependencies, name), `${name} is a dependency`)
  }
})

const importsOf = (file: string) =>
  [
    ...readFileSync(join(root, file), "utf8").matchAll(
      /(?:^|[\s;])(?:import|export)\s*(?:[^"'();]*?\sfrom\s*)?\(?\s*["']([^"']+)["']/gm
    )
  ].flatMap((match) => (match[1] !== undefined ? [match[1]] : []))

const allowedEntryImport = (path: string) =>
  isEffect(path) ||
  path === "@effect/sql-d1" ||
  path === "./runtime.js" ||
  path === "./migrate.js" ||
  path.startsWith("@chr33s/effected-reylo-tooling/")

it("keeps every @chr33s/effected-reylo entry free of the compiler host", () => {
  for (const entry of ["index", "runtime", "d1", "register", "mapper", "vite", "esbuild"]) {
    const imports = importsOf(`dist/${entry}.js`)

    assert.deepEqual(
      imports.filter((path) => !allowedEntryImport(path)),
      [],
      `dist/${entry}.js imports beyond effect and @chr33s/effected-reylo-tooling`
    )
  }

  for (const entry of ["register", "mapper", "vite", "esbuild"]) {
    assert.ok(
      importsOf(`dist/${entry}.js`).includes(`@chr33s/effected-reylo-tooling/${entry}`),
      entry
    )
  }
})

const Packages = Schema.Record(Schema.String, Schema.String)

const Manifest = Schema.Struct({
  version: Schema.String,
  dependencies: Packages,
  optionalDependencies: Schema.optionalKey(Packages),
  peerDependencies: Schema.optionalKey(Packages),
  peerDependenciesMeta: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown))
})

const manifest = (path: string) =>
  Schema.decodeUnknownSync(Manifest)(JSON.parse(readFileSync(join(root, path), "utf8")))

it("installs effect alone with @chr33s/effected-reylo, and native engines as optional dependencies of tooling", () => {
  const main = manifest("package.json")
  const tooling = manifest("tooling/package.json")

  assert.equal(main.version, TOOLING_VERSION)
  assert.equal(tooling.version, TOOLING_VERSION)
  assert.deepEqual(Object.keys(main.dependencies), ["effect"])

  for (const engine of [
    "@reylosql/engine-darwin-arm64",
    "@reylosql/engine-darwin-x64",
    "@reylosql/engine-linux-arm64",
    "@reylosql/engine-linux-arm64-musl",
    "@reylosql/engine-linux-x64",
    "@reylosql/engine-linux-x64-musl",
    "@reylosql/engine-win32-arm64",
    "@reylosql/engine-win32-x64"
  ]) {
    assert.equal(tooling.dependencies[engine], undefined, `${engine} is a dependency`)
    assert.equal(
      tooling.optionalDependencies?.[engine],
      ENGINE_VERSION,
      `${engine} is not an optional dependency`
    )
  }
})
