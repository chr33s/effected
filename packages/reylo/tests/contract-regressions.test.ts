import assert from "node:assert/strict"
import { join } from "node:path"
import { after, it } from "node:test"
import { Effect, Schema } from "effect"
import type { Session } from "../src/analysis.ts"
import { emitContext, schemaOf } from "./printed-map.ts"
import type { Analysis, EngineType } from "../src/reylo.ts"
import { emitModule, loadModule, sessionFor, tempProject } from "./helpers.ts"
import type { Project } from "./helpers.ts"

const projects: Array<Project> = []

after(async () => {
  for (const project of projects) {
    await project.cleanup()
  }
})

async function emitAnalysis(analysis: Analysis) {
  const project = tempProject()
  projects.push(project)
  const base = await sessionFor(project.dir)

  const session: Session = {
    ...base,
    project: { ...base.project, dialect: "mysql" },
    lex: (sql) => base.lex(sql),
    recheck: Effect.succeed(false),
    analyze: () => Effect.succeed({ ok: true, analysis, source: "database", entry: "fixture" })
  }

  const emitted = await emitModule(join(project.dir, "query.sql"), analysis.rewritten.sql, session)

  return { project, emitted }
}

function analysis(over: Partial<Analysis> = {}): Analysis {
  return {
    kind: "select",
    params: [],
    columns: [],
    cardinality: "one",
    rewritten: { sql: "select 1", order: [], spans: [] },
    style: "none",
    diagnostics: [],
    unresolved: [],
    ...over
  }
}

it("decodes MySQL JSON object fields separately from native columns", async () => {
  const fields: ReadonlyArray<{ readonly name: string; readonly type: EngineType }> = [
    { name: "date", type: { kind: "date" } },
    { name: "datetime", type: { kind: "datetime", tick: "PT0.000001S" } },
    { name: "timestamp", type: { kind: "instant", tick: "PT0.000001S" } },
    { name: "numeric", type: { kind: "decimal" } },
    { name: "decimal", type: { kind: "decimal" } },
    { name: "bigint", type: { kind: "integer", bits: 64 } }
  ]

  const analyzed = analysis({
    columns: [
      ...fields.map((field) => ({ name: field.name, type: field.type })),
      {
        name: "json",
        type: {
          kind: "json",
          content: {
            type: {
              kind: "struct",
              fields: [
                ...fields,
                {
                  name: "nested",
                  type: { kind: "struct", fields },
                  nullable: true
                }
              ]
            }
          }
        }
      }
    ]
  })

  const { project, emitted } = await emitAnalysis(analyzed)
  assert.equal(emitted.ok, true, JSON.stringify(emitted.diagnostics))
  const loaded = await loadModule(project.dir, emitted.code)

  const json = {
    date: "2026-10-24",
    datetime: "2026-10-24 12:34:56",
    timestamp: "2026-10-24 12:34:56",
    numeric: 1.25,
    decimal: 2.5,
    bigint: 42
  }

  const native = {
    date: new Date("2026-10-24"),
    datetime: new Date("2026-10-24T12:34:56Z"),
    timestamp: new Date("2026-10-24T12:34:56Z"),
    numeric: "1.25",
    decimal: "2.5",
    bigint: "42"
  }

  const row = { ...native, json: { ...json, nested: json } }
  assert.deepEqual(Schema.decodeUnknownSync(loaded.Row)(row), { ...row, bigint: 42n })
  assert.deepEqual(
    Schema.decodeUnknownSync(loaded.Row)({ ...row, json: { ...json, nested: null } }),
    { ...row, bigint: 42n, json: { ...json, nested: null } }
  )
})

it("rejects MySQL row and rows inserts that require optional-column omission", async () => {
  for (const one of [true, false]) {
    for (const optional of [true, false]) {
      const rowStruct: EngineType = {
        kind: "struct",
        fields: [
          optional
            ? { name: "n", type: { kind: "integer", bits: 32 }, optional: true }
            : { name: "n", type: { kind: "integer", bits: 32 } }
        ]
      }

      const analyzed = analysis({
        kind: "insert",
        cardinality: "none",
        rewritten: {
          sql: "insert into t (n) select n from JSON_TABLE(?, '$[*]' columns(n int path '$.n')) as r",
          order: ["rows"],
          spans: []
        },
        params: [
          {
            name: "rows",
            type: one ? rowStruct : { kind: "array", element: { type: rowStruct } }
          }
        ],
        structured: [
          {
            name: "rows",
            lists: [
              { start: 15, end: 16, entries: ["n"] },
              { start: 25, end: 26, entries: ["n"] }
            ]
          }
        ]
      })

      const { emitted } = await emitAnalysis(analyzed)
      assert.equal(emitted.ok, !optional)

      if (optional) {
        assert.match(emitted.diagnostics[0]?.message ?? "", /preserve database defaults/)
        assert.doesNotMatch(emitted.code, /makeQuery/)
      }
    }
  }
})

it("distinguishes nullable and non-null array elements for results and inputs", () => {
  for (const role of ["column", "parameter"] as const) {
    for (const nullable of [undefined, true as const]) {
      const mapped = schemaOf(
        {
          kind: "array",
          element:
            nullable === undefined
              ? { type: { kind: "integer", bits: 32 } }
              : { type: { kind: "integer", bits: 32 }, nullable }
        },
        false,
        emitContext({ dialect: "postgres", role })
      )

      assert.equal(mapped.ok, true)

      assert.equal(
        mapped.ok && mapped.expr,
        nullable === true ? "Schema.Array(Schema.NullOr(Schema.Int))" : "Schema.Array(Schema.Int)"
      )
    }
  }
})
