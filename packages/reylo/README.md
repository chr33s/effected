# @chr33s/effected-reylo

Import `.sql` files as typed [Effect](https://effect.website) queries checked against SQLite, Postgres, or MySQL.

SQL is analyzed during typechecking, bundling, or Node module loading and emitted as plain JS. `@chr33s/effected-reylo` (and `@chr33s/effected-reylo/runtime`) depends only on `effect`; the compiler host lives in `@chr33s/effected-reylo-tooling`. See [SPEC.md](SPEC.md) for the full contract.

## Requirements & install

- Node.js 24+, `effect` 4.2.x, your Effect SQL adapter (`@effect/sql-sqlite-node`, `@effect/sql-pg`, `@effect/sql-mysql2`, or `@effect/sql-d1`), and Vite 8.x (if used).
- `@chr33s/effected-reylo-tooling` **0.11.1** wherever `.sql` files are compiled (dev, CI, builds, or `register` deployments). It installs the native Reylo engine (`@reylosql/engine-<platform>@0.12.0`) via optional dependencies.

```sh
npm install @chr33s/effected-reylo effect @effect/platform-node @effect/sql-sqlite-node
npm install -D @chr33s/effected-reylo-tooling@0.11.1
```

## Quick start (SQLite)

Create `migrations/1_create_accounts.sql`:

```sql
create table accounts (id integer primary key, name text not null);
```

Create `.reylo.yaml` (queries resolve the nearest `.reylo.yaml` up to the workspace root):

```yaml
schema:
  - migrations/1_create_accounts.sql
direct_url: file:./dev.db
```

Create `find_account.sql`:

```sql
select id, name from accounts where id = :id
```

Run `node --import @chr33s/effected-reylo/register app.ts`:

```ts
import * as NodeServices from "@effect/platform-node/NodeServices"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect, Layer } from "effect"
import { migrate } from "@chr33s/effected-reylo"
import findAccount from "./find_account.sql"

const program = Effect.gen(function* () {
  yield* migrate("./migrations")
  const account = yield* findAccount({ id: 1n }) // Option<Row>
})

await Effect.runPromise(
  program.pipe(
    Effect.provide(Layer.mergeAll(SqliteClient.layer({ filename: "./dev.db" }), NodeServices.layer))
  )
)
```

`migrate(directory)` applies pending `N_name.sql` files in order inside transactions managed by the migrator (omit `BEGIN`/`COMMIT`/`ROLLBACK`).

## Configuration (`.reylo.yaml`)

| Dialect  | Example `direct_url`                   | Notes                                                       |
| -------- | -------------------------------------- | ----------------------------------------------------------- |
| SQLite   | `file:./dev.db`                        | Supports `schema` files/globs; `integers: number` for D1/DO |
| Postgres | `postgres://localhost/app`             | Supports `schema` files/globs (via PGlite)                  |
| MySQL    | `mysql://user:pass@localhost:3306/app` | Live MySQL 8.4+ required                                    |

Analysis results are cached in `.reylo/`. For production `register` deployments without a live analysis DB, ship `.reylo/` and run with `REYLO_OFFLINE=1` (or `offline: true`).

## Tooling integration

- **TypeScript** (`tsconfig.json`):

```json
{
  "contentMappers": [{ "package": "@chr33s/effected-reylo", "extensions": [".sql"] }]
}
```

Run `tsc --runExternalCode` (requires content-mapper support, e.g. `@effect/tsgo`).

- **Node loader**: `node --import @chr33s/effected-reylo/register app.ts`
- **esbuild**: `plugins: [reyloEffect()]` from `@chr33s/effected-reylo/esbuild` (also works with Bun)
- **Vite 8**: `plugins: [reyloEffect({ serverEnvironments: ["ssr"] })]` from `@chr33s/effected-reylo/vite` (bare `.sql` imports fail in client environments; use `?raw`/`?url` for assets; add deps with `.sql` imports to `resolve.noExternal`).

## Cloudflare Workers & D1

Use `@chr33s/effected-reylo/runtime` (Node-free) in Workers:

- **D1 / Durable Object SQLite**: set `integers: number` in `.reylo.yaml` (pass `{ id: 1 }`, not `1n`).
- **Postgres via Hyperdrive**: `@effect/sql-pg` with `nodejs_compat`.
- **Vite**: pass `serverEnvironments: ["my_worker"]` alongside `@cloudflare/vite-plugin`.
- **Wrangler**: pre-bundle with `@chr33s/effected-reylo/esbuild` (`platform: "neutral"`, `conditions: ["workerd", "worker", "browser"]`) and deploy with `no_bundle = true`.

For atomic D1 batches (requires `integers: number`):

```ts
import { batch } from "@chr33s/effected-reylo/d1"

const [inserted, account] = await Effect.runPromise(
  batch([insertAccount.batch({ id: 1, name: "Ada" }), findAccount.batch({ id: 1 })]).pipe(
    Effect.provide(D1Client.layer({ db: env.DB }))
  )
)
```

Row decoding runs after commit, so schema/cardinality failures cannot roll back writes.

## Queries, runtime & advanced features

Each `.sql` module exports a default query function plus `Input`, `Row` (narrowed by predicates), and `DeclaredRow` (declared table nullability). Cardinalities:

| Cardinality | Result               | Check            |
| ----------- | -------------------- | ---------------- |
| `many`      | `ReadonlyArray<Row>` | Decode every row |
| `maybeOne`  | `Option<Row>`        | At most one row  |
| `one`       | `Row`                | Exactly one row  |
| `none`      | `void`               | Discard result   |

Unexpected row counts fail with `CardinalityError`; invalid values fail with `SchemaError`. Cast ambiguous params with `:id::integer`, `:flag::boolean`, `:payload::json`, or `:events::rows(...)`.

- **Streaming**: `query.pages(input, { pageSize })` (limit/offset, default 64, all drivers) or `query.cursor(input)` (driver cursor, Postgres/MySQL only).
- **Custom codecs**: `query.withCodecs({ input, row })`.
- **Schema drift**: provide `Effect.provideService(CheckSchemaDrift, true)` from `@chr33s/effected-reylo/runtime` (fails with `SchemaDriftError`).
- **Query cache**: compose `QueryCacheLayer({ capacity, timeToLive })` or attach `query.withCache(store | false)` (writes do not auto-invalidate; call `store.invalidateAll`).
- **Retries**: retryable `SqlError`s on reads outside transactions retry 3 times (5 ms apart). Override with `ReadRetry` (`false` to disable) or `retry_reads: false` in `.reylo.yaml`.
- **Transactions**: use `sql.withTransaction(...)` from `effect/sql/SqlClient`.
- **Repeated predicates**: use `/* @repeat filters:predicates AND */` with `/* @case predicates.<tag> */ ... /* @endcase */` (SQLite/Postgres).
- **Native Postgres JSON**: declare `/* @pg-native-json col1 col2 */` (or `handles[]` with `/* @pg-in col :handles */`).

## Development

From the repo root: `npm install`, `npm run build`, `npm test`, `npm run typecheck`, `npm run lint`, `npm run format:check`. Set `REYLO_TEST_PG` / `REYLO_TEST_MYSQL` for live database tests.
