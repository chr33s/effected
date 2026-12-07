import type { ESTree } from "@oxlint/plugins"

const equalityOperators = new Set(["==", "===", "!=", "!=="])
const broadEffectCatchMethods = new Set(["catch", "catchAll", "catchIf"])
const matchPatternMethods = new Set(["when", "not", "whenOr", "whenAnd"])

/** The value of a string literal or an expression-free template literal. */
export const staticString = (node: ESTree.Node | null | undefined): string | undefined => {
  if (node?.type === "Literal" && typeof node.value === "string") {
    return node.value
  }
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined
  }
  return undefined
}

const memberName = (node: ESTree.MemberExpression): string | undefined => {
  if (!node.computed && node.property.type === "Identifier") {
    return node.property.name
  }
  if (node.computed) {
    return staticString(node.property)
  }
  return undefined
}

export const isTagMember = (
  node: ESTree.Node | null | undefined
): node is ESTree.MemberExpression =>
  node?.type === "MemberExpression" && memberName(node) === "_tag"

export const tagMemberFromComparison = (
  node: ESTree.BinaryExpression
): ESTree.MemberExpression | undefined => {
  if (!equalityOperators.has(node.operator)) {
    return undefined
  }
  if (isTagMember(node.left) && staticString(node.right) !== undefined) {
    return node.left
  }
  if (isTagMember(node.right) && staticString(node.left) !== undefined) {
    return node.right
  }
  return undefined
}

const isNamedMethodCall = (
  node: ESTree.Node | null | undefined,
  object: string,
  methods: ReadonlySet<string>
): node is ESTree.CallExpression =>
  node?.type === "CallExpression" &&
  node.callee.type === "MemberExpression" &&
  !node.callee.computed &&
  node.callee.object.type === "Identifier" &&
  node.callee.property.type === "Identifier" &&
  node.callee.object.name === object &&
  methods.has(node.callee.property.name)

type FunctionNode = ESTree.ArrowFunctionExpression | ESTree.Function

const isFunction = (node: ESTree.Node): node is FunctionNode =>
  node.type === "ArrowFunctionExpression" ||
  node.type === "FunctionExpression" ||
  node.type === "FunctionDeclaration"

const isBroadEffectHandler = (node: FunctionNode): boolean => {
  const call = node.parent
  return isNamedMethodCall(call, "Effect", broadEffectCatchMethods) && call.arguments.includes(node)
}

/**
 * Names bound by a handler's error parameter, mapped to the error path they
 * hold: `(error) =>` binds `error` to `""`, `({ reason }) =>` binds `reason`
 * to `"reason"`.
 */
const errorBindings = (handler: FunctionNode): Map<string, string> => {
  const bindings = new Map<string, string>()
  const param = handler.params[0]
  if (param?.type === "Identifier") {
    bindings.set(param.name, "")
  } else if (param?.type === "ObjectPattern") {
    for (const property of param.properties) {
      if (property.type !== "Property" || property.value.type !== "Identifier") {
        continue
      }
      const key = propertyName(property)
      if (key !== undefined) {
        bindings.set(property.value.name, key)
      }
    }
  }
  return bindings
}

/** The error path a `_tag` member reads, such as `""` or `"reason"`, or undefined. */
const errorPath = (
  tag: ESTree.MemberExpression,
  bindings: ReadonlyMap<string, string>
): string | undefined => {
  const path: Array<string> = []
  let object: ESTree.Node = tag.object
  while (object.type === "MemberExpression") {
    const name = memberName(object)
    if (name === undefined) {
      return undefined
    }
    path.unshift(name)
    object = object.object
  }
  if (object.type !== "Identifier") {
    return undefined
  }
  const root = bindings.get(object.name)
  if (root === undefined) {
    return undefined
  }
  return [root, ...path].filter((part) => part !== "").join(".")
}

/**
 * Where a `_tag` member reads the error of an enclosing broad `Effect.catch*`
 * handler, the error path it reads (`""` for the error, `"reason"` for its
 * reason). Undefined for any other `_tag` read.
 */
export const handlerErrorPath = (tag: ESTree.MemberExpression): string | undefined => {
  let current: ESTree.Node | null | undefined = tag.parent
  while (current !== null && current !== undefined) {
    if (isFunction(current) && isBroadEffectHandler(current)) {
      return errorPath(tag, errorBindings(current))
    }
    current = current.parent
  }
  return undefined
}

export const tagBranches = (
  insideCatch: boolean,
  report: {
    comparison: (node: ESTree.BinaryExpression, errorPath: string | undefined) => void
    switch: (node: ESTree.SwitchStatement, errorPath: string | undefined) => void
  }
) => ({
  BinaryExpression(node: ESTree.BinaryExpression) {
    const tag = tagMemberFromComparison(node)
    if (tag === undefined) {
      return
    }
    const path = handlerErrorPath(tag)
    if ((path !== undefined) === insideCatch) {
      report.comparison(node, path)
    }
  },
  SwitchStatement(node: ESTree.SwitchStatement) {
    if (!isTagMember(node.discriminant)) {
      return
    }
    const path = handlerErrorPath(node.discriminant)
    if ((path !== undefined) === insideCatch) {
      report.switch(node, path)
    }
  }
})

export const propertyName = (
  property: Pick<ESTree.ObjectProperty, "computed" | "key">
): string | undefined => {
  if (!property.computed && property.key.type === "Identifier") {
    return property.key.name
  }
  return staticString(property.key)
}

/** True for an object passed, at any depth, as a pattern to `Match.when` and friends. */
export const isMatchPatternObject = (node: ESTree.ObjectExpression): boolean => {
  let current: ESTree.Node = node
  while (
    current.parent?.type === "Property" &&
    current.parent.value === current &&
    current.parent.parent.type === "ObjectExpression"
  ) {
    current = current.parent.parent
  }
  const call = current.parent
  return isNamedMethodCall(call, "Match", matchPatternMethods) && call.arguments.includes(current)
}
