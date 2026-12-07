import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import config from "../dist/index.js"
import plugin from "../dist/plugin.js"

const root = join(import.meta.dirname, "..")
const oxlint = join(dirname(fileURLToPath(import.meta.resolve("oxlint"))), "..", "bin", "oxlint")

test("config enables every effect rule as an error", () => {
  assert.deepEqual(
    Object.keys(config.rules).sort(),
    Object.keys(plugin.rules)
      .map((rule) => `anti-slop-effect/${rule}`)
      .sort()
  )
  assert.deepEqual([...new Set(Object.values(config.rules))], ["error"])
  assert.equal(config.jsPlugins.length, 1)
  assert.equal(config.jsPlugins[0].name, "anti-slop-effect")
  assert.match(config.jsPlugins[0].specifier, /^file:.*\/plugin\.js$/)
})

test("extends merges the addon with a base config", () => {
  const { status, stdout, stderr } = lint(join(root, "test", "fixture"))
  assert.equal(stderr, "", stderr)
  const lines = stdout.split("\n").filter((line) => /\[(?:Error|Warning)\//.test(line))
  const rules = new Set(lines.map((line) => line.match(/\[(?:Error|Warning)\/([^\]]+)\]/)?.[1]))
  assert.equal(status, 1)
  assert.ok(rules.has("eslint(eqeqeq)"), stdout)
  assert.ok(rules.has("anti-slop-effect(no-manual-tag-comparison)"), stdout)
  assert.ok(rules.has("anti-slop-effect(no-manual-tagged-construction)"), stdout)
  assert.equal(lines.filter((line) => line.startsWith("src/ok.ts")).length, 0, stdout)
  assert.equal(lines.length, 3, stdout)
})

test("extends keeps Cloudflare rules and adds the Effect rules", () => {
  const { status, stdout, stderr } = lint(join(root, "test", "fixture-cloudflare"))
  assert.equal(stderr, "", stderr)
  const lines = stdout.split("\n").filter((line) => /\[(?:Error|Warning)\//.test(line))
  const rules = new Set(lines.map((line) => line.match(/\[(?:Error|Warning)\/([^\]]+)\]/)?.[1]))
  assert.equal(status, 1)
  assert.ok(rules.has("anti-slop-effect(no-manual-tag-comparison)"), stdout)
  assert.ok(rules.has("quality(no-reflect-get)"), stdout)
  assert.ok(rules.has("typescript(no-unsafe-assignment)"), stdout)
})

function lint(cwd) {
  try {
    const stdout = execFileSync(process.execPath, [oxlint, "--format", "unix", "."], {
      cwd,
      encoding: "utf8"
    })
    return { status: 0, stdout, stderr: "" }
  } catch (error) {
    return {
      status: error.status ?? 1,
      stdout: `${error.stdout ?? ""}`,
      stderr: `${error.stderr ?? ""}`
    }
  }
}
