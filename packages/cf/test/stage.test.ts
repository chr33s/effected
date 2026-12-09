import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Effect } from "effect"
import { Stage } from "../src/stage.ts"

describe("Stage", () => {
  it("provides a name", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const stage = yield* Stage
        return stage.name
      }).pipe(Effect.provide(Stage.layer({ app: "shop", name: "dev" })))
    )
    assert.equal(result, "dev")
  })
})
