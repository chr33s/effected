import type { Plugin } from "esbuild"
import { Effect, FileSystem } from "effect"
import { emitModule, releaseAnalysis } from "./emit.ts"
import { host } from "./host.ts"
import { redactSecrets } from "./sql-request.ts"

/** Line and column, from 1, of a UTF-8 byte offset. */
function place(text: string, bytes: number): string {
  const before = Buffer.from(text, "utf8").subarray(0, Math.max(0, bytes)).toString("utf8")
  const line = before.split("\n").length
  const column = before.length - before.lastIndexOf("\n")

  return `${line}:${column}`
}

const load = Effect.fn("Esbuild.load")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem
  const sql = yield* fs.readFileString(path)
  const emitted = yield* emitModule(path, sql)

  const watchFiles = [
    path,
    ...(emitted.entry === undefined ? [] : [emitted.entry]),
    ...emitted.watch
  ]

  const watchDirs = [...(emitted.watchDirs ?? [])]

  if (!emitted.ok) {
    const details = emitted.diagnostics
      .map((diagnostic) => `${path}:${place(sql, diagnostic.start)}: ${diagnostic.message}`)
      .join("\n")

    return { errors: [{ text: redactSecrets(details) }], watchFiles, watchDirs }
  }

  return { contents: emitted.code, loader: "js" as const, watchFiles, watchDirs }
})

/** Analyzes `.sql` imports at build time; the analysis connection closes when the build ends. */
export default function reyloEffect(): Plugin {
  return {
    name: "@chr33s/effected-reylo",
    setup(build) {
      build.onLoad({ filter: /\.sql$/, namespace: "file" }, (args) =>
        host.runPromise(load(args.path))
      )
      build.onEnd(() => host.runPromise(releaseAnalysis))
    }
  }
}
