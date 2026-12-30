import { Option, Predicate } from "effect"
import { createScanner } from "./scanner.ts"
import { ParseError } from "./types.ts"
import type {
  JSONPath,
  Location,
  Node,
  NodeType,
  ParseErrorCode,
  ParseOptions,
  ScanError,
  Segment,
  SyntaxKind,
  Value,
  Visitor
} from "./types.ts"

interface MutableNode {
  type: NodeType
  value?: Value
  offset: number
  length: number
  colonOffset?: number
  parent?: MutableNode
  children?: Array<MutableNode>
}

const putProperty = (obj: Record<string, Value>, key: string, value: Value): void => {
  Object.defineProperty(obj, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true
  })
}

const scanErrorToParseError = (error: ScanError): ParseErrorCode | undefined => {
  switch (error) {
    case "InvalidUnicode":
      return "InvalidUnicode"
    case "InvalidEscapeCharacter":
      return "InvalidEscapeCharacter"
    case "UnexpectedEndOfNumber":
      return "UnexpectedEndOfNumber"
    case "UnexpectedEndOfComment":
      return "UnexpectedEndOfComment"
    case "UnexpectedEndOfString":
      return "UnexpectedEndOfString"
    case "InvalidCharacter":
      return "InvalidCharacter"
    case "None":
      return undefined
  }
}

export const printParseErrorCode = (code: ParseErrorCode): string => code

export const MAX_DEPTH = 500

export const visit = (
  text: string,
  visitor: Visitor,
  options?: ParseOptions,
  shouldStop?: () => boolean
): void => {
  const scanner = createScanner(text, false)
  const jsonPath: Array<Segment> = []
  const suppressedCallbacks = new Array<boolean>()

  const disallowComments = options?.disallowComments ?? false
  const allowTrailingComma = options?.allowTrailingComma ?? false
  const allowEmptyContent = options?.allowEmptyContent ?? false
  const maxDepth = options?.maxDepth ?? MAX_DEPTH
  let depth = 0

  const isSuppressed = (): boolean =>
    suppressedCallbacks.length > 0 && suppressedCallbacks.at(-1) === true

  const isStopped = (): boolean => shouldStop !== undefined && shouldStop()

  const pathSupplier = (): JSONPath => jsonPath.slice()

  const toNoArgVisit = (
    visitFunction?: (
      offset: number,
      length: number,
      startLine: number,
      startCharacter: number
    ) => void
  ): (() => void) =>
    visitFunction
      ? () => {
          if (!isSuppressed() && !isStopped()) {
            visitFunction(
              scanner.getTokenOffset(),
              scanner.getTokenLength(),
              scanner.getTokenStartLine(),
              scanner.getTokenStartCharacter()
            )
          }
        }
      : () => {}

  const toNoArgVisitWithPath = (
    visitFunction?: (
      offset: number,
      length: number,
      startLine: number,
      startCharacter: number,
      pathSupplier: () => JSONPath
    ) => boolean | void
  ): (() => boolean | void) =>
    visitFunction
      ? () => {
          if (!isSuppressed() && !isStopped()) {
            return visitFunction(
              scanner.getTokenOffset(),
              scanner.getTokenLength(),
              scanner.getTokenStartLine(),
              scanner.getTokenStartCharacter(),
              pathSupplier
            )
          }
          return undefined
        }
      : () => undefined

  const toOneArgVisit = <T>(
    visitFunction?: (
      arg: T,
      offset: number,
      length: number,
      startLine: number,
      startCharacter: number
    ) => void
  ): ((arg: T) => void) =>
    visitFunction
      ? (arg: T) => {
          if (!isSuppressed() && !isStopped()) {
            visitFunction(
              arg,
              scanner.getTokenOffset(),
              scanner.getTokenLength(),
              scanner.getTokenStartLine(),
              scanner.getTokenStartCharacter()
            )
          }
        }
      : () => {}

  const toOneArgVisitWithPath = <T>(
    visitFunction?: (
      arg: T,
      offset: number,
      length: number,
      startLine: number,
      startCharacter: number,
      pathSupplier: () => JSONPath
    ) => void
  ): ((arg: T) => void) =>
    visitFunction
      ? (arg: T) => {
          if (!isSuppressed() && !isStopped()) {
            visitFunction(
              arg,
              scanner.getTokenOffset(),
              scanner.getTokenLength(),
              scanner.getTokenStartLine(),
              scanner.getTokenStartCharacter(),
              pathSupplier
            )
          }
        }
      : () => {}

  const onObjectBegin = toNoArgVisitWithPath(visitor.onObjectBegin)
  const onObjectProperty = toOneArgVisitWithPath(visitor.onObjectProperty)
  const onObjectEnd = toNoArgVisit(visitor.onObjectEnd)
  const onArrayBegin = toNoArgVisitWithPath(visitor.onArrayBegin)
  const onArrayEnd = toNoArgVisit(visitor.onArrayEnd)
  const onLiteralValue = toOneArgVisitWithPath(visitor.onLiteralValue)
  const onSeparator = toOneArgVisit(visitor.onSeparator)
  const onComment = toNoArgVisit(visitor.onComment)
  const onError = toOneArgVisit(visitor.onError)

  const handleError = (
    error: ParseErrorCode,
    skipUntilAfter: ReadonlyArray<SyntaxKind> = [],
    skipUntil: ReadonlyArray<SyntaxKind> = []
  ): void => {
    onError(error)
    if (skipUntilAfter.length + skipUntil.length > 0) {
      let token = scanner.getToken()
      while (token !== "EOF" && !isStopped()) {
        if (skipUntilAfter.includes(token)) {
          scanNext()
          break
        }
        if (skipUntil.includes(token)) {
          break
        }
        token = scanNext()
      }
    }
  }

  const scanNext = (): SyntaxKind => {
    for (;;) {
      const token = scanner.scan()
      const scanErr = scanErrorToParseError(scanner.getTokenError())
      if (scanErr !== undefined) {
        handleError(scanErr)
      }
      switch (token) {
        case "LineCommentTrivia":
        case "BlockCommentTrivia":
          if (disallowComments) {
            handleError("InvalidCommentToken")
          } else {
            onComment()
          }
          break
        case "Unknown":
          handleError("InvalidSymbol")
          break
        case "Trivia":
        case "LineBreakTrivia":
          break
        default:
          return token
      }
    }
  }

  const parseString = (isValue: boolean): boolean => {
    const val = scanner.getTokenValue()
    if (isValue) {
      onLiteralValue(val)
    } else {
      onObjectProperty(val)
      jsonPath.push(val)
    }
    scanNext()
    return true
  }

  const parseLiteral = (): boolean => {
    switch (scanner.getToken()) {
      case "NumericLiteral": {
        const tokenValue = scanner.getTokenValue()
        let val = Number(tokenValue)
        if (Number.isNaN(val)) {
          handleError("InvalidNumberFormat")
          val = 0
        }
        onLiteralValue(val)
        break
      }
      case "NullKeyword":
        onLiteralValue(null)
        break
      case "TrueKeyword":
        onLiteralValue(true)
        break
      case "FalseKeyword":
        onLiteralValue(false)
        break
      default:
        return false
    }
    scanNext()
    return true
  }

  const parseProperty = (): boolean => {
    if (scanner.getToken() !== "StringLiteral") {
      handleError("PropertyNameExpected", [], ["CloseBraceToken", "CommaToken"])
      return false
    }
    parseString(false)
    if (scanner.getToken() === "ColonToken") {
      onSeparator(":")
      scanNext()
      if (!parseValue()) {
        handleError("ValueExpected", [], ["CloseBraceToken", "CommaToken"])
      }
    } else {
      handleError("ColonExpected", [], ["CloseBraceToken", "CommaToken"])
    }
    jsonPath.pop()
    return true
  }

  const skipContents = (): void => {
    let open = 1
    while (open > 0 && !isStopped()) {
      switch (scanner.scan()) {
        case "OpenBraceToken":
        case "OpenBracketToken":
          open += 1
          break
        case "CloseBraceToken":
        case "CloseBracketToken":
          open -= 1
          break
        case "EOF":
          return
        default:
          break
      }
    }
  }

  const enterContainer = (): boolean => {
    depth += 1
    if (depth > maxDepth) {
      handleError("NestingTooDeep")
      skipContents()
      return true
    }
    scanNext()
    return false
  }

  const parseObject = (): boolean => {
    const beginResult = onObjectBegin()
    suppressedCallbacks.push(beginResult === false || isSuppressed())
    const skipped = enterContainer()

    let needsComma = false
    while (
      !skipped &&
      scanner.getToken() !== "CloseBraceToken" &&
      scanner.getToken() !== "EOF" &&
      !isStopped()
    ) {
      if (scanner.getToken() === "CommaToken") {
        if (!needsComma) {
          handleError("ValueExpected", [], [])
        }
        onSeparator(",")
        scanNext()
        if (scanner.getToken() === "CloseBraceToken" && allowTrailingComma) {
          break
        }
      } else if (needsComma) {
        handleError("CommaExpected", [], [])
      }
      parseProperty()
      needsComma = true
    }

    depth -= 1
    suppressedCallbacks.pop()
    if (scanner.getToken() !== "CloseBraceToken") {
      handleError("CloseBraceExpected", ["CloseBraceToken"], [])
    } else {
      onObjectEnd()
      scanNext()
    }
    return true
  }

  const parseArray = (): boolean => {
    const beginResult = onArrayBegin()
    suppressedCallbacks.push(beginResult === false || isSuppressed())
    const skipped = enterContainer()

    let isFirstElement = true
    let needsComma = false
    while (
      !skipped &&
      scanner.getToken() !== "CloseBracketToken" &&
      scanner.getToken() !== "EOF" &&
      !isStopped()
    ) {
      if (scanner.getToken() === "CommaToken") {
        if (!needsComma) {
          handleError("ValueExpected", [], [])
        }
        onSeparator(",")
        scanNext()
        if (scanner.getToken() === "CloseBracketToken" && allowTrailingComma) {
          break
        }
      } else if (needsComma) {
        handleError("CommaExpected", [], [])
      }
      if (isFirstElement) {
        jsonPath.push(0)
        isFirstElement = false
      } else {
        const last = jsonPath.at(-1)
        if (Predicate.isNumber(last)) {
          jsonPath[jsonPath.length - 1] = last + 1
        }
      }
      if (!parseValue()) {
        handleError("ValueExpected", [], ["CloseBracketToken", "CommaToken"])
      }
      needsComma = true
    }

    if (!isFirstElement) {
      jsonPath.pop()
    }
    depth -= 1
    suppressedCallbacks.pop()
    if (scanner.getToken() !== "CloseBracketToken") {
      handleError("CloseBracketExpected", ["CloseBracketToken"], [])
    } else {
      onArrayEnd()
      scanNext()
    }
    return true
  }

  const parseValue = (): boolean => {
    if (isStopped()) {
      return false
    }
    switch (scanner.getToken()) {
      case "OpenBracketToken":
        return parseArray()
      case "OpenBraceToken":
        return parseObject()
      case "StringLiteral":
        return parseString(true)
      default:
        return parseLiteral()
    }
  }

  scanNext()
  if (scanner.getToken() === "EOF") {
    if (!allowEmptyContent) {
      handleError("ValueExpected", [], [])
    }
    return
  }
  if (!parseValue()) {
    handleError("ValueExpected", [], [])
    return
  }
  if (scanner.getToken() !== "EOF" && !isStopped()) {
    handleError("EndOfFileExpected", [], [])
  }
}

export interface ParseWithErrorsResult {
  readonly value: Option.Option<Value>
  readonly errors: ReadonlyArray<ParseError>
}

export const parseWithErrors = (text: string, options?: ParseOptions): ParseWithErrorsResult => {
  let hasValue = false
  let rootValue: Value = null
  const errors: Array<ParseError> = []
  let currentParent: Array<Value> | Record<string, Value> | undefined = undefined
  const parentStack: Array<Array<Value> | Record<string, Value>> = []
  let currentProperty: string | undefined = undefined
  const propertyStack: Array<string | undefined> = []

  const onValue = (value: Value): void => {
    if (currentParent === undefined) {
      rootValue = value
      hasValue = true
    } else if (Array.isArray(currentParent)) {
      currentParent.push(value)
    } else if (currentProperty !== undefined) {
      putProperty(currentParent, currentProperty, value)
      currentProperty = undefined
    }
  }

  visit(
    text,
    {
      onObjectBegin: () => {
        const obj: Record<string, Value> = {}
        onValue(obj)
        if (currentParent !== undefined) {
          parentStack.push(currentParent)
        }
        propertyStack.push(currentProperty)
        currentParent = obj
        currentProperty = undefined
      },
      onObjectProperty: (name) => {
        currentProperty = name
      },
      onObjectEnd: () => {
        currentParent = parentStack.pop()
        currentProperty = propertyStack.pop()
      },
      onArrayBegin: () => {
        const arr: Array<Value> = []
        onValue(arr)
        if (currentParent !== undefined) {
          parentStack.push(currentParent)
        }
        propertyStack.push(currentProperty)
        currentParent = arr
        currentProperty = undefined
      },
      onArrayEnd: () => {
        currentParent = parentStack.pop()
        currentProperty = propertyStack.pop()
      },
      onLiteralValue: (val) => {
        onValue(val)
      },
      onError: (error, offset, length, startLine, startCharacter) => {
        errors.push(new ParseError({ error, offset, length, startLine, startCharacter }))
      }
    },
    options
  )

  return {
    value: hasValue ? Option.some(rootValue) : Option.none(),
    errors
  }
}

export interface ParseTreeWithErrorsResult {
  readonly root: Option.Option<Node>
  readonly errors: ReadonlyArray<ParseError>
}

export const parseTreeWithErrors = (
  text: string,
  options?: ParseOptions
): ParseTreeWithErrorsResult => {
  const errors: Array<ParseError> = []
  const rootWrapper: MutableNode = { type: "array", offset: -1, length: -1, children: [] }
  let currentParent: MutableNode = rootWrapper

  const ensurePropertyComplete = (endOffset: number): void => {
    if (currentParent.type === "property") {
      currentParent.length = endOffset - currentParent.offset
      if (currentParent.parent !== undefined) {
        currentParent = currentParent.parent
      }
    }
  }

  const onValue = (valueNode: MutableNode): MutableNode => {
    currentParent.children?.push(valueNode)
    return valueNode
  }

  visit(
    text,
    {
      onObjectBegin: (offset) => {
        currentParent = onValue({
          type: "object",
          offset,
          length: -1,
          parent: currentParent,
          children: []
        })
      },
      onObjectProperty: (name, offset, length) => {
        currentParent = onValue({
          type: "property",
          offset,
          length: -1,
          parent: currentParent,
          children: []
        })
        currentParent.children?.push({
          type: "string",
          value: name,
          offset,
          length,
          parent: currentParent
        })
      },
      onObjectEnd: (offset, length) => {
        ensurePropertyComplete(offset)
        currentParent.length = offset + length - currentParent.offset
        if (currentParent.parent !== undefined) {
          currentParent = currentParent.parent
        }
        ensurePropertyComplete(offset + length)
      },
      onArrayBegin: (offset) => {
        currentParent = onValue({
          type: "array",
          offset,
          length: -1,
          parent: currentParent,
          children: []
        })
      },
      onArrayEnd: (offset, length) => {
        currentParent.length = offset + length - currentParent.offset
        if (currentParent.parent !== undefined) {
          currentParent = currentParent.parent
        }
        ensurePropertyComplete(offset + length)
      },
      onLiteralValue: (val, offset, length) => {
        onValue({
          type: getNodeType(val),
          offset,
          length,
          parent: currentParent,
          value: val
        })
        ensurePropertyComplete(offset + length)
      },
      onSeparator: (sep, offset) => {
        if (currentParent.type === "property") {
          if (sep === ":") {
            currentParent.colonOffset = offset
          } else if (sep === ",") {
            ensurePropertyComplete(offset)
          }
        }
      },
      onError: (error, offset, length, startLine, startCharacter) => {
        errors.push(new ParseError({ error, offset, length, startLine, startCharacter }))
      }
    },
    options
  )

  while (currentParent !== rootWrapper) {
    if (currentParent.length === -1) {
      currentParent.length = text.length - currentParent.offset
    }
    if (currentParent.parent === undefined) {
      break
    }
    currentParent = currentParent.parent
  }

  const result = rootWrapper.children?.[0]
  if (result !== undefined) {
    delete result.parent
    return { root: Option.some(result), errors }
  }
  return { root: Option.none(), errors }
}

const getNodeType = (value: Value): NodeType => {
  if (value === null) {
    return "null"
  }
  if (Predicate.isBoolean(value)) {
    return "boolean"
  }
  if (Predicate.isNumber(value)) {
    return "number"
  }
  if (Predicate.isString(value)) {
    return "string"
  }
  return Array.isArray(value) ? "array" : "object"
}

export const getLocation = (text: string, position: number): Location => {
  const segments: Array<Segment> = []
  let previousNodeInst: MutableNode | undefined = undefined
  let isAtPropertyKey = false
  let stopped = false

  const setPreviousNode = (value: Value, offset: number, length: number, type: NodeType): void => {
    previousNodeInst = {
      value,
      offset,
      length,
      type
    }
  }

  visit(
    text,
    {
      onObjectBegin: (offset, length) => {
        if (position <= offset) {
          stopped = true
          return
        }
        previousNodeInst = undefined
        isAtPropertyKey = position > offset
        segments.push("")
      },
      onObjectProperty: (name, offset, length) => {
        if (position < offset) {
          stopped = true
          return
        }
        setPreviousNode(name, offset, length, "property")
        segments[segments.length - 1] = name
        if (position <= offset + length) {
          stopped = true
        }
      },
      onObjectEnd: (offset) => {
        if (position <= offset) {
          stopped = true
          return
        }
        previousNodeInst = undefined
        isAtPropertyKey = false
        segments.pop()
      },
      onArrayBegin: (offset) => {
        if (position <= offset) {
          stopped = true
          return
        }
        previousNodeInst = undefined
        isAtPropertyKey = false
        segments.push(0)
      },
      onArrayEnd: (offset, length) => {
        if (position <= offset) {
          stopped = true
          return
        }
        previousNodeInst = undefined
        segments.pop()
      },
      onLiteralValue: (val, offset, length) => {
        if (position < offset) {
          stopped = true
          return
        }
        setPreviousNode(val, offset, length, getNodeType(val))
        if (position <= offset + length) {
          stopped = true
        }
      },
      onSeparator: (sep, offset, length) => {
        if (position <= offset) {
          stopped = true
          return
        }
        if (sep === ":" && previousNodeInst !== undefined && previousNodeInst.type === "property") {
          isAtPropertyKey = false
          previousNodeInst = undefined
        } else if (sep === ",") {
          const last = segments.at(-1)
          if (Predicate.isNumber(last)) {
            segments[segments.length - 1] = last + 1
          } else {
            isAtPropertyKey = true
            segments[segments.length - 1] = ""
          }
          previousNodeInst = undefined
        }
      }
    },
    undefined,
    () => stopped
  )

  return {
    path: segments,
    previousNode: Option.fromNullishOr(previousNodeInst),
    isAtPropertyKey,
    matches: (patterns: ReadonlyArray<Segment>): boolean => matchSegments(segments, patterns)
  }
}

const matchSegments = (
  segments: ReadonlyArray<Segment>,
  patterns: ReadonlyArray<Segment>
): boolean => {
  let si = 0
  let pi = 0
  let starPi = -1
  let starSi = 0
  while (si < segments.length) {
    const pattern = patterns[pi]
    if (pattern === "**") {
      starPi = pi++
      starSi = si
    } else if (pi < patterns.length && (pattern === "*" || pattern === segments[si])) {
      pi++
      si++
    } else if (starPi !== -1) {
      pi = starPi + 1
      si = ++starSi
    } else {
      return false
    }
  }
  while (pi < patterns.length && patterns[pi] === "**") {
    pi++
  }
  return pi === patterns.length
}

export const findNodeAtLocation = (root: Node, path: JSONPath): Option.Option<Node> => {
  let current: Node = root
  for (const segment of path) {
    if (Predicate.isString(segment)) {
      if (current.type !== "object" || current.children === undefined) {
        return Option.none()
      }
      let found: Node | undefined = undefined
      for (let i = current.children.length - 1; i >= 0; i--) {
        const prop = current.children[i]
        if (
          prop !== undefined &&
          prop.children !== undefined &&
          prop.children[0]?.value === segment
        ) {
          found = prop.children[1]
          break
        }
      }
      if (found === undefined) {
        return Option.none()
      }
      current = found
    } else {
      const index = segment
      if (
        current.type !== "array" ||
        index < 0 ||
        current.children === undefined ||
        index >= current.children.length
      ) {
        return Option.none()
      }
      const item = current.children[index]
      if (item === undefined) {
        return Option.none()
      }
      current = item
    }
  }
  return Option.some(current)
}

export const getNodePath = (node: Node): JSONPath => {
  if (node.parent === undefined) {
    return []
  }
  const path = [...getNodePath(node.parent)]
  if (node.parent.type === "property") {
    const key = node.parent.children?.[0]?.value
    if (Predicate.isString(key)) {
      path.push(key)
    }
  } else if (node.parent.type === "array" && node.parent.children !== undefined) {
    const index = node.parent.children.indexOf(node)
    if (index !== -1) {
      path.push(index)
    }
  }
  return path
}

export const getNodeValue = (node: Node): Value => {
  switch (node.type) {
    case "array":
      return (node.children ?? []).map(getNodeValue)
    case "object": {
      const obj: Record<string, Value> = {}
      for (const prop of node.children ?? []) {
        const keyNode = prop.children?.[0]
        const valueNode = prop.children?.[1]
        if (keyNode !== undefined && Predicate.isString(keyNode.value) && valueNode !== undefined) {
          putProperty(obj, keyNode.value, getNodeValue(valueNode))
        }
      }
      return obj
    }
    case "null":
    case "string":
    case "number":
    case "boolean":
      return node.value ?? null
    case "property":
      return node.children?.[1] !== undefined ? getNodeValue(node.children[1]) : null
  }
}

const contains = (node: Node, offset: number, includeRightBound: boolean): boolean =>
  (offset >= node.offset && offset < node.offset + node.length) ||
  (includeRightBound && offset === node.offset + node.length)

export const findNodeAtOffset = (
  root: Node,
  offset: number,
  includeRightBound = false
): Option.Option<Node> => {
  if (!contains(root, offset, includeRightBound)) {
    return Option.none()
  }
  const children = root.children
  if (children !== undefined) {
    for (let i = 0; i < children.length; i++) {
      const child = children[i]
      if (child === undefined) {
        continue
      }
      if (child.offset > offset) {
        break
      }
      const match = findNodeAtOffset(child, offset, includeRightBound)
      if (Option.isSome(match)) {
        return match
      }
    }
  }
  return Option.some(root)
}
