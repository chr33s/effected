import cloudflare from "@cloudflare/oxlint-config"
import effect from "../../dist/index.js"
import { defineConfig } from "oxlint"

export default defineConfig({
  extends: [cloudflare, effect],
  env: cloudflare.env,
  ignorePatterns: cloudflare.ignorePatterns
})
