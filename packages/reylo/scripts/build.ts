import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import * as esbuild from "esbuild"
import { internal, neutralBuild } from "./boundary.ts"

const root = new URL("..", import.meta.url)

rmSync(new URL("dist", root), { recursive: true, force: true })

rmSync(new URL("tooling/dist", root), { recursive: true, force: true })

const absWorkingDir = fileURLToPath(root)

/** `@chr33s/effected-reylo-tooling`: the compiler host, in its own package beside this one. */
const toolingDist = join(absWorkingDir, "tooling/dist")

const bundled = {
  absWorkingDir,
  outdir: "dist",
  bundle: true,
  platform: "node" as const,
  format: "esm" as const,
  packages: "external" as const,
  logLevel: "warning" as const,
  plugins: [internal]
}

// `@chr33s/effected-reylo`: the root API, and entries that forward to `@chr33s/effected-reylo-tooling`.
await esbuild.build({
  ...bundled,
  entryPoints: {
    index: "src/index.ts",
    esbuild: "src/entry-esbuild.ts",
    mapper: "src/entry-mapper.ts",
    register: "src/entry-register.ts",
    rolldown: "src/entry-rolldown.ts",
    rollup: "src/entry-rollup.ts",
    vite: "src/entry-vite.ts"
  }
})

await esbuild.build({
  ...bundled,
  outdir: toolingDist,
  entryPoints: {
    "d1-proxy": "src/d1-proxy.ts",
    esbuild: "src/esbuild.ts",
    mapper: "src/mapper.ts",
    register: "src/register.ts",
    loader: "src/loader.ts",
    "loader-worker": "src/loader-worker.ts",
    rolldown: "src/rolldown.ts",
    rollup: "src/rollup.ts",
    vite: "src/vite.ts"
  }
})

await esbuild.build({
  ...bundled,
  outdir: toolingDist,
  entryPoints: { host: "src/host.ts", "vite-owner": "src/vite-owner.ts" }
})

// Generated queries import these entries; the boundary plugin fails the build on any import
// beyond effect (and @effect/sql-d1 for d1).
await esbuild.build(neutralBuild)

/** Declarations of `files` from `src`, staged with `.js` specifiers and emitted into `outDir`. */
function declarations(files: ReadonlyArray<string>, outDir: string): void {
  const stage = join(absWorkingDir, ".build")

  rmSync(stage, { recursive: true, force: true })

  mkdirSync(stage, { recursive: true })

  for (const name of files) {
    const text = readFileSync(join(absWorkingDir, "src", name), "utf8").replaceAll(
      /((?:from|import)\s*(?:\(\s*)?["'])(\.{1,2}\/[^"']+?)\.ts(["'])/g,
      "$1$2.js$3"
    )

    writeFileSync(join(stage, name), text)
  }

  writeFileSync(
    join(stage, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "es2023",
          module: "nodenext",
          moduleResolution: "nodenext",
          strict: true,
          declaration: true,
          emitDeclarationOnly: true,
          outDir,
          rootDir: stage,
          skipLibCheck: true,
          types: ["node"]
        },
        files
      },
      null,
      2
    )
  )

  const localTsc = join(absWorkingDir, "node_modules/typescript/bin/tsc")
  const tsc = existsSync(localTsc)
    ? localTsc
    : join(absWorkingDir, "../../node_modules/typescript/bin/tsc")

  const declared = spawnSync(
    process.execPath,
    [tsc, "-p", join(stage, "tsconfig.json"), "--pretty", "false"],
    {
      cwd: stage,
      encoding: "utf8"
    }
  )

  if (declared.status !== 0) {
    process.stderr.write(declared.stdout)
    process.stderr.write(declared.stderr)
    process.exit(declared.status ?? 1)
  }
}

declarations(
  [
    "index.ts",
    "runtime.ts",
    "query.ts",
    "statement-program.ts",
    "d1.ts",
    "storage.ts",
    "cardinality.ts",
    "migrate.ts",
    "split-sql.ts",
    "sql-tokens.ts",
    "fingerprint.ts"
  ],
  join(absWorkingDir, "dist")
)

// The process-wide host, for code that shares the tooling's runtime and engine lock.
declarations(["host.ts"], toolingDist)

/** Hand-written declarations of the tooling entries, in both packages. */
const declare = (name: string, text: string, packages = ["dist", "tooling/dist"]) => {
  for (const dir of packages) {
    writeFileSync(join(absWorkingDir, dir, name), text)
  }
}

declare(
  "esbuild.d.ts",
  `import type { Plugin } from "esbuild";
export default function reyloEffect(): Plugin;
`
)

declare(
  "register.d.ts",
  `export {};
`
)

declare(
  "mapper.d.ts",
  `export {};
`
)

declare(
  "vite-owner.d.ts",
  `export type Compilation = {
  readonly sql: string;
  readonly emitted: {
    readonly ok: boolean;
    readonly code: string;
    readonly diagnostics: readonly {
      readonly message: string;
      readonly start: number;
      readonly length: number;
      readonly code: number;
    }[];
    readonly entry?: string;
    readonly watch: readonly string[];
    readonly watchDirs?: readonly string[];
  };
  readonly sqlite?: string;
};
export type InvalidateQueries = (paths: readonly string[]) => void;
export class SqlReadError extends Error {
  readonly _tag: "SqlReadError";
  readonly path: string;
  readonly cause: unknown;
}
export class AnalysisClosed extends Error {
  readonly _tag: "AnalysisClosed";
}
export class UnsettledAnalysis extends Error {
  readonly _tag: "UnsettledAnalysis";
  readonly path: string;
}
export class AnalysisOwner {
  invalidate: InvalidateQueries | undefined;
  constructor(watchFiles: boolean);
  compile(path: string): Promise<Compilation>;
  note(path: string): void;
  releaseIteration(): Promise<void>;
  close(): Promise<void>;
}
`,
  ["tooling/dist"]
)

const rollupPluginDeclaration = `export interface RollupSqlPlugin {
  readonly name: string;
  readonly resolveId: {
    readonly order: "pre";
    readonly filter: { readonly id: RegExp };
    handler(
      this: {
        resolve(
          source: string,
          importer?: string,
          options?: { readonly skipSelf?: boolean },
        ): Promise<{ readonly id: string; readonly external?: boolean | "absolute" | "relative" } | null>;
      },
      source: string,
      importer: string | undefined,
    ): Promise<string | null>;
  };
  readonly load: {
    readonly filter: { readonly id: RegExp };
    handler(
      this: {
        readonly meta?: { readonly watchMode?: boolean };
        addWatchFile(id: string): void;
        error(
          error:
            | string
            | {
                readonly message: string;
                readonly loc?: { readonly file: string; readonly line: number; readonly column: number };
              },
        ): never;
      },
      id: string,
    ): Promise<{ readonly code: string; readonly map: null } | null>;
  };
  watchChange(id: string): void;
  buildEnd(): Promise<void>;
  closeBundle(): Promise<void>;
  closeWatcher(): Promise<void>;
}
export default function reyloEffect(): RollupSqlPlugin;
`

declare("rollup.d.ts", rollupPluginDeclaration)

declare("rolldown.d.ts", rollupPluginDeclaration)

declare(
  "vite.d.ts",
  `import type { Plugin } from "vite";
export type ReyloEffectViteOptions = {
  readonly serverEnvironments?: readonly string[];
  /** @deprecated Use \`serverEnvironments\`. */
  readonly nodeEnvironments?: readonly string[];
};
export type VitestPluginHook = {
  configureVitest?(context: {
    readonly vitest?: { readonly config?: { readonly watch?: boolean } };
    defineCacheKeyGenerator?(
      generate: (mod: { readonly id: string }) => string | false | undefined
    ): void;
    experimental_defineCacheKeyGenerator?(
      generate: (mod: { readonly id: string }) => string | false | undefined
    ): void;
  }): void;
};
export default function reyloEffect(options?: ReyloEffectViteOptions): Plugin & VitestPluginHook;
`
)
