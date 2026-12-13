import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  classifySqlRequest,
  normalizeWindowsSqlPath,
  redactSecrets,
  sqlLocation
} from "../src/sql-request.ts"

describe("sql request", () => {
  it("keeps transport suffixes and rejects other modes without decoding the path", () => {
    const spaced = classifySqlRequest("/tmp/my files/héllo.sql?t=1&import&v=2&direct")

    assert.deepEqual(spaced, { kind: "query", path: "/tmp/my files/héllo.sql" })
    assert.deepEqual(classifySqlRequest("/tmp/a%b.sql"), { kind: "query", path: "/tmp/a%b.sql" })
    assert.deepEqual(classifySqlRequest("/tmp/a.sql?raw"), { kind: "asset" })
    assert.deepEqual(classifySqlRequest("/tmp/a.sql?url&t=9"), { kind: "asset" })
    assert.deepEqual(classifySqlRequest("/tmp/a.sql?foo"), { kind: "unsupported", mode: "foo" })
    assert.deepEqual(classifySqlRequest("/tmp/a.sql?raw&foo"), {
      kind: "unsupported",
      mode: "raw&foo"
    })
    assert.deepEqual(classifySqlRequest("/tmp/note.ts"), { kind: "skip" })
    assert.deepEqual(classifySqlRequest("\0virtual.sql"), { kind: "virtual" })
    assert.deepEqual(classifySqlRequest("/@id/__x00__plugin.sql"), { kind: "virtual" })
    assert.deepEqual(classifySqlRequest("/@id/plugin.sql"), { kind: "virtual" })
    assert.deepEqual(classifySqlRequest("virtual.sql"), { kind: "virtual" })
    // A file URL is converted, so its percent-escapes are decoded; a malformed one is not a file.
    assert.deepEqual(classifySqlRequest("file:///tmp/my%20files/q.sql?t=1"), {
      kind: "query",
      path: "/tmp/my files/q.sql"
    })
    assert.deepEqual(classifySqlRequest("file://host/share/q.sql"), { kind: "virtual" })
  })

  it("normalizes Windows ids without turning a hash into a second resolver", () => {
    assert.equal(normalizeWindowsSqlPath(String.raw`C:\sql\my file.sql`), "C:/sql/my file.sql")
    assert.deepEqual(classifySqlRequest("/@fs/C:/sql/a%b.sql?t=1"), {
      kind: "query",
      path: "C:/sql/a%b.sql"
    })
    assert.deepEqual(classifySqlRequest(String.raw`C:\sql\a.sql`), {
      kind: "query",
      path: "C:/sql/a.sql"
    })
    assert.deepEqual(classifySqlRequest("/@fs/tmp/a.sql"), { kind: "query", path: "/tmp/a.sql" })
    assert.equal(classifySqlRequest("/tmp/a#b.sql").kind, "skip")
  })

  it("counts characters, not bytes, and redacts URL userinfo", () => {
    const text = "/*é*/\nselect"

    assert.deepEqual(sqlLocation(text, Buffer.byteLength("/*é*/")), { line: 1, column: 5 })
    assert.deepEqual(sqlLocation(text, Buffer.byteLength("/*é*/\n")), { line: 2, column: 0 })
    assert.equal(
      redactSecrets("connect postgres://app:s3cret-password@db.internal:5432/app failed"),
      "connect postgres://redacted@db.internal:5432/app failed"
    )
  })
})
