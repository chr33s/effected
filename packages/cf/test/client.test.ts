import { describe, it } from "node:test"
import type Cloudflare from "cloudflare"
import type { CloudflareApi } from "../src/account.ts"

const check = (client: Cloudflare): CloudflareApi => client

describe("cloudflare client", () => {
  it("matches the methods this package calls", () => {
    void check
  })
})
