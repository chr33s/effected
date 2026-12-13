import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { it } from "node:test"
import { Schema } from "effect"
import { ENGINE_VERSION, PLATFORM_PACKAGES } from "../src/reylo.ts"

const Packages = Schema.Record(Schema.String, Schema.String)

const Manifest = Schema.Struct({
  optionalDependencies: Schema.optionalKey(Packages)
})

it("pins every native engine platform package to the version the host loads", () => {
  const tooling = Schema.decodeUnknownSync(Manifest)(
    JSON.parse(readFileSync(new URL("../tooling/package.json", import.meta.url), "utf8"))
  )

  for (const pkg of Object.values(PLATFORM_PACKAGES)) {
    assert.equal(tooling.optionalDependencies?.[pkg], ENGINE_VERSION, pkg)
  }
})
