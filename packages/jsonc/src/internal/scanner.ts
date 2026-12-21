import type { ScanError, Scanner, SyntaxKind } from "./types.ts"

const LINE_FEED = 0x0a // \n
const CARRIAGE_RETURN = 0x0d // \r
const SPACE = 0x20
const NON_BREAKING_SPACE = 0xa0
const EN_QUAD = 0x20_00
const HAIR_SPACE = 0x20_0a
const NARROW_NO_BREAK_SPACE = 0x20_2f
const MEDIUM_MATHEMATICAL_SPACE = 0x20_5f
const IDEOGRAPHIC_SPACE = 0x30_00
const BYTE_ORDER_MARK = 0xfe_ff
const TAB = 0x09
const VERTICAL_TAB = 0x0b
const FORM_FEED = 0x0c
const OGHAM = 0x16_80

const DOUBLE_QUOTE = 0x22 // "
const PLUS = 0x2b // +
const COMMA = 0x2c // ,
const MINUS = 0x2d // -
const DOT = 0x2e // .
const SLASH = 0x2f // /
const _0 = 0x30
const _9 = 0x39
const COLON = 0x3a // :
const A = 0x41
const E = 0x45
const F = 0x46
const OPEN_BRACKET = 0x5b // [
const BACKSLASH = 0x5c // \
const CLOSE_BRACKET = 0x5d // ]
const a = 0x61
const b = 0x62
const e = 0x65
const f = 0x66
const n = 0x6e
const r = 0x72
const t = 0x74
const u = 0x75
const OPEN_BRACE = 0x7b // {
const CLOSE_BRACE = 0x7d // }
const ASTERISK = 0x2a // *

export const isWhiteSpace = (ch: number): boolean =>
  ch === SPACE ||
  ch === TAB ||
  ch === VERTICAL_TAB ||
  ch === FORM_FEED ||
  ch === NON_BREAKING_SPACE ||
  ch === BYTE_ORDER_MARK ||
  ch === OGHAM ||
  (ch >= EN_QUAD && ch <= HAIR_SPACE) ||
  ch === NARROW_NO_BREAK_SPACE ||
  ch === MEDIUM_MATHEMATICAL_SPACE ||
  ch === IDEOGRAPHIC_SPACE

export const isLineBreak = (ch: number): boolean => ch === LINE_FEED || ch === CARRIAGE_RETURN

const isDigit = (ch: number): boolean => ch >= _0 && ch <= _9

const isUnknownContentCharacter = (code: number): boolean => {
  if (isWhiteSpace(code) || isLineBreak(code)) {
    return false
  }
  switch (code) {
    case CLOSE_BRACE:
    case CLOSE_BRACKET:
    case OPEN_BRACE:
    case OPEN_BRACKET:
    case DOUBLE_QUOTE:
    case COLON:
    case COMMA:
    case SLASH:
      return false
    default:
      return true
  }
}

export const createScanner = (text: string, ignoreTrivia = false): Scanner => {
  const len = text.length
  let pos = 0
  let value = ""
  let tokenOffset = 0
  let token: SyntaxKind = "Unknown"
  let lineNumber = 0
  let lineStartOffset = 0
  let tokenLineStartOffset = 0
  let prevTokenLineStartOffset = 0
  let scanError: ScanError = "None"

  const scanHexDigits = (count: number, exact: boolean): number => {
    let digits = 0
    let hexValue = 0
    while (digits < count || !exact) {
      const ch = text.charCodeAt(pos)
      if (ch >= _0 && ch <= _9) {
        hexValue = hexValue * 16 + ch - _0
      } else if (ch >= A && ch <= F) {
        hexValue = hexValue * 16 + ch - A + 10
      } else if (ch >= a && ch <= f) {
        hexValue = hexValue * 16 + ch - a + 10
      } else {
        break
      }
      pos++
      digits++
    }
    if (digits < count) {
      return -1
    }
    return hexValue
  }

  const setPosition = (newPosition: number): void => {
    pos = newPosition
    value = ""
    tokenOffset = 0
    token = "Unknown"
    scanError = "None"
  }

  const scanNumber = (): string => {
    const start = pos
    if (text.charCodeAt(pos) === _0) {
      pos++
    } else {
      pos++
      while (pos < len && isDigit(text.charCodeAt(pos))) {
        pos++
      }
    }
    if (pos < len && text.charCodeAt(pos) === DOT) {
      pos++
      if (pos < len && isDigit(text.charCodeAt(pos))) {
        pos++
        while (pos < len && isDigit(text.charCodeAt(pos))) {
          pos++
        }
      } else {
        scanError = "UnexpectedEndOfNumber"
        return text.slice(start, pos)
      }
    }
    let end = pos
    if (pos < len && (text.charCodeAt(pos) === E || text.charCodeAt(pos) === e)) {
      pos++
      if (pos < len && (text.charCodeAt(pos) === PLUS || text.charCodeAt(pos) === MINUS)) {
        pos++
      }
      if (pos < len && isDigit(text.charCodeAt(pos))) {
        pos++
        while (pos < len && isDigit(text.charCodeAt(pos))) {
          pos++
        }
        end = pos
      } else {
        scanError = "UnexpectedEndOfNumber"
      }
    }
    return text.slice(start, end)
  }

  const scanString = (): string => {
    let result = ""
    let start = pos

    for (;;) {
      if (pos >= len) {
        result += text.slice(start, pos)
        scanError = "UnexpectedEndOfString"
        break
      }
      const ch = text.charCodeAt(pos)
      if (ch === DOUBLE_QUOTE) {
        result += text.slice(start, pos)
        pos++
        break
      }
      if (ch === BACKSLASH) {
        result += text.slice(start, pos)
        pos++
        if (pos >= len) {
          scanError = "UnexpectedEndOfString"
          break
        }
        const escaped = text.charCodeAt(pos++)
        switch (escaped) {
          case DOUBLE_QUOTE:
            result += '"'
            break
          case BACKSLASH:
            result += "\\"
            break
          case SLASH:
            result += "/"
            break
          case b:
            result += "\b"
            break
          case f:
            result += "\f"
            break
          case n:
            result += "\n"
            break
          case r:
            result += "\r"
            break
          case t:
            result += "\t"
            break
          case u: {
            const code = scanHexDigits(4, true)
            if (code >= 0) {
              result += String.fromCharCode(code)
            } else {
              scanError = "InvalidUnicode"
            }
            break
          }
          default:
            scanError = "InvalidEscapeCharacter"
        }
        start = pos
        continue
      }
      if (ch <= 0x1f) {
        if (isLineBreak(ch)) {
          result += text.slice(start, pos)
          scanError = "UnexpectedEndOfString"
          break
        }
        scanError = "InvalidCharacter"
      }
      pos++
    }
    return result
  }

  const scanNext = (): SyntaxKind => {
    value = ""
    scanError = "None"
    tokenOffset = pos
    lineStartOffset = lineNumber
    prevTokenLineStartOffset = tokenLineStartOffset

    if (pos >= len) {
      tokenOffset = len
      token = "EOF"
      return token
    }

    let code = text.charCodeAt(pos)

    if (isWhiteSpace(code)) {
      do {
        pos++
        value += String.fromCharCode(code)
        code = text.charCodeAt(pos)
      } while (isWhiteSpace(code))
      token = "Trivia"
      return token
    }

    if (isLineBreak(code)) {
      pos++
      value += String.fromCharCode(code)
      if (code === CARRIAGE_RETURN && text.charCodeAt(pos) === LINE_FEED) {
        pos++
        value += "\n"
      }
      lineNumber++
      tokenLineStartOffset = pos
      token = "LineBreakTrivia"
      return token
    }

    switch (code) {
      case OPEN_BRACE:
        pos++
        token = "OpenBraceToken"
        return token
      case CLOSE_BRACE:
        pos++
        token = "CloseBraceToken"
        return token
      case OPEN_BRACKET:
        pos++
        token = "OpenBracketToken"
        return token
      case CLOSE_BRACKET:
        pos++
        token = "CloseBracketToken"
        return token
      case COLON:
        pos++
        token = "ColonToken"
        return token
      case COMMA:
        pos++
        token = "CommaToken"
        return token
      case DOUBLE_QUOTE:
        pos++
        value = scanString()
        token = "StringLiteral"
        return token
      case SLASH: {
        const start = pos - 1
        if (text.charCodeAt(pos + 1) === SLASH) {
          pos += 2
          while (pos < len) {
            if (isLineBreak(text.charCodeAt(pos))) {
              break
            }
            pos++
          }
          value = text.slice(start + 1, pos)
          token = "LineCommentTrivia"
          return token
        }
        if (text.charCodeAt(pos + 1) === ASTERISK) {
          pos += 2
          const safeLength = len - 1
          let commentClosed = false
          while (pos < safeLength) {
            const ch = text.charCodeAt(pos)
            if (ch === ASTERISK && text.charCodeAt(pos + 1) === SLASH) {
              pos += 2
              commentClosed = true
              break
            }
            pos++
            if (isLineBreak(ch)) {
              if (ch === CARRIAGE_RETURN && text.charCodeAt(pos) === LINE_FEED) {
                pos++
              }
              lineNumber++
              tokenLineStartOffset = pos
            }
          }
          if (!commentClosed) {
            if (pos < len) {
              pos++
            }
            scanError = "UnexpectedEndOfComment"
          }
          value = text.slice(start + 1, pos)
          token = "BlockCommentTrivia"
          return token
        }
        value += String.fromCharCode(code)
        pos++
        token = "Unknown"
        return token
      }
      case MINUS:
        value += String.fromCharCode(code)
        pos++
        if (pos === len || !isDigit(text.charCodeAt(pos))) {
          token = "Unknown"
          return token
        }
        value += scanNumber()
        token = "NumericLiteral"
        return token
      case _0:
      case _1:
      case _2:
      case _3:
      case _4:
      case _5:
      case _6:
      case _7:
      case _8:
      case _9:
        value += scanNumber()
        token = "NumericLiteral"
        return token
      default: {
        while (pos < len && isUnknownContentCharacter(code)) {
          pos++
          code = text.charCodeAt(pos)
        }
        if (tokenOffset !== pos) {
          value = text.slice(tokenOffset, pos)
          switch (value) {
            case "true":
              token = "TrueKeyword"
              return token
            case "false":
              token = "FalseKeyword"
              return token
            case "null":
              token = "NullKeyword"
              return token
            default:
              token = "Unknown"
              return token
          }
        }
        value += String.fromCharCode(code)
        pos++
        token = "Unknown"
        return token
      }
    }
  }

  const scanNextNonTrivia = (): SyntaxKind => {
    let result: SyntaxKind
    do {
      result = scanNext()
    } while (result === "Trivia" || result === "LineBreakTrivia")
    return result
  }

  return {
    setPosition,
    getPosition: () => pos,
    scan: ignoreTrivia ? scanNextNonTrivia : scanNext,
    getToken: () => token,
    getTokenValue: () => value,
    getTokenOffset: () => tokenOffset,
    getTokenLength: () => pos - tokenOffset,
    getTokenStartLine: () => lineStartOffset,
    getTokenStartCharacter: () => tokenOffset - prevTokenLineStartOffset,
    getTokenError: () => scanError
  }
}

const _1 = 0x31
const _2 = 0x32
const _3 = 0x33
const _4 = 0x34
const _5 = 0x35
const _6 = 0x36
const _7 = 0x37
const _8 = 0x38
