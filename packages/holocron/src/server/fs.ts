/**
 * Node.js filesystem loader for Holocron documentation directories.
 *
 * Kept in `./server` so the root `@chr33s/effected-holocron` entrypoint stays
 * 100% browser-safe (no `node:fs` or `node:path` imports).
 *
 * @since 0.1.0
 */
import fs from "node:fs"
import path from "node:path"
import { Effect, Option } from "effect"
import { CONFIG_FILENAMES, ConfigError, findConfigFilename } from "../domain/config.ts"
import { buildSite } from "../domain/site.ts"
import type { HolocronSite } from "../domain/site.ts"
import { highlightCode } from "./highlight.ts"

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".next", ".holocron", "public"])

const walkMarkdownFiles = (
  rootDir: string,
  currentDir: string,
  out: Record<string, string>
): void => {
  const entries = fs
    .readdirSync(currentDir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      continue
    }
    const full = path.join(currentDir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) {
        continue
      }
      walkMarkdownFiles(rootDir, full, out)
    } else if (entry.isFile() && /\.(mdx?|markdown)$/i.test(entry.name)) {
      const rel = path.relative(rootDir, full).replaceAll("\\", "/")
      out[rel] = fs.readFileSync(full, "utf8")
    }
  }
}

/**
 * Load and compile a `HolocronSite` from a directory containing `docs.json` /
 * `docs.jsonc` / `holocron.jsonc` and `.md` / `.mdx` files.
 *
 * @since 0.1.0
 * @category filesystem
 */
export const loadSiteFromDir = (
  rootDir: string,
  options?: {
    readonly pagesDir?: string | undefined
    readonly configFile?: string | undefined
    readonly strict?: boolean | undefined
  }
): Effect.Effect<HolocronSite, ConfigError> =>
  Effect.suspend(() => {
    let entries: ReadonlyArray<string>
    try {
      entries = fs.readdirSync(rootDir)
    } catch (error) {
      return Effect.fail(
        new ConfigError({
          message: `Cannot read docs directory "${rootDir}": ${error instanceof Error ? error.message : String(error)}`,
          source: rootDir
        })
      )
    }

    const configName = options?.configFile ?? Option.getOrUndefined(findConfigFilename(entries))

    if (configName === undefined) {
      return Effect.fail(
        new ConfigError({
          message: `No config file found in "${rootDir}" (expected one of: ${CONFIG_FILENAMES.join(", ")})`,
          source: rootDir
        })
      )
    }

    const configPath = path.isAbsolute(configName) ? configName : path.join(rootDir, configName)
    let configSource: string
    try {
      configSource = fs.readFileSync(configPath, "utf8")
    } catch (error) {
      return Effect.fail(
        new ConfigError({
          message: `Failed to read config "${configPath}": ${error instanceof Error ? error.message : String(error)}`,
          source: configPath
        })
      )
    }

    const pagesRoot =
      options?.pagesDir !== undefined ? path.resolve(rootDir, options.pagesDir) : rootDir

    const files: Record<string, string> = {}
    try {
      if (fs.existsSync(pagesRoot)) {
        walkMarkdownFiles(pagesRoot, pagesRoot, files)
      }
    } catch (error) {
      return Effect.fail(
        new ConfigError({
          message: `Failed to scan markdown files in "${pagesRoot}": ${error instanceof Error ? error.message : String(error)}`,
          source: pagesRoot
        })
      )
    }

    return buildSite({
      configSource,
      configFilename: configName,
      files,
      highlight: highlightCode,
      ...(options?.strict !== undefined ? { strict: options.strict } : null)
    })
  })
