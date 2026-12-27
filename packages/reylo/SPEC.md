# Reylo Effect — SQL Specification

**Status:** v0.5 · **Date:** 26 October 2026

Import a `.sql` file as an Effect query checked against SQLite, Postgres, or MySQL. Typechecking, bundling, and the unbundled Node loader analyze the statement with that dialect's Reylo engine. A bundled or otherwise precompiled deployment runs the emitted JavaScript and does not load the analyzer or open the analysis database.

## 1. Scope

Support SQLite (file and memory), Postgres, and MySQL: named parameters, single statements, and the analyzer types that dialect can store. Reuse Reylo's analysis engines, diagnostics, and `.reylo/` analysis cache. Each `@reylosql/*` package publishes its engine as `engine.wasm` and, for Postgres and MySQL, its catalog connection as `describe`; this package hosts them, with its own project-file resolution, analysis session, and content mapper. Add an Effect emission target and esbuild and Vite plugins whose output runs on Node and on Cloudflare Workers. Source files keep `.sql` imports.

Analysis may perform I/O during typechecking, bundling, or the unbundled loader. It does not run when a bundled or precompiled module is imported, nor during query construction in any mode. Under the unbundled loader it runs at module load, from `.reylo/` alone in cache-only mode ([section 6](#6-compiler-loader-and-schema-provenance)). No execution, result cache, or query connection is created at import.

`effect` is pinned to the published npm version 4.2.0, and `@effect/sql-sqlite-node`, `@effect/sql-pg`, `@effect/sql-mysql2`, and `@effect/sql-d1` are tested at 4.2.0. The Effect SQL adapter and database driver are application dependencies. Postgres schema files load with `@electric-sql/pglite@0.6.4`. Reylo's native analysis engine (`@reylosql/engine-<platform>`) is pinned to 0.13.0 as optional dependencies of `@chr33s/effected-reylo-tooling`, and an engine of another version is refused. Packages and dependency closures are in [section 2](#2-architecture). No dependencies are vendored. Node 24 or later runs the TypeScript build and lint scripts directly. The error constructor is `Schema.TaggedError`; config constructors are `Config.String` and `Config.Redacted`.

## 2. Architecture

> **Reylo engines supply compile-time SQL facts; `@chr33s/effected-reylo` owns the Effect compiler host and the generated contract; Effect SQL is the runtime ABI.**

> **A precompiled generated query and the `@chr33s/effected-reylo/runtime` dependency closure require only `effect` from Reylo. Concrete SQL clients and drivers are application-owned.**

The engine protocol is the compile-time boundary. Effect SQL is the runtime boundary. Effect owns runtime execution, services, resources, transactions, errors, interruption, and composition; the engines provide compile-time SQL knowledge; this package bridges the two without owning an application database driver.

```text
                      ANALYSIS / COMPILATION  (@chr33s/effected-reylo-tooling)

.sql ──> project/config host ──> @reylosql/<dialect>/engine.wasm ──EngineIo──> live DB / schema DB / .reylo
                                        │
                                        v
                                    Analysis ──> Effect contract lowering (Schema IR)
                                                       │
                                  ┌────────────────────┼─────────────────────┐
                                  v                    v                     v
                           content mapper      bundled module (Vite,   Node loader module
                                               esbuild, Workers)       (register)
                                                       └──────────┬──────────┘
                                                                  v
                              EXECUTION  (@chr33s/effected-reylo/runtime ──> SqlClient.SqlClient)

typed input -> Schema encoding -> prepared SQL + parameters -> SqlClient -> driver rows
            -> cardinality + Schema decoding -> typed Effect result
```

### 2.1 Packages

| Package                          | Entries                                                                                                                               | Dependencies                                                                                                                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@chr33s/effected-reylo`         | `.` (runtime + `migrate`), `/runtime`, `/d1`, and forwarding `/register`, `/vite`, `/rolldown`, `/rollup`, `/esbuild`, content mapper | `effect`; optional peers `@effect/sql-d1`, `vite`, `@chr33s/effected-reylo-tooling`                                                                                              |
| `@chr33s/effected-reylo-tooling` | `/register`, `/vite`, `/rolldown`, `/rollup`, `/esbuild`, `/mapper`                                                                   | `@effect/platform-node`, `@electric-sql/pglite`, `yaml`; peers `effect`; optional peers `@chr33s/effected-reylo`, `vite`; optional dependencies `@reylosql/engine-*` at `0.13.0` |

Both packages build from one source tree and publish at the same version. `@chr33s/effected-reylo`'s tooling entries import nothing but `@chr33s/effected-reylo-tooling`; when it is missing they fail with `npm install -D @chr33s/effected-reylo-tooling@<version>`. Applications keep importing `@chr33s/effected-reylo/register`, `@chr33s/effected-reylo/vite`, `@chr33s/effected-reylo/esbuild`, and registering the `@chr33s/effected-reylo` content mapper. Engines are resolved from the tooling package, then from the project directory; a missing or mismatched engine fails with `MissingEngine`, naming the exact package and version to install. The application installs its Effect SQL adapter and driver; neither package does.

The runtime closure is enforced, not just documented. `platform: "neutral"` with `packages: "external"` would externalize forbidden imports silently, so a build plugin fails the `runtime` and `d1` builds on any import other than `effect`, `effect/*`, the neutral source files, and (for `d1` only) `@effect/sql-d1`. Tests check the build metafile, every published entry of `@chr33s/effected-reylo`, and both manifests: `@chr33s/effected-reylo` depends on `effect` alone, and no engine is a dependency of `@chr33s/effected-reylo-tooling`.

### 2.2 Deployment modes

| Mode                            | SQL compiled       | Analyzer in the deployed process | Guarantee                                                                                                    |
| ------------------------------- | ------------------ | -------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Vite / esbuild production build | build time         | no                               | runtime closure is `effect` only                                                                             |
| Materialized generated JS       | build time         | no                               | runtime closure is `effect` only                                                                             |
| Cloudflare Worker               | build time         | no                               | neutral runtime, no Node built-ins or `Buffer`                                                               |
| Unbundled Node loader           | module load        | yes                              | same runtime contract; cache-only analysis available ([section 6](#6-compiler-loader-and-schema-provenance)) |
| TypeScript content mapper       | typecheck / editor | yes                              | tooling only                                                                                                 |
| Vite development                | dev transform      | yes                              | tooling only                                                                                                 |

A precompiled deployment installs `@chr33s/effected-reylo`, `effect`, and its adapter. Its generated modules import only `Schema` from `effect` and codecs plus `makeQuery` from `@chr33s/effected-reylo/runtime`; no import path reaches `node:*`, `@effect/platform-node`, `@reylosql/*`, PGlite, YAML, Vite, esbuild, or host code. `@chr33s/effected-reylo/d1` may additionally import `@effect/sql-d1`. A bundler that inlines the runtime is an optimization, not a requirement, and no virtual runtime module is used.

`node --import @chr33s/effected-reylo/register` is a first-class deployment: the process is compiler host and application, so it also installs `@chr33s/effected-reylo-tooling` and the dialect's engine. Import latency can include engine load and cache lookup, live analysis needs network access to the analysis database, and Postgres schema files need PGlite. Cache-only analysis removes the analysis database from production. Materializing generated JS ahead of deployment remains an option.

### 2.3 Engine host

This package hosts the published engine protocol itself and does not depend on the `reylo` npm package: `src/reylo-engine.ts` owns the ABI, engine loading and discovery, version matching, WASM loading, and project configuration; `src/reylo-session.ts` live and offline sessions and `.reylo/` entries; `src/sqlite-drivers.ts` SQLite driver compatibility checks; `src/rpc.ts` the mapper RPC. Only the engine protocol is a compatibility surface, so the compiler can evolve around Effect and Reylo's bring-your-own-driver runtime stays out of the runtime package. The cost is tracking engine releases, carried by exact version checks and conformance tests (`tests/engine-version.test.ts`). If the hosts must stop duplicating protocol declarations, a small shared engine-protocol package is the way, never imports of private source modules.

`Analysis` and `EngineType` (`scalar`, `enum`, `array`, `object`, `composite`, `list`, `json`, `rows`, `unknown`) describe SQL and database facts and never import Effect Schema. The Effect target owns the mapping from those facts to JavaScript and Effect Schema.

### 2.4 Contract lowering

`src/emit-contract.ts` turns `Analysis` into one `Contract`: compiled SQL, binding order, cardinality, input and row fields, drift provenance, dialect, integer policy, retry policy, the repeated-expression program, and module-level declarations. The content mapper, the Node loader, esbuild, and Vite all derive their output from that contract; none reinterprets raw `Analysis`.

Field schemas are a structured IR (`src/schema-ir.ts`, a `Data.TaggedEnum`): `Codec` (a runtime codec), `Schema` (an `effect` schema), `Ref` (a module declaration), `Literal`, `Literals`, `NullOr`, `Array`, `Tuple`, `Struct`, `Union`, and `Json`. Lowering builds IR; only emission prints it, and runtime imports are read from it. Repeated-predicate and native JSON checks compare IR structurally, treating `NullOr(x)` as a widening of `x`. Contract hashes serialize the printed form, so the IR changed no generated module or hash.

### 2.5 Source boundaries

`scripts/boundary.ts` classifies every file in `src/`; a new file fails the tests until it is classified.

- Neutral runtime (built `platform: "neutral"`, reachable from `runtime.ts`): `runtime.ts`, `query.ts`, `storage.ts`, `cardinality.ts`, `statement-program.ts`, `split-sql.ts`, `sql-tokens.ts`. Neutral adapter: `d1.ts`.
- Root API (`effect` only): `index.ts` (re-exports `runtime.ts`, kept external so there is one runtime instance), `migrate.ts`.
- Forwarding entries of `@chr33s/effected-reylo`: `tooling.ts`, `entry-register.ts`, `entry-mapper.ts`, `entry-vite.ts`, `entry-esbuild.ts`.
- Compiler host, published as `@chr33s/effected-reylo-tooling`: everything else (`analysis.ts`, `reylo*.ts`, `sqlite-drivers.ts`, `schema-*.ts`, `map.ts`, `emit*.ts`, `repeated-sql.ts`, `sql-request.ts`, `mapper.ts`, `rpc.ts`, `host.ts`, `loader.ts`, `loader-protocol.ts`, `loader-worker.ts`, `register.ts`, `esbuild.ts`, `vite.ts`, `vite-owner.ts`). `host.ts` and `vite-owner.ts` stay external within the tooling build, so a process has one host runtime and one engine lock.

### 2.6 Tradeoffs

- **Two packages vs one.** `npm install @chr33s/effected-reylo` installs only `effect`; compiling installs the tooling and an engine too. The forwarding entries keep one import surface.
- **Runtime compilation vs minimal deployment.** The Node loader gives direct `.sql` imports without a build, at the cost of more deployed dependencies, import-time analysis, and Node-only compiler code in the process. Cache-only mode removes the analysis database from that cost.
- **Engine-host duplication.** Mirroring the engine protocol avoids private-module coupling but must track engine releases; version checks and conformance tests carry it.
- **Effect SQL versioning.** Effect SQL is the runtime ABI. Its assumptions stay concentrated in `query.ts`, tested against the pinned Effect version.

## 3. Application interface

```ts
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Config, Effect } from "effect"
import findUser from "./find_user.sql"

const DatabaseLive = SqliteClient.layerConfig({
  filename: Config.String("DATABASE_PATH")
})

const program = findUser({ id: 1n }).pipe(Effect.provide(DatabaseLive))
```

Each module exports the query as its default function and exports service-free `Input`, `Row`, and `DeclaredRow` schemas. `DeclaredRow` is `Row` with each column that reads a table column widened to that column's declared nullability (never narrowed): Postgres traces columns through Describe's table OID and attribute number and `pg_attribute.attnotnull`; SQLite through `sqlite3_column_origin_name` and `table_info`, treating an INTEGER PRIMARY KEY as NOT NULL. The host records these origins beside the engine's analysis in `.reylo/`; a live session analyzes an entry without them again, and a cache-only one leaves `DeclaredRow` as `Row`. Expressions and MySQL columns are not traced. `DeclaredRow` is not part of the contract hash. SQL text, identity, hashes, cardinality, and the catalog snapshot stay inside the descriptor passed to `makeQuery`. A statement with no parameters takes `{}`. The module imports `@chr33s/effected-reylo/runtime`, which uses no Node built-ins and no `Buffer`; the root `@chr33s/effected-reylo` entry re-exports it and adds `migrate`.

```ts
;(input: Input) =>
  Effect.Effect<
    Output,
    SqlError | Schema.SchemaError | CardinalityError | SchemaDriftError,
    SqlClient.SqlClient
  >
```

`SqliteClient.layer` and `layerConfig` provide both `SqliteClient` and `SqlClient`, so an existing SQLite layer satisfies the query. `PgClient` from `@effect/sql-pg` and `MysqlClient` from `@effect/sql-mysql2` do the same for their dialects. The statement text is the dialect named by `.reylo.yaml`, and the client has to accept that text. SQLite and MySQL placeholders are `?`. Postgres placeholders are `$1`, `$2`, and so on. A SQLite `INTEGER` parameter is a bigint (`{ id: 1n }`). A Postgres or MySQL `int4` parameter is a number (`{ id: 1 }`). `PgClient.layerConfig` and `MysqlClient.layerConfig` take `url: Config.Redacted("DATABASE_URL")`.

A `schema` list types the statements without opening `direct_url`. When more than one engine is installed, that URL still names the dialect. Postgres loads the files in process with PGlite. MySQL has no in-process database, so a `schema` list fails analysis and the message names a MySQL 8.4 server.

| Inferred cardinality | Output               | Check                                               |
| -------------------- | -------------------- | --------------------------------------------------- |
| `many`               | `ReadonlyArray<Row>` | Decode every row                                    |
| `maybeOne`           | `Option<Row>`        | At most one row                                     |
| `one`                | `Row`                | Exactly one row                                     |
| `none`               | `void`               | Discard the result, whatever the affected-row count |

Nullable columns stay nullable inside `Option`.

The function also has:

- `pages(input, { pageSize })` — a `Stream` of rows. Pageable `many` reads use pages of `pageSize` (default 64), one statement each. SQLite and MySQL wrap the statement as `select * from (<sql>) as _reylo_page limit ? offset ?`. Postgres reads `select * from (select * from (<sql>) as _reylo_src offset 0) as _reylo_page limit $n offset $m`, with `$n` and `$m` continuing after the statement's bound parameters. The inner `offset 0` keeps an `ORDER BY` in force, and it stays valid when the statement already has a `LIMIT`. `pageSize` is a positive integer. Any other value dies before the statement runs, and only a pageable read checks it. Returning mutations (including data-modifying CTEs), `one`, `maybeOne`, and `none` run the statement once and emit the decoded row or nothing.
- `cursor(input)` — a `Stream` of rows from one execution through the driver's native statement stream (`Statement.stream`), with the SQL as written. Each row decodes as it arrives. It is never retried or cached. `@effect/sql-pg` and `@effect/sql-mysql2` implement it; Node's SQLite adapter and D1 do not (`executeStream` dies), so use `pages` there. Other cardinalities run once, as with `pages`.
- `stream(input, { chunkSize })` — deprecated; `pages` with `pageSize: chunkSize`.
- `withCodecs({ input, row })` — the same SQL, order, cardinality, and catalog snapshot, with a replacement input schema, row schema, or both. Input encoding and row decoding service requirements propagate through calls, streams, and subsequent replacements. Replacement input codecs must still encode to the generated storage contract; a record branded as an `@effect/sql-*` driver object, such as sql-pg's typed `Parameter`, is refused before the statement runs.
- `withCache(store | false)` — the same query with an explicit result cache: `store` serves its reads whatever `QueryCache` provides, and `false` never caches. It survives `withCodecs`.

## 4. Runtime

One shared constructor compiles the schemas once and returns a lazy named Effect function. Each execution:

1. Encodes and validates input before SQL.
2. When `CheckSchemaDrift` is true and the analysis recorded a catalog query, runs that query on the caller's client and compares the rows with the recorded snapshot. A mismatch fails with `SchemaDriftError` and does not run the statement. The default is false.
3. Resolves `SqlClient` from the executing context, so the query joins the caller's `withTransaction`.
4. Binds values in analyzer order, separately from the SQL text.
5. Executes with name transforms disabled and integer reads enabled for that execution only. A descriptor emitted with `integers: "number"` provides `SafeIntegers` false instead. A single read statement (`SELECT`, `WITH`, or `VALUES` with no data-modifying keyword) outside a transaction retries a `SqlError` whose `reason.isRetryable` is true:

```ts
sql
  .withoutTransforms()
  .unsafe(compiledSql, parameters)
  .pipe(
    Effect.provideService(SqlClient.SafeIntegers, true),
    Effect.retry({
      while: (error) => error.reason.isRetryable === true,
      times: policy.times,
      schedule: policy.schedule
    })
  )
```

`policy` is the `ReadRetry` reference, by default `{ times: 3, schedule: Schedule.spaced("5 millis") }`: three retries after the first attempt. Providing `ReadRetry` replaces it; `false` runs every read once, so the caller composes `Effect.retry` explicitly. A descriptor emitted with `retryReads: false` (`retry_reads: false` in `.reylo.yaml`) never retries. The retry wraps `Effect.suspend`, so each attempt calls `unsafe` again. A write runs once: a connection failure may follow a commit, so a retry could apply it twice. A statement inside the caller's transaction (its `transactionService` is in context) runs once: a Postgres deadlock or serialization failure aborts that transaction, so only the caller can retry it. The catalog drift query and each `pages` page are reads; a `cursor` is never retried, since rows may already have been emitted.

6. Checks cardinality and decodes rows.

`CardinalityError` and `SchemaDriftError` are the errors added here. Both are `Schema.TaggedError`, with identifiers `@chr33s/effected-reylo/CardinalityError` and `@chr33s/effected-reylo/SchemaDriftError`. A native `SqlError` is returned unchanged. Schema and cardinality failures are not retried. Interruption and defects are preserved.

`QueryCache`, when provided a store from `QueryCacheStore.make({ capacity, maxBytes, timeToLive })` or the layer `QueryCacheLayer({ capacity, maxBytes, timeToLive })`, memoizes successful non-streaming reads outside transactions by SQL client identity, contract, codec identity, and encoded parameters. Writes and all queries inside transactions bypass the cache, so writes are never suppressed and uncommitted rows never enter the shared cache. The store is an `effect/Cache`: `capacity` (default 1024) and `maxBytes` (default 64 MiB, an estimate over serialized parameters and rows) bound it, evicting the oldest entries, a result larger than `maxBytes` is not kept, `timeToLive` (default forever) expires successes, failures are not kept, and concurrent identical calls share one execution in the first caller's context. Writes do not invalidate it; `store.invalidateAll` clears it. The store holds isolated driver rows and decodes a fresh copy for every caller. Replacement class instances keep their prototypes, methods, and private fields; codecs run with the current services even on a cache hit. Without a cache, decoded values are returned directly. The default is no cache; `withCache` overrides the context for one query. Streaming does not read or fill that cache. The store lives in the caller's context, not in module initialization.

## 5. Value contract

| SQLite storage                                                 | JavaScript                                   |
| -------------------------------------------------------------- | -------------------------------------------- |
| INTEGER                                                        | `bigint`, limited to the signed 64-bit range |
| REAL                                                           | `number`, never coerced to bigint            |
| TEXT                                                           | `string`                                     |
| BLOB                                                           | `Uint8Array`                                 |
| NULL                                                           | `null`                                       |
| NUMERIC                                                        | `bigint \| number \| string`                 |
| dynamic column                                                 | `bigint \| number \| string \| Uint8Array`   |
| analyzer scalar `bool`                                         | `boolean` (`Bool`)                           |
| analyzer scalar `date`, `datetime`, `timestamp`, `timestamptz` | `Date` (`Instant`, ISO-8601 text)            |

`Bool` decodes `0`, `1`, `0n`, `1n`, and a boolean. Encoding binds `1n` or `0n`. A selected BOOLEAN column is reported as `bool`. An INSERT parameter into a BOOLEAN column is reported as numeric, so it stays on the numeric contract unless the parameter is cast (`:flag::boolean`) or the caller uses `withCodecs`.

### SQLite with `integers: number`

D1 and Durable Object SQLite return INTEGER as a JavaScript number and reject bigint parameters; they ignore `SafeIntegers`. Setting `integers: number` in `.reylo.yaml` (SQLite only; `bigint` is the default) changes these rows. The setting is part of the contract hash and the content mapper's `configIdentity`.

| SQLite storage                 | JavaScript                                                                                                             |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| INTEGER, including inside JSON | `number` (`SafeInteger`): an integer from `Number.MIN_SAFE_INTEGER` to `Number.MAX_SAFE_INTEGER`                       |
| integer-or-real arithmetic     | `number` (`SafeReal`): a fraction, or a safe integer                                                                   |
| BLOB                           | `Uint8Array` (`SafeBlob`), decoded from D1's byte array or Durable Object SQLite's `ArrayBuffer`; binds a `Uint8Array` |
| NUMERIC                        | `number \| string` (`SafeNumeric`)                                                                                     |
| dynamic column                 | `number \| string \| Uint8Array` (`SafeDynamic`)                                                                       |
| analyzer scalar `bool`         | `boolean` (`JsonBool`, encodes `1` or `0`)                                                                             |

A value outside the safe range fails decoding or encoding instead of rounding. In a column that may hold INTEGER, a whole number past `Number.MAX_SAFE_INTEGER` cannot be told apart from a rounded INTEGER, so it fails too, even when it was stored as REAL. A REAL-only column keeps `Real`. D1 itself rounds a stored integer above 2^53 before the row reaches the decoder, so such a value fails as `SchemaError`. D1 has no interactive transactions: `withTransaction` dies, so a query cannot join one.

`batch` from `@chr33s/effected-reylo/d1` accepts an ordered array or tuple of `query.batch(input)` calls and requires the `D1Client` service from `@effect/sql-d1` 4.2.0. It rejects non-SQLite or bigint contracts with `D1BatchError`, encodes every input, runs any enabled drift checks, submits one native D1 batch, then decodes each result with its query's cardinality and row codec. Tuple output types and input/output codec services are preserved. SQL errors roll back the native batch; decoding and cardinality errors happen after commit. Drift checks run before submission and are not part of that transaction. Batches bypass the query cache, do not invalidate it, and do not retry. Empty batches return an empty tuple without a database request. The D1 entry point has no Node built-ins and does not add a D1 dependency to the general runtime.

`Instant` is `Schema.DateFromString`. A parameter cast to `date`, `datetime`, `timestamp`, or `timestamptz` uses it even when the analyzer's storage class for that parameter is text. A declared `DATE` column that the analyzer types as numeric stays numeric. `date()` and `datetime()` results that the analyzer types as text stay strings. `withCodecs` replaces either schema.

### Postgres

Codecs follow `@effect/sql-pg` (binary protocol).

| Postgres type                     | JavaScript                                                                                                                                                                                                                     |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `int2`, `int4`                    | `number` (`Schema.Int`)                                                                                                                                                                                                        |
| `int8`, `bigint`                  | `bigint`, signed 64-bit (`Integer`)                                                                                                                                                                                            |
| `bool`, `boolean`                 | `boolean`. Encoding binds a boolean.                                                                                                                                                                                           |
| `numeric`, `decimal`              | decimal string                                                                                                                                                                                                                 |
| `float4`, `float8`                | `number`                                                                                                                                                                                                                       |
| `text`, `varchar`, `name`, `uuid` | `string`                                                                                                                                                                                                                       |
| `bytea`                           | `Uint8Array`                                                                                                                                                                                                                   |
| `date`                            | `YYYY-MM-DD` string                                                                                                                                                                                                            |
| `timestamp`, `timestamptz`        | `Date`                                                                                                                                                                                                                         |
| `time`                            | `bigint` microseconds from `00:00:00` through `24:00:00` (`Integer`) on a selected column. A parameter is `PostgresTime`: the same bigint, encoded as `HH:MM:SS[.ffffff]` text, because PgClient sends a bare bigint as `int8` |
| `timetz`                          | `string`, for example `03:04:05+00`                                                                                                                                                                                            |
| `json`, `jsonb`                   | already parsed (`Schema.Unknown` when the analyzer gives no schema)                                                                                                                                                            |

A cast replaces the analyzed type with the parameter codec for that name. `::date` is `YYYY-MM-DD` text. `::timestamp` and `::timestamptz` are `Date`. `::time` is `PostgresTime`. `::timetz` is text. `::bool` and `::boolean` are boolean. `::datetime` is `Instant`.

### MySQL

Codecs follow `@effect/sql-mysql2` with mysql2's defaults (`supportBigNumbers`, and the driver returns a number for a safe `BIGINT`).

| MySQL type                                                           | JavaScript                                                                                                                             |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `tinyint`, `smallint`, `mediumint`, `int`, `integer`, `int4`, `year` | `number` (`Schema.Int`)                                                                                                                |
| `bigint`, `int8`                                                     | `bigint` (`MysqlBigInt`). A safe integer arrives as a number and a wider integer as a decimal string. Encoding binds a decimal string. |
| `bool`, `boolean`                                                    | `boolean` (`JsonBool`). mysql2 returns `0` or `1`. Encoding binds `1` or `0`.                                                          |
| `numeric`, `decimal`                                                 | decimal string                                                                                                                         |
| `float`, `double`, `real`, `float4`, `float8`                        | `number`                                                                                                                               |
| `text`, `char`, `varchar`, `longtext`                                | `string`                                                                                                                               |
| `blob`, `binary`, `varbinary`                                        | `Uint8Array`                                                                                                                           |
| `date`, `datetime`, `timestamp`                                      | `Date`                                                                                                                                 |
| `time`                                                               | `string`                                                                                                                               |
| `json`                                                               | already parsed                                                                                                                         |

`::date`, `::datetime`, `::timestamp`, and `::timestamptz` are `Date`. `::bool` and `::boolean` use `JsonBool`.

Postgres and MySQL array results are `Schema.Array` of the element codec. An element is nullable when the analyzer sets `nullable_items`. Enums, composites, ranges, and intervals fail compilation. A type name that is not in the table for that dialect fails compilation. It does not fall through to the SQLite storage lattice.

JSON:

- On SQLite, a `json` result with a JSON schema becomes `Json(schema)`. `json_array(1, 2)` is a tuple of `JsonInteger`. An `object` result, including `json_object(...)`, becomes `Json(Schema.Struct(...))`. Integer fields use `JsonInteger`, so a JSON number decodes to bigint. A nested object is not wrapped again.
- A parameter of kind `json` (`:payload::json`) or kind `rows` (`:user::row(...)`, `:events::rows(...)`) encodes one JSON text value on every dialect. The rewritten statement binds that text once. A json parameter with no schema is `Json(Schema.Unknown)`. Postgres rewrites a rows parameter to `jsonb_to_recordset($1::jsonb)`. MySQL rewrites it to `JSON_TABLE`.
- `JsonInteger` encodes a safe integer as a JSON number and a wider signed 64-bit integer as a decimal string. Decoding accepts both. A JSON number that is not a safe integer fails decoding.
- PostgreSQL `bytea` fields inside structured parameters use `PostgresBytea`: callers pass `Uint8Array`, encoded as `\x`-prefixed hex text inside JSON. Native `bytea` parameters and results still use `Blob`.
- A selected Postgres or MySQL `json` or `jsonb` value is already parsed, so the column schema is the parsed value. The parameter schema is still `Json(...)`. `PgClient` binds that string and the statement casts it.

`Json` is JSON text at the boundary and the inner schema's type in JavaScript. Enums, composites, lists, arrays that are not JSON, and JSON schemas this target cannot represent fail compilation. They do not become `any`. Duplicate column names fail compilation because a row is an object keyed by name.

## 6. Compiler, loader, and schema provenance

Declaration emission and the runtime share one value mapping. The emission target is `effect-sql/5`. It is part of the contract hash and the content mapper's `configIdentity`. Live-database sessions use Reylo's analysis cache. Schema-file sessions key entries by engine identity, dialect, SQL, and schema fingerprint.

The esbuild plugin (`@chr33s/effected-reylo/esbuild`) replaces `.sql` imports at build time. The Vite plugin (`@chr33s/effected-reylo/vite`) does the same for the server environments it is given, including a `@cloudflare/vite-plugin` Worker environment. It resolves every bare `.sql` import before that plugin can treat it as a Text module, so an import in an unselected environment is rejected rather than becoming a string. The emitted module does not import the analyzer.

The unbundled loader is `node --import @chr33s/effected-reylo/register`. It installs a synchronous `module.registerHooks()` load hook. The first `.sql` import on a thread starts a worker thread that analyzes files, and each import blocks its thread until the worker returns the emitted module, which runs through the same `@chr33s/effected-reylo/runtime` contract as bundled output. It is a supported deployment mode for development and production; the process is then both compiler host and application, so it needs the dialect's engine, Node, and (for Postgres schema files) PGlite, and an import can take analysis time. A bundled or precompiled deployment has no analyzer and does not open the analysis database.

Deployment modes are in [section 2.2](#22-deployment-modes).

A query's project file is the nearest `.reylo.yaml` or `.reylo.yml` at or above its directory, searched up to its package's `package.json`. A workspace member — a package listed by `workspaces` in its workspace root's `package.json` (npm and Bun patterns, or Yarn's `{ packages }`) or by `packages` in `pnpm-workspace.yaml`, after `!` exclusions — searches on up to that root; the nearest directory declaring a workspace is the root, and a `pnpm-workspace.yaml` there takes precedence over `package.json`. The file found configures the queries below it as its own directory's project: relative paths, `.env` files, and `.reylo/` resolve from that directory, and the engines and SQLite drivers its `package.json` lists apply. `REYLO_CONFIG` names one file for every query. Where the platform has user ids, a project file, `package.json` or `pnpm-workspace.yaml` above the queries' directory counts only if it belongs to the current user, root, or the owner of that directory, and neither it nor its directory is writable by everyone (a sticky directory is allowed; the write check is skipped when the queries' directory is itself writable by everyone).

The analysis URL is `direct_url` in `.reylo.yaml`, else `DATABASE_URL`. A `$(command)` in `direct_url` is replaced by that shell command's output, run in the project file's directory, only when the process environment sets `REYLO_ALLOW_COMMANDS` to `1` or `true`; otherwise analysis fails with a diagnostic naming the variable. Commands never run in cache-only mode without `schema` files, for a project file that no query uses, or with `schema` files when the text before the command names the dialect. With a URL, a session reads the schema fingerprint and analyzes live, falling back to `.reylo/` when the database cannot be reached. Cache-only analysis — `REYLO_OFFLINE=1` in the environment or `offline: true` in `.reylo.yaml`; the environment wins, and `REYLO_OFFLINE=0` turns it off — never opens a connection, not even for the fingerprint, and answers from `.reylo/` entries alone. A statement with no entry fails its import with a diagnostic that names the file. Schema-file sessions in cache-only mode read the schema files for their fingerprint but never load them into a database. Native JSON arguments need parameter descriptions that are not cached, so they fail in cache-only mode.

Production `register` deployments analyze in CI against a dedicated analysis database (populating `.reylo/`), ship `.reylo/` with the application, and run with `REYLO_OFFLINE=1`. A deployment that wants live analysis sets `direct_url` to a dedicated analysis database rather than relying on a production `DATABASE_URL`.

In CI, apply migrations to a temporary SQLite database, or to the Postgres or MySQL server the URL names, then typecheck and bundle against that schema. A schema-file workflow remains available for SQLite and Postgres. Settings belong in `.reylo.yaml`. `contentMappers[].options` are reported as diagnostics.

Every emission refreshes the schema fingerprint before consulting successful cached analyses. The esbuild plugin watches matching schema files and directories used to discover glob matches, including newly created subdirectories. A code 6 refusal is also rechecked once.

## 7. Transactions and migrations

Encoding, the drift check, execution, the cardinality check, and decoding run on the caller's client, as in [section 4](#4-runtime). Inside `withTransaction`, a decoding or cardinality failure rolls the write back. A failure outside a transaction does not.

`migrate(directory)` reads `N_name.sql` in numeric order through the `FileSystem` and `Path` services and runs pending files through Effect's SQL migrator on the caller's `SqlClient`, inside that client's transaction. Its requirements are `SqlClient | FileSystem | Path`; `@effect/platform-node`'s `NodeServices.layer` provides the latter two. An unreadable directory or file fails as `MigrationError` (`Failed`). Applied ids are stored in `reylo_migrations`. A second call applies nothing. Statements are split on semicolons that sit outside quotes, comments, dollar quotes, trigger bodies, routine bodies, and `CASE` expressions.

A `CREATE TRIGGER` body (`BEGIN` … `END`) and a `CASE` … `END` expression stay one statement. A `CREATE PROCEDURE` or `CREATE FUNCTION` body, including `CREATE OR REPLACE`, counts nested `BEGIN` / `END`. A body that starts with `DECLARE` or `SET` stays one statement. `END IF`, `END LOOP`, `END WHILE`, `END REPEAT`, `END FOREACH`, and `END CASE` do not close the routine. `BEGIN` and `END` used as column names do not open or close a body. A dollar-quoted string (`$$` or `$tag$`) is opaque, so `$1` stays a placeholder.

The loader rejects transaction control before executing a file, including `BEGIN`, `COMMIT`, `END`, `ROLLBACK`, `ABORT`, `START TRANSACTION`, prepared transactions, XA statements, and changes to autocommit. The failure is `MigrationError` (`Failed`) from the loader. Savepoint operations, including `ROLLBACK [WORK|TRANSACTION] TO [SAVEPOINT]`, remain valid. Comment-only fragments are skipped. PostgreSQL escape strings and MySQL backslash escapes follow the caller's SQL dialect. Semicolons inside quotes or comments stay in the statement. A missing directory fails as `MigrationError` with kind `Failed`. The loader uses `node:fs`. It does not open the analysis database.

Connection lifetime, savepoints, and busy-timeout policy stay with the native layer. The library retries only a read statement outside a transaction whose `SqlError` the driver marked retryable, on the `ReadRetry` policy in [section 4](#4-runtime). Synchronous SQLite calls cannot be preempted by an Effect timeout.

## 8. Acceptance

- Per-file inference, emitted schemas, and decoded values agree, including a boolean column, a JSON object, a JSON array, a JSON parameter, a row parameter, and a date cast. SQL and schema changes invalidate analysis.
- Invalid inputs fail before execution. Binding order and all four cardinalities hold.
- Full-range bigint, mixed numeric expressions, text, binary, NULL, and dynamic columns follow the storage contract. REAL is not coerced to bigint.
- Generated queries override an ambient `SafeIntegers=false` and preserve aliases despite configured name transforms.
- Generated queries join the caller's transaction. A row-decoding failure inside one rolls the write back. An imported query's inferred types agree with its decoded values, and an excess-row check fails while that same transaction is open.
- An interruption during execution stays an interruption. A defect stays a defect.
- `pages` (and the deprecated `stream`) yields every decoded row of a `many` query. A Postgres `ORDER BY` still orders the pages. `cursor` runs the statement once through the driver's stream, without generated paging, and checks cardinality. `withCodecs` changes the schema and keeps the SQL.
- With `CheckSchemaDrift` enabled, a catalog mismatch is `SchemaDriftError`. With it disabled, the statement still runs and cardinality is checked against the returned rows.
- A retryable `SqlError` from a read outside a transaction is retried. A non-retryable `SqlError`, a write, and a statement inside a transaction are not. Each retry calls `unsafe` again. `ReadRetry` sets the policy; with `false` a read runs once and an explicit `Effect.retry` composes around it.
- Two identical reads outside transactions on the same client hit SQL twice unless a `QueryCacheStore` is provided, in which case the second call is served from that store. `withCache(store)` caches without a provided `QueryCache` and ignores one; `withCache(false)` never caches.
- A client provided only as `SqlClient.SqlClient` can run a query. `migrate` applies pending files once and leaves them applied. A migration that contains `COMMIT` fails with that statement named in the error, and its writes are absent.
- An esbuild bundle (`platform: "neutral"`) and a `@cloudflare/vite-plugin` build run on workerd without `nodejs_compat` against D1 with `integers: number`. A BLOB round-trips, and a rounded wide integer is `SchemaError`. A `.sql` import in an unselected Worker environment fails the build. The Cloudflare dev server recompiles an edited query. A Postgres query runs through Hyperdrive with `nodejs_compat`.
- The unbundled loader imports a `.sql` file, and in cache-only mode imports it from `.reylo/` without opening a connection; a statement missing from `.reylo/` fails its import naming the file. A bundled production import does not load the analyzer or open the analysis database.
- `@chr33s/effected-reylo/runtime` imports only `effect`, and `@chr33s/effected-reylo/d1` only `effect` and `@effect/sql-d1`; the build fails otherwise, and every file in `src/` is classified. `@chr33s/effected-reylo` depends on `effect` alone; its tooling entries import only `@chr33s/effected-reylo-tooling` and name it when it is missing. Installing either package installs no Effect SQL adapter, database driver, or engine.
- Mapper, loader, esbuild, and Vite consume the same contract. The Schema IR prints the same modules and contract hashes as text lowering did.
- `layerConfig` reads `Config.String`. A Postgres or MySQL URL is `Config.Redacted`.
- A Postgres query typed from schema files decodes the row `PgClient` would return: `int4` number, `int8` bigint, boolean, numeric decimal string, `timestamptz` `Date`, `date` text, parsed `jsonb`, `bytea`, `float8`, and `int2`. A second row for `maybeOne` is `CardinalityError`. A failed `withTransaction` leaves the insert uncommitted. A `rows` parameter binds JSON text and `jsonb_to_recordset` returns the row. A `time` parameter round-trips as microseconds, and `timetz` round-trips as text. Schema mode does not create the file named by `direct_url`.
- The MySQL engine loads and reports `mysql`. A project that lists `schema` files for MySQL fails analysis with the server requirement.
