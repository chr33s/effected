import { createRequire } from "node:module"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { messages as pgMessages, PGlite } from "@electric-sql/pglite"
import type { Extension, Extensions } from "@electric-sql/pglite"
import { Effect, Option, Predicate, Schema } from "effect"
import type { Scope } from "effect"
import { splitSql } from "./split-sql.ts"
import { sqlTokens } from "./sql-tokens.ts"
import type { Described } from "./reylo.ts"

/** A schema file could not be loaded into the analysis database. */
export class SchemaLoadError extends Schema.TaggedError<
  SchemaLoadError,
  { readonly brand: unique symbol }
>("@chr33s/effected-reylo/SchemaLoadError")("SchemaLoadError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect())
}) {
  static forFile(file: string, cause: unknown): SchemaLoadError {
    return new SchemaLoadError({
      message: `Cannot load the schema: ${file}: ${describeCause(cause)}`,
      cause
    })
  }
}

/** The message text of a thrown value, as a driver or `node:sqlite` reports it. */
export function describeCause(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/** The dump referenced a role the disposable database does not have yet. */
class MissingRole extends Schema.TaggedError<MissingRole, { readonly brand: unique symbol }>(
  "@chr33s/effected-reylo/MissingRole"
)("MissingRole", {
  role: Schema.String,
  file: Schema.String,
  cause: Schema.Defect()
}) {}

type SchemaSource = { readonly file: string; readonly text: string }

const MAX_ROLES = 64

/** Parse/Describe/Sync preserves table/attribute IDs that describeQuery omits. */
export const describePostgres = Effect.fn("SchemaPostgres.describe")(function* (
  database: PGlite,
  sql: string,
  parameterTypes: ReadonlyArray<number> = []
) {
  const text = Buffer.from(sql)
  const parse = Buffer.alloc(text.length + 9 + parameterTypes.length * 4)
  parse[0] = 80 // Parse
  parse.writeInt32BE(parse.length - 1, 1)
  text.copy(parse, 6) // unnamed statement and query
  parse.writeUInt16BE(parameterTypes.length, text.length + 7)
  parameterTypes.forEach((oid, index) => parse.writeUInt32BE(oid, text.length + 9 + index * 4))
  const describe = Buffer.from([68, 0, 0, 0, 6, 83, 0]) // Describe unnamed Statement
  const sync = Buffer.from([83, 0, 0, 0, 4])

  const { messages } = yield* Effect.promise(() =>
    database.execProtocol(Buffer.concat([parse, describe, sync]), { throwOnError: false })
  )

  const result: Described = { params: [], columns: [] }

  for (const message of messages) {
    // Reylo reads `message`, `code`, and `position` from the rejected value itself.
    if (message.name === "error") {
      return yield* Effect.fail(message)
    }

    if (message instanceof pgMessages.ParameterDescriptionMessage) {
      result.params = message.dataTypeIDs.map((oid) => ({ oid }))
    }

    if (message instanceof pgMessages.RowDescriptionMessage) {
      result.columns = message.fields.map((field) => ({
        name: field.name,
        oid: field.dataTypeID,
        table: field.tableID,
        attnum: field.columnID
      }))
    }
  }

  return result
})

/** Load dump extensions and recreate referenced roles; the database closes with the scope. */
export const loadPostgresSchema = (
  texts: ReadonlyArray<SchemaSource>,
  root: string
): Effect.Effect<PGlite, SchemaLoadError, Scope.Scope> =>
  Effect.flatMap(extensionsOf(texts, root), (extensions) =>
    openWithRoles(texts, extensions, new Set())
  )

const openWithRoles = (
  texts: ReadonlyArray<SchemaSource>,
  extensions: Extensions,
  roles: ReadonlySet<string>
): Effect.Effect<PGlite, SchemaLoadError, Scope.Scope> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const database = yield* Effect.tryPromise({
        try: () => PGlite.create({ extensions }),
        catch: (cause) =>
          new SchemaLoadError({
            message: `Cannot initialize PGlite: ${describeCause(cause)}`,
            cause
          })
      })
      const close = Effect.promise(() => database.close()).pipe(Effect.ignore)

      // A failed or interrupted attempt closes at once; a populated database closes with the caller's scope.
      yield* restore(populate(database, texts, roles)).pipe(Effect.onError(() => close))
      yield* Effect.addFinalizer(() => close)

      return database
    })
  ).pipe(
    Effect.catchTag("MissingRole", (missing) =>
      roles.has(missing.role) || roles.size >= MAX_ROLES
        ? SchemaLoadError.forFile(missing.file, missing.cause)
        : openWithRoles(texts, extensions, new Set([...roles, missing.role]))
    )
  )

const populate = Effect.fn("SchemaPostgres.populate")(function* (
  database: PGlite,
  texts: ReadonlyArray<SchemaSource>,
  roles: ReadonlySet<string>
) {
  for (const role of roles) {
    yield* run(database, `create role "${role.replaceAll('"', '""')}" superuser`, "schema")
  }

  for (const source of texts) {
    yield* run(database, source.text, source.file)
    yield* run(database, "reset all; set session authorization default", source.file)
  }
})

const run = (database: PGlite, sql: string, file: string) =>
  Effect.tryPromise({
    try: () => database.exec(sql),
    catch: (cause) => {
      const missing = /^role "(.+)" does not exist$/u.exec(describeCause(cause))?.[1]

      return missing === undefined
        ? SchemaLoadError.forFile(file, cause)
        : new MissingRole({ role: missing, file, cause })
    }
  })

/** Contrib modules a dump's `create extension` statements name, when they are installed. */
const extensionsOf = Effect.fn("SchemaPostgres.extensions")(function* (
  texts: ReadonlyArray<SchemaSource>,
  root: string
) {
  const extensions: Extensions = {}
  const require = createRequire(join(root, "package.json"))

  for (const { file, text } of texts) {
    for (const statement of splitSql(text, "postgres")) {
      const key = extensionKey(statement)

      if (key === undefined) {
        continue
      }

      const specifier =
        key === "vector" ? "@electric-sql/pglite-pgvector" : `@electric-sql/pglite/contrib/${key}`

      // PostgreSQL reports an unavailable extension itself when the dump is loaded.
      const path = Option.orElse(resolveFrom(require, specifier), () =>
        resolveFrom(createRequire(import.meta.url), specifier)
      )

      if (Option.isNone(path)) {
        continue
      }

      const loaded: unknown = yield* Effect.tryPromise({
        try: () => import(pathToFileURL(path.value).href),
        catch: (cause) => SchemaLoadError.forFile(file, cause)
      })
      const extension = Predicate.isReadonlyObject(loaded) ? loaded[key] : undefined

      if (isExtension(extension)) {
        extensions[key] = extension
      }
    }
  }

  return extensions
})

function extensionKey(statement: string): string | undefined {
  const tokens = [...sqlTokens(statement, "postgres")]

  if (tokens[0]?.text.toLowerCase() !== "create" || tokens[1]?.text.toLowerCase() !== "extension") {
    return undefined
  }
  const raw = tokens[tokens[2]?.text.toLowerCase() === "if" ? 5 : 2]?.text

  if (raw === undefined) {
    return undefined
  }
  const name = raw.startsWith('"') ? raw.slice(1, -1).replaceAll('""', '"') : raw.toLowerCase()

  const key = name.replaceAll("-", "_")

  return /^[a-z0-9_]+$/u.test(key) ? key : undefined
}

function resolveFrom(require: NodeJS.Require, specifier: string): Option.Option<string> {
  return Option.liftThrowable(() => require.resolve(specifier))()
}

/** A contrib module exports its extension under the extension's key as `{ name, setup }`. */
function isExtension(value: unknown): value is Extension {
  return (
    Predicate.isReadonlyObject(value) &&
    Predicate.isString(value.name) &&
    Predicate.isFunction(value.setup)
  )
}
