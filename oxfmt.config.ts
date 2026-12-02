import { defineConfig } from "oxfmt"

export default defineConfig({
  semi: false,
  singleQuote: false,
  trailingComma: "none",
  printWidth: 100,
  tabWidth: 2,
  ignorePatterns: ["**/dist/**", "**/node_modules/**", "package-lock.json"]
})
