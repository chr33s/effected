# Changelog

## 0.13.4 — 2027-01-02

### Performance

- Persisted emitted SQL modules for `schema:` projects under `<root>/.reylo/emitted/` (keyed by schema/config/env/version context hash, path, and SQL), allowing fresh Node/Vitest/Rollup processes to serve warm hits without spawning the native engine or running `lex()`/`render()`, while still validating `.reylo/queries/` entries in `offline` mode and never caching errors.
- Detected Vitest non-watch mode via `configureVitest`'s `context.vitest.config.watch` in the Vite plugin so warm `.reylo/emitted/` hits skip `AnalysisOwner` and watcher creation.
- Skipped redundant `AnalysisOwner.#syncWatchers` calls when watched files, directories, root, and SQLite path are unchanged and no watcher failed.

## 0.13.3 — 2027-01-02

### Performance

- Cached schema discovery, fingerprints, and watch directories on `fileSession` with stat-based and racy-clean (`±100ms`) validation, eliminating repeated per-query globbing, reading, hashing, and directory walks across `emitModule`, `AnalysisOwner`, and `analyze`.
- Added a bounded process-wide LRU cache of emitted SQL modules for `schema:` projects, sharing compiled output across Vite/Vitest environments and bypassing `EngineLock` on cache hits (while never caching errors and still validating `.reylo/` entries in `offline` mode).
- Replaced the unconditional `false` Vitest 5 `fsModuleCache` key with a schema-aware composite key generator (`reylo:<sha256>`) covering `TARGET`, tooling/engine/SQLite/PGlite versions, `.reylo.yaml`, env files/vars, and schema contents; live-DB, `offline`, MySQL, invalid, duplicate, and unconfigured paths continue to return `false`.

## 0.13.2 — 2026-12-30

### Fixed

- SQL lexing & splitting: restricted `$tag$` dollar-quoting off explicit SQLite dialect, clamped unterminated backslash-escape token ends, kept non-ASCII identifiers whole, skipped attached parameter/column prefixes (`.`, `:`, `@`, `$`) when tracking `CASE`/`BEGIN`, ignored `BEGIN` inside routine parameter lists and single-statement MySQL bodies, and handled SQLite trigger `VALUES` bodies.
- Runtime & engine: guarded optional parameter lookup with `Object.hasOwn`, fixed `QueryCacheStore` invalidation/eviction races with in-flight lookups, prevented `Channel.ask` from leaking pending entries and ref'd timers on serialization errors, guarded SQLite `drivers()` against concurrent `close()`, validated `StatementProgram` joins and own keys, and flushed `rpc` stdout before exiting.
- Analysis, migrations & codegen: resolved `@electric-sql/pglite` version for schema fingerprints, wrapped `PGlite.create` errors in `SchemaLoadError`, fixed `Session.for` interruption cleanup and `fileSession.schema`/`recheck` serialization, stopped `workspaceRoot` at `$HOME`, fixed SQLite generated column and `INTEGER PRIMARY KEY DESC` origins, skipped `.down.sql` migrations and pre-ensured Postgres schema migration tables outside the outer transaction, rejected named Postgres composite parameters and MySQL `SET` arrays, fixed SQLite JSON blobs, nested `{ not: {} }` bottom schemas, empty JSON arrays, contravariant repeated-parameter merging, and empty-column diagnostics.
- Tooling & watchers: prevented symlink cycles in `watchDirectories`, reference-counted `mapper.ts` project locks and resolved `.reylo.yaml` dirs, fixed `AnalysisOwner` concurrency races (`#remember`, `#syncWatchers`, `#session`, `#compile`) and Windows path normalization, and hardened `register.ts` worker error/restart/Windows `NODE_OPTIONS` handling.

## 0.13.1 — 2026-12-28

### Performance

- Deduplicated PostgreSQL and MySQL `fresh.query` catalog fingerprint strings via shared `FRESH_QUERY_POSTGRES` and `FRESH_QUERY_MYSQL` exports from `@chr33s/effected-reylo/runtime`.
- Annotated emitted `Input`, `Row`, `DeclaredRow`, declarations, and `makeQuery` calls with `/* @__PURE__ */` so bundlers can tree-shake unused exports.
- Precomputed `isSingleRead` at build time and emitted it on the query descriptor, avoiding SQL re-lexing on cold start.
- Replaced `Effect.fn` in `makeQuery` with `Effect.fnUntraced` and `Effect.withSpan(..., { captureStackTrace: false })` (and `Stream.withSpan(..., { captureStackTrace: false })`), eliminating startup and per-query `new Error()` stack captures while preserving tracing spans.
- Deferred schema and codec construction in `makeQuery` until first execution via lazy `SchemaSource` thunks, avoiding eager `Schema.Struct` / encoder / decoder construction at import time and for codecs immediately replaced with `.withCodecs(...)`.

## 0.13.0 — 2026-12-27

### Security

- `$(command)` in `direct_url` runs only with `REYLO_ALLOW_COMMANDS=1` in the process environment. It is never run for a `.reylo.yaml` that no query uses, nor when cache-only or schema-file analysis does not need it.
- Project and workspace files in parent directories are ignored when another user owns them, or everyone can write or replace them.
- `NativePgJsonArgument` and the bind check refuse records that forge an `@effect/sql-*` driver object, such as sql-pg's typed `Parameter`.
- `QueryCacheStore` holds at most `maxBytes` (default 64 MiB, estimated) besides `capacity` entries.
- Connection diagnostics no longer show parts of a database password that holds an unencoded `/`, `?` or `#`.

## 0.12.2 — 2026-12-27

### Changed

- Updated `effect` and `@effect/*` dependencies to `^4.2.2`.

## 0.12.1 — 2026-12-26

### Added

- `migrateFiles(files, options?)` applies in-memory `N_name.sql` migrations without requiring `FileSystem` or `Path`.
- `MigrateOptions` (`schema`, `table`) on `migrate` and `migrateFiles`: customize the migrations ledger table name or isolate Postgres migrations inside a schema via `set local search_path`.
- `REYLO_DIRECT_URL` environment variable overrides `direct_url` in `.reylo.yaml`.

## 0.12.0 — 2026-12-22

### Breaking

- Reylo's native engine moves from 0.12.0 to 0.13.0 (`@reylosql/engine-<platform>@0.13.0`); an engine of another version is refused.

### Changed

- Postgres schema files load with `@electric-sql/pglite@0.6.4`.
- `register` installs its `.sql` loader with `module.registerHooks()` instead of the deprecated `module.register()` (`DEP0205`). Analysis runs on a worker thread, and a `.sql` import blocks its thread until the analysis is done.

## 0.11.1 — 2026-12-18

### Changed

- The runtime's cell and cache-key encoding uses `Hex` and `Base64` from `effect/encoding` instead of hand-written helpers. Output is unchanged.
- Engine replies are decoded with one shared `Schema` decoder instead of two hand-written `JSON.parse` checks.
- esbuild and engine diagnostics share the `sqlLocation` helper for line and column.

## 0.11.0 — 2026-12-15

### Breaking

- Reylo's native engine moves from 0.11.1 to 0.12.0 (`@reylosql/engine-<platform>@0.12.0`); an engine of another version is refused.

### Changed

- Engine types follow Reylo Type Defs 0.12: `kind: "text"` is `"string"`, a one-value constant is a `literal` (still emitted as `Schema.Literals`), integer `bits`, time `tick` and duration `max` are optional (an integer of no stated width takes the 64-bit codecs), and `ref`, `never` and struct pattern fields are recognised and refused as having no representation.
- A named parameter used more than once (`where a = :id or b = :id`) now compiles on SQLite and MySQL: the engine binds one `?` per use, in its binding order. It was refused before.
- A `.sql` file that is empty or holds only comments and semicolons is refused by the engine instead of being typed as a query of no columns.
- A `.sql` file saved with a UTF-8 byte order mark is analyzed with the mark read as blank space, so diagnostics stay placed.
- Postgres queries with `HAVING` and no `GROUP BY` are analyzed as `at_most_one` (`Option`) instead of `many`.

## 0.10.0 — 2026-12-05

### Breaking

- `effect` and the Effect SQL adapters move from 4.1.5 to 4.2.0; install `effect@4.2.0` and your adapter at 4.2.0 (`npm install effect@4.2.0 @effect/sql-sqlite-node@4.2.0`). `@effect/sql-d1` is a 4.2.0 peer.
- Reylo's native engine moves from 0.8.3 to 0.10.0 (`@reylosql/engine-<platform>@0.10.0`); an engine of another version is refused.

### Changed

- Enum and literal values follow the engine's new `{ value, name? }` shape; generated `Schema.Literals` are unchanged.
- Project file listing uses Effect 4.2.0's `FileSystem.glob` negated patterns in place of the removed `exclude` option.
- Postgres schema files load with `@electric-sql/pglite@0.6.1`; `.reylo/` schema caches built with 0.6.0 are rebuilt.

## 0.9.0 — 2026-11-24

### Breaking

- `effect` and the Effect SQL adapters move from 4.1.0 to 4.1.5; install `effect@4.1.5` and your adapter at 4.1.5 (`npm install effect@4.1.5 @effect/sql-sqlite-node@4.1.5`). `@effect/sql-d1` is a 4.1.5 peer.
- The separate `@reylosql/sqlite`, `@reylosql/postgres`, and `@reylosql/mysql` optional peers are replaced by Reylo's native analysis engine (`@reylosql/engine-<platform>@0.8.3`), installed automatically via `reylo-effect-tooling`'s optional dependencies.

### Added

- `reylo-effect/rollup` and `reylo-effect/rolldown` bundler plugins (forwarded to `reylo-effect-tooling`).
- The TypeScript content mapper registers `.sql`, `.reylo.yaml`, and `.reylo.yml` extensions and reports `.sql` diagnostics as expect directives so `tsc` continues reporting TypeScript errors alongside SQL errors.

### Changed

- Postgres schema files load with `@electric-sql/pglite@0.6.0`; `.reylo/` schema caches built with 0.5.13 are rebuilt.

## 0.8.0 — 2026-10-29

### Breaking

- `effect` and the Effect SQL adapters move from 4.0.6 to 4.1.0; install `effect@4.1.0` and your adapter at 4.1.0 (`npm install effect@4.1.0 @effect/sql-sqlite-node@4.1.0`). `@effect/sql-d1` is a 4.1.0 peer.

### Changed

- Postgres schema files load with `@electric-sql/pglite@0.5.13`; `.reylo/` schema caches built with 0.5.12 are rebuilt.
- `schema` globs in `.reylo.yaml` are still matched by Node's glob, so extglobs such as `@(2|10)_add.sql` keep working under Effect 4.1.0, whose `FileSystem.glob` does not support them.

## 0.7.0 — 2026-10-27

### Added

- Every query module exports `DeclaredRow`: `Row` with each column that reads a table column at that column's declared nullability, never narrower. A predicate such as `WHERE list_id = :list` types `list_id` non-null in `Row`; a schema that decodes several statements' rows spreads `DeclaredRow.fields` so it cannot inherit one statement's narrowing. Postgres columns are traced through Describe and `pg_attribute`, SQLite through `sqlite3_column_origin_name`; expressions, converting casts, and MySQL keep their analyzed nullability.

### Changed

- Schema-file analyses record column origins, so their `.reylo/` entries are rebuilt once. A live session analyzes a `.reylo/` entry without origins again; a cache-only one uses it, with `DeclaredRow` equal to `Row`.

## 0.6.1 — 2026-10-27

### Fixed

- Enum results (for example a Postgres `CREATE TYPE … AS ENUM` column) now map to `Schema.Literals` of their labels, nullable when the column is, instead of failing with "enum results have no storage representation". An enum with no labels fails naming that.

## 0.6.0 — 2026-10-27

### Breaking

- The `@reylosql/sqlite`, `@reylosql/postgres`, and `@reylosql/mysql` engines move from 0.5.0 to 0.6.0; install your dialect's engine at exactly 0.6.0 (`npm install -D @reylosql/sqlite@0.6.0`). An engine of another version is refused.

### Changed

- Postgres schema files load with `@electric-sql/pglite@0.5.12`; `.reylo/` schema caches built with 0.5.11 are rebuilt.

## 0.5.1 — 2026-10-26

### Added

- Workspace members inherit the workspace root's `.reylo.yaml`. A package listed by `workspaces` in the root `package.json` (npm, Yarn, Bun) or by `pnpm-workspace.yaml` that has no project file of its own now searches past its `package.json` up to the workspace root, so one root file (for example `schema: [migrations/*.sql]`) configures every member without per-package copies or `REYLO_CONFIG`. A member's own or nested `.reylo.yaml` still wins, and the content mapper watches each directory up to the root for one being added.

## 0.5.0 — 2026-10-26

### Breaking

- `reylo-effect` depends on `effect` alone. The compiler host — the Node loader, the Vite and esbuild plugins, the TypeScript content mapper, `.reylo.yaml` resolution, PGlite, and YAML — is the new package `reylo-effect-tooling` (same version). Keep importing `reylo-effect/register`, `reylo-effect/vite`, `reylo-effect/esbuild`, and the `reylo-effect` content mapper: they forward to it and, when it is missing, fail naming `npm install -D reylo-effect-tooling@0.5.0`. Install it wherever `.sql` is compiled, including production `register` deployments.
- The `@reylosql/sqlite`, `@reylosql/postgres`, and `@reylosql/mysql` engines are optional peers of `reylo-effect-tooling`, no longer installed for you: install your dialect's engine at exactly 0.5.0 (`npm install -D @reylosql/sqlite@0.5.0`). A missing or mismatched engine names the package and version.
- `@effect/sql-pg`, `@effect/sql-mysql2`, `@effect/sql-sqlite-node`, `pg`, and `mysql2` are no longer dependencies. Install the Effect SQL adapter and driver your application executes against, for example `npm install @effect/sql-sqlite-node@4.0.6` or `npm install @effect/sql-pg@4.0.6 pg`.

### Added

- Cache-only analysis: `REYLO_OFFLINE=1` in the environment or `offline: true` in `.reylo.yaml` (the environment wins; `REYLO_OFFLINE=0` turns it off). The session never opens an analysis connection and answers from `.reylo/` alone; a statement missing there fails its import with a diagnostic naming the file. Use it for production `node --import reylo-effect/register` deployments that ship `.reylo/` analyzed in CI.
- `query.pages(input, { pageSize })`: explicit limit/offset paging, on every driver.
- `query.cursor(input)`: one execution streamed through the driver's native statement stream (`@effect/sql-pg`, `@effect/sql-mysql2`), never retried or cached.
- `ReadRetry`: the read retry policy as a service. Provide `{ times, schedule }`, or `false` to run reads once and compose `Effect.retry` yourself.
- `query.withCache(store | false)`: a result cache attached to one query, independent of the ambient `QueryCache`; `false` never caches.
- The runtime dependency boundary is enforced: the `runtime` and `d1` builds fail on any import beyond `effect` (and `@effect/sql-d1` for `d1`), and tests check the build's metafile, both package manifests, and that every `src/` file is classified (`scripts/boundary.ts`).

### Deprecated

- `query.stream(input, { chunkSize })`: use `pages` (its `pageSize` is `chunkSize`) or `cursor`.

### Changed

- Tooling errors (`ReyloError`, `LexError`, `SchemaLoadError`, `SqlReadError`, `AnalysisClosed`, `UnsettledAnalysis`, and internal ones) are `Schema.TaggedError` classes; their `_tag`s are unchanged.
- The content-mapper RPC envelope, D1 proxy messages, and `.reylo/` entry envelopes are decoded with Schema rather than cast; a malformed frame or entry is ignored.
- Native JSON parameter descriptions use `effect/Cache` (bounded, deduplicating concurrent calls, never keeping connection failures) instead of a hand-rolled map.
- Compiler operations and `migrate` run in named spans (`Effect.fn("…")`, `Effect.withSpan`).
- Closing the Vite analysis owner no longer reports the interrupted file-event flush as a `REYLO_WATCH_ERROR` warning.
- Contract lowering builds a structured Schema IR (`src/schema-ir.ts`) that is printed once at emission; repeated-predicate and native JSON checks compare schemas structurally rather than as text. Generated modules and contract hashes are unchanged.

### Fixed

- A `.sql` module that fails to compile under `reylo-effect/register` reports its file and diagnostics instead of an empty object.
- Flaky Vite watch tests on macOS: fixtures use canonical temp paths and wait for the watcher to settle, so late file-system events for setup writes no longer reload modules mid-test.

### Documentation

- `SPEC.md` absorbs the Effect-native architecture: deployment modes, the runtime and tooling packages, cache-only production loading, and the runtime composition APIs. The emission target is `effect-sql/5`.

## 0.4.1 — 2026-10-24 to 2026-10-26

### Changed

- Hosts the published Reylo engine protocol directly (`src/reylo-engine.ts`, `src/reylo-session.ts`, `src/sqlite-drivers.ts`, `src/rpc.ts`) and no longer depends on the `reylo` npm package. `@reylosql/sqlite`, `@reylosql/postgres`, and `@reylosql/mysql` move from 0.3.0 to 0.5.0, and an engine of another version is refused.

### Added

- Repeated PostgreSQL and SQLite predicates: `/* @repeat name:group AND|OR */` with `/* @case ... */` definitions generate a tagged-record input, each case checked against the schema.
- Native PostgreSQL JSON-source arguments: `/* @pg-native-json ... */` and `/* @pg-in ... */` keep JSON values in native parameter slots, checked by schema-file analysis.

### Fixed

- Integration and review fixes across the content mapper, Vite plugin and owner, emission, and analysis sessions.

## 0.4.0 — 2026-10-24

### Changed

- Idiomatic Effect refactor: the analyzer, schema-file sessions, and the Vite owner are Effect programs on one process-wide `ManagedRuntime` (`dist/host.js`) holding the Node platform services and the `EngineLock` semaphore.
- `migrate(directory)` reads files through Effect's `FileSystem` and `Path` services; provide `NodeServices.layer`.
- Analysis and Vite performance optimizations.

### Added

- `QueryCacheLayer({ capacity, timeToLive })`, a layer providing `QueryCache`.

## 0.3.0 — 2026-10-24

### Added

- `batch` from `reylo-effect/d1`: atomic D1 requests from `query.batch(input)` calls, decoded as a typed tuple by each query's cardinality.
- `query.stream(input, { chunkSize })` pages `many` reads; `QueryCacheStore` memoizes reads outside transactions.

### Fixed

- Review fixes; Node.js 24 or newer is required.

## 0.2.1 — 2026-10-24

### Fixed

- `:payload::json` and `:events::rows(...)` bind one JSON text value on every dialect (`jsonb_to_recordset` on Postgres, `JSON_TABLE` on MySQL).
- PostgreSQL `bytea` fields inside structured parameters use `PostgresBytea`.

## 0.2.0 — 2026-10-23

### Added

- `reylo-effect/vite`: compiles `.sql` imports in Vite 8 for Node servers, SSR, and (with `serverEnvironments`) Cloudflare Worker environments; `nodeEnvironments` is its deprecated name.
- Cloudflare Workers support: `reylo-effect/runtime` uses no Node built-ins; `integers: number` types D1 and Durable Object SQLite projects.

## 0.1.0 — 2026-10-22

- Initial import: `.sql` files as Effect queries checked against SQLite, Postgres, or MySQL with Reylo 0.3.0, a TypeScript content mapper, an esbuild plugin, the `node --import reylo-effect/register` loader, and `migrate`.
