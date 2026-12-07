import effect from "../../dist/index.js"
import { defineConfig } from "oxlint"

const base = {
  rules: {
    eqeqeq: "error",
    "no-unused-vars": "off"
  }
} as const

export default defineConfig({
  extends: [base, effect]
})
