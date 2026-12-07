import type { OxlintConfig } from "oxlint"

import plugin, { pluginName } from "./plugin.ts"

/**
 * Effect rules from anti-slop, as an addon for `@cloudflare/oxlint-config`.
 *
 * Extend it after the Cloudflare preset. `import.meta.resolve` gives Oxlint an
 * absolute plugin path, which `extends` accepts (relative plugin paths do not).
 */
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
