/**
 * Publishes every workspace package (from the root package.json#workspaces) whose
 * version is not yet on npm. Internal dependencies publish first.
 * Versions already staged and awaiting approval on npm are skipped, as are versions
 * published by an earlier run that `npm view` does not list yet, so reruns are safe.
 * Pass --dry-run to only report what would publish.
 */
import { execFileSync, spawnSync } from "node:child_process"
import { appendFileSync, existsSync, globSync, readFileSync } from "node:fs"
import { join } from "node:path"
import process from "node:process"

type Manifest = {
  name?: string
  version?: string
  private?: boolean
  workspaces?: Array<string> | { packages?: Array<string> }
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

type Workspace = { name: string; version: string; dir: string; deps: Array<string> }

const dryRun = process.argv.includes("--dry-run")
const root = process.cwd()

const read = (file: string): Manifest => {
  const json: unknown = JSON.parse(readFileSync(file, "utf8"))
  if (typeof json !== "object" || json === null) {
    throw new Error(`Invalid manifest: ${file}`)
  }
  return json
}

const { workspaces = [] } = read(join(root, "package.json"))
const patterns = Array.isArray(workspaces) ? workspaces : (workspaces.packages ?? [])

const packages = new Map<string, Workspace>()
for (const dir of globSync(patterns, { cwd: root })) {
  const file = join(root, dir, "package.json")
  if (!existsSync(file)) {
    continue
  }
  const { name, version, private: isPrivate, ...manifest } = read(file)
  if (isPrivate === true || name === undefined || version === undefined) {
    continue
  }
  const deps = Object.keys({
    ...manifest.dependencies,
    ...manifest.peerDependencies,
    ...manifest.optionalDependencies
  })
  packages.set(name, { name, version, dir, deps })
}

// Order so that internal dependencies publish before their dependents.
const ordered: Array<Workspace> = []
const visit = (pkg: Workspace, seen: Set<string>) => {
  if (seen.has(pkg.name)) {
    return
  }
  seen.add(pkg.name)
  for (const dep of pkg.deps) {
    const internal = packages.get(dep)
    if (internal !== undefined) {
      visit(internal, seen)
    }
  }
  ordered.push(pkg)
}
const seen = new Set<string>()
for (const pkg of packages.values()) {
  visit(pkg, seen)
}

const isPublished = ({ name, version }: Workspace): boolean => {
  try {
    execFileSync("npm", ["view", `${name}@${version}`, "version"], {
      stdio: ["ignore", "pipe", "pipe"]
    })
    return true
  } catch (error) {
    const stderr = error instanceof Error && "stderr" in error ? String(error.stderr) : ""
    if (stderr.includes("E404")) {
      return false
    }
    throw error
  }
}

/**
 * Returns why the version was skipped, or undefined when it was published.
 * `npm view` cannot see staged versions, and lags behind recent publishes.
 */
const publish = ({ name, version, dir }: Workspace): string | undefined => {
  const { error, signal, status, stderr } = spawnSync("npm", ["publish", "--access", "public"], {
    cwd: join(root, dir),
    encoding: "utf8",
    stdio: ["inherit", "inherit", "pipe"]
  })
  if (error !== undefined) {
    throw error
  }
  process.stderr.write(stderr)
  if (status === 0) {
    return undefined
  }
  if (stderr.includes("E409") && stderr.includes("previously staged version")) {
    return "already staged, awaiting approval on npm"
  }
  if (stderr.includes("E403") && stderr.includes("previously published version")) {
    return "already on npm, not yet visible to npm view"
  }
  throw new Error(`npm publish failed for ${name}@${version} (${signal ?? `exit ${status}`})`)
}

const results: Array<string> = []
for (const pkg of ordered) {
  const id = `${pkg.name}@${pkg.version}`
  if (isPublished(pkg)) {
    process.stdout.write(`skip     ${id} (already on npm)\n`)
    continue
  }
  process.stdout.write(`publish  ${id} (${pkg.dir})\n`)
  const skipped = dryRun ? undefined : publish(pkg)
  if (skipped !== undefined) {
    process.stdout.write(`skip     ${id} (${skipped})\n`)
    continue
  }
  results.push(id)
}

const summary = process.env["GITHUB_STEP_SUMMARY"]
if (summary !== undefined) {
  const lines =
    results.length > 0 ? results.map((id) => `- \`${id}\``).join("\n") : "Nothing to publish."
  appendFileSync(summary, `### ${dryRun ? "Would publish" : "Published"}\n\n${lines}\n`)
}
