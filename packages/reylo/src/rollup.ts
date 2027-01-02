import { existsSync } from "node:fs"
import { dirname, isAbsolute, resolve } from "node:path"
import { Match } from "effect"
import { readEmittedDiskCacheFromFile } from "./emit-cache.ts"
import { describeCause } from "./schema-files.ts"
import { classifySqlRequest, redactSecrets, sqlLocation } from "./sql-request.ts"
import { AnalysisOwner, SqlReadError } from "./vite-owner.ts"
import type { Compilation } from "./vite-owner.ts"

export interface RollupSqlPlugin {
  readonly name: string
  readonly resolveId: {
    readonly order: "pre"
    readonly filter: { readonly id: RegExp }
    handler(
      this: {
        resolve(
          source: string,
          importer?: string,
          options?: { readonly skipSelf?: boolean }
        ): Promise<{
          readonly id: string
          readonly external?: boolean | "absolute" | "relative"
        } | null>
      },
      source: string,
      importer: string | undefined
    ): Promise<string | null>
  }
  readonly load: {
    readonly filter: { readonly id: RegExp }
    handler(
      this: {
        readonly meta?: { readonly watchMode?: boolean }
        addWatchFile(id: string): void
        error(
          error:
            | string
            | {
                readonly message: string
                readonly loc?: {
                  readonly file: string
                  readonly line: number
                  readonly column: number
                }
              }
        ): never
      },
      id: string
    ): Promise<{ readonly code: string; readonly map: null } | null>
  }
  watchChange(id: string): void
  buildEnd(): Promise<void>
  closeBundle(): Promise<void>
  closeWatcher(): Promise<void>
}

const SQL_FILTER = /\.sql(?:[?#]|$)/

/** Compiles `.sql` imports for Rollup and Rolldown builds, with hook filters for zero JS overhead on other modules. */
export default function reyloEffect(): RollupSqlPlugin {
  let owner: AnalysisOwner | undefined

  const getOwner = (watch: boolean): AnalysisOwner => {
    owner ??= new AnalysisOwner(watch)

    return owner
  }

  const settle = (watchMode: boolean, final: boolean): Promise<void> => {
    if (owner === undefined) {
      return Promise.resolve()
    }

    if (final || !watchMode) {
      const closing = owner
      owner = undefined

      return closing.close()
    }

    return owner.releaseIteration()
  }

  let watching = false

  return {
    name: "@chr33s/effected-reylo",
    resolveId: {
      order: "pre",
      filter: { id: SQL_FILTER },
      async handler(source, importer) {
        if (!source.endsWith(".sql") || importer === undefined) {
          return null
        }

        if (source.startsWith("./") || source.startsWith("../")) {
          const from = importer.replace(/[?#].*$/u, "")

          if (isAbsolute(from)) {
            const candidate = resolve(dirname(from), source)

            if (existsSync(candidate)) {
              return candidate
            }
          }
        }

        const resolved = await this.resolve(source, importer, { skipSelf: true })

        if (resolved === null || (resolved.external ?? false) !== false) {
          return null
        }

        const request = classifySqlRequest(resolved.id)

        return request.kind === "query" ? request.path : null
      }
    },
    load: {
      filter: { id: SQL_FILTER },
      async handler(id) {
        const request = classifySqlRequest(id)

        if (request.kind === "skip" || request.kind === "asset" || request.kind === "virtual") {
          return null
        }

        if (request.kind === "unsupported") {
          this.error(
            `Unsupported SQL import mode "?${request.mode}". Import the .sql file as a query, or use ?raw or ?url for an asset.`
          )
        }

        watching = this.meta?.watchMode === true

        if (!watching) {
          const cached = readEmittedDiskCacheFromFile(request.path)

          if (cached !== undefined) {
            this.addWatchFile(request.path)

            for (const file of cached.watch) {
              if (isAnalysisOutput(file)) {
                continue
              }

              this.addWatchFile(file)
            }

            for (const dir of cached.watchDirs) {
              this.addWatchFile(dir)
            }

            return { code: cached.code, map: null }
          }
        }

        const active = getOwner(watching)
        let compiled: Compilation

        try {
          compiled = await active.compile(request.path)
        } catch (error) {
          this.addWatchFile(request.path)

          const message = Match.value(error).pipe(
            Match.when(Match.instanceOf(SqlReadError), (failure) => failure.message),
            Match.orElse(
              (failure) => `Failed to analyze ${request.path}: ${describeCause(failure)}`
            )
          )

          this.error(redactSecrets(message))
        }

        const { emitted } = compiled

        this.addWatchFile(request.path)

        for (const file of emitted.watch) {
          if (isAnalysisOutput(file) || isLiveDatabase(file, compiled.sqlite)) {
            continue
          }
          this.addWatchFile(file)
        }

        for (const dir of emitted.watchDirs ?? []) {
          this.addWatchFile(dir)
        }

        if (emitted.ok) {
          return { code: emitted.code, map: null }
        }

        const first = emitted.diagnostics[0]

        const loc =
          first === undefined
            ? { file: request.path, line: 1, column: 0 }
            : { file: request.path, ...sqlLocation(compiled.sql, first.start) }

        const text = emitted.diagnostics.map((item) => item.message).join("\n")

        this.error({ message: redactSecrets(text || `Failed to analyze ${request.path}`), loc })
      }
    },
    watchChange(id) {
      owner?.note(id)
    },
    async buildEnd() {
      await settle(watching, false)
    },
    async closeBundle() {
      await settle(watching, false)
    },
    async closeWatcher() {
      await settle(true, true)
    }
  }
}

function isAnalysisOutput(file: string): boolean {
  return /(?:^|[\\/])\.reylo(?:[\\/]|$)/u.test(file)
}

function isLiveDatabase(file: string, sqlite: string | undefined): boolean {
  return (
    sqlite !== undefined &&
    (file === sqlite || file === `${sqlite}-wal` || file === `${sqlite}-shm`)
  )
}
