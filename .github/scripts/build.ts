/**
 * Builds every workspace package (from the root package.json#workspaces) that defines a
 * `build` script, ordering internal dependencies before their dependents.
 */
import { spawnSync } from "node:child_process"
import { existsSync, globSync, readFileSync } from "node:fs"
import { join } from "node:path"
import process from "node:process"

type Manifest = {
  name?: string
  workspaces?: Array<string> | { packages?: Array<string> }
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

type Workspace = { name: string; dir: string; hasBuild: boolean; deps: Array<string> }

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
for (const dir of globSync(patterns, { cwd: root }).toSorted()) {
  const file = join(root, dir, "package.json")
  if (!existsSync(file)) {
    continue
  }
  const { name, scripts, ...manifest } = read(file)
  if (name === undefined) {
    continue
  }
  const deps = Object.keys({
    ...manifest.dependencies,
    ...manifest.devDependencies,
    ...manifest.peerDependencies,
    ...manifest.optionalDependencies
  })
  packages.set(name, {
    name,
    dir,
    hasBuild: scripts?.["build"] !== undefined,
    deps
  })
}

const ordered: Array<Workspace> = []
const seen = new Set<string>()
const visit = (pkg: Workspace) => {
  if (seen.has(pkg.name)) {
    return
  }
  seen.add(pkg.name)
  for (const dep of pkg.deps) {
    const internal = packages.get(dep)
    if (internal !== undefined) {
      visit(internal)
    }
  }
  if (pkg.hasBuild) {
    ordered.push(pkg)
  }
}

for (const pkg of packages.values()) {
  visit(pkg)
}

for (const pkg of ordered) {
  const { error, status } = spawnSync("npm", ["run", "build", "-w", pkg.name], {
    cwd: root,
    stdio: "inherit"
  })
  if (error !== undefined) {
    throw error
  }
  if (status !== 0) {
    process.exit(status ?? 1)
  }
}
