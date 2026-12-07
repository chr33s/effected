import effect from "@chr33s/effected-anti-slop"
import cloudflare from "@cloudflare/oxlint-config"
import { defineConfig } from "oxlint"

export default defineConfig({
  extends: [cloudflare, effect],
  env: cloudflare.env,
  ignorePatterns: [
    ...(cloudflare.ignorePatterns ?? []),
    "**/dist/**",
    "tools/anti-slop/test/fixture*"
  ],
  overrides: [
    {
      files: ["**/*.test.ts"],
      rules: {
        // node:test's describe() and it() return Promise<void> by design
        "typescript/no-floating-promises": "off"
      }
    }
  ]
})
