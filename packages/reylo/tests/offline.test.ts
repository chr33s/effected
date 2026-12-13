import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import type { Server } from "node:net"
import { join } from "node:path"
import { afterEach, it } from "node:test"
import { Predicate } from "effect"
import { resolveProject, Session } from "../src/analysis.ts"
import { anyEngine, OFFLINE_MISS } from "../src/reylo.ts"
import { emitModule, run, tempProject } from "./helpers.ts"

const saved = process.env.REYLO_OFFLINE

afterEach(() => {
  if (saved === undefined) {
    delete process.env.REYLO_OFFLINE
  } else {
    process.env.REYLO_OFFLINE = saved
  }
})

/** A server that counts and drops every connection, so a client fails fast. */
async function listener(): Promise<{
  readonly server: Server
  readonly port: number
  readonly count: () => number
}> {
  let connections = 0

  const server = createServer((socket) => {
    connections++
    socket.destroy()
  })

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  assert.ok(Predicate.isObject(address) && Predicate.isNumber(address.port))

  return { server, port: address.port, count: () => connections }
}

const register = (dir: string, env: Readonly<Record<string, string>>) =>
  spawnSync(process.execPath, ["--import", "@chr33s/effected-reylo/register", "entry.js"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 20_000,
    env: { ...process.env, ...env }
  })

it("serves register imports from .reylo without the database in cache-only mode", async () => {
  const project = tempProject({ schemaSql: "create table numbers(n integer)" })

  try {
    writeFileSync(join(project.dir, "read.sql"), "select n from numbers")
    writeFileSync(join(project.dir, "other.sql"), "select n + 1 as m from numbers")
    writeFileSync(
      join(project.dir, "entry.js"),
      `const module = await import(process.env.QUERY)\nif (typeof module.default !== "function") process.exit(2)\n`
    )

    // CI: analysis against the database populates .reylo.
    const populated = register(project.dir, { QUERY: "./read.sql", REYLO_OFFLINE: "0" })
    assert.equal(populated.status, 0, populated.stderr)

    // Production: no database, cache only.
    rmSync(project.db)

    const cached = register(project.dir, { QUERY: "./read.sql", REYLO_OFFLINE: "1" })
    assert.equal(cached.status, 0, cached.stderr)

    const missing = register(project.dir, { QUERY: "./other.sql", REYLO_OFFLINE: "1" })
    assert.notEqual(missing.status, 0)
    assert.match(missing.stderr, /other\.sql/)
    assert.match(missing.stderr, /Cache-only analysis/)
    assert.match(missing.stderr, /\.reylo has no analysis of this statement/)
  } finally {
    await project.cleanup()
  }
})

it("never opens an analysis connection in cache-only mode", async () => {
  const { server, port, count } = await listener()
  const url = `mysql://reylo:secret@127.0.0.1:${port}/app`

  const project = tempProject({ reylo: `direct_url: ${url}\noffline: true\n` })

  try {
    const query = join(project.dir, "read.sql")
    const session = await run(Session.owned(project.dir))

    try {
      assert.equal(session.project.offline, true)

      const status = await run(session.schema)
      assert.equal(status.value, null)
      assert.match(status.error ?? "", /Cache-only analysis/)

      const emitted = await emitModule(query, "select 1 as n", session)
      assert.equal(emitted.ok, false)
      assert.equal(emitted.diagnostics[0]?.message, OFFLINE_MISS)
    } finally {
      await run(session.close)
    }

    assert.equal(count(), 0)

    // The same project with live analysis does reach the server.
    process.env.REYLO_OFFLINE = "0"
    const live = await run(Session.owned(project.dir))

    try {
      assert.equal(live.project.offline, false)
      await run(live.schema)
    } finally {
      await run(live.close)
    }

    assert.ok(count() > 0)
  } finally {
    server.close()
    await project.cleanup()
  }
})

it("reads cache-only mode from REYLO_OFFLINE over .reylo.yaml", async () => {
  const project = tempProject({ reylo: "direct_url: file:./dev.db\noffline: true\n" })

  try {
    const engine = await anyEngine(project.dir)

    delete process.env.REYLO_OFFLINE
    assert.equal(resolveProject(engine, project.dir).offline, true)

    process.env.REYLO_OFFLINE = "false"
    assert.equal(resolveProject(engine, project.dir).offline, false)

    writeFileSync(join(project.dir, ".reylo.yaml"), "direct_url: file:./dev.db\n")

    process.env.REYLO_OFFLINE = "1"
    assert.equal(resolveProject(engine, project.dir).offline, true)

    delete process.env.REYLO_OFFLINE
    assert.equal(resolveProject(engine, project.dir).offline, false)

    writeFileSync(
      join(project.dir, ".reylo.yaml"),
      "direct_url: file:./dev.db\noffline: yes please\n"
    )
    assert.match(
      resolveProject(engine, project.dir).error ?? "",
      /"offline" in \.reylo\.yaml must be a boolean/
    )
  } finally {
    await project.cleanup()
  }
})
