import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import { styles } from "../src/styles.ts"

describe("styles module", () => {
  it("matches src/styles.css", () => {
    const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8")
    assert.equal(styles.trim(), css.trim())
  })
})
