import {
  Array as Arr,
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Order,
  Path,
  Schema,
  Stream
} from "effect"
import type { Redacted } from "effect"
import { Digest } from "effect/crypto"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { sha256 } from "./canonical.ts"
import { CloudflareClient } from "./client.ts"
import { CommandFailed, Io, UnexpectedResponse, workerFailed } from "./errors.ts"
import { millisInRange } from "./state-model.ts"
import type { InvalidInput, WorkerOperation, WorkerOperationFailed } from "./errors.ts"

export interface DeployTarget {
  readonly logicalName: string
  readonly physicalName: string
  /** The absolute directory that holds the Worker's `cloudflare.config.ts`. */
  readonly directory: string
}

export interface DeployOptions {
  /** Passes `--force`, which replaces a traffic split and overwrites conflicting remote changes. */
  readonly force: boolean
  /** Attached to the new version with `--message`. */
  readonly message: string
}

export interface DeployerApi {
  /** Builds the Worker and returns a fingerprint of its Build Output. */
  readonly build: (target: DeployTarget) => Effect.Effect<string, WorkerOperationFailed>
  /** Deploys the Build Output that `build` made. */
  readonly deploy: (
    target: DeployTarget,
    options: DeployOptions
  ) => Effect.Effect<void, WorkerOperationFailed>
}

export interface DeployerCliOptions {
  /**
   * How long one `cf build` or `cf deploy` may run before it is stopped. Default 30 minutes, so
   * a stalled `cf` cannot keep apply, and the locks it renews, alive for ever.
   */
  readonly timeout?: Duration.Input
  /**
   * The `cf` program and any leading arguments, such as `["npx", "cf"]`. It runs without a
   * shell, so on Windows a `.cmd` shim such as `npx` needs `["cmd.exe", "/d", "/s", "/c", "npx",
   * "cf"]`. Defaults to `["cf"]`, run that way through `cmd.exe` on Windows.
   */
  readonly command?: readonly [string, ...Array<string>]
}

/** What `cf` reads to pick the account and authenticate. */
type CfEnvironment = {
  CLOUDFLARE_ACCOUNT_ID: string
  CLOUDFLARE_API_TOKEN?: Redacted.Redacted<string>
}

/** Enough of the end of a failed command's output to show why it failed. */
const outputLimit = 4000

/** Build Output Specification v1, which `cf build` writes and `cf deploy --prebuilt` reads. */
const workersOutput = [".cloudflare", "output", "v1", "workers"] as const

/** The part of `worker.config.json` that says which bundle files are source maps. */
const WorkerManifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.optionalKey(Schema.String),
    manifest: Schema.optionalKey(
      Schema.Struct({
        modules: Schema.optionalKey(
          Schema.Record(Schema.String, Schema.Struct({ type: Schema.optionalKey(Schema.String) }))
        )
      })
    )
  })
)
const decodeManifest = Schema.decodeUnknownOption(WorkerManifest)

/**
 * Bundle files, as `<worker>/bundle/<module>`, that `cf deploy` uploads: every module the
 * manifest lists, except source maps. `None` when the manifest lists no modules.
 */
const uploadedModules = (worker: string, configText: string): Option.Option<ReadonlySet<string>> =>
  Option.flatMap(decodeManifest(configText), (config) => {
    const modules = config.manifest?.modules
    if (modules === undefined || Object.keys(modules).length === 0) {
      return Option.none()
    }
    return Option.some(
      new Set(
        Object.entries(modules).flatMap(([name, module]) => {
          if (module.type === "sourcemap") {
            return []
          }
          const normalized = name.replaceAll("\\", "/").replace(/^\.\//, "")
          return [`${worker}/bundle/${normalized}`]
        })
      )
    )
  })

/** The Build Output folder `cf deploy` deploys when not told another. */
const defaultWorker = "default"

/** Hashing reads this many files at once. */
const fileConcurrency = 8

/** `cf` is a `.cmd` shim on Windows, which only a shell can run. Read when a layer is built, not on import. */
const defaultCommand = (): readonly [string, ...Array<string>] =>
  globalThis.process?.platform === "win32" ? ["cmd.exe", "/d", "/s", "/c", "cf"] : ["cf"]

const commandTimeout = millisInRange(
  1000,
  86_400_000,
  "timeout must be a whole number of milliseconds from 1 second to 24 hours"
)

const makeCli = Effect.fnUntraced(function* (options?: DeployerCliOptions) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { accountId, apiToken } = yield* CloudflareClient
  const [program, ...prefix] = options?.command ?? defaultCommand()
  const timeout = Duration.millis(yield* commandTimeout(options?.timeout ?? Duration.minutes(30)))
  // The account and token the rest of apply uses, so cf deploys where WorkerScripts reads.
  const env: CfEnvironment = { CLOUDFLARE_ACCOUNT_ID: accountId }
  if (apiToken !== undefined) {
    env.CLOUDFLARE_API_TOKEN = apiToken
  }

  const run = Effect.fnUntraced(function* (
    target: DeployTarget,
    operation: WorkerOperation,
    args: ReadonlyArray<string>
  ) {
    const command = [program, ...prefix, ...args].join(" ")
    const commandFailed = (started: boolean, exitCode: number | undefined, output: string) =>
      workerFailed(target, operation, new CommandFailed({ command, started, exitCode, output }))
    const { exitCode, output } = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner
          .spawn(
            ChildProcess.make(program, [...prefix, ...args], {
              cwd: target.directory,
              env,
              extendEnv: true,
              stdin: "ignore"
            })
          )
          .pipe(Effect.mapError((error) => commandFailed(false, undefined, error.message)))
        const [text, code] = yield* Effect.all(
          [
            Stream.runFold(
              Stream.decodeText(handle.all),
              () => "",
              (tail, chunk) => (tail + chunk).slice(-outputLimit)
            ),
            handle.exitCode
          ],
          { concurrency: 2 }
        ).pipe(Effect.mapError((error) => commandFailed(true, undefined, error.message)))
        return { exitCode: code, output: text.trim() }
      })
    ).pipe(
      // Closing the scope on timeout stops the process.
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(commandFailed(true, undefined, `stopped after ${Duration.format(timeout)}`))
      })
    )
    if (exitCode !== 0) {
      return yield* commandFailed(true, exitCode, output)
    }
  })

  /** Every file under the Build Output, as `<worker>/...`, sorted. */
  const listOutput = (root: string) =>
    fs.readDirectory(root, { recursive: true }).pipe(
      Effect.map((names) =>
        Arr.sort(
          names.map((name) => name.split(path.sep).join("/")),
          Order.String
        )
      )
    )

  /**
   * Hashes each file's path and contents under `.cloudflare/output/v1/workers`, where each
   * Worker's `bundle/` and `assets/` live, so the result does not depend on where the project
   * is. Every asset counts. Of the bundle, only the modules the manifest lists, other than
   * source maps, count: they are what `cf deploy` uploads. `<worker>/worker.config.json`
   * repeats the config, which the props hash covers. Also returns the script name the default
   * Worker's config gives, which is the one `cf deploy` deploys.
   */
  const fingerprint = Effect.fnUntraced(
    function* (target: DeployTarget) {
      const root = path.join(target.directory, ...workersOutput)
      const entries = yield* listOutput(root)
      const configs = entries.filter((entry) => /^[^/]+\/worker\.config\.json$/.test(entry))
      const skipped = new Set(configs)
      // Each Worker folder's bundle files, grouped in one pass.
      const bundles = new Map<string, Array<string>>()
      for (const entry of entries) {
        const [worker, area] = entry.split("/")
        if (worker !== undefined && area === "bundle") {
          const files = bundles.get(worker) ?? []
          files.push(entry)
          bundles.set(worker, files)
        }
      }
      let name: string | undefined
      for (const config of configs) {
        const worker = config.split("/")[0] ?? ""
        const text = yield* fs.readFileString(path.join(root, ...config.split("/")))
        if (worker === defaultWorker) {
          name = Option.getOrUndefined(decodeManifest(text))?.name
        }
        const bundle = bundles.get(worker) ?? []
        const present = new Set(bundle)
        const listed = uploadedModules(worker, text)
        // A listed module missing from the bundle means the names do not line up, and trusting
        // the list would leave the code out of the hash.
        const missing = Option.match(listed, {
          onNone: () => [],
          onSome: (modules) => [...modules].filter((module) => !present.has(module))
        })
        const uploaded = missing.length === 0 ? listed : Option.none<ReadonlySet<string>>()
        if (Option.isNone(uploaded)) {
          // Without a usable module list, fall back to the name, so machine paths stay out.
          yield* Effect.logWarning(
            missing.length === 0
              ? `${config} lists no modules. Leaving out bundle files ending in .map.`
              : `${config} lists modules the bundle does not have (${missing.join(", ")}). Leaving out bundle files ending in .map.`
          )
        }
        const counts = Option.match(uploaded, {
          onNone: () => (entry: string) => !entry.endsWith(".map"),
          onSome: (modules) => (entry: string) => modules.has(entry)
        })
        for (const entry of bundle.filter((item) => !counts(item))) {
          skipped.add(entry)
        }
      }
      const lines = yield* Effect.forEach(
        entries.filter((entry) => !skipped.has(entry)),
        Effect.fnUntraced(function* (entry) {
          const file = path.join(root, ...entry.split("/"))
          if ((yield* fs.stat(file)).type !== "File") {
            return Option.none<string>()
          }
          const digest = yield* sha256(yield* fs.readFile(file))
          return Option.some(`${entry}\0${digest}`)
        }),
        { concurrency: fileConcurrency }
      )
      return { hash: yield* sha256(lines.flatMap(Option.toArray).join("\n")), name }
    },
    (effect, target) =>
      effect.pipe(Effect.mapError((cause) => workerFailed(target, "build", new Io({ cause })))),
    Effect.provide(Digest.layerWebCrypto)
  )

  const build = Effect.fn("Deployer.build")(function* (target: DeployTarget) {
    yield* run(target, "build", ["build"])
    const { hash, name } = yield* fingerprint(target)
    if (name !== undefined && name !== target.physicalName) {
      return yield* workerFailed(
        target,
        "build",
        new UnexpectedResponse({
          subject: `the Build Output in ${target.directory}`,
          cause: new Error(
            `it is for ${name}, not ${target.physicalName}. Another apply may be using this directory.`
          )
        })
      )
    }
    return hash
  })

  const deploy = Effect.fn("Deployer.deploy")(function* (
    target: DeployTarget,
    deployOptions: DeployOptions
  ) {
    // Apply holds the Worker directory's lock from before the build, so this is what it built.
    const args = ["deploy", "--prebuilt", "--no-provision", "--message", deployOptions.message]
    if (deployOptions.force) {
      args.push("--force")
    }
    yield* run(target, "deploy", args)
  })

  const service: DeployerApi = { build, deploy }
  return service
})

/** Builds and deploys Workers that are declared with `deploy: "apply"`. */
export class Deployer extends Context.Service<Deployer, DeployerApi>()(
  "@chr33s/effected-cf/Deployer"
) {
  /**
   * Runs `cf build`, then `cf deploy --prebuilt --no-provision` in the Worker's directory, so
   * the deployed code is the code that was fingerprinted. `cf` gets `CLOUDFLARE_ACCOUNT_ID` and,
   * when `CloudflareClient` has it, `CLOUDFLARE_API_TOKEN`, so it deploys to the same account.
   */
  static layerCli(
    options?: DeployerCliOptions
  ): Layer.Layer<
    Deployer,
    InvalidInput,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path | CloudflareClient
  > {
    return Layer.effect(Deployer, makeCli(options))
  }
}
