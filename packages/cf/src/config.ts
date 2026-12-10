import { Effect, FileSystem, Path } from "effect"
import { resourceKey } from "./canonical.ts"
import { InvalidInput, NotApplied, StateError } from "./errors.ts"
import type { Binding, DeclaredResource, WorkerResource } from "./props.ts"
import { isAccountKind } from "./resource.ts"
import { ioError } from "./state-model.ts"

const defaultCompatibilityDate = "2026-12-09"

const identifier = /^[A-Za-z_$][A-Za-z0-9_$]*$/

const key = (name: string): string => (identifier.test(name) ? name : JSON.stringify(name))

type BindingLine =
  | { readonly line: string; readonly className?: string; readonly sqlite?: boolean }
  | { readonly skipped: string }

const bindingLine = (
  name: string,
  binding: Binding,
  ids: ReadonlyMap<string, string>,
  workerName: string
): BindingLine => {
  const withId = (render: (id: string) => string): BindingLine => {
    const id = ids.get(resourceKey(binding))
    return id === undefined
      ? { skipped: `${name} (${binding.kind}) has no Cloudflare id in state` }
      : { line: `${key(name)}: ${render(JSON.stringify(id))}` }
  }
  switch (binding.kind) {
    case "r2":
      return {
        line: `${key(name)}: bindings.r2({ name: ${JSON.stringify(binding.physicalName)} })`
      }
    case "kv":
      return withId((id) => `bindings.kv({ id: ${id} })`)
    case "hyperdrive":
      return withId((id) => `bindings.hyperdrive({ id: ${id} })`)
    case "d1":
      return withId(
        (id) => `bindings.d1({ id: ${id}, name: ${JSON.stringify(binding.physicalName)} })`
      )
    case "queue":
      return {
        line: `${key(name)}: bindings.queue({ name: ${JSON.stringify(binding.physicalName)} })`
      }
    case "durableObject": {
      const { className, sqlite } = binding.props
      return {
        className,
        sqlite: sqlite === true,
        line: `${key(name)}: bindings.durableObject({ worker: ${JSON.stringify(workerName)}, exportName: ${JSON.stringify(className)} })`
      }
    }
    case "ai":
      return { line: `${key(name)}: bindings.ai()` }
    case "browser":
      return { line: `${key(name)}: bindings.browser()` }
    case "images":
      return { line: `${key(name)}: bindings.images()` }
    case "email": {
      const destination = binding.props.destinationAddress
      const call =
        destination === undefined
          ? "bindings.sendEmail()"
          : `bindings.sendEmail({ destinationAddress: ${JSON.stringify(destination)} })`
      return { line: `${key(name)}: ${call}` }
    }
    case "rateLimit": {
      const { namespaceId, limit, period } = binding.props
      return {
        line: `${key(name)}: bindings.rateLimit({ namespace: ${JSON.stringify(namespaceId)}, simple: { limit: ${limit}, period: ${period} } })`
      }
    }
    default:
      return { skipped: `${name} (${binding.kind})` }
  }
}

const renderWorker = (worker: WorkerResource, ids: ReadonlyMap<string, string>) => {
  const { props } = worker
  const env: Array<string> = []
  const envKeys = new Set<string>()
  const skipped: Array<string> = []
  const classes = new Map<string, "sqlite" | "legacy-kv">()
  for (const [name, binding] of Object.entries(props.bindings)) {
    const rendered = bindingLine(name, binding, ids, worker.physicalName)
    if ("skipped" in rendered) {
      skipped.push(rendered.skipped.replaceAll(/[\r\n]+/g, " "))
      continue
    }
    envKeys.add(name)
    env.push(rendered.line)
    if (rendered.className !== undefined) {
      const storage = rendered.sqlite === true ? "sqlite" : "legacy-kv"
      const previous = classes.get(rendered.className)
      if (previous !== undefined && previous !== storage) {
        return Effect.fail(
          new InvalidInput({
            message: `durable object class ${rendered.className} is declared with two storage backends`
          })
        )
      }
      classes.set(rendered.className, storage)
    }
  }
  for (const secret of props.secrets ?? []) {
    const secretName = secret.logicalName
    if (envKeys.has(secretName)) {
      return Effect.fail(
        new InvalidInput({
          message: `env key ${secretName} is declared more than once on worker ${worker.logicalName}`
        })
      )
    }
    envKeys.add(secretName)
    env.push(`${key(secretName)}: bindings.secret()`)
  }
  const triggers: Array<string> = []
  for (const cron of props.crons ?? []) {
    triggers.push(`triggers.scheduled({ schedule: ${JSON.stringify(cron.props.schedule)} })`)
  }
  for (const queue of props.consumes ?? []) {
    triggers.push(`triggers.queue({ name: ${JSON.stringify(queue.physicalName)} })`)
  }
  for (const route of props.routes ?? []) {
    const zone = route.props.zone === undefined ? "" : `, zone: ${JSON.stringify(route.props.zone)}`
    triggers.push(`triggers.fetch({ pattern: ${JSON.stringify(route.props.pattern)}${zone} })`)
  }
  const date = props.compatibilityDate ?? defaultCompatibilityDate
  const imported = ["defineConfig"]
  if (env.length > 0) {
    imported.push("bindings")
  }
  if (classes.size > 0) {
    imported.push("exports")
  }
  if (triggers.length > 0) {
    imported.push("triggers")
  }
  const lines = [
    "// Generated by @chr33s/effected-cf. Do not edit.",
    "// Does not deploy. Run `cf deploy` with this file.",
    skipped.length === 0 ? undefined : `// Not emitted: ${skipped.join(", ")}.`,
    props.compatibilityDate === undefined
      ? `// compatibilityDate defaults to ${defaultCompatibilityDate}. Set it on Worker.of to change it.`
      : undefined,
    `import { ${imported.join(", ")} } from "cf/config"`,
    `import * as entrypoint from ${JSON.stringify(props.entrypoint)} with { type: "cf-worker" }`,
    "",
    "export default defineConfig({",
    "  worker: {",
    `    name: ${JSON.stringify(worker.physicalName)},`,
    "    entrypoint,",
    `    compatibilityDate: ${JSON.stringify(date)},`
  ]
  if (props.assets !== undefined) {
    lines.push(`    assets: { directory: ${JSON.stringify(props.assets.props.directory)} },`)
  }
  if (classes.size > 0) {
    lines.push("    exports: {")
    for (const [className, storage] of classes) {
      lines.push(`      ${key(className)}: exports.durableObject({ storage: "${storage}" }),`)
    }
    lines.push("    },")
  }
  if (env.length > 0) {
    lines.push("    env: {")
    for (const line of env) {
      lines.push(`      ${line},`)
    }
    lines.push("    },")
  }
  if (triggers.length > 0) {
    lines.push("    triggers: [")
    for (const line of triggers) {
      lines.push(`      ${line},`)
    }
    lines.push("    ],")
  }
  lines.push("  },", "})", "")
  return Effect.succeed(lines.filter((line) => line !== undefined).join("\n"))
}

const isWorker = (resource: DeclaredResource): resource is WorkerResource =>
  resource.kind === "worker"

export const writeWorkerConfigs = Effect.fn("effected-cf/writeWorkerConfigs")(function* (
  cwd: string,
  resources: ReadonlyArray<DeclaredResource>,
  ids: ReadonlyMap<string, string>
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  for (const resource of resources) {
    if (isAccountKind(resource.kind) && !ids.has(resourceKey(resource))) {
      return yield* new StateError({
        reason: new NotApplied({ kind: resource.kind, logicalName: resource.logicalName })
      })
    }
  }
  const written: Array<string> = []
  for (const worker of resources.filter(isWorker)) {
    const body = yield* renderWorker(worker, ids)
    const fileName = "cloudflare.config.ts"
    yield* fs.writeFileString(path.join(cwd, fileName), body).pipe(Effect.mapError(ioError))
    written.push(fileName)
  }
  return written
})
