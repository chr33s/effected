import type { ESTree, Rule } from "@oxlint/plugins"

const equalityOperators = new Set(["==", "===", "!=", "!=="])

const isLiteral = (node: ESTree.Node): boolean =>
  node.type === "Literal" || (node.type === "TemplateLiteral" && node.expressions.length === 0)

export const preferEffectMatchRule: Rule = {
  meta: {
    type: "problem",
    docs: {
      description: "Use Match from Effect for chained literal ternaries over the same value."
    },
    messages: {
      preferMatch: "Use Match from Effect instead of a chained literal ternary."
    }
  },
  createOnce(context) {
    const comparedValue = (node: ESTree.Expression): string | undefined => {
      if (node.type !== "BinaryExpression" || !equalityOperators.has(node.operator)) {
        return undefined
      }
      if (isLiteral(node.left)) {
        return context.sourceCode.getText(node.right)
      }
      if (isLiteral(node.right)) {
        return context.sourceCode.getText(node.left)
      }
      return undefined
    }

    return {
      ConditionalExpression(node) {
        const value = comparedValue(node.test)
        if (value === undefined) {
          return
        }
        // A link in a chain that an enclosing ternary already reports.
        const parent = node.parent
        if (
          parent?.type === "ConditionalExpression" &&
          parent.alternate === node &&
          comparedValue(parent.test) === value
        ) {
          return
        }

        let alternate = node.alternate
        let literalChecks = 1
        while (alternate.type === "ConditionalExpression") {
          if (comparedValue(alternate.test) !== value) {
            break
          }
          literalChecks += 1
          alternate = alternate.alternate
        }

        if (literalChecks > 1) {
          context.report({ node, messageId: "preferMatch" })
        }
      }
    }
  }
}
