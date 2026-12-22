import { Cause, Effect, Exit, FileSystem, Schema } from "effect"
import { emitModule } from "./emit.ts"
import { host } from "./host.ts"
import { redactSecrets } from "./sql-request.ts"

/** A `.sql` module whose analysis reported diagnostics. Reported to the importing thread as its message. */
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

  return emitted.code
})

/** The emitted module of a `.sql` file. Rejects with a plain, redacted `Error`. */
export const compileFile = async (path: string): Promise<string> => {
  const exit = await host.runPromiseExit(compile(path))

  if (Exit.isSuccess(exit)) {
    return exit.value
  }

  // Only the message crosses to the importing thread; an Effect failure object prints as `{}`.
  const failure = Cause.squash(exit.cause)

  throw failure instanceof Error
    ? new Error(redactSecrets(failure.message), { cause: failure })
    : new Error(redactSecrets(String(failure)))
}
