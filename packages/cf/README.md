# @chr33s/effected-cf

Effect declarations for Cloudflare Worker-platform resources.

`runStack` defaults to `plan` (read-only diff). `apply` locks the app/stage, creates/updates/deletes **R2 buckets (with CORS), KV namespaces, D1 databases, queues, Hyperdrive configs, and Vectorize indexes** via the `cloudflare` SDK, records state in a `StateStore` (local files or D1), and writes `cloudflare.config.ts` per Worker. Workers are deployed only when `deploy: "apply"` is set.

Not managed: D1 migrations, container builds, runtime binding clients, zones, DNS, and WAF. Secrets store names only; Hyperdrive origins are never persisted, only a salted PBKDF2-SHA256 hash used to notice changes.

## Install

```sh
npm install @chr33s/effected-cf effect @effect/platform-node cloudflare
```

`effect` (`^4.2.0`) is a peer dependency; `cloudflare` is only required for `apply`. Uses `FileSystem`/`Path` (`NodeServices.layer`) and `effect/crypto` `Digest` (unstable in Effect 4.2).

## Usage

```ts
import { NodeServices } from "@effect/platform-node"
import Cloudflare from "cloudflare"
import { Effect, Layer } from "effect"
import {
  Account,
  Cloudflare as Cf,
  CloudflareClient,
  FileStateStore,
  Stage,
  runStack
} from "@chr33s/effected-cf"

const program = Effect.gen(function* () {
  const uploads = yield* Cf.R2.bucket("Uploads")
  const db = yield* Cf.D1.database("AppDB")
  const cache = yield* Cf.KV.namespace("Cache")
  const jobs = yield* Cf.Queues.queue("Jobs")
  const api = yield* Cf.Worker.of("Api", {
    entrypoint: "./src/index.ts",
    bindings: { Uploads: uploads, DB: db, Cache: cache, Jobs: jobs }
  })
  return { uploads, db, cache, jobs, api }
})

const layer = Layer.mergeAll(
  Account.layer,
  FileStateStore.layer(),
  Stage.layer({ app: "shop", name: "staging" })
).pipe(
  Layer.provide(CloudflareClient.layerConfig((apiToken) => new Cloudflare({ apiToken }))),
  Layer.provideMerge(NodeServices.layer)
)

const { report } = await Effect.runPromise(
  runStack(program, { mode: "apply" }).pipe(Effect.provide(layer))
)
```

`CloudflareClient.layerConfig` reads `CLOUDFLARE_API_TOKEN` (redacted) and `CLOUDFLARE_ACCOUNT_ID` via `Config`; `CloudflareClient.layer(client, accountId, apiToken?)` accepts them directly. Physical names are `<app>-<logicalName lowercased>-<stage>` (`app`: 1–32 lowercase alphanumeric/hyphens). Declarations are validated against Schema before reading state (`ResourceRejected`).

## Workers

- Each Worker writes `cloudflare.config.ts` to `directory` (default `.`, unique per Worker and inside `cwd`).
- Binding another Worker emits `bindings.worker(...)`. Durable Objects and Workflows are exported by one Worker (specify `worker` when multiple Workers bind one) and bound by others.
- Without `deploy: "apply"`, apply records the live deployment and reports `drifted` when live state diverges. With `deploy: "apply"` and `Deployer.layerCli()`, apply builds via `cf build`, fingerprints `.cloudflare/output/v1/workers`, and runs `cf deploy --prebuilt --no-provision` (pass `force: true` to `runStack` to add `--force` on unvouched/drifted Workers).
- Existing resources/Workers require `{ adopt: true }` to be adopted. Removing a declaration deletes it on the next apply (and deletes its generated config if untouched).
- Dropping/deleting Durable Object classes requires `deleteDurableObjects` (`true` or list of Worker logical names) on `runStack` / `writeConfig`.
- Concurrency: apply and `writeConfig` lock each Worker directory with `.cloudflare/effected-cf.lock`.
- `writeConfig(program, { cwd, deleteDurableObjects? })` regenerates configs from stored state without calling Cloudflare.

## Remote state (D1)

Use `D1StateStore.layer({ database? })` instead of `FileStateStore.layer()` (default database: `effected-cf-state`, created on first apply).

- Optimistic version checks and stage locks (`lockTtl`: default `"5 minutes"`, range `1s`–`24h`, renewed automatically).
- `forceUnlock({ app, stage })` clears a stale state lock.
- `importState(FileStateStore.layer(cwd), { app, stage })` migrates file state once.
- Permissions: D1 Read + Workers Scripts Read for `plan`; D1 Edit + managed resource edits (+ Workers Scripts Edit for deploy/delete) for `apply`.

## What apply trusts in state

Whoever can write state must not be able to turn apply's broader token on other resources, so apply checks entries before it changes anything and fails with `ResourceRejected` when:

- a resource to delete is not named `<app>-<logicalName lowercased>-<stage>`, or another stage in the store holds its name. After calling `reconcile` with physical names of your own, list those to delete in `allowDelete: ["my-bucket"]`.
- the recorded id of a D1 database, Hyperdrive config, KV namespace, or queue it would delete, update, or bind belongs to a resource with another name. This lists each such kind, so the token needs read access to it. Rename a resource you renamed by hand back first.

A removed resource whose id is no longer listed is dropped from state with a warning. Plan and apply log the kind, name, and id of each delete. `plan` and `writeConfig` do not look ids up. State can still cause the deletion of an undeclared resource that has this stack's own name pattern, so limit who can write it.

State files are written with mode `0600`. State from 0.5.1 and earlier holds an unsalted SHA-256 of each Hyperdrive origin. The next apply replaces it without updating the config, but old copies and backups keep it, so rotate a guessable database password.

## Key resource constraints

- **R2**: names 3–63 `[a-z0-9-]`; `locationHint` immutable; `cors` and `lifecycle` replace rules (`[]` clears).
- **Queue / Hyperdrive / Worker**: names 1–63 `[a-z0-9-]`; queue `messageRetentionSeconds` 60–1,209,600 (cannot be cleared).
- **Vectorize**: names follow Queue rules; `dimensions` and `metric` immutable.
- **Workflow / AI Gateway / Analytics Engine / Artifacts**: active name/id 1–64 `[a-zA-Z0-9_-]`, alphanumeric ends.
- **RateLimit**: `period` must be `10` or `60`.

## Errors

`AccountOperationFailed`, `WorkerOperationFailed`, and `StateError` carry a tagged `reason` (handle with `Effect.catchReason` / `Effect.unwrapReason`):

| Error                    | `reason` tags                                                                                                       |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `AccountOperationFailed` | `ApiError`, `MissingId`, `NotListed`, `ImmutableProp`, `ConfigMismatch`                                             |
| `WorkerOperationFailed`  | `ApiError`, `UnexpectedResponse`, `ImmutableProp`, `CommandFailed`, `Io`                                            |
| `StateError`             | `Io`, `Malformed`, `ApiError`, `QueryFailed`, `MissingId`, `LockRenewal`, `LockContention`, `NotApplied`, `NoState` |

## Declarations

| Call                                                                                                                                                                                                                                                                          | Kind         | Applied                                           |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------- |
| `R2.bucket(name, { locationHint?, cors?, lifecycle?, adopt? })`                                                                                                                                                                                                               | `r2`         | yes, with CORS and lifecycle                      |
| `D1.database(name, { migrations?, adopt? })`                                                                                                                                                                                                                                  | `d1`         | yes (migrations not run)                          |
| `KV.namespace(name, { adopt? })`                                                                                                                                                                                                                                              | `kv`         | yes                                               |
| `Queues.queue(name, { messageRetentionSeconds?, adopt? })`                                                                                                                                                                                                                    | `queue`      | yes                                               |
| `Hyperdrive.of(name, { origin, caching?, adopt? })`                                                                                                                                                                                                                           | `hyperdrive` | yes (origin not stored)                           |
| `Vectorize.index(name, { dimensions, metric, adopt? })`                                                                                                                                                                                                                       | `vectorize`  | yes (immutable config)                            |
| `Worker.of(name, { entrypoint, directory?, deploy?, bindings?, vars?, assets?, crons?, routes?, domains?, secrets?, consumes?, tail?, compatibilityDate?, compatibilityFlags?, workersDev?, previewUrls?, adopt? })`                                                          | `worker`     | recorded/deleted; deployed with `deploy: "apply"` |
| `AnalyticsEngine.dataset`, `Artifacts.namespace`, `Ai.of`, `Browser.of`, `Container.of`, `Images.of`, `Email.of`, `RateLimit.of`, `AiGateway.of`, `DurableObject.of`, `Workflow.of`, `WorkerLoader.of`, `Assets.of`, `Route.of`, `Cron.of`, `Secret.of`, `VersionMetadata.of` | —            | config only                                       |
| `Pipelines.pipeline`, `Iceberg.catalog`, `DispatchNamespace.of`                                                                                                                                                                                                               | —            | no                                                |
