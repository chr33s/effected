import { fileURLToPath } from "node:url"

/** Vite's module runner ignores these; they do not change the file. */
const TRANSPORT = new Set(["direct", "import", "t", "v"])

export type SqlLocation = {
  readonly line: number
  readonly column: number
}

export type SqlRequest =
  | { readonly kind: "skip" }
  | { readonly kind: "asset" }
  | { readonly kind: "virtual" }
  | { readonly kind: "unsupported"; readonly mode: string }
  | { readonly kind: "query"; readonly path: string }

/** Line is 1-based and column is 0-based, matching Vite's `loc`. Offsets are UTF-8 bytes. */
export function sqlLocation(text: string, bytes: number): SqlLocation {
  const before = Buffer.from(text, "utf8").subarray(0, Math.max(0, bytes)).toString("utf8")
  const line = before.split("\n").length
  const column = before.length - before.lastIndexOf("\n") - 1

  return { line, column }
}

/**
 * Replace `scheme://user:password@` so diagnostics and emitted failures can be shown. A database
 * URL's password may hold an unencoded `/`, so there the last `@` ends it.
 */
export function redactSecrets(text: string): string {
  return text
    .replaceAll(/\b((?:postgres(?:ql)?|mysql|mariadb):\/\/)\S+@/giu, "$1redacted@")
    .replaceAll(/([a-z][a-z0-9+.-]*:\/\/)([^/\s]+)@/giu, "$1redacted@")
}

/**
 * Classifies a Vite id without reading the filesystem.
 * Paths are not percent-decoded; a `file:` URL is converted with `fileURLToPath`.
 */
export function classifySqlRequest(id: string): SqlRequest {
  if (id.includes("\0")) {
    return { kind: "virtual" }
  }

  const unwrapped = unwrapViteId(id)

  if (unwrapped.includes("\0")) {
    return { kind: "virtual" }
  }

  const hash = unwrapped.indexOf("#")
  const withoutHash = hash < 0 ? unwrapped : unwrapped.slice(0, hash)
  const query = withoutHash.indexOf("?")
  const pathname = query < 0 ? withoutHash : withoutHash.slice(0, query)
  const search = query < 0 ? "" : withoutHash.slice(query + 1)

  if (!pathname.endsWith(".sql")) {
    return { kind: "skip" }
  }

  const modes = userModes(search)

  if (modes.length === 1 && (modes[0] === "raw" || modes[0] === "url")) {
    return { kind: "asset" }
  }

  if (modes.length > 0) {
    return { kind: "unsupported", mode: modes.join("&") }
  }

  const path = filesystemPath(pathname)

  if (path === undefined) {
    return { kind: "virtual" }
  }

  return { kind: "query", path }
}

/** `C:\\sql\\q.sql` and `/C:/sql/q.sql` become `C:/sql/q.sql`. Other paths stay as written. */
export function normalizeWindowsSqlPath(path: string): string {
  const drive = /^\/([A-Za-z]:\/.*)$/u.exec(path)

  if (drive?.[1] !== undefined) {
    return drive[1]
  }

  if (/^[A-Za-z]:[\\/]/u.test(path) || path.startsWith(String.raw`\\`)) {
    return path.replaceAll("\\", "/")
  }

  return path
}

function filesystemPath(pathname: string): string | undefined {
  if (pathname.startsWith("file:")) {
    try {
      return fileURLToPath(pathname)
    } catch {
      return undefined
    }
  }

  const normalized = normalizeWindowsSqlPath(pathname)

  if (normalized.startsWith("/") || /^[A-Za-z]:\//u.test(normalized)) {
    return normalized
  }

  return undefined
}

function unwrapViteId(id: string): string {
  if (id.startsWith("/@id/")) {
    const rest = id.slice("/@id/".length)

    if (rest.startsWith("__x00__")) {
      return `\0${rest.slice("__x00__".length)}`
    }

    return rest
  }

  if (!id.startsWith("/@fs/")) {
    return id
  }

  const rest = id.slice("/@fs/".length)

  if (/^[A-Za-z]:\//u.test(rest) || rest.startsWith("/")) {
    return rest
  }

  return `/${rest}`
}

function userModes(search: string): Array<string> {
  if (search.length === 0) {
    return []
  }

  const modes: Array<string> = []

  for (const part of search.split("&")) {
    const key = part.split("=", 1)[0] ?? ""

    if (key.length === 0 || TRANSPORT.has(key)) {
      continue
    }

    modes.push(key)
  }

  return modes
}
