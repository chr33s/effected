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
    },
    {
      files: ["packages/reylo/**"],
      rules: {
        // reylo has no React (false positive on EngineLock.use) and uses namespace imports,
        // instanceof runtime checks, and dynamic .sql module imports extensively.
        "react-hooks/rules-of-hooks": "off",
        "@nkzw/no-instanceof": "off",
        "import/no-namespace": "off",
        "eslint/no-promise-executor-return": "off",
        "unicorn/consistent-function-scoping": "off",
        "typescript/no-non-null-assertion": "off",
        "typescript/no-unsafe-type-assertion": "off",
        "typescript/no-unsafe-call": "off",
        "typescript/no-unsafe-return": "off",
        "typescript/no-unsafe-assignment": "off",
        "typescript/no-unsafe-argument": "off"
      }
    }
  ]
})
