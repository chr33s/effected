import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Effect } from "effect"
import { HtmlServer } from "effect/ui/html"
import { catalog, extras } from "../preview/catalog.ts"
import { Demo } from "../preview/demo.ts"
import { demos } from "../preview/demos.ts"

// Polaris reads these children for data. The view functions take the same
// data as options, so they draw no host for them.
const unhosted = new Set(["option", "choice", "list-item"])

describe("preview", () => {
  it("has a demo for every catalog entry", () => {
    assert.deepEqual(
      catalog.map((entry) => entry.id).filter((id) => !(id in demos)),
      []
    )
  })

  for (const entry of catalog) {
    it(`renders ${entry.id}`, async () => {
      const { html } = await Effect.runPromise(HtmlServer.renderToHtml(Demo, { id: entry.id }))
      // A child that fails draws nothing, so each Polaris tag in the entry
      // must have its host in the kit's markup.
      const tags = new Set([...entry.polaris.matchAll(/<s-([a-z-]+)/g)].map((match) => match[1]!))
      for (const tag of tags) {
        if (unhosted.has(tag)) {
          continue
        }
        assert.ok(html.includes(`data-p="${tag}"`), `no ${tag} in ${entry.id}`)
      }
    })
  }

  it("has a demo for every extra", () => {
    assert.deepEqual(
      extras.map((entry) => entry.id).filter((id) => !(id in demos)),
      []
    )
  })

  for (const entry of extras) {
    it(`renders ${entry.id}`, async () => {
      const { html } = await Effect.runPromise(HtmlServer.renderToHtml(Demo, { id: entry.id }))
      // A child that fails draws nothing; every extra draws a `p-x-` class
      // or, closed, its Polaris trigger button.
      assert.match(html, /class="[^"]*\bp-x|data-p="/, `no extras markup in ${entry.id}`)
    })
  }
})
