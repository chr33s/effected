// Effect rules adapted from https://github.com/dmmulroy/anti-slop (MIT).
import type { Plugin } from "@oxlint/plugins"

import { noManualEffectErrorTagRule } from "./rules/no-manual-effect-error-tag.ts"
import { noManualTagComparisonRule } from "./rules/no-manual-tag-comparison.ts"
import { noManualTaggedConstructionRule } from "./rules/no-manual-tagged-construction.ts"
import { noServiceConstructorImportsRule } from "./rules/no-service-constructor-imports.ts"
import { preferEffectMatchRule } from "./rules/prefer-effect-match.ts"

export const pluginName = "anti-slop-effect"

/** Opt-in Oxlint rules for Effect service and Layer architecture. */
const antiSlopEffectPlugin: Plugin = {
  meta: { name: pluginName },
  rules: {
    "no-manual-effect-error-tag": noManualEffectErrorTagRule,
    "no-manual-tag-comparison": noManualTagComparisonRule,
    "no-manual-tagged-construction": noManualTaggedConstructionRule,
    "no-service-constructor-imports": noServiceConstructorImportsRule,
    "prefer-effect-match": preferEffectMatchRule
  }
}

export default antiSlopEffectPlugin
