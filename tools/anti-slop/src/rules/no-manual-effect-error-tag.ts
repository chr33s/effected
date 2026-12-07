import type { ESTree, Rule } from "@oxlint/plugins"

import { tagBranches } from "../shared/tagged-values.ts"

export const noManualEffectErrorTagRule: Rule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Use Effect tagged error handlers instead of manually branching on `_tag` in a catch handler."
    },
    messages: {
      tag: "Use Effect.catchTag or Effect.catchTags instead of manually discriminating a tagged error in a broad Effect catch handler.",
      reason:
        "Use Effect.catchReason or Effect.catchReasons instead of manually discriminating a tagged `reason` in a broad Effect catch handler."
    }
  },
  createOnce(context) {
    const report = (node: ESTree.Node, errorPath: string | undefined) => {
      context.report({
        node,
        messageId: errorPath === "reason" ? "reason" : "tag"
      })
    }
    return tagBranches(true, { comparison: report, switch: report })
  }
}
