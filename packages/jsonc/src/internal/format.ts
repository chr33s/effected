import { createScanner, isLineBreak } from "./scanner.ts"
import type { Edit, FormattingOptions, Range, SyntaxKind } from "./types.ts"

export const isEOL = (text: string, offset: number): boolean =>
  offset < text.length && isLineBreak(text.charCodeAt(offset))

export const getEOL = (options: FormattingOptions, text: string): string => {
  if (options.eol !== undefined) {
    return options.eol
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i)
    if (ch === 0x0d) {
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 0x0a) {
        return "\r\n"
      }
      return "\r"
    }
    if (ch === 0x0a) {
      return "\n"
    }
  }
  return "\n"
}

export const stripComments = (text: string, replaceCh?: string): string => {
  const scanner = createScanner(text, false)
  const parts: Array<string> = []
  let kind: SyntaxKind
  let offset = 0

  do {
    const pos = scanner.getPosition()
    kind = scanner.scan()
    switch (kind) {
      case "LineCommentTrivia":
      case "BlockCommentTrivia":
      case "EOF":
        if (offset !== pos) {
          parts.push(text.slice(offset, pos))
        }
        if (replaceCh !== undefined && kind !== "EOF") {
          parts.push(scanner.getTokenValue().replaceAll(/[^\r\n]/g, () => replaceCh))
        }
        offset = scanner.getPosition()
        break
      default:
        break
    }
  } while (kind !== "EOF")

  return parts.join("")
}

const computeIndentLevel = (content: string, options: FormattingOptions): number => {
  const tabSize = options.tabSize ?? 4
  if (tabSize <= 0) {
    return 0
  }
  let i = 0
  let nChars = 0
  while (i < content.length) {
    const ch = content.charAt(i)
    if (ch === " ") {
      nChars++
    } else if (ch === "\t") {
      nChars += tabSize
    } else {
      break
    }
    i++
  }
  return Math.floor(nChars / tabSize)
}

const MAX_INSERTED_LENGTH = 16 * 1024 * 1024
const MAX_INSERTED_RATIO = 16

const repeat = (s: string, count: number): string => (count > 0 ? s.repeat(count) : "")

export const format = (
  documentText: string,
  range: Range | undefined,
  options: FormattingOptions
): ReadonlyArray<Edit> => {
  let initialIndentLevel: number
  let formatText: string
  let formatTextStart: number
  let rangeStart: number
  let rangeEnd: number

  if (range !== undefined) {
    rangeStart = Math.max(0, Math.min(range.offset, documentText.length))
    rangeEnd = Math.max(rangeStart, Math.min(range.offset + range.length, documentText.length))

    formatTextStart = rangeStart
    while (formatTextStart > 0 && !isEOL(documentText, formatTextStart - 1)) {
      formatTextStart--
    }
    let endOffset = rangeEnd
    while (endOffset < documentText.length && !isEOL(documentText, endOffset)) {
      endOffset++
    }
    formatText = documentText.slice(formatTextStart, endOffset)
    initialIndentLevel = computeIndentLevel(formatText, options)
  } else {
    formatText = documentText
    initialIndentLevel = 0
    formatTextStart = 0
    rangeStart = 0
    rangeEnd = documentText.length
  }

  const eol = getEOL(options, documentText)
  const keepLines = options.keepLines ?? false
  let numberLineBreaks = 0
  let indentLevel = 0

  const indentValue = options.insertSpaces ? repeat(" ", options.tabSize ?? 4) : "\t"

  const scanner = createScanner(formatText, false)
  let hasError = false

  const newLinesAndIndent = (): string => {
    if (numberLineBreaks > 1) {
      return repeat(eol, numberLineBreaks) + repeat(indentValue, initialIndentLevel + indentLevel)
    }
    return eol + repeat(indentValue, initialIndentLevel + indentLevel)
  }

  const scanNext = (): SyntaxKind => {
    let token = scanner.scan()
    lineBreak = false
    while (token === "Trivia" || token === "LineBreakTrivia") {
      if (token === "LineBreakTrivia" && keepLines) {
        numberLineBreaks += 1
      } else if (token === "LineBreakTrivia") {
        numberLineBreaks = 1
      }
      lineBreak = lineBreak || token === "LineBreakTrivia"
      token = scanner.scan()
    }
    hasError = token === "Unknown" || scanner.getTokenError() !== "None"
    return token
  }

  const editOperations: Array<Edit> = []
  const maxInsertedLength =
    options.maxInsertedLength ??
    Math.max(MAX_INSERTED_LENGTH, documentText.length * MAX_INSERTED_RATIO)
  let insertedLength = 0

  const addEdit = (text: string, startOffset: number, endOffset: number): void => {
    if (
      !hasError &&
      (range === undefined || (startOffset < rangeEnd && endOffset > rangeStart)) &&
      documentText.slice(startOffset, endOffset) !== text
    ) {
      editOperations.push({
        offset: startOffset,
        length: endOffset - startOffset,
        content: text
      })
      insertedLength += text.length
    }
  }

  let lineBreak = false
  let firstToken = scanNext()

  if (firstToken !== "EOF") {
    const firstTokenStart = scanner.getTokenOffset() + formatTextStart
    const leadingLines = keepLines && numberLineBreaks > 0 ? repeat(eol, numberLineBreaks) : ""
    const initialIndent = leadingLines + repeat(indentValue, initialIndentLevel)
    addEdit(initialIndent, formatTextStart, firstTokenStart)
  } else if (keepLines && numberLineBreaks > 0) {
    addEdit(repeat(eol, numberLineBreaks), formatTextStart, formatTextStart + formatText.length)
  }
  numberLineBreaks = 0

  while (firstToken !== "EOF" && insertedLength <= maxInsertedLength) {
    let firstTokenEnd = scanner.getTokenOffset() + scanner.getTokenLength() + formatTextStart
    let secondToken = scanNext()
    let replaceContent = ""
    let needsLineBreak = false

    while (
      !lineBreak &&
      (secondToken === "LineCommentTrivia" || secondToken === "BlockCommentTrivia")
    ) {
      const commentTokenStart = scanner.getTokenOffset() + formatTextStart
      addEdit(" ", firstTokenEnd, commentTokenStart)
      firstTokenEnd = scanner.getTokenOffset() + scanner.getTokenLength() + formatTextStart
      needsLineBreak = secondToken === "LineCommentTrivia"
      replaceContent = needsLineBreak ? newLinesAndIndent() : ""
      secondToken = scanNext()
    }

    if (secondToken === "CloseBraceToken") {
      if (firstToken !== "OpenBraceToken") {
        indentLevel--
      }
      if ((keepLines && numberLineBreaks > 0) || (!keepLines && firstToken !== "OpenBraceToken")) {
        replaceContent = newLinesAndIndent()
      } else if (keepLines) {
        replaceContent = " "
      }
    } else if (secondToken === "CloseBracketToken") {
      if (firstToken !== "OpenBracketToken") {
        indentLevel--
      }
      if (
        (keepLines && numberLineBreaks > 0) ||
        (!keepLines && firstToken !== "OpenBracketToken")
      ) {
        replaceContent = newLinesAndIndent()
      } else if (keepLines) {
        replaceContent = " "
      }
    } else {
      switch (firstToken) {
        case "OpenBracketToken":
        case "OpenBraceToken":
          indentLevel++
          if ((keepLines && numberLineBreaks > 0) || !keepLines) {
            replaceContent = newLinesAndIndent()
          } else {
            replaceContent = " "
          }
          break
        case "CommaToken":
          if ((keepLines && numberLineBreaks > 0) || !keepLines) {
            replaceContent = newLinesAndIndent()
          } else {
            replaceContent = " "
          }
          break
        case "LineCommentTrivia":
          replaceContent = newLinesAndIndent()
          break
        case "BlockCommentTrivia":
          if (lineBreak) {
            replaceContent = newLinesAndIndent()
          } else if (!needsLineBreak) {
            replaceContent = " "
          }
          break
        case "ColonToken":
          if (keepLines && numberLineBreaks > 0) {
            replaceContent = newLinesAndIndent()
          } else if (!needsLineBreak) {
            replaceContent = " "
          }
          break
        case "StringLiteral":
          if (keepLines && numberLineBreaks > 0) {
            replaceContent = newLinesAndIndent()
          } else if (secondToken === "ColonToken" && !needsLineBreak) {
            replaceContent = ""
          }
          break
        case "NullKeyword":
        case "TrueKeyword":
        case "FalseKeyword":
        case "NumericLiteral":
        case "CloseBraceToken":
        case "CloseBracketToken":
          if (keepLines && numberLineBreaks > 0) {
            replaceContent = newLinesAndIndent()
          } else if (
            (secondToken === "LineCommentTrivia" || secondToken === "BlockCommentTrivia") &&
            !needsLineBreak
          ) {
            replaceContent = " "
          } else if (secondToken !== "CommaToken" && secondToken !== "EOF") {
            hasError = true
          }
          break
        case "Unknown":
          hasError = true
          break
        default:
          break
      }

      if (
        lineBreak &&
        (secondToken === "LineCommentTrivia" || secondToken === "BlockCommentTrivia")
      ) {
        replaceContent = newLinesAndIndent()
      }
    }

    if (secondToken === "EOF") {
      if (keepLines && numberLineBreaks > 0) {
        replaceContent = newLinesAndIndent()
      } else {
        const atDocumentEnd =
          range === undefined || formatTextStart + formatText.length === documentText.length
        replaceContent = options.insertFinalNewline && atDocumentEnd ? eol : ""
      }
    }

    const secondTokenStart = scanner.getTokenOffset() + formatTextStart
    addEdit(replaceContent, firstTokenEnd, secondTokenStart)
    firstToken = secondToken
    numberLineBreaks = 0
  }

  return insertedLength > maxInsertedLength ? [] : editOperations
}
