import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { glob as nodeGlob } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Effect, FileSystem, Path, Predicate, Semaphore } from "effect"
import type { Scope } from "effect"
import { badArgument } from "effect/PlatformError"
import type { PlatformError } from "effect/PlatformError"
import type { Described } from "./reylo.ts"
import { isSqlInputValue } from "./reylo-engine.ts"
import type { Dialect, EngineIo } from "./reylo-engine.ts"
import { describePostgres, loadPostgresSchema, SchemaLoadError } from "./schema-postgres.ts"
import { sqlTokens } from "./sql-tokens.ts"

export { describeCause, SchemaLoadError } from "./schema-postgres.ts"

export type SchemaFiles = { readonly files: ReadonlyArray<string>; readonly error?: string }

const GLOB = /[*?[\]{}()]/u

const PGLITE_VERSION = (() => {
  try {
    const entry = createRequire(import.meta.url).resolve("@electric-sql/pglite")
    let dir = dirname(entry)

    while (dirname(dir) !== dir && !existsSync(join(dir, "package.json"))) {
      dir = dirname(dir)
    }

    const pkg: unknown = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))

    if (Predicate.hasProperty(pkg, "version") && Predicate.isString(pkg.version)) {
      return `pglite/${pkg.version}`
    }
  } catch {
    // Fall back when pglite is not installed.
  }

  return "pglite/unknown"
})()

/** Node's glob, which unlike `FileSystem.glob` supports extglobs and agrees with `matchesGlob`. */
const glob = (pattern: string, root: string): Effect.Effect<Array<string>, PlatformError> =>
  Effect.tryPromise({
    try: async () => {
      const names: Array<string> = []

      for await (const name of nodeGlob(pattern, { cwd: root, exclude: ["**/node_modules/**"] })) {
        names.push(name)
      }

      return names
    },
    catch: (cause) =>
      badArgument({ module: "FileSystem", method: "glob", description: `glob ${pattern}`, cause })
  })

/** Discover migrations in natural order, retaining the order of explicit patterns. */
export const schemaFiles = Effect.fn("SchemaFiles.find")(function* (
  root: string,
  patterns: ReadonlyArray<string>
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const files = new Set<string>()

  for (const pattern of patterns) {
    const isGlob = GLOB.test(pattern)

    const paths = isGlob
      ? (yield* glob(pattern, root)).map((name) => path.resolve(root, name))
      : [path.resolve(root, pattern)]

    const found = (yield* Effect.filter(paths, (candidate) => isSchemaFile(fs, candidate))).sort(
      (a, b) => natural(path.relative(root, a), path.relative(root, b))
    )

    if (found.length === 0) {
      return {
        files: [...files],
        error: `"schema" in .reylo.yaml names ${pattern}, which ${isGlob ? "matches no file" : "does not exist"}`
      } satisfies SchemaFiles
    }

    for (const file of found) {
      files.add(file)
    }
  }

  return { files: [...files] } satisfies SchemaFiles
})

/** A regular file that is not a `.down.sql` migration. A missing path is simply not one. */
function isSchemaFile(fs: FileSystem.FileSystem, candidate: string): Effect.Effect<boolean> {
  if (/\.down\.sql$/iu.test(candidate)) {
    return Effect.succeed(false)
  }

  return fs.stat(candidate).pipe(
    Effect.map((info) => info.type === "File"),
    Effect.orElseSucceed(() => false)
  )
}

function natural(left: string, right: string): number {
  const a = left.match(/\d+|\D+/gu) ?? []
  const b = right.match(/\d+|\D+/gu) ?? []

  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const x = a[index]
    const y = b[index]

    if (x === y || x === undefined || y === undefined) {
      continue
    }

    if (/^\d/u.test(x) && /^\d/u.test(y)) {
      const delta = BigInt(x) - BigInt(y)

      if (delta !== 0n) {
        return delta < 0n ? -1 : 1
      }
    } else {
      return x < y ? -1 : 1
    }
  }

  return a.length - b.length
}

export const schemaFingerprint = Effect.fn("SchemaFiles.fingerprint")(function* (
  root: string,
  files: ReadonlyArray<string>,
  dialect: Dialect
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  const hash = createHash("sha256").update(
    JSON.stringify(["schema-text/2", dialect, process.versions.sqlite, PGLITE_VERSION])
  )

  for (const file of files) {
    hash
      .update(path.relative(root, file).replaceAll("\\", "/"))
      .update("\0")
      .update(yield* fs.readFile(file))
      .update("\0")
  }

  return hash.digest("hex")
})

/** Catalog I/O for the engine, closed with the scope that opened it. */
export type SchemaDatabase = EngineIo & {
  readonly describeParameters?: (
    sql: string,
    parameterTypes: ReadonlyArray<number>
  ) => Promise<Described>
}

/** Schema mode provides only catalog I/O; analysis remains in the published Reylo engine. */
export const openSchemaDatabase = (
  dialect: Dialect,
  files: ReadonlyArray<string>,
  root: string
): Effect.Effect<
  SchemaDatabase,
  SchemaLoadError | PlatformError,
  Scope.Scope | FileSystem.FileSystem
> =>
  Effect.gen(function* () {
    if (dialect === "mysql") {
      return yield* new SchemaLoadError({
        message:
          '"schema" loads a Postgres or SQLite schema; MySQL needs a MySQL 8.4 server. Remove schema and set direct_url or DATABASE_URL.'
      })
    }

    const fs = yield* FileSystem.FileSystem

    const texts = yield* Effect.forEach(files, (file) =>
      Effect.map(fs.readFileString(file), (text) => ({
        file,
        text: schemaText(text, dialect)
      }))
    )

    if (dialect === "sqlite") {
      return yield* openSqlite(texts)
    }

    const database = yield* loadPostgresSchema(texts, root)
    // The engine may request several catalog facts concurrently; the protocol shares one session.
    const session = yield* Semaphore.make(1)
    const serial = session.withPermits(1)
    // Reylo's `EngineIo` is Promise-based; its calls run with the services this effect has.
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>())

    return {
      describe: (sql) => runPromise(serial(describePostgres(database, sql))),
      describeParameters: (sql, parameterTypes) =>
        runPromise(serial(describePostgres(database, sql, parameterTypes))),
      query: (sql, params) =>
        runPromise(
          serial(
            Effect.promise(async () => {
              const result = await database.query<Array<unknown>>(sql, params, {
                rowMode: "array",
                parsers: { 20: (text) => text }
              })

              return result.rows
            })
          )
        )
    } satisfies SchemaDatabase
  })

const openSqlite = Effect.fn("SchemaFiles.openSqlite")(function* (
  texts: ReadonlyArray<{ readonly file: string; readonly text: string }>
) {
  const database = yield* Effect.acquireRelease(
    Effect.sync(() => new DatabaseSync(":memory:")),
    (open) => Effect.sync(() => open.close())
  )

  for (const { file, text } of texts) {
    yield* Effect.try({
      try: () => database.exec(text),
      catch: (cause) => SchemaLoadError.forFile(file, cause)
    })
  }

  return {
    async describe() {
      throw new Error("The engine describes SQLite internally")
    },
    async columnOrigins(sql) {
      return database
        .prepare(sql)
        .columns()
        .map(({ table, column }) => (table === null || column === null ? null : { table, column }))
    },
    async query(sql, params) {
      if (!params.every(isSqlInputValue)) {
        throw new Error(`SQLite cannot bind a catalog query parameter: ${sql}`)
      }

      const statement = database.prepare(sql)

      // Arrays keep every column, where objects keyed by name would merge two of the same name.
      statement.setReturnArrays(true)

      return statement.all(...params).map((row) => Object.values(row))
    }
  } satisfies SchemaDatabase
})

function schemaText(text: string, dialect: Dialect): string {
  const tokens = [...sqlTokens(text, dialect, true)]

  const down = tokens.find(
    (token) =>
      token.kind === "comment" &&
      /^[ \t]*$/u.test(text.slice(text.lastIndexOf("\n", token.start - 1) + 1, token.start)) &&
      /^(?:--[ \t]*(?:migrate:down|\+goose[ \t]+down|\+migrate[ \t]+down)\b|----[ \t]*create above[ \t]*\/[ \t]*drop below[ \t]*----)/iu.test(
        token.text
      )
  )

  const up = down === undefined ? text : text.slice(0, down.start)

  const protectedTokens = tokens.filter(
    (token) => token.kind === "quoted" || token.kind === "comment"
  )

  const strip =
    dialect === "postgres"
      ? /^\\(?:un)?restrict\b.*$/gmu
      : /^[ \t]*create[ \t]+table[ \t]+(?:if[ \t]+not[ \t]+exists[ \t]+)?["'`[]?sqlite_sequence["'`\]]?[ \t]*\([^;]*\);?/gimu

  // Dump directives and sqlite_sequence declarations only apply outside SQL literals/comments.
  return up.replace(strip, (match: string, offset: number) =>
    protectedTokens.some((token) => token.start <= offset && offset < token.end) ? match : ""
  )
}
