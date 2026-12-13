import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { after, it } from "node:test"
import { PGlite } from "@electric-sql/pglite"
import { Data, Effect, Result, Schema, Stream } from "effect"
import * as PgClient from "@effect/sql-pg/PgClient"
import * as Reactivity from "effect/reactivity/Reactivity"
import type * as SqlConnection from "effect/sql/SqlConnection"
import * as SqlClient from "effect/sql/SqlClient"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import { parseRepeatedSql, repeatedLocation, repeatedSamples } from "../src/repeated-sql.ts"
import { statementCompiler } from "../src/statement-program.ts"
import { QueryCache, QueryCacheStore } from "../src/query.ts"
import type { SqlQuery } from "../src/query.ts"
import { emitModule, loadModule, tempProject, provideDb } from "./helpers.ts"
import type { Project } from "./helpers.ts"

const cases = Data.taggedEnum<AllFilters>()

const projects: Array<Project> = []

after(async () => {
  for (const project of projects) {
    await project.cleanup()
  }
})

const schema =
  "create table items (id int primary key, label text not null, score double precision not null);"

const source = `select id, label from items where /* @repeat filters:predicates AND */ order by id;
/* @case predicates.eq */ label = :value /* @endcase */
/* @case predicates.gte */ score >= :value /* @endcase */
/* @case predicates.lte */ score <= :value /* @endcase */
/* @case predicates.any */ /* @repeat values:choices OR */ /* @endcase */
/* @case choices.label */ label = :value /* @endcase */`

function parse(sql = source) {
  const parsed = parseRepeatedSql(sql)
  assert.ok(parsed.ok)
  assert.ok(parsed.value)

  return parsed.value
}

it("expands arbitrary expression lists using bound values, including nested empty identities", () => {
  const compile = statementCompiler(parse().program)
  const injection = "x'); drop table items; --"

  const actual = compile({
    filters: [
      cases.eq({ value: injection }),
      cases.any({
        values: [cases.label({ value: "Ada" }), cases.label({ value: "Bob" })]
      })
    ]
  })

  assert.deepEqual(actual.parameters, [injection, "Ada", "Bob"])
  assert.ok(!actual.text.includes(injection))
  assert.match(actual.text, /label = \$1/)
  assert.match(actual.text, /label = \$3/)
  assert.match(compile({ filters: [] }).text, /where \(TRUE/u)
  assert.match(compile({ filters: [cases.any({ values: [] })] }).text, /FALSE/u)
  assert.throws(
    () => compile({ filters: [cases.rawSql({ value: "1=1" })] }),
    /Unknown checked expression case/
  )
})

it("ignores directive-looking SQL literals and remaps multibyte source diagnostics", () => {
  assert.deepEqual(parseRepeatedSql("select '/* @repeat x:y AND */'"), {
    ok: true,
    value: undefined
  })
  const sql = "-- ☃\n" + source
  const parsed = parse(sql)
  const samples = repeatedSamples(parsed)
  assert.ok(samples.ok)
  const sample = samples.samples[1]
  assert.ok(sample)
  const binding = sample.bindings[0]
  assert.ok(binding)
  const offset = Buffer.byteLength(sample.sql.slice(0, sample.sql.indexOf(`:${binding.alias}`)))
  assert.equal(
    repeatedLocation(sample, { message: "test", start: offset, length: 1, code: 30 }).start,
    Buffer.byteLength(sql.slice(0, sql.indexOf(":value")))
  )
})

for (const [name, sql] of [
  ["unknown group", "select 1 where /* @repeat filters:missing AND */"],
  ["duplicate case", source + "\n/* @case predicates.eq */ TRUE /* @endcase */"],
  [
    "recursive group",
    "select 1 where /* @repeat filters:p AND */ /* @case p.loop */ /* @repeat xs:p OR */ /* @endcase */"
  ],
  [
    "unbalanced expression",
    "select 1 where /* @repeat filters:p AND */ /* @case p.bad */ TRUE) /* @endcase */"
  ],
  [
    "statement in expression",
    "select 1 where /* @repeat filters:p AND */ /* @case p.bad */ TRUE; select 2 /* @endcase */"
  ],
  [
    "multiple root statements",
    "select 1; select 2 where /* @repeat filters:p AND */ /* @case p.good */ TRUE /* @endcase */"
  ],
  [
    "scalar/list collision",
    "select :filters::text where /* @repeat filters:p AND */ /* @case p.good */ TRUE /* @endcase */"
  ],
  [
    "tag collision",
    "select 1 where /* @repeat filters:p AND */ /* @case p.bad */ :_tag::boolean /* @endcase */"
  ]
] as const) {
  it(`rejects ${name}`, () => {
    assert.equal(parseRepeatedSql(sql).ok, false)
  })
}

async function project() {
  const project = tempProject({
    reylo:
      "schema:\n  - schema.sql\ndirect_url: postgres://localhost/app\npostgres_numbers: number\nretry_reads: false\n"
  })

  projects.push(project)
  writeFileSync(join(project.dir, "schema.sql"), schema)

  return project
}

type Filter =
  | { readonly _tag: "eq"; readonly value: string }
  | { readonly _tag: "gte"; readonly value: number }
  | {
      readonly _tag: "any"
      readonly values: ReadonlyArray<{ readonly _tag: "label"; readonly value: string }>
    }

type AllFilters =
  | Filter
  | { readonly _tag: "lte"; readonly value: number }
  | { readonly _tag: "sql"; readonly value: string }
  | { readonly _tag: "rawSql"; readonly value: string }
  | { readonly _tag: "label"; readonly value: string }

type Input = {
  readonly filters: ReadonlyArray<Filter | { readonly _tag: "lte"; readonly value: number }>
}

type Row = { readonly id: number; readonly label: string }

it("checks every branch, executes varying shapes, isolates caches, and pages by actual binding arity", async () => {
  const fixture = await project()
  const emitted = await emitModule(join(fixture.dir, "items.sql"), source)
  assert.equal(emitted.ok, true, JSON.stringify(emitted.diagnostics))
  assert.match(emitted.code, /program:/)
  assert.match(emitted.code, /Schema.Union/)
  const loaded = await loadModule(fixture.dir, emitted.code)
  // SAFETY: emitted code exports the query checked against this fixture schema.
  const query = loaded.default as SqlQuery<Input, ReadonlyArray<Row>, Row, "many">
  const database = await PGlite.create()
  const seen: Array<{ text: string; params: ReadonlyArray<unknown> }> = []
  const cache = Effect.runSync(QueryCacheStore.make())

  const execute = (text: string, params: ReadonlyArray<unknown>) => {
    seen.push({ text, params })

    return Effect.tryPromise({
      try: () => database.query<{ readonly [column: string]: string | number }>(text, [...params]),
      catch: (cause) => new SqlError({ reason: new UnknownError({ cause }) })
    })
  }

  const rows = (text: string, params: ReadonlyArray<unknown>) =>
    Effect.map(execute(text, params), (result) => result.rows)

  const values = (text: string, params: ReadonlyArray<unknown>) =>
    Effect.map(rows(text, params), (rows) => rows.map(Object.values))

  const connection: SqlConnection.Connection = {
    execute: rows,
    executeUnprepared: rows,
    executeRaw: execute,
    executeStream: (text, params) => Stream.fromIterableEffect(rows(text, params)),
    executeValues: values,
    executeValuesUnprepared: values
  }

  const client = await Effect.runPromise(
    SqlClient.make({
      acquirer: Effect.succeed(connection),
      compiler: PgClient.makeCompiler(),
      driver: "pglite-test",
      spanAttributes: []
    }).pipe(Effect.provide(Reactivity.layer))
  )

  const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provideService(SqlClient.SqlClient, client),
        Effect.provideService(QueryCache, cache)
      )
    )

  try {
    await database.exec(schema + "insert into items values (1,'Ada',1),(2,'Bob',2),(3,'Ada',3);")
    assert.deepEqual(await run(query({ filters: [] })), [
      { id: 1, label: "Ada" },
      { id: 2, label: "Bob" },
      { id: 3, label: "Ada" }
    ])
    assert.deepEqual(await run(query({ filters: [cases.eq({ value: "Ada" })] })), [
      { id: 1, label: "Ada" },
      { id: 3, label: "Ada" }
    ])
    assert.deepEqual(await run(query({ filters: [cases.gte({ value: 2 })] })), [
      { id: 2, label: "Bob" },
      { id: 3, label: "Ada" }
    ])
    assert.deepEqual(await run(query({ filters: [cases.lte({ value: 2 })] })), [
      { id: 1, label: "Ada" },
      { id: 2, label: "Bob" }
    ])

    const nested: Input = {
      filters: [
        cases.gte({ value: 2 }),
        cases.any({
          values: [cases.label({ value: "Ada" }), cases.label({ value: "Bob" })]
        })
      ]
    }

    const expected = [
      { id: 2, label: "Bob" },
      { id: 3, label: "Ada" }
    ]

    assert.deepEqual(await run(query(nested)), expected)
    assert.deepEqual(await run(Stream.runCollect(query.stream(nested, { chunkSize: 1 }))), expected)
    assert.ok(seen.some((statement) => statement.text.includes("limit $4 offset $5")))
    const prepared = await run(query.batch(nested)["~@chr33s/effected-reylo/BatchQuery"].prepare)
    assert.deepEqual(await run(prepared.decode(await run(prepared.statement))), expected)
    const invalid = query.withCodecs({ input: Schema.Unknown })
    const count = seen.length
    assert.equal(
      Result.isFailure(
        await run(Effect.result(invalid({ filters: [cases.sql({ value: "TRUE" })] })))
      ),
      true
    )
    assert.equal(seen.length, count)
    await run(query({ filters: [cases.eq({ value: "Ada" })] }))
    assert.equal(seen.length, count)
    await database.exec("alter table items drop column score")
    writeFileSync(
      join(fixture.dir, "schema.sql"),
      "create table items(id int primary key, label text not null);"
    )
    const broken = await emitModule(join(fixture.dir, "items.sql"), source)
    assert.equal(broken.ok, false)
    assert.ok(broken.diagnostics.some((diagnostic) => /score/.test(diagnostic.message)))
  } finally {
    await database.close()
  }
})

it("refuses an invalid branch even when other branches and the empty predicate compile", async () => {
  const fixture = await project()

  const emitted = await emitModule(
    join(fixture.dir, "bad.sql"),
    source.replace("score >= :value", "missing >= :value")
  )

  assert.equal(emitted.ok, false)
  assert.ok(emitted.diagnostics.some((diagnostic) => /missing/.test(diagnostic.message)))
})

it("rejects non-boolean cases and incompatible reused parameter contexts", async () => {
  const fixture = await project()

  for (const expression of ["score + :value", "(label = :value OR score = :value)"]) {
    const sql = `select id from items where /* @repeat filters:p AND */ /* @case p.invalid */ ${expression} /* @endcase */`
    const emitted = await emitModule(join(fixture.dir, "invalid.sql"), sql)
    assert.equal(emitted.ok, false, expression)
  }
})

it("rebinds root parameters and preserves casts and literal colon text", () => {
  const parsed =
    parse(`select :value::text, ':literal' where /* @repeat filters:p OR */ or :value::text = 'fallback';
  /* @case p.eq */ :value::text = 'x' /* @endcase */`)

  const actual = statementCompiler(parsed.program)({
    value: "root",
    filters: [cases.eq({ value: "local" }), cases.eq({ value: "other" })]
  })

  assert.deepEqual(actual.parameters, ["root", "local", "other", "root"])
  assert.match(actual.text, /\$1::text, ':literal'/)
  assert.match(actual.text, /\$4::text/)
})

it("does not interpret repeated directives inside other dialects' quoted SQL", () => {
  assert.deepEqual(parseRepeatedSql("select [/* @repeat xs:p AND */]", "sqlite"), {
    ok: true,
    value: undefined
  })
  assert.deepEqual(parseRepeatedSql(String.raw`select 'a\'/* @repeat xs:p AND */'`, "mysql"), {
    ok: true,
    value: undefined
  })
})

it("checks and executes SQLite expression programs with positional bindings, cache isolation, streams and caller rollback", async () => {
  const fixture = tempProject({
    schemaSql: schema + "insert into items values(1,'Ada',1),(2,'Bob',2),(3,'Ada',3);",
    reylo: "direct_url: file:./dev.db\nintegers: number\nretry_reads: false\n"
  })

  projects.push(fixture)
  const emitted = await emitModule(join(fixture.dir, "items.sql"), source)
  assert.ok(emitted.ok, JSON.stringify(emitted.diagnostics))
  assert.match(emitted.code, /dialect: "sqlite"/)
  const loaded = await loadModule(fixture.dir, emitted.code)
  // SAFETY: this emitted query was analyzed against this fixture's SQLite schema.
  const query = loaded.default as SqlQuery<Input, ReadonlyArray<Row>, Row, "many">
  const cache = Effect.runSync(QueryCacheStore.make())
  await Effect.runPromise(
    provideDb(
      fixture.db,
      Effect.gen(function* () {
        assert.deepEqual(yield* query({ filters: [] }), [
          { id: 1, label: "Ada" },
          { id: 2, label: "Bob" },
          { id: 3, label: "Ada" }
        ])
        assert.deepEqual(yield* query({ filters: [cases.eq({ value: "Ada" })] }), [
          { id: 1, label: "Ada" },
          { id: 3, label: "Ada" }
        ])
        assert.deepEqual(yield* query({ filters: [cases.eq({ value: "Bob" })] }), [
          { id: 2, label: "Bob" }
        ])
        assert.deepEqual(yield* query({ filters: [cases.any({ values: [] })] }), [])
        assert.deepEqual(
          yield* query({
            filters: [
              cases.any({ values: [cases.label({ value: "Ada" }), cases.label({ value: "Bob" })] }),
              cases.gte({ value: 2 })
            ]
          }),
          [
            { id: 2, label: "Bob" },
            { id: 3, label: "Ada" }
          ]
        )
        assert.deepEqual(
          yield* query({ filters: [cases.eq({ value: "x'); drop table items; --" })] }),
          []
        )

        const streamed = yield* Stream.runCollect(
          query.stream({ filters: [cases.eq({ value: "Ada" })] }, { chunkSize: 1 })
        )

        assert.deepEqual(
          [...streamed],
          [
            { id: 1, label: "Ada" },
            { id: 3, label: "Ada" }
          ]
        )
        const sql = yield* SqlClient.SqlClient
        yield* Effect.result(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`insert into items values(4,'Ada',4)`
              assert.equal((yield* query({ filters: [cases.eq({ value: "Ada" })] })).length, 3)

              return yield* Effect.fail("rollback")
            })
          )
        )
        assert.equal((yield* query({ filters: [cases.eq({ value: "Ada" })] })).length, 2)
      }).pipe(Effect.provideService(QueryCache, cache))
    )
  )
  const bad = source.replace("score >= :value", "missing >= :value")
  const rejected = await emitModule(join(fixture.dir, "bad.sql"), bad)
  assert.equal(rejected.ok, false)
  assert.ok(rejected.diagnostics.some((d) => d.start >= bad.indexOf("/* @case predicates.gte */")))
})

it("rejects untracked positional SQLite parameters even when expression cases bind no values", async () => {
  const fixture = tempProject({
    schemaSql: schema,
    reylo: "direct_url: file:./dev.db\nintegers: number\n"
  })

  projects.push(fixture)

  for (const parameter of ["?", "?1", "$value", "@value"]) {
    const sql = `select id from items where /* @repeat filters:p AND */ and label = ${parameter};
/* @case p.visible */ score is not null /* @endcase */`

    const emitted = await emitModule(join(fixture.dir, "positional.sql"), sql)

    assert.equal(emitted.ok, false, parameter)
  }

  const literal = await emitModule(
    join(fixture.dir, "literal.sql"),
    `select id from items where /* @repeat filters:p AND */ and label = '?';
/* @case p.visible */ score is not null /* @endcase */`
  )

  assert.ok(literal.ok, JSON.stringify(literal.diagnostics))
})
