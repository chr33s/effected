import cloudflare from "@cloudflare/oxlint-config"
import { defineConfig } from "oxlint"

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: [...(cloudflare.ignorePatterns ?? []), "**/dist/**"],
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
