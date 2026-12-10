# @chr33s/effected-cf

Effect declarations for Cloudflare Worker-platform resources.

`runStack` defaults to `plan`. A plan diffs the program against stored state and writes nothing. `apply` locks the app and stage, creates, updates, and deletes **R2 buckets, KV namespaces, D1 databases, queues, and Hyperdrive configs** through the official `cloudflare` client, writes state after each call, and then writes one `cloudflare.config.ts`. State lives in a `StateStore`: files under `.effected-cf/<app>/<stage>.json`, or D1 (see [Remote state](#remote-state)).

It does not run `cf deploy`, upload a Worker, apply D1 migrations, build container images, or provide a runtime client for a binding. Zone, DNS, and WAF resources are not included. Secret declarations store a name only. A Hyperdrive origin is sent to the API on apply and is not written to state or config.

A stack can declare one Worker. `cf deploy` reads `cloudflare.config.ts`, so a second Worker fails apply before any API call. Plan still allows more than one, and does not write a config.

Removing an account resource from the program deletes it on the next apply. Apply does not take over, or change, a resource that already exists with the same name unless it is declared with `{ adopt: true }`. Adopting applies the declared Hyperdrive origin or queue retention. Removing an adopted resource from the program deletes it too. An R2 `locationHint` cannot be changed after create. Queue `messageRetentionSeconds` must be from 60 to 1,209,600, and it cannot be cleared once set. R2 bucket names must be 3–63 characters of lowercase letters, numbers, and hyphens. Queue, Hyperdrive, and Worker names follow the same alphabet and may be 1–63 characters. A rate limit `period` must be 10 or 60. Plan, apply, and `writeConfig` check every declaration's props against a Schema for its kind before reading state, and fail with `ResourceRejected` if one does not match.

## Install

```sh
npm install @chr33s/effected-cf effect @effect/platform-node
npm install cloudflare
```

`effect` is a peer dependency (`^4.2.0`). Writing state files and `cloudflare.config.ts` uses Effect's `FileSystem` and `Path`, so provide `NodeServices.layer` from `@effect/platform-node`. The Hyperdrive origin digest uses `Digest` from `effect/crypto`, which runs on `crypto.subtle`. `cloudflare` is only required for `apply`. These Effect platform APIs are marked unstable in Effect 4.2.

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

`Account.layer` calls Cloudflare through the `CloudflareClient` service. `CloudflareClient.layerConfig(makeClient, { apiTokenKey?, accountIdKey? })` reads `CLOUDFLARE_API_TOKEN` (redacted) and `CLOUDFLARE_ACCOUNT_ID` through Effect `Config`. `CloudflareClient.layer(client, accountId)` takes them directly, which is also how tests pass a fake client. Physical names are `<app>-<logicalName lowercased>-<stage>`. `app` is required: 1–32 lowercase letters, numbers, and hyphens. After apply, run `cf deploy`. The generated file binds R2, KV, D1, queues, and Hyperdrive, and emits Workers AI, browser, images, email, rate limit, Durable Object exports, cron, routes, and queue consumers. `Worker.of` takes `consumes` for queues this Worker consumes. Other bindings are left as comments.

## Remote state

State in files suits one machine. When CI or more than one person applies, keep state in a D1 database:

```ts
import { D1StateStore } from "@chr33s/effected-cf"

const layer = Layer.mergeAll(
  Account.layer,
  D1StateStore.layer(),
  Stage.layer({ app: "shop", name: "staging" })
).pipe(
  Layer.provide(CloudflareClient.layerConfig((apiToken) => new Cloudflare({ apiToken }))),
  Layer.provideMerge(NodeServices.layer)
)
```

`D1StateStore.layer({ database? })` also needs `CloudflareClient`, so one client and one config read serve both.

- The database is `effected-cf-state` unless `database` names another one. The first apply creates it and its tables. Plan only reads, and treats a missing database as empty state. A stack cannot declare a resource with the state database's name.
- Every app and stage pair has one row. Each write compares versions, so two applies cannot overwrite each other.
- Apply holds a lock for the app and stage. The lock lasts 5 minutes (`lockTtl`, a `Duration.Input` such as `"10 minutes"`, from 1 second to 24 hours) and is renewed every fifth of that while apply runs. A renewal that fails is retried until the lock would have expired. D1 measures expiry on its own clock, so machines whose clocks disagree still agree on who holds the lock. A second apply fails with `StateLocked`. If a crashed apply leaves a lock behind, it expires, or `forceUnlock({ app, stage })` removes it from the provided store.
- Create fails with `ResourceRejected` when another app or stage in the same store already records that physical name.
- Before the first create call, every resource to create is written to state marked pending. If apply stops before a create returns, or the call fails without showing that the name was already taken, the next apply adopts that resource by name without `{ adopt: true }`. A create that finds the name already taken clears its marker, as does apply when it stops before trying a create.
- `importState(FileStateStore.layer(cwd), { app, stage })` copies file state into the provided store once. It fails if the target already has state for that key.
- `writeConfig(program, { cwd })` writes `cloudflare.config.ts` from stored state without calling Cloudflare. Use it where `cf deploy` runs when apply ran somewhere else.

Plan needs only a token with D1 Read. Apply needs D1 Edit for the state database, plus permission for the resources the stack manages.

## Errors

`AccountOperationFailed` and `StateError` carry a tagged `reason`. Recover from one reason with `Effect.catchReason`, or move them all into the error channel with `Effect.unwrapReason`:

```ts
runStack(program, { mode: "apply" }).pipe(
  Effect.catchReason("@chr33s/effected-cf/AccountOperationFailed", "ApiError", (reason) =>
    Effect.logError(`Cloudflare returned ${reason.status}`, reason.codes)
  )
)
```

| Error                    | `reason`                                                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `AccountOperationFailed` | `ApiError` (`status`, `codes`, `cause`), `MissingId`, `NotListed`, `ImmutableProp` (`prop`)                         |
| `StateError`             | `Io`, `Malformed`, `ApiError`, `QueryFailed`, `MissingId`, `LockRenewal`, `LockContention`, `NotApplied`, `NoState` |

`AccountOperationFailed` also has `kind`, `logicalName`, and `operation` (`create`, `adopt`, `list`, `update`, or `delete`). Both errors keep a readable `message`.

## Declarations

| Call                                                                                                                   | Kind                | Applied                                     |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------- | ------------------------------------------- |
| `R2.bucket(name, { locationHint?, adopt? })`                                                                           | `r2`                | yes                                         |
| `D1.database(name, { migrations?, adopt? })`                                                                           | `d1`                | yes, migrations are not run                 |
| `KV.namespace(name, { adopt? })`                                                                                       | `kv`                | yes                                         |
| `Queues.queue(name, { messageRetentionSeconds?, adopt? })`                                                             | `queue`             | yes; consume it with `Worker.of` `consumes` |
| `Hyperdrive.of(name, { origin, adopt? })`                                                                              | `hyperdrive`        | yes, origin is not stored                   |
| `Pipelines.pipeline(name)`                                                                                             | `pipeline`          | no                                          |
| `Iceberg.catalog(name, { warehouse })`                                                                                 | `iceberg`           | no                                          |
| `Vectorize.index(name, { dimensions, metric })`                                                                        | `vectorize`         | no                                          |
| `AnalyticsEngine.dataset(name)`                                                                                        | `analyticsEngine`   | no                                          |
| `Ai.of(name)`                                                                                                          | `ai`                | config only                                 |
| `Browser.of(name)`                                                                                                     | `browser`           | config only                                 |
| `Images.of(name)`                                                                                                      | `images`            | config only                                 |
| `Email.of(name, { destinationAddress? })`                                                                              | `email`             | config only                                 |
| `RateLimit.of(name, { namespaceId, limit, period })`                                                                   | `rateLimit`         | config only, period 10 or 60                |
| `AiGateway.of(name)`                                                                                                   | `aiGateway`         | no                                          |
| `DurableObject.of(name, { className, sqlite? })`                                                                       | `durableObject`     | config only, exported by this Worker        |
| `Workflow.of(name, { className })`                                                                                     | `workflow`          | no                                          |
| `Container.of(name, { className, image?, maxInstances? })`                                                             | `container`         | no                                          |
| `WorkerLoader.of(name)`                                                                                                | `workerLoader`      | no                                          |
| `DispatchNamespace.of(name)`                                                                                           | `dispatchNamespace` | no                                          |
| `Assets.of(name, { directory })`                                                                                       | `assets`            | config only                                 |
| `Route.of(name, { pattern, zone? })`                                                                                   | `route`             | config only                                 |
| `Cron.of(name, { schedule })`                                                                                          | `cron`              | config only                                 |
| `Secret.of(name)`                                                                                                      | `secret`            | config only, name only                      |
| `Worker.of(name, { entrypoint, bindings?, assets?, crons?, routes?, secrets?, consumes?, tail?, compatibilityDate? })` | `worker`            | config only                                 |
