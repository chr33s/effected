import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Effect, Schema, SchemaTransformation, Tracer } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import * as esbuild from "esbuild"
import { contractOf, render } from "../src/emit-contract.ts"
import { FRESH_QUERY_MYSQL, FRESH_QUERY_POSTGRES } from "../src/fingerprint.ts"
import { makeQuery, QueryCacheStore } from "../src/query.ts"
import { Integer, Text } from "../src/storage.ts"

type FakeRow = { readonly id: bigint; readonly name?: string }

function fakeClient(
  rows: ReadonlyArray<FakeRow>,
  transactionService?: SqlClient.SqlClient["transactionService"]
): SqlClient.SqlClient {
  const client = {
    transactionService,
    withoutTransforms() {
      return this
    },
    unsafe: (
      _sql: string,
      _parameters?: ReadonlyArray<unknown>
    ): Effect.Effect<ReadonlyArray<FakeRow>, SqlError> => Effect.succeed(rows)
  }

  // SAFETY: makeQuery only uses `transactionService` and `withoutTransforms().unsafe`.
  return client as SqlClient.SqlClient
}

describe("startup and runtime optimizations", () => {
  it("deduplicates Postgres and MySQL fresh.query via runtime imports", () => {
    const analysis = {
      style: "named" as const,
      cardinality: "maybeOne" as const,
      rewritten: { sql: "select id from users where id = $1", order: ["id"], spans: [] },
      params: [{ name: "id", type: { kind: "integer" as const, bits: 64 } }],
      columns: [{ name: "id", type: { kind: "integer" as const, bits: 64 }, nullable: false }],
      unresolved: [],
      diagnostics: []
    }

    const pgContract = contractOf(
      "select id from users where id = :id",
      { ...analysis, fresh: { query: FRESH_QUERY_POSTGRES, rows: [["abc"]] } },
      undefined,
      "postgres",
      {}
    )
    assert.equal(pgContract.ok, true)
    const pgRendered = render("find_user.sql", pgContract.value)
    assert.match(pgRendered, /FRESH_QUERY_POSTGRES/)
    assert.match(pgRendered, /fresh: \{ query: FRESH_QUERY_POSTGRES, rows: \[\["abc"\]\] \},/)
    assert.doesNotMatch(pgRendered, /pg_class/)

    const mysqlContract = contractOf(
      "select id from users where id = :id",
      {
        ...analysis,
        rewritten: { sql: "select id from users where id = ?", order: ["id"], spans: [] },
        fresh: { query: FRESH_QUERY_MYSQL, rows: [["def"]] }
      },
      undefined,
      "mysql",
      {}
    )
    assert.equal(mysqlContract.ok, true)
    const mysqlRendered = render("find_user.sql", mysqlContract.value)
    assert.match(mysqlRendered, /FRESH_QUERY_MYSQL/)
    assert.match(mysqlRendered, /fresh: \{ query: FRESH_QUERY_MYSQL, rows: \[\["def"\]\] \},/)
    assert.doesNotMatch(mysqlRendered, /information_schema/)
  })

  it("precomputes isSingleRead at build time for reads and writes", () => {
    const readAnalysis = {
      style: "named" as const,
      cardinality: "many" as const,
      rewritten: { sql: "select id from users", order: [], spans: [] },
      params: [],
      columns: [{ name: "id", type: { kind: "integer" as const, bits: 64 }, nullable: false }],
      unresolved: [],
      diagnostics: []
    }
    const readContract = contractOf("select id from users", readAnalysis, undefined, "sqlite", {})
    assert.equal(readContract.ok, true)
    assert.match(render("list.sql", readContract.value), /isSingleRead: true,/)

    const writeAnalysis = {
      style: "named" as const,
      cardinality: "none" as const,
      rewritten: { sql: "delete from users where id = ?", order: ["id"], spans: [] },
      params: [{ name: "id", type: { kind: "integer" as const, bits: 64 } }],
      columns: [],
      unresolved: [],
      diagnostics: []
    }
    const writeContract = contractOf(
      "delete from users where id = :id",
      writeAnalysis,
      undefined,
      "sqlite",
      {}
    )
    assert.equal(writeContract.ok, true)
    assert.match(render("delete.sql", writeContract.value), /isSingleRead: false,/)
  })

  it("annotates Input, Row, DeclaredRow, and makeQuery as pure for tree-shaking", async () => {
    const contract = contractOf(
      "select id, bio from users where id = :id",
      {
        style: "named" as const,
        cardinality: "maybeOne" as const,
        rewritten: { sql: "select id, bio from users where id = ?", order: ["id"], spans: [] },
        params: [{ name: "id", type: { kind: "integer" as const, bits: 64 } }],
        columns: [
          { name: "id", type: { kind: "integer" as const, bits: 64 }, nullable: false },
          { name: "bio", type: { kind: "string" as const }, nullable: true }
        ],
        unresolved: [],
        diagnostics: []
      },
      undefined,
      "sqlite",
      {}
    )
    assert.equal(contract.ok, true)
    const rendered = render("find.sql", contract.value)

    // Bundle a consumer that imports only the default query; Input, Row, DeclaredRow must drop.
    const bundled = await esbuild.build({
      stdin: {
        contents: `import find from "./find.sql"; console.log(find);`,
        resolveDir: process.cwd(),
        sourcefile: "entry.js"
      },
      bundle: true,
      write: false,
      format: "esm",
      treeShaking: true,
      plugins: [
        {
          name: "virtual-sql",
          setup(build) {
            build.onResolve({ filter: /^\.\/find\.sql$/ }, () => ({
              path: "find.sql",
              namespace: "sql"
            }))
            build.onLoad({ filter: /.*/, namespace: "sql" }, () => ({
              contents: rendered,
              loader: "js"
            }))
            build.onResolve(
              { filter: /^(?:effect|@chr33s\/effected-reylo\/runtime)$/ },
              (args) => ({
                path: args.path,
                external: true
              })
            )
          }
        }
      ]
    })

    const output = bundled.outputFiles[0]?.text ?? ""
    assert.doesNotMatch(output, /\bDeclaredRow\b/)
    assert.doesNotMatch(output, /\bInput\b/)
    assert.doesNotMatch(output, /\bRow\b/)
    assert.match(output, /makeQuery/)
  })

  it("defers schema and codec construction until first execution and skips replaced codecs", async () => {
    let inputCalls = 0
    let rowCalls = 0
    let customRowCalls = 0

    const base = makeQuery({
      name: "lazy_query",
      identity: "lazy-1",
      sql: "select id, name from users where id = ?",
      sqlHash: "sql-hash",
      contractHash: "contract-hash",
      cardinality: "one",
      order: ["id"],
      dialect: "sqlite",
      isSingleRead: true,
      input: () => {
        inputCalls++
        return Schema.Struct({ id: Integer })
      },
      row: () => {
        rowCalls++
        return Schema.Struct({ id: Integer, name: Text })
      }
    })

    // Neither thunk runs at makeQuery time.
    assert.equal(inputCalls, 0)
    assert.equal(rowCalls, 0)

    const UpperText = Text.pipe(
      Schema.decodeTo(
        Schema.String,
        SchemaTransformation.transform({
          decode: (s) => {
            customRowCalls++
            return s.toUpperCase()
          },
          encode: (s) => s
        })
      )
    )

    const replaced = base.withCodecs({
      row: Schema.Struct({ id: Integer, name: UpperText })
    })

    // withCodecs does not force the base query's thunks either.
    assert.equal(inputCalls, 0)
    assert.equal(rowCalls, 0)

    const client = fakeClient([{ id: 1n, name: "ada" }])
    const result = await Effect.runPromise(
      replaced({ id: 1n }).pipe(Effect.provideService(SqlClient.SqlClient, client))
    )

    assert.deepEqual(result, { id: 1n, name: "ADA" })
    // Base row thunk was never invoked because withCodecs replaced it before first execution.
    assert.equal(inputCalls, 1)
    assert.equal(rowCalls, 0)
    assert.equal(customRowCalls, 1)

    // Subsequent calls and withCache reuse the memoized schema without calling the thunk again.
    const store = await Effect.runPromise(QueryCacheStore.make())
    const cached = base.withCache(store)
    assert.equal(rowCalls, 0)

    const first = await Effect.runPromise(
      cached({ id: 1n }).pipe(Effect.provideService(SqlClient.SqlClient, client))
    )
    const second = await Effect.runPromise(
      cached({ id: 1n }).pipe(Effect.provideService(SqlClient.SqlClient, client))
    )
    assert.deepEqual(first, { id: 1n, name: "ada" })
    assert.deepEqual(second, { id: 1n, name: "ada" })
    assert.equal(inputCalls, 1)
    assert.equal(rowCalls, 1)
  })

  it("emits tracing spans without capturing stack traces", async () => {
    const spans: Array<string> = []
    const baseTracer = Tracer.make({
      span(options) {
        spans.push(options.name)
        return Tracer.nativeTracer.span(options)
      }
    })

    // Track stack-trace limit mutations used by Effect.fn / Effect.withSpan stack capture.
    const descriptor = Object.getOwnPropertyDescriptor(Error, "stackTraceLimit")
    let limitWrites = 0
    let limitValue = Error.stackTraceLimit

    Object.defineProperty(Error, "stackTraceLimit", {
      configurable: true,
      get: () => limitValue,
      set: (next: number) => {
        limitWrites++
        limitValue = next
      }
    })

    try {
      const query = makeQuery({
        name: "traced_query",
        identity: "traced-1",
        sql: "select id from users",
        sqlHash: "sql-hash",
        contractHash: "contract-hash",
        cardinality: "one",
        order: [],
        dialect: "sqlite",
        isSingleRead: true,
        input: () => Schema.Struct({}),
        row: () => Schema.Struct({ id: Integer })
      })

      assert.equal(limitWrites, 0)

      const client = fakeClient([{ id: 42n }])
      const row = await Effect.runPromise(
        query({}).pipe(
          Effect.provideService(SqlClient.SqlClient, client),
          Effect.provideService(Tracer.Tracer, baseTracer)
        )
      )

      assert.deepEqual(row, { id: 42n })
      assert.ok(spans.includes("traced_query"))
      assert.equal(limitWrites, 0)
    } finally {
      if (descriptor !== undefined) {
        Object.defineProperty(Error, "stackTraceLimit", descriptor)
      }
    }
  })
})
