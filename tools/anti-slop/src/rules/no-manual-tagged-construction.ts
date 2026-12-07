import type { Rule } from "@oxlint/plugins"

import { isMatchPatternObject, propertyName, staticString } from "../shared/tagged-values.ts"

export const noManualTaggedConstructionRule: Rule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Construct tagged values with their existing Effect constructor instead of writing `_tag` manually."
    },
    messages: {
      manualConstruction:
        "Use the existing Schema tagged `.make`, tagged class/error constructor, or Data.taggedEnum variant constructor instead of writing a literal `_tag` object."
    }
  },
  createOnce(context) {
    return {
      ObjectExpression(node) {
        if (isMatchPatternObject(node)) {
          return
        }
        const tag = node.properties.find(
          (property) =>
            property.type === "Property" &&
            propertyName(property) === "_tag" &&
            staticString(property.value) !== undefined
        )
        if (tag !== undefined) {
          context.report({ node: tag, messageId: "manualConstruction" })
        }
      }
    }
  }
}
