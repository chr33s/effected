import type { Rule } from "@oxlint/plugins"

import { tagBranches } from "../shared/tagged-values.ts"

export const noManualTagComparisonRule: Rule = {
  meta: {
    type: "problem",
    docs: {
      description: "Use Effect Match or Predicate helpers instead of manually branching on `_tag`."
    },
    messages: {
      manualComparison:
        "Use Match.tag/Match.tags for tagged-value branching, or Predicate.isTagged for a simple reusable predicate.",
      manualSwitch:
        "Use Match.value(value).pipe(Match.tag/Match.tags/Match.tagsExhaustive) or the tagged enum `$match` helper instead of switching on `_tag`."
    }
  },
  createOnce(context) {
    return tagBranches(false, {
      comparison(node) {
        context.report({ node, messageId: "manualComparison" })
      },
      switch(node) {
        context.report({ node, messageId: "manualSwitch" })
      }
    })
  }
}
