import { Effect, FileSystem, Path } from "effect"
import { isAccountKind, isRecord, resourceKey, workerView } from "./canonical.ts"
import { InvalidInput, StateError } from "./errors.ts"
import { failWith } from "./state-model.ts"
import type { Resource } from "./resource.ts"

const defaultCompatibilityDate = "2026-12-09"

const identifier = /^[A-Za-z_$][A-Za-z0-9_$]*$/

const key = (name: string): string => (identifier.test(name) ? name : JSON.stringify(name))

const stringField = (resource: Resource, name: string): string | undefined => {
  if (!isRecord(resource.props)) {
    return undefined
  }
  const value = resource.props[name]
  return typeof value === "string" ? value : undefined
}

const bindingLine = (
  name: string,
  resource: Resource,
  ids: ReadonlyMap<string, string>,
  workerName: string
): { readonly line: string; readonly className?: string } | { readonly skipped: string } => {
  if (resource.kind === "r2") {
    return { line: `${key(name)}: bindings.r2({ name: ${JSON.stringify(resource.physicalName)} })` }
  }
  if (resource.kind === "kv" || resource.kind === "d1" || resource.kind === "hyperdrive") {
    const id = ids.get(resourceKey(resource))
    if (id === undefined) {
      return { skipped: `${name} (${resource.kind}) has no Cloudflare id in state` }
    }
    if (resource.kind === "kv") {
      return { line: `${key(name)}: bindings.kv({ id: ${JSON.stringify(id)} })` }
    }
    if (resource.kind === "hyperdrive") {
      return { line: `${key(name)}: bindings.hyperdrive({ id: ${JSON.stringify(id)} })` }
    }
    return {
      line: `${key(name)}: bindings.d1({ id: ${JSON.stringify(id)}, name: ${JSON.stringify(resource.physicalName)} })`
    }
  }
  if (resource.kind === "queue") {
    return {
      line: `${key(name)}: bindings.queue({ name: ${JSON.stringify(resource.physicalName)} })`
    }
  }
  if (resource.kind === "durableObject") {
    const className = stringField(resource, "className")
    if (className === undefined) {
      return { skipped: `${name} (durableObject) has no className` }
    }
    return {
      className,
      line: `${key(name)}: bindings.durableObject({ worker: ${JSON.stringify(workerName)}, exportName: ${JSON.stringify(className)} })`
    }
  }
  if (resource.kind === "ai") {
    return { line: `${key(name)}: bindings.ai()` }
  }
  if (resource.kind === "browser") {
    return { line: `${key(name)}: bindings.browser()` }
  }
  if (resource.kind === "images") {
    return { line: `${key(name)}: bindings.images()` }
  }
  if (resource.kind === "email") {
    const destination = stringField(resource, "destinationAddress")
    const call =
      destination === undefined
        ? "bindings.sendEmail()"
        : `bindings.sendEmail({ destinationAddress: ${JSON.stringify(destination)} })`
    return { line: `${key(name)}: ${call}` }
  }
  if (resource.kind === "rateLimit") {
    if (!isRecord(resource.props)) {
      return { skipped: `${name} (rateLimit)` }
    }
    const namespaceId = stringField(resource, "namespaceId")
    const limit = resource.props["limit"]
    const period = resource.props["period"]
    if (
      typeof namespaceId !== "string" ||
      typeof limit !== "number" ||
      !Number.isInteger(limit) ||
      limit <= 0 ||
      (period !== 10 && period !== 60)
    ) {
      return { skipped: `${name} (rateLimit)` }
    }
    return {
      line: `${key(name)}: bindings.rateLimit({ namespace: ${JSON.stringify(namespaceId)}, simple: { limit: ${limit}, period: ${period} } })`
    }
  }
  return { skipped: `${name} (${resource.kind})` }
}

const renderWorker = (resource: Resource, ids: ReadonlyMap<string, string>) => {
  const view = workerView(resource)
  if (view === undefined) {
    return Effect.fail(
      new InvalidInput({ message: `worker ${resource.logicalName} has no entrypoint` })
    )
  }
  const env: Array<string> = []
  const envKeys = new Set<string>()
  const skipped: Array<string> = []
  const classes = new Map<string, "sqlite" | "legacy-kv">()
  for (const [name, binding] of view.bindings) {
    const rendered = bindingLine(name, binding, ids, resource.physicalName)
    if ("skipped" in rendered) {
      skipped.push(rendered.skipped.replaceAll(/[\r\n]+/g, " "))
      continue
    }
    envKeys.add(name)
    env.push(rendered.line)
    if (rendered.className !== undefined) {
      const sqlite = isRecord(binding.props) && binding.props["sqlite"] === true
      const storage = sqlite ? "sqlite" : "legacy-kv"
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
  for (const secret of view.secrets) {
    if (envKeys.has(secret)) {
      return Effect.fail(
        new InvalidInput({
          message: `env key ${secret} is declared more than once on worker ${resource.logicalName}`
        })
      )
    }
    envKeys.add(secret)
    env.push(`${key(secret)}: bindings.secret()`)
  }
  const triggers: Array<string> = []
  for (const schedule of view.crons) {
    triggers.push(`triggers.scheduled({ schedule: ${JSON.stringify(schedule)} })`)
  }
  for (const queue of view.consumes) {
    triggers.push(`triggers.queue({ name: ${JSON.stringify(queue)} })`)
  }
  for (const route of view.routes) {
    const zone = route.zone === undefined ? "" : `, zone: ${JSON.stringify(route.zone)}`
    triggers.push(`triggers.fetch({ pattern: ${JSON.stringify(route.pattern)}${zone} })`)
  }
  const date = view.compatibilityDate ?? defaultCompatibilityDate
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
    view.compatibilityDate === undefined
      ? `// compatibilityDate defaults to ${defaultCompatibilityDate}. Set it on Worker.of to change it.`
      : undefined,
    `import { ${imported.join(", ")} } from "cf/config"`,
    `import * as entrypoint from ${JSON.stringify(view.entrypoint)} with { type: "cf-worker" }`,
    "",
    "export default defineConfig({",
    "  worker: {",
    `    name: ${JSON.stringify(resource.physicalName)},`,
    "    entrypoint,",
    `    compatibilityDate: ${JSON.stringify(date)},`
  ]
  if (view.assetsDirectory !== undefined) {
    lines.push(`    assets: { directory: ${JSON.stringify(view.assetsDirectory)} },`)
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

export const writeWorkerConfigs = Effect.fn("effected-cf/writeWorkerConfigs")(function* (
  cwd: string,
  resources: ReadonlyArray<Resource>,
  ids: ReadonlyMap<string, string>
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  for (const resource of resources) {
    if (isAccountKind(resource.kind) && !ids.has(resourceKey(resource))) {
      return yield* new StateError({
        message: `${resource.kind} ${resource.logicalName} has no Cloudflare id`
      })
    }
  }
  const written: Array<string> = []
  for (const worker of resources.filter((resource) => resource.kind === "worker")) {
    const body = yield* renderWorker(worker, ids)
    const fileName = "cloudflare.config.ts"
    yield* fs
      .writeFileString(path.join(cwd, fileName), body)
      .pipe(Effect.mapError(failWith(`could not write ${fileName}`)))
    written.push(fileName)
  }
  return written
})
