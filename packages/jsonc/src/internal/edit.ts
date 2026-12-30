import { Option, Predicate } from "effect"
import { format, isEOL } from "./format.ts"
import { findNodeAtLocation, MAX_DEPTH, parseTreeWithErrors } from "./parser.ts"
import { createScanner } from "./scanner.ts"
import type {
  Edit,
  FormattingOptions,
  JSONPath,
  ModificationOptions,
  Node,
  Segment
} from "./types.ts"

export const applyEdits = (text: string, edits: ReadonlyArray<Edit>): string => {
  const sortedEdits = edits.slice().sort((a, b) => {
    const diff = a.offset - b.offset
    if (diff === 0) {
      return a.length - b.length
    }
    return diff
  })
  const parts: Array<string> = []
  let end = 0
  for (const e of sortedEdits) {
    if (
      !Number.isInteger(e.offset) ||
      !Number.isInteger(e.length) ||
      e.length < 0 ||
      e.offset < end ||
      e.offset + e.length > text.length
    ) {
      throw new Error("Overlapping edit")
    }
    parts.push(text.slice(end, e.offset), e.content)
    end = e.offset + e.length
  }
  parts.push(text.slice(end))
  return parts.join("")
}

const withFormatting = (
  text: string,
  edit: Edit,
  formattingOptions?: FormattingOptions
): ReadonlyArray<Edit> => {
  if (formattingOptions === undefined) {
    return [edit]
  }
  let newText = applyEdits(text, [edit])

  let begin = edit.offset
  let end = edit.offset + edit.content.length
  if (edit.length === 0 || edit.content.length === 0) {
    while (begin > 0 && !isEOL(newText, begin - 1)) {
      begin--
    }
    while (end < newText.length && !isEOL(newText, end)) {
      end++
    }
  }

  const edits = format(newText, { offset: begin, length: end - begin }, formattingOptions)

  for (let i = edits.length - 1; i >= 0; i--) {
    const formatEdit = edits[i]
    if (formatEdit === undefined) {
      continue
    }
    begin = Math.min(begin, formatEdit.offset)
    end = Math.max(end, formatEdit.offset + formatEdit.length)
    end += formatEdit.content.length - formatEdit.length
  }
  newText = applyEdits(newText, edits)

  const editLength = text.length - (newText.length - end) - begin
  return [{ offset: begin, length: editLength, content: newText.slice(begin, end) }]
}

const serializeValue = (value: unknown): string | undefined => {
  const json: string | undefined = JSON.stringify(value)
  return json
}

const serializeNestedValue = (path: ReadonlyArray<Segment>, value: unknown): string | undefined => {
  let json = serializeValue(value)
  if (json === undefined) {
    return undefined
  }
  for (let i = path.length - 1; i >= 0; i--) {
    const segment = path[i]
    if (Predicate.isNumber(segment)) {
      json = `[${json}]`
    } else if (Predicate.isString(segment)) {
      json = `{${JSON.stringify(segment)}:${json}}`
    }
  }
  return json
}

const findNextComma = (text: string, startOffset: number, limitOffset: number): number => {
  const scanner = createScanner(text, false)
  scanner.setPosition(startOffset)
  while (scanner.getPosition() < limitOffset) {
    const token = scanner.scan()
    if (token === "CommaToken") {
      return scanner.getTokenOffset()
    }
    if (
      token !== "Trivia" &&
      token !== "LineBreakTrivia" &&
      token !== "LineCommentTrivia" &&
      token !== "BlockCommentTrivia"
    ) {
      break
    }
  }
  return -1
}

const findInlineCommentEnd = (text: string, startOffset: number, limitOffset: number): number => {
  const scanner = createScanner(text, false)
  scanner.setPosition(startOffset)
  let commentEnd = -1
  while (scanner.getPosition() < limitOffset) {
    const token = scanner.scan()
    if (token === "LineCommentTrivia" || token === "BlockCommentTrivia") {
      commentEnd = scanner.getPosition()
    } else if (token !== "Trivia") {
      break
    }
  }
  return commentEnd
}

const removeProperty = (
  text: string,
  parent: Node,
  index: number,
  formattingOptions?: FormattingOptions
): ReadonlyArray<Edit> => {
  const children = parent.children
  if (children === undefined) {
    return []
  }
  const property = children[index]
  if (property === undefined) {
    return []
  }

  let startOffset: number
  let endOffset: number

  if (index > 0 && index === children.length - 1) {
    const prev = children[index - 1]
    if (prev === undefined) {
      return []
    }
    const prevEnd = prev.offset + prev.length
    const commaOffset = findNextComma(text, prevEnd, property.offset)
    const commentEnd =
      commaOffset !== -1 ? findInlineCommentEnd(text, commaOffset + 1, property.offset) : -1
    if (commaOffset !== -1 && commentEnd !== -1) {
      let propStart = property.offset
      while (propStart > commentEnd && !isEOL(text, propStart - 1)) {
        propStart--
      }
      if (propStart > commentEnd && text.charCodeAt(propStart - 1) === 0x0a) {
        propStart--
        if (propStart > commentEnd && text.charCodeAt(propStart - 1) === 0x0d) {
          propStart--
        }
      } else if (propStart > commentEnd && text.charCodeAt(propStart - 1) === 0x0d) {
        propStart--
      }
      const propEnd = property.offset + property.length
      const trailingComma = findNextComma(text, propEnd, parent.offset + parent.length - 1)
      const deleteEnd = trailingComma !== -1 ? trailingComma + 1 : propEnd
      return [
        { offset: commaOffset, length: 1, content: "" },
        {
          offset: propStart,
          length: deleteEnd - propStart,
          content: ""
        }
      ]
    }
    startOffset = commaOffset !== -1 ? commaOffset : prevEnd
    endOffset = property.offset + property.length
  } else {
    startOffset = property.offset
    const propEnd = property.offset + property.length
    const next = children[index + 1]
    const limit = next !== undefined ? next.offset : parent.offset + parent.length - 1
    const commaOffset = findNextComma(text, propEnd, limit)
    endOffset = commaOffset !== -1 ? commaOffset + 1 : next !== undefined ? next.offset : propEnd
  }

  return withFormatting(
    text,
    { offset: startOffset, length: endOffset - startOffset, content: "" },
    formattingOptions
  )
}

export const modify = (
  text: string,
  path: JSONPath,
  value: unknown,
  options: ModificationOptions = {}
): ReadonlyArray<Edit> => {
  const { root, errors } = parseTreeWithErrors(text, { allowTrailingComma: true })

  // The tree shows containers below the depth limit as empty, so nothing can be edited inside them
  if (path.length > MAX_DEPTH && errors.some((e) => e.error === "NestingTooDeep")) {
    return []
  }

  if (path.length === 0) {
    if (value === undefined) {
      if (Option.isNone(root)) {
        return []
      }
      return withFormatting(
        text,
        { offset: root.value.offset, length: root.value.length, content: "" },
        options.formattingOptions
      )
    }
    const content = serializeValue(value)
    if (content === undefined) {
      return []
    }
    if (Option.isNone(root)) {
      return withFormatting(text, { offset: 0, length: 0, content }, options.formattingOptions)
    }
    return withFormatting(
      text,
      { offset: root.value.offset, length: root.value.length, content },
      options.formattingOptions
    )
  }

  if (Option.isNone(root)) {
    if (value === undefined) {
      return []
    }
    const content = serializeNestedValue(path, value)
    if (content === undefined) {
      return []
    }
    return withFormatting(text, { offset: 0, length: 0, content }, options.formattingOptions)
  }

  // Walk down path to find deepest existing parent
  const pathCopy = path.slice()
  const lastSegment = pathCopy.pop()
  if (lastSegment === undefined) {
    return []
  }

  let parent = root.value
  let currentPathIndex = 0

  while (currentPathIndex < pathCopy.length) {
    const seg = pathCopy[currentPathIndex]
    if (seg === undefined) {
      break
    }
    const nextNode = findNodeAtLocation(parent, [seg])
    if (Option.isSome(nextNode)) {
      parent = nextNode.value
      currentPathIndex++
    } else {
      break
    }
  }

  // If we couldn't reach the immediate parent, we need to create the missing subtree
  if (currentPathIndex < pathCopy.length) {
    if (value === undefined) {
      return []
    }
    const missingSegment = pathCopy[currentPathIndex]
    if (missingSegment === undefined) {
      return []
    }
    const remainingPath = [...pathCopy.slice(currentPathIndex + 1), lastSegment]
    const nestedJson = serializeNestedValue(remainingPath, value)
    if (nestedJson === undefined) {
      return []
    }
    return setProperty(text, parent, missingSegment, nestedJson, options)
  }

  if (value === undefined) {
    return setProperty(text, parent, lastSegment, undefined, options)
  }
  const serialized = serializeValue(value)
  if (serialized === undefined) {
    return []
  }
  return setProperty(text, parent, lastSegment, serialized, options)
}

const setProperty = (
  text: string,
  parent: Node,
  segment: Segment,
  serializedValue: string | undefined,
  options: ModificationOptions
): ReadonlyArray<Edit> => {
  const formattingOptions = options.formattingOptions

  if (parent.type === "object" && Predicate.isString(segment)) {
    const children = parent.children ?? []
    let existingIndex = -1
    for (let i = children.length - 1; i >= 0; i--) {
      if (children[i]?.children?.[0]?.value === segment) {
        existingIndex = i
        break
      }
    }

    if (existingIndex !== -1) {
      const existingProp = children[existingIndex]
      if (existingProp === undefined) {
        return []
      }
      if (serializedValue === undefined) {
        return removeProperty(text, parent, existingIndex, formattingOptions)
      }
      const existingValue = existingProp.children?.[1]
      if (existingValue !== undefined) {
        const edit: Edit = {
          offset: existingValue.offset,
          length: existingValue.length,
          content: serializedValue
        }
        return withFormatting(text, edit, formattingOptions)
      }
      // Malformed property without value
      const edit: Edit =
        existingProp.colonOffset !== undefined
          ? {
              offset: existingProp.colonOffset + 1,
              length: existingProp.offset + existingProp.length - (existingProp.colonOffset + 1),
              content: ` ${serializedValue}`
            }
          : {
              offset: existingProp.offset + existingProp.length,
              length: 0,
              content: `: ${serializedValue}`
            }
      return withFormatting(text, edit, formattingOptions)
    }

    // Property does not exist
    if (serializedValue === undefined) {
      return []
    }

    const newProperty = `${JSON.stringify(segment)}: ${serializedValue}`
    const existingKeys = children
      .map((c) => c.children?.[0]?.value)
      .filter((k): k is string => Predicate.isString(k))

    const rawIndex =
      options.getInsertionIndex !== undefined
        ? options.getInsertionIndex(existingKeys)
        : children.length
    const insertionIndex = Math.max(0, Math.min(rawIndex, children.length))

    let edit: Edit
    if (children.length === 0) {
      edit = {
        offset: parent.offset + 1,
        length: 0,
        content: newProperty
      }
    } else if (insertionIndex === 0) {
      const first = children[0]
      if (first === undefined) {
        return []
      }
      edit = {
        offset: first.offset,
        length: 0,
        content: `${newProperty},`
      }
    } else {
      const prev = children[insertionIndex - 1]
      if (prev === undefined) {
        return []
      }
      const offset = prev.offset + prev.length
      edit = {
        offset,
        length: 0,
        content: `,${newProperty}`
      }
    }
    return withFormatting(text, edit, formattingOptions)
  }

  if (parent.type === "array" && Predicate.isNumber(segment)) {
    const children = parent.children ?? []
    const index = segment

    if (serializedValue === undefined) {
      if (index < 0 || index >= children.length) {
        return []
      }
      return removeProperty(text, parent, index, formattingOptions)
    }

    const content = serializedValue
    if (index === -1 || index >= children.length) {
      // Append at end
      let edit: Edit
      if (children.length === 0) {
        edit = {
          offset: parent.offset + 1,
          length: 0,
          content
        }
      } else {
        const last = children.at(-1)
        if (last === undefined) {
          return []
        }
        edit = {
          offset: last.offset + last.length,
          length: 0,
          content: `,${content}`
        }
      }
      return withFormatting(text, edit, formattingOptions)
    }

    if (index < 0) {
      return []
    }

    const existing = children[index]
    if (existing === undefined) {
      return []
    }

    if (options.isArrayInsertion) {
      const edit: Edit = {
        offset: existing.offset,
        length: 0,
        content: `${content},`
      }
      return withFormatting(text, edit, formattingOptions)
    }

    const edit: Edit = {
      offset: existing.offset,
      length: existing.length,
      content
    }
    return withFormatting(text, edit, formattingOptions)
  }

  // Type mismatch (e.g. setting string key on a number/array or number key on an object)
  return []
}
