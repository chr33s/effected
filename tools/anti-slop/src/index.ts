import type { OxlintConfig } from "oxlint"

import plugin, { pluginName } from "./plugin.ts"

/** `extends` accepts only absolute plugin paths, hence `import.meta.resolve`. */
const config = {
  jsPlugins: [
    {
      name: pluginName,
      specifier: import.meta.resolve("./plugin.js")
    }
  ],
  rules: Object.fromEntries(
    Object.keys(plugin.rules).map((rule) => [`${pluginName}/${rule}`, "error"])
  )
} satisfies OxlintConfig

export default config
