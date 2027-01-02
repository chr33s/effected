import { readdirSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type * as esbuild from "esbuild"

/**
 * Every `src/` file, classified; an unlisted file fails the boundary test. The neutral set is all
 * a precompiled deployment loads, and imports only `effect` and itself.
 */
export const NEUTRAL = [
  "runtime.ts",
  "query.ts",
  "storage.ts",
  "cardinality.ts",
  "statement-program.ts",
  "split-sql.ts",
  "sql-tokens.ts",
  "fingerprint.ts"
] as const

/** Neutral too, and may also import the D1 adapter. */
export const ADAPTERS = ["d1.ts"] as const

/** The root API: `effect` only, built for Node. */
export const ROOT = ["index.ts", "migrate.ts"] as const

/** `@chr33s/effected-reylo`'s tooling entries: each forwards to `@chr33s/effected-reylo-tooling` and imports nothing else. */
export const FORWARDING = [
  "tooling.ts",
  "entry-register.ts",
  "entry-mapper.ts",
  "entry-rolldown.ts",
  "entry-rollup.ts",
  "entry-vite.ts",
  "entry-esbuild.ts"
] as const

/**
 * The compiler host, published as `@chr33s/effected-reylo-tooling`: Node, engines, config and bundler
 * integration. Never reachable from `@chr33s/effected-reylo`'s own entries.
 */
export const HOST = [
  "analysis.ts",
  "d1-proxy.ts",
  "reylo.ts",
  "reylo-engine.ts",
  "reylo-session.ts",
  "reylo-types.ts",
  "origins.ts",
  "sqlite-drivers.ts",
  "schema-files.ts",
  "schema-postgres.ts",
  "map.ts",
  "schema-ir.ts",
  "emit.ts",
  "emit-cache.ts",
  "emit-contract.ts",
  "emit-native-json.ts",
  "emit-repeated.ts",
  "repeated-sql.ts",
  "sql-request.ts",
  "mapper.ts",
  "mapper-diagnostics.ts",
  "rpc.ts",
  "host.ts",
  "loader.ts",
  "loader-protocol.ts",
  "loader-worker.ts",
  "register.ts",
  "esbuild.ts",
  "rolldown.ts",
  "rollup.ts",
  "vite.ts",
  "vite-owner.ts"
] as const

export const root = fileURLToPath(new URL("..", import.meta.url))

export const sourceFiles = () =>
  readdirSync(join(root, "src")).filter((name) => name.endsWith(".ts"))

const isEffect = (path: string) => path === "effect" || path.startsWith("effect/")

const neutral = new Set<string>([...NEUTRAL, ...ADAPTERS])

/** Built entries that stay one module instance: the runtime and the process-wide host. */
export const internal: esbuild.Plugin = {
  name: "external-internal",
  setup(build) {
    build.onResolve({ filter: /^\.\/(?:host|loader|runtime|vite-owner)\.ts$/ }, (args) => ({
      path: args.path.replace(/\.ts$/, ".js"),
      external: true
    }))
  }
}

/**
 * Fails the neutral build on any import outside the boundary. `platform: "neutral"` with
 * `packages: "external"` externalizes such imports without complaint, so this is what enforces it.
 */
export const runtimeBoundary: esbuild.Plugin = {
  name: "runtime-boundary",
  setup(build) {
    build.onResolve({ filter: /.*/ }, (args) => {
      if (args.kind === "entry-point") {
        return undefined
      }
      const importer = basename(args.importer)
      const local = args.path.startsWith(".")

      const allowed = local
        ? dirname(args.importer) === join(root, "src") &&
          neutral.has(basename(args.path)) &&
          dirname(args.path) === "."
        : isEffect(args.path) || (importer === "d1.ts" && args.path === "@effect/sql-d1")

      if (allowed) {
        return undefined
      }

      return {
        errors: [
          {
            text: `${args.path} is outside the runtime boundary: ${importer} is reachable from @chr33s/effected-reylo/runtime or @chr33s/effected-reylo/d1, which import only effect${importer === "d1.ts" ? " and @effect/sql-d1" : ""} and the neutral files of scripts/boundary.ts`
          }
        ]
      }
    })
  }
}

/** The build of the entries generated queries import; it must load without Node built-ins. */
export const neutralBuild = {
  absWorkingDir: root,
  outdir: "dist",
  bundle: true,
  platform: "neutral",
  format: "esm",
  packages: "external",
  logLevel: "warning",
  // The boundary sees every import first: `internal` would otherwise externalize `./host.ts`.
  plugins: [runtimeBoundary, internal],
  entryPoints: { runtime: "src/runtime.ts", d1: "src/d1.ts" }
} satisfies esbuild.BuildOptions
