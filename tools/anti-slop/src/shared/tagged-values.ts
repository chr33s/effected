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

const unwrapChain = (node: ESTree.Node | null | undefined): ESTree.Node | null | undefined =>
  node?.type === "ChainExpression" ? node.expression : node

export const tagMemberFromNode = (
  node: ESTree.Node | null | undefined
): ESTree.MemberExpression | undefined => {
  const expr = unwrapChain(node)
  return expr?.type === "MemberExpression" && memberName(expr) === "_tag" ? expr : undefined
}

export const isTagMember = (
  node: ESTree.Node | null | undefined
): node is ESTree.MemberExpression => tagMemberFromNode(node) !== undefined

export const tagMemberFromComparison = (
  node: ESTree.BinaryExpression
): ESTree.MemberExpression | undefined => {
  if (!equalityOperators.has(node.operator)) {
    return undefined
  }
  const left = tagMemberFromNode(node.left)
  if (left !== undefined && staticString(node.right) !== undefined) {
    return left
  }
  const right = tagMemberFromNode(node.right)
  if (right !== undefined && staticString(node.left) !== undefined) {
    return right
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

const unwrapAssignment = (node: ESTree.Node | null | undefined): ESTree.Node | null | undefined =>
  node?.type === "AssignmentPattern" ? node.left : node

const collectPatternNames = (node: ESTree.Node | null | undefined, out: Set<string>): void => {
  if (node === null || node === undefined) {
    return
  }
  if (node.type === "Identifier") {
    out.add(node.name)
    return
  }
  if (node.type === "AssignmentPattern") {
    collectPatternNames(node.left, out)
    return
  }
  if (node.type === "RestElement") {
    collectPatternNames(node.argument, out)
    return
  }
  if (node.type === "ArrayPattern") {
    for (const element of node.elements) {
      collectPatternNames(element, out)
    }
    return
  }
  if (node.type === "ObjectPattern") {
    for (const property of node.properties) {
      if (property.type === "RestElement") {
        collectPatternNames(property.argument, out)
      } else if (property.type === "Property") {
        collectPatternNames(property.value, out)
      }
    }
  }
}

/** Maps names bound by a handler's error parameter to their error path: `(error) =>` gives `error: ""`, `({ reason }) =>` gives `reason: "reason"`. */
const errorBindings = (handler: FunctionNode): Map<string, string> => {
  const bindings = new Map<string, string>()
  const param = unwrapAssignment(handler.params[0])
  if (param?.type === "Identifier") {
    bindings.set(param.name, "")
  } else if (param?.type === "ObjectPattern") {
    for (const property of param.properties) {
      if (property.type !== "Property") {
        continue
      }
      const target = unwrapAssignment(property.value)
      if (target?.type !== "Identifier") {
        continue
      }
      const key = propertyName(property)
      if (key !== undefined) {
        bindings.set(target.name, key)
      }
    }
  }
  return bindings
}

const tagRootIdentifier = (tag: ESTree.MemberExpression): string | undefined => {
  let object: ESTree.Node = tag.object
  while (object.type === "MemberExpression" || object.type === "ChainExpression") {
    if (object.type === "ChainExpression") {
      object = object.expression
      continue
    }
    if (memberName(object) === undefined) {
      return undefined
    }
    object = object.object
  }
  return object.type === "Identifier" ? object.name : undefined
}

/** The error path a `_tag` member reads, such as `""` or `"reason"`, or undefined. */
const errorPath = (
  tag: ESTree.MemberExpression,
  bindings: ReadonlyMap<string, string>
): string | undefined => {
  const path: Array<string> = []
  let object: ESTree.Node = tag.object
  while (object.type === "MemberExpression" || object.type === "ChainExpression") {
    if (object.type === "ChainExpression") {
      object = object.expression
      continue
    }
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

/** The error path (`""` or `"reason"`) a `_tag` read takes from an enclosing broad `Effect.catch*` handler, else undefined. */
export const handlerErrorPath = (tag: ESTree.MemberExpression): string | undefined => {
  const rootName = tagRootIdentifier(tag)
  if (rootName === undefined) {
    return undefined
  }
  const shadowed = new Set<string>()
  let prev: ESTree.Node = tag
  let current: ESTree.Node | null | undefined = tag.parent
  while (current !== null && current !== undefined) {
    if (isFunction(current)) {
      if (isBroadEffectHandler(current)) {
        return shadowed.has(rootName) ? undefined : errorPath(tag, errorBindings(current))
      }
      for (const param of current.params) {
        collectPatternNames(param, shadowed)
      }
      if (shadowed.has(rootName)) {
        return undefined
      }
    } else if (current.type === "CatchClause" && current.param !== null) {
      collectPatternNames(current.param, shadowed)
      if (shadowed.has(rootName)) {
        return undefined
      }
    } else if (current.type === "BlockStatement") {
      for (const stmt of current.body) {
        if (stmt === prev || stmt.type !== "VariableDeclaration") {
          continue
        }
        for (const decl of stmt.declarations) {
          collectPatternNames(decl.id, shadowed)
        }
      }
      if (shadowed.has(rootName)) {
        return undefined
      }
    }
    prev = current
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
    const tag = tagMemberFromNode(node.discriminant)
    if (tag === undefined) {
      return
    }
    const path = handlerErrorPath(tag)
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
  let current: ESTree.Expression = node
  for (;;) {
    const parent: ESTree.Node | null | undefined = current.parent
    if (parent === null || parent === undefined) {
      break
    }
    if (
      parent.type === "Property" &&
      parent.value === current &&
      parent.parent.type === "ObjectExpression"
    ) {
      current = parent.parent
      continue
    }
    if (
      parent.type === "ArrayExpression" ||
      parent.type === "TSAsExpression" ||
      parent.type === "TSSatisfiesExpression"
    ) {
      current = parent
      continue
    }
    break
  }
  const call = current.parent
  return isNamedMethodCall(call, "Match", matchPatternMethods) && call.arguments.includes(current)
}
