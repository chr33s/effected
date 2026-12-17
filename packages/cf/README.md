# @chr33s/effected-cf

Effect declarations for Cloudflare Worker-platform resources.

`runStack` defaults to `plan`. A plan diffs the program against stored state and writes nothing. `apply` locks the app and stage, creates, updates, and deletes **R2 buckets (and their CORS rules), KV namespaces, D1 databases, queues, Hyperdrive configs, and Vectorize indexes** through the official `cloudflare` client, writes state after each call, then writes a `cloudflare.config.ts` for each Worker and records the Worker's deployment (see [Workers](#workers)). State lives in a `StateStore`: files under `.effected-cf/<app>/<stage>.json`, or D1 (see [Remote state](#remote-state)).

It deploys a Worker only when the Worker asks for it (see [Deploying Workers](#deploying-workers)). It does not apply D1 migrations, build container images, or provide a runtime client for a binding. Zone, DNS, and WAF resources are not included. Secret declarations store a name only. A Hyperdrive origin is sent to the API on apply and is not written to state or config.

Removing an account resource from the program deletes it on the next apply. Apply does not take over, or change, a resource that already exists with the same name unless it is declared with `{ adopt: true }`. Adopting applies the declared Hyperdrive origin or queue retention. Removing an adopted resource from the program deletes it too. An R2 `locationHint` cannot be changed after create. R2 `cors` rules replace the bucket's rules on create, adopt, and update; removing them (or declaring `[]`) clears the rules on the next apply, and adopting without `cors` leaves the bucket's own rules alone. If the rules fail after the bucket is created, apply records the bucket without them and fails; the next apply puts them as an update, and removing the bucket still deletes it. A Vectorize index's `dimensions` and `metric` cannot be changed after create (`ImmutableProp`), and adopting an index whose config differs, or whose config Cloudflare does not report, fails with `ConfigMismatch`. Vectorize index names follow the Queue alphabet. Workflow names, and the AI Gateway id, Analytics Engine dataset, and Artifacts namespace in use (the override, or else the physical name), must be 1–64 letters, numbers, hyphens, and underscores, starting and ending with a letter or number. Queue `messageRetentionSeconds` must be from 60 to 1,209,600, and it cannot be cleared once set. R2 bucket names must be 3–63 characters of lowercase letters, numbers, and hyphens. Queue, Hyperdrive, and Worker names follow the same alphabet and may be 1–63 characters. A rate limit `period` must be 10 or 60. Plan, apply, and `writeConfig` check every declaration's props against a Schema for its kind before reading state, and fail with `ResourceRejected` if one does not match.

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

`Account.layer` calls Cloudflare through the `CloudflareClient` service. `CloudflareClient.layerConfig(makeClient, { apiTokenKey?, accountIdKey? })` reads `CLOUDFLARE_API_TOKEN` (redacted) and `CLOUDFLARE_ACCOUNT_ID` through Effect `Config`. `CloudflareClient.layer(client, accountId, apiToken?)` takes them directly, which is also how tests pass a fake client. Pass `apiToken` (redacted) when Workers are deployed, so `cf` uses the token `client` was made with rather than whatever `CLOUDFLARE_API_TOKEN` or login the shell has. Physical names are `<app>-<logicalName lowercased>-<stage>`. `app` is required: 1–32 lowercase letters, numbers, and hyphens. After apply, run `cf deploy` in each Worker's directory. The generated file binds R2, KV, D1, queues, Hyperdrive, Vectorize, Durable Objects, Workflows, and other Workers in the stack, and emits Workers AI, AI Gateway (as a text variable holding the gateway id, for `env.AI.gateway(id)`), Analytics Engine datasets, Artifacts namespaces, Worker Loader, browser, images, email, rate limit, Durable Object and Workflow exports, cron, routes, queue consumers, and tail consumers. `Worker.of` takes `consumes` for queues this Worker consumes. Other bindings are left as comments.

## Workers

Apply records each declared Worker in state and writes its `cloudflare.config.ts`. Unless the Worker is declared with `deploy: "apply"`, apply does not deploy it: it reads the deployment serving traffic and records that. Plan and apply report `drifted`: each declared Worker in state whose live deployment is not the recorded one, such as after a `cf deploy` since the last apply, or a Worker deleted outside the stack. The next apply records what it finds.

- A stack can declare several Workers. Each writes `cloudflare.config.ts` to its `directory`, relative to `cwd` and `.` by default, and its `entrypoint` is relative to that directory. Two Workers cannot share a directory, compared without case (`MultipleWorkers`), or a script name, and a directory must stay inside `cwd`.
- A binding to another Worker in the stack becomes `bindings.worker(...)`. `tail` sends a Worker's logs to a tail Worker.
- A Durable Object is exported by the only Worker that binds it. When several Workers bind it, `DurableObject.of(name, { className, worker })` names the logical name of the Worker that exports it, and the others bind to that script.
- A Workflow follows the same rule: `Workflow.of(name, { className, worker? })` is exported by its Worker as `exports.workflow({ name })`, named by its physical name, and every binder gets `bindings.workflow(...)` pointing at that script. A class can be exported once per Worker, and not as both a Durable Object and a Workflow.
- Apply does not take over a Worker that already exists with the same name unless it is declared with `{ adopt: true }`. Plan checks this too. A Worker apply does not deploy is the stack's from its first apply, so a script that appears under its name later is taken as the one you deployed from its config.
- Stages can share a Worker directory, but not at the same time: apply and `writeConfig` hold `.cloudflare/effected-cf.lock` in each Worker directory, and in each directory a stale config is removed from, taken before any change, and fail with `StateLocked` when another stage holds it. `writeConfig` holds no state lock, so it also fails while an apply of its own stage holds the directory. Apply's lock lasts `lockTtl` and is renewed with the state lock, so losing it stops apply, and one a crash left expires within that. `writeConfig`'s lock expires after ten minutes. A live lock is never taken over, not even by the same stage, and `forceUnlock` clears only the state lock: after a crash with a long `lockTtl`, delete `.cloudflare/effected-cf.lock` in each Worker directory to go on sooner.
- Removing a Worker from the program deletes its script on the next apply, before any account resource is deleted, and before the Workers it references. Cloudflare refuses while another Worker still references it, and apply keeps it in state. A Worker claimed before a build whose deploy never started is only dropped from state, with a warning, and plan does not count it as a delete. Once its deploy has started, removing it deletes the script.
- A 404 Cloudflare could not route (code 7000 or 7003) is an error, not a sign the resource is gone: it usually means a wrong account id, and treating it as a delete would drop live resources from state.
- Deleting a Worker deletes the Durable Object classes it exports and their data, and so can a Worker that stops exporting a class, a Worker apply deploys that it cannot vouch for (adopted, drifted, unfinished, or last deployed outside apply) whose live classes the stack does not declare, or a removed Worker whose live script has any classes. For a Worker apply does not deploy, it only warns that its generated config drops classes, live or recorded. With Worker reads, a removed Worker's live classes decide, not the ones state recorded. A Worker known not to exist holds no data and is not checked. Plan and apply refuse all three unless `runStack` gets `deleteDurableObjects`: a list of the Worker logical names allowed to lose classes, or `true` for every Worker. A removed Worker with classes is then deleted with `force`, which Cloudflare requires for a script that implements Durable Objects. `force` also deletes it while other Workers still reference it, which breaks their bindings to it.
- When a Worker is removed or its `directory` changes, apply removes the `cloudflare.config.ts` it wrote there, right after writing the new configs, unless the file no longer starts with the generated header or names another script, such as another stage's. Plan and apply also refuse, before any change, when a Worker's directory holds a `cloudflare.config.ts` that does not start with it.
- A logical name that changes only in case keeps the same script, so apply moves its entry in state. A different physical name for the same logical name, possible only through `reconcile` with your own physical names, fails with `ImmutableProp`.
- Apply needs Worker reads only to deploy or delete a Worker. Otherwise a failed read is a warning, and drift is not reported.
- Apply needs `WorkerScripts` when the stack has Workers. `Account.layer` provides it. Without it, or when the token gets 401 or 403 reading deployments, plan logs a warning and reports no drift, and apply leaves Workers in state as they are. Apply still fails if it has to deploy or delete a Worker.

### Deploying Workers

A Worker declared with `deploy: "apply"` is built and deployed by apply, through the `Deployer` service:

```ts
import { Deployer } from "@chr33s/effected-cf"

const layer = Layer.mergeAll(
  Account.layer,
  Deployer.layerCli(), // runs `cf`, or `cmd.exe /c cf` on Windows; or pass { command: ["npx", "cf"] }
  FileStateStore.layer(),
  Stage.layer({ app: "shop", name: "staging" })
).pipe(
  Layer.provide(CloudflareClient.layerConfig((apiToken) => new Cloudflare({ apiToken }))),
  Layer.provideMerge(NodeServices.layer)
)
```

- After account resources are created and the configs written, apply runs `cf build` in the Worker's directory and fingerprints the Build Output in `.cloudflare/output/v1/workers`, counting every static asset and the bundle modules its manifest lists for upload, other than source maps. It then runs `cf deploy --prebuilt --no-provision`, so the code it deploys is the code it fingerprinted. Each `cf` command is stopped after `timeout` (default 30 minutes), so a stalled one cannot keep apply and its locks alive. `cf` gets `CLOUDFLARE_ACCOUNT_ID` from `CloudflareClient`, and `CLOUDFLARE_API_TOKEN` too when the client has it (`layerConfig` does), so it deploys to the account apply reads. Without it, `cf` uses `CLOUDFLARE_API_TOKEN` from the environment, or its own login. Each Worker directory must be a project `cf build` can build.
- Apply builds every such Worker, one at a time, before it deploys any, so a failed build ships nothing. A new Worker is claimed in state first, and stays subject to the adoption check until its deploy starts, which checks again right before `cf deploy`. A Worker is deployed when it is new, when its config (comments aside) or fingerprint differs from state, when it drifted, or when its last deploy did not finish. Plan does not build, so its `deployed` count leaves out code-only changes. It does count a binding to a resource apply will create.
- A Worker that binds, tails, or uses a Durable Object from another Worker in the stack is deployed after that Worker.
- After `cf deploy`, apply records the new deployment. A Worker is marked deploying before its deploy, so a failed or interrupted deploy is tried again on the next apply.
- After `cf deploy`, apply waits up to `deploymentTimeout` (default 30 seconds, from 1 second to 10 minutes) for the new deployment to be listed. If none appears, or the list cannot be read, it logs a warning and leaves the Worker deploying, so the next apply deploys it again. After `cf build`, apply checks that the Build Output names this Worker's script.
- A Worker that drifted, for example after a dashboard edit or `wrangler secret put`, is deployed again from the stack. `cf deploy` may stop at changes it sees as conflicting. `runStack(program, { mode: "apply", force: true })` passes `--force` to `cf deploy` for each Worker whose live deployment apply cannot vouch for: one that drifted, is being adopted, whose last deploy did not finish, or that was last deployed outside apply.
- Without a `Deployer` layer, apply fails with `MissingDeployer` before changing anything, and plan warns that it will.
- Apply deploys before it deletes removed Workers and account resources, so new code stops using a resource before it is deleted.

### Upgrading from 0.3

- State written by 0.4 can hold Vectorize indexes (`kind: "vectorize"`), which 0.3 cannot read, and an R2 bucket with `cors` gets a props hash 0.3 reports as a `locationHint` change. Upgrade every machine that applies a stage at once.
- Apply now creates Vectorize indexes. An index that already exists under the stack's physical name, such as one made by hand while 0.3 left Vectorize to you, needs `{ adopt: true }` on its first 0.4 apply; its `dimensions` and `metric` must match. Vectorize names are now checked: a logical name that yields a physical name outside lowercase letters, numbers, and hyphens is rejected.
- Workflows, Worker Loader, Vectorize, Analytics Engine, AI Gateway, and Artifacts bindings are now written to `cloudflare.config.ts`, so each Worker that binds one gets a new config and, with `deploy: "apply"`, a deploy. Workflow, AI Gateway, Analytics Engine, and Artifacts names are now checked as above.
- A custom `CloudflareApi` needs `r2.buckets.cors` (`update`, `delete`) and `vectorize.indexes` (`create`, `list`, `delete`). `new Cloudflare({ apiToken })` has them.
- `CreateOutcome` may carry `unapplied`, for a custom `AccountApi`.

### Upgrading from 0.2

0.2 wrote the Worker's config to `cloudflare.config.ts` in `cwd`. On the first apply that records Workers, a Worker with a `directory` has that file removed if it is still the generated config for the Worker's script.

Tracking Workers needs Workers Scripts Read. With a token that lacks it, apply warns and leaves Workers out of state, and does not track the configs it writes for them. A Worker deployed from such a config needs `{ adopt: true }` once apply can read it. A custom `CloudflareApi` needs `workers.scripts` and `durableObjects.namespaces` too.

State written by 0.3 can hold Workers (`kind: "worker"`), which 0.2 cannot read, so upgrade every machine that applies a stage at once. A Worker deployed under 0.2 is not in state, so the first 0.3 apply refuses it until it is declared with `{ adopt: true }`. Once one apply has recorded it, the flag can be removed.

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
- `writeConfig(program, { cwd, deleteDurableObjects? })` writes each Worker's `cloudflare.config.ts` from stored state without changing state or calling Cloudflare, and returns the files relative to `cwd`. Like apply, it refuses a config that stops exporting a Durable Object class apply deployed, unless `deleteDurableObjects` allows it. Configs are written through a temp file and a rename, and an unchanged one is left alone. Use it where `cf deploy` runs when apply ran somewhere else.

Plan needs a token with D1 Read, plus Workers Scripts Read to report drift. Apply needs D1 Edit for the state database, plus permission for the resources the stack manages, including Workers Scripts Edit to deploy or delete a Worker.

## Errors

`AccountOperationFailed`, `WorkerOperationFailed`, and `StateError` carry a tagged `reason`. Recover from one reason with `Effect.catchReason`, or move them all into the error channel with `Effect.unwrapReason`:

```ts
runStack(program, { mode: "apply" }).pipe(
  Effect.catchReason("@chr33s/effected-cf/AccountOperationFailed", "ApiError", (reason) =>
    Effect.logError(`Cloudflare returned ${reason.status}`, reason.codes)
  )
)
```

| Error                    | `reason`                                                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `AccountOperationFailed` | `ApiError` (`status`, `codes`, `cause`), `MissingId`, `NotListed`, `ImmutableProp` (`prop`), `ConfigMismatch`       |
| `WorkerOperationFailed`  | `ApiError`, `UnexpectedResponse`, `ImmutableProp`, `CommandFailed` (`command`, `exitCode`, `output`), `Io`          |
| `StateError`             | `Io`, `Malformed`, `ApiError`, `QueryFailed`, `MissingId`, `LockRenewal`, `LockContention`, `NotApplied`, `NoState` |

`AccountOperationFailed` also has `kind`, `logicalName`, and `operation` (`create`, `adopt`, `list`, `update`, or `delete`). `WorkerOperationFailed` has `logicalName` and `operation` (`read`, `update`, `delete`, `build`, or `deploy`). Each error keeps a readable `message`.

## Declarations

| Call                                                                                                                                                | Kind                | Applied                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- | ----------------------------------------------------- |
| `R2.bucket(name, { locationHint?, cors?, adopt? })`                                                                                                 | `r2`                | yes, with CORS rules                                  |
| `D1.database(name, { migrations?, adopt? })`                                                                                                        | `d1`                | yes, migrations are not run                           |
| `KV.namespace(name, { adopt? })`                                                                                                                    | `kv`                | yes                                                   |
| `Queues.queue(name, { messageRetentionSeconds?, adopt? })`                                                                                          | `queue`             | yes; consume it with `Worker.of` `consumes`           |
| `Hyperdrive.of(name, { origin, adopt? })`                                                                                                           | `hyperdrive`        | yes, origin is not stored                             |
| `Pipelines.pipeline(name)`                                                                                                                          | `pipeline`          | no                                                    |
| `Iceberg.catalog(name, { warehouse })`                                                                                                              | `iceberg`           | no                                                    |
| `Vectorize.index(name, { dimensions, metric, adopt? })`                                                                                             | `vectorize`         | yes, config cannot change                             |
| `AnalyticsEngine.dataset(name, { dataset? })`                                                                                                       | `analyticsEngine`   | config only, created on first write                   |
| `Artifacts.namespace(name, { namespace? })`                                                                                                         | `artifacts`         | config only                                           |
| `Ai.of(name)`                                                                                                                                       | `ai`                | config only                                           |
| `Browser.of(name)`                                                                                                                                  | `browser`           | config only                                           |
| `Images.of(name)`                                                                                                                                   | `images`            | config only                                           |
| `Email.of(name, { destinationAddress? })`                                                                                                           | `email`             | config only                                           |
| `RateLimit.of(name, { namespaceId, limit, period })`                                                                                                | `rateLimit`         | config only, period 10 or 60                          |
| `AiGateway.of(name, { id? })`                                                                                                                       | `aiGateway`         | config only, as a text variable with the gateway id   |
| `DurableObject.of(name, { className, sqlite?, worker? })`                                                                                           | `durableObject`     | config only, exported by one Worker                   |
| `Workflow.of(name, { className, worker? })`                                                                                                         | `workflow`          | config only, exported by one Worker                   |
| `Container.of(name, { className, image?, maxInstances? })`                                                                                          | `container`         | no                                                    |
| `WorkerLoader.of(name)`                                                                                                                             | `workerLoader`      | config only                                           |
| `DispatchNamespace.of(name)`                                                                                                                        | `dispatchNamespace` | no                                                    |
| `Assets.of(name, { directory })`                                                                                                                    | `assets`            | config only                                           |
| `Route.of(name, { pattern, zone? })`                                                                                                                | `route`             | config only                                           |
| `Cron.of(name, { schedule })`                                                                                                                       | `cron`              | config only                                           |
| `Secret.of(name)`                                                                                                                                   | `secret`            | config only, name only                                |
| `Worker.of(name, { entrypoint, directory?, deploy?, bindings?, assets?, crons?, routes?, secrets?, consumes?, tail?, compatibilityDate?, adopt? })` | `worker`            | recorded and deleted; deployed with `deploy: "apply"` |
