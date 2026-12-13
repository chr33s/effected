import type { LoadHook } from "node:module"
import { fileURLToPath } from "node:url"
import { Cause, Effect, Exit, FileSystem, Schema } from "effect"
import { emitModule } from "./emit.ts"
import { host } from "./host.ts"
import { redactSecrets } from "./sql-request.ts"

/** A `.sql` module whose analysis reported diagnostics. Thrown to Node's loader as its message. */
class UnsupportedSqlModule extends Schema.TaggedError<
  UnsupportedSqlModule,
  { readonly brand: unique symbol }
>("@chr33s/effected-reylo/UnsupportedSqlModule")("UnsupportedSqlModule", {
  path: Schema.String,
  diagnostics: Schema.Array(Schema.String)
}) {
  override get message(): string {
    return `${this.path}\n${this.diagnostics.join("\n")}`
  }
}

const compile = Effect.fn("Loader.compile")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem
  const sql = yield* fs.readFileString(path)
  const emitted = yield* emitModule(path, sql)

  if (!emitted.ok) {
    return yield* new UnsupportedSqlModule({
      path,
      diagnostics: emitted.diagnostics.map((diagnostic) => diagnostic.message)
    })
  }

  return { format: "module" as const, source: emitted.code, shortCircuit: true }
})

/**
 * The unbundled Node loader, for development and for production `register` deployments. Node
 * resolves URLs and package exports before this hook.
 */
export const load: LoadHook = async (url, context, nextLoad) => {
  if (!url.startsWith("file:")) {
    return nextLoad(url, context)
  }
  const location = new URL(url)

  if (!location.pathname.endsWith(".sql")) {
    return nextLoad(url, context)
  }

  const exit = await host.runPromiseExit(compile(fileURLToPath(location)))

  if (Exit.isSuccess(exit)) {
    return exit.value
  }

  // Node reports a loader failure by its message; an Effect failure object prints as `{}`.
  const failure = Cause.squash(exit.cause)

  throw failure instanceof Error
    ? new Error(redactSecrets(failure.message), { cause: failure })
    : new Error(redactSecrets(String(failure)))
}
