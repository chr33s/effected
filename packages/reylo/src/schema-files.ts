import { createHash } from "node:crypto"
import { existsSync, globSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { glob as nodeGlob } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, join, relative, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Effect, FileSystem, Option, Path, Predicate, Semaphore } from "effect"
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

export type SnapshotStamps = {
  readonly fileStamps: ReadonlyMap<string, string | undefined>
  readonly dirStamps: ReadonlyMap<string, string | undefined>
  readonly checkedAtNs: bigint
}

const GLOB = /[*?[\]{}()]/u
const RACY_WINDOW_NS = 100_000_000n

export const PGLITE_VERSION = (() => {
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

/** Synchronous schema discovery for hooks that cannot run Effect (e.g. Vitest cache keys). */
export function schemaFilesSync(root: string, patterns: ReadonlyArray<string>): SchemaFiles {
  const files = new Set<string>()

  for (const pattern of patterns) {
    const isGlob = GLOB.test(pattern)

    const paths = isGlob
      ? globSync(pattern, { cwd: root, exclude: ["**/node_modules/**"] }).map((name) =>
          resolve(root, name)
        )
      : [resolve(root, pattern)]

    const found = paths
      .filter((candidate) => isSchemaFileSync(candidate))
      .sort((a, b) => natural(relative(root, a), relative(root, b)))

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
}

function isSchemaFileSync(candidate: string): boolean {
  if (/\.down\.sql$/iu.test(candidate)) {
    return false
  }

  try {
    return statSync(candidate).isFile()
  } catch {
    return false
  }
}

export function fileStatStamp(path: string): string | undefined {
  try {
    const stat = statSync(path, { bigint: true })
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
  } catch {
    return undefined
  }
}

export function dirStatStamp(path: string): string | undefined {
  try {
    const stat = statSync(path, { bigint: true })
    return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`
  } catch {
    return undefined
  }
}

function withinRacyWindow(timestampNs: bigint, checkedAtNs: bigint): boolean {
  const delta = timestampNs >= checkedAtNs ? timestampNs - checkedAtNs : checkedAtNs - timestampNs
  return delta <= RACY_WINDOW_NS
}

export function captureSnapshotStamps(
  files: ReadonlyArray<string>,
  dirs: ReadonlyArray<string>,
  checkedAtNs: bigint
): SnapshotStamps {
  const fileStamps = new Map<string, string | undefined>()
  const dirStamps = new Map<string, string | undefined>()

  for (const file of files) {
    fileStamps.set(file, fileStatStamp(file))
  }

  for (const dir of dirs) {
    dirStamps.set(dir, dirStatStamp(dir))
  }

  return { fileStamps, dirStamps, checkedAtNs }
}

/**
 * Checks whether every recorded file and directory stamp is unchanged and outside the
 * racy-clean window around `checkedAtNs`, guarding against same-tick, same-length overwrites.
 */
export function isSnapshotFresh(snapshot: SnapshotStamps): boolean {
  for (const [dir, recorded] of snapshot.dirStamps) {
    try {
      const stat = statSync(dir, { bigint: true })
      const current = `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`

      if (
        current !== recorded ||
        withinRacyWindow(stat.mtimeNs, snapshot.checkedAtNs) ||
        withinRacyWindow(stat.ctimeNs, snapshot.checkedAtNs)
      ) {
        return false
      }
    } catch {
      if (recorded !== undefined) {
        return false
      }
    }
  }

  for (const [file, recorded] of snapshot.fileStamps) {
    try {
      const stat = statSync(file, { bigint: true })
      const current = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`

      if (
        current !== recorded ||
        withinRacyWindow(stat.mtimeNs, snapshot.checkedAtNs) ||
        withinRacyWindow(stat.ctimeNs, snapshot.checkedAtNs)
      ) {
        return false
      }
    } catch {
      if (recorded !== undefined) {
        return false
      }
    }
  }

  return true
}

/** esbuild watches directory entries, so recursive globs need each existing directory. */
export const watchDirectories = Effect.fn("Emit.watchDirectories")(function* (project: {
  readonly root: string
  readonly schema?: ReadonlyArray<string> | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const directories = new Set<string>()

  for (const pattern of project.schema ?? []) {
    const magic = pattern.search(/[*?[\]{}()\\]|^!/u)

    if (magic < 0) {
      // Missing explicit files still need a watch so creating them repairs analysis.
      directories.add(dirname(resolve(project.root, pattern)))
      continue
    }

    const prefix = pattern.slice(0, magic)
    const root = resolve(project.root, prefix.slice(0, prefix.lastIndexOf("/") + 1) || ".")
    directories.add(dirname(root))

    const visited = new Set<string>()

    const visit = (directory: string): Effect.Effect<void, PlatformError> =>
      Effect.gen(function* () {
        const canonical = Option.getOrElse(yield* Effect.option(fs.realPath(directory)), () =>
          resolve(directory)
        )

        if (visited.has(canonical)) {
          return
        }

        visited.add(canonical)
        directories.add(directory)
        const entries = yield* fs.readDirectory(directory)

        for (const name of entries) {
          if (name === "node_modules" || name === ".git") {
            continue
          }
          const child = join(directory, name)
          const info = yield* Effect.option(fs.stat(child))

          if (Option.isSome(info) && info.value.type === "Directory") {
            yield* visit(child)
          }
        }
      }).pipe(
        // A root that does not exist yet is still watched, so its creation is seen;
        // unreadable entries in unrelated subtrees are skipped.
        Effect.catchReason("PlatformError", "NotFound", () => Effect.void),
        Effect.catchReason("PlatformError", "PermissionDenied", () => Effect.void)
      )

    yield* visit(root)
  }

  return [...directories]
})

/** Synchronous counterpart of `watchDirectories` with the same symlink-cycle protection. */
export function watchDirectoriesSync(
  projectRoot: string,
  patterns: ReadonlyArray<string>
): ReadonlyArray<string> {
  const directories = new Set<string>()

  for (const pattern of patterns) {
    const magic = pattern.search(/[*?[\]{}()\\]|^!/u)

    if (magic < 0) {
      directories.add(dirname(resolve(projectRoot, pattern)))
      continue
    }

    const prefix = pattern.slice(0, magic)
    const root = resolve(projectRoot, prefix.slice(0, prefix.lastIndexOf("/") + 1) || ".")
    directories.add(dirname(root))

    const visited = new Set<string>()

    const visit = (directory: string): void => {
      let canonical: string

      try {
        canonical = realpathSync(directory)
      } catch {
        return
      }

      if (visited.has(canonical)) {
        return
      }

      visited.add(canonical)
      directories.add(directory)

      let entries: Array<string>

      try {
        entries = readdirSync(directory)
      } catch {
        return
      }

      for (const name of entries) {
        if (name === "node_modules" || name === ".git") {
          continue
        }

        const child = join(directory, name)

        try {
          if (statSync(child).isDirectory()) {
            visit(child)
          }
        } catch {
          // Skip unreadable or vanished entries.
        }
      }
    }

    visit(root)
  }

  return [...directories]
}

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
