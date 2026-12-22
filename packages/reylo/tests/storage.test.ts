// `Real` deliberately admits infinities and NaN.
// @effect-diagnostics schemaNumber:off
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Effect, Exit, Schema } from "effect"
import {
  Bool,
  INT64_MAX,
  INT64_MIN,
  Instant,
  Integer,
  Json,
  JsonInteger,
  MysqlBigInt,
  Numeric,
  PostgresBytea,
  PostgresTime,
  Real,
  SafeBlob,
  SafeDynamic,
  SafeInteger,
  SafeNumeric,
  SafeReal
} from "../src/storage.ts"
import { applyCast, emitContext, schemaOf, storageOf } from "./printed-map.ts"
import type { JsonSchema } from "../src/reylo.ts"

function jsonSchemaResult(schema: JsonSchema) {
  if (schema === true) {
    return schemaOf({ kind: "json", schema: { $schema: JSON_SCHEMA_DRAFT } }, false)
  }

  if (schema === false) {
    return schemaOf({ kind: "json", schema: { $schema: JSON_SCHEMA_DRAFT, not: {} } }, false)
  }

  return schemaOf(jsonSchemaType(schema), false)
}

const JSON_SCHEMA_DRAFT = "https://json-schema.org/draft/2020-12/schema"

const jsonSchemaType = (schema: Exclude<JsonSchema, boolean>) => ({
  kind: "json" as const,
  schema: { $schema: JSON_SCHEMA_DRAFT, ...schema }
})

describe("storage mapping", () => {
  it("binds PostgreSQL tuple cursors as text without claiming binary tid result support", () => {
    assert.deepEqual(
      schemaOf(
        { kind: "opaque", label: "tid" },
        false,
        emitContext({ dialect: "postgres", role: "parameter" })
      ),
      { ok: true, expr: "Text", bindings: ["Text"] }
    )
    assert.equal(
      schemaOf(
        { kind: "opaque", label: "tid" },
        false,
        emitContext({ dialect: "postgres", role: "column" })
      ).ok,
      false
    )
  })
  it("rejects invalid time fields instead of normalizing them", () => {
    for (const value of ["00:99:00", "00:00:99", "24:00:00.000001", "25:00:00", "00:00:00\n"]) {
      assert.throws(() => Schema.decodeSync(PostgresTime)(value))
    }

    for (const value of ["00:00:00", "23:59:59.999999", "24:00:00"]) {
      assert.equal(Schema.encodeSync(PostgresTime)(Schema.decodeSync(PostgresTime)(value)), value)
    }

    // Malformed text is a shape failure; a well-formed clock past midnight is a range failure.
    const malformed = Effect.runSync(Effect.flip(Schema.decodeEffect(PostgresTime)("garbage")))
    assert.match(String(malformed), /a Postgres time HH:MM:SS\[\.ffffff\]/u)
    const late = Effect.runSync(Effect.flip(Schema.decodeEffect(PostgresTime)("25:00:00")))
    assert.match(String(late), /between 0n and 86400000000n/u)
  })

  it("does not resolve cast or parameter codecs through Object.prototype", () => {
    const mapped = { ok: true as const, expr: "Text", bindings: ["Text"] }

    for (const dialect of ["sqlite", "postgres", "mysql"] as const) {
      for (const label of ["constructor", "toString", "__proto__"]) {
        assert.deepEqual(applyCast(mapped, label, false, dialect), mapped)
        assert.equal(
          schemaOf({ kind: "opaque", label }, false, emitContext({ dialect, role: "parameter" }))
            .ok,
          false
        )
      }
    }
  })

  it("encodes JSON bytea as PostgreSQL hex text without changing native binary codecs", () => {
    for (const bytes of [new Uint8Array(), new Uint8Array([0, 65, 66, 92, 128, 255])]) {
      const encoded = Schema.encodeSync(PostgresBytea)(bytes)
      assert.equal(encoded, `\\x${Buffer.from(bytes).toString("hex")}`)
      assert.deepEqual(Schema.decodeSync(PostgresBytea)(encoded), bytes)
    }

    for (const invalid of ["4142", String.raw`\x0`, String.raw`\xgg`, "\\x41\n"]) {
      assert.throws(() => Schema.decodeSync(PostgresBytea)(invalid))
    }

    for (const role of ["column", "parameter"] as const) {
      for (const insideJson of [true, false]) {
        const mapped = schemaOf(
          { kind: "bytes" },
          false,
          emitContext({ dialect: "postgres", role, insideJson })
        )

        assert.equal(
          mapped.ok && mapped.expr,
          insideJson ? (role === "parameter" ? "PostgresBytea" : "Text") : "Blob"
        )
      }
    }
  })

  it("maps established storage classes and rejects structured results", () => {
    assert.deepEqual(storageOf({ kind: "integer", bits: 64 }), {
      ok: true,
      storage: "integer"
    })
    assert.deepEqual(storageOf({ kind: "integer", bits: 32 }), { ok: true, storage: "integer" })
    assert.deepEqual(storageOf({ kind: "float", exponent_bits: 11, mantissa_bits: 52 }), {
      ok: true,
      storage: "real"
    })
    assert.deepEqual(storageOf({ kind: "string" }), { ok: true, storage: "text" })
    assert.deepEqual(storageOf({ kind: "bytes" }), { ok: true, storage: "blob" })
    assert.deepEqual(storageOf({ kind: "decimal" }), {
      ok: true,
      storage: "numeric"
    })
    assert.deepEqual(storageOf({ kind: "boolean" }), { ok: true, storage: "bool" })
    assert.deepEqual(storageOf({ kind: "date" }), { ok: true, storage: "instant" })
    assert.deepEqual(
      storageOf({
        kind: "union",
        members: [
          { kind: "integer", bits: 64 },
          { kind: "float", exponent_bits: 11, mantissa_bits: 52 }
        ]
      }),
      { ok: true, storage: "integerOrReal" }
    )
    assert.deepEqual(storageOf({ kind: "unknown" }), { ok: true, storage: "dynamic" })
    assert.equal(storageOf({ kind: "array", element: { type: { kind: "unknown" } } }).ok, false)

    const json = schemaOf(
      jsonSchemaType({
        type: "array",
        items: false,
        prefixItems: [{ type: "integer" }, { type: "integer" }]
      }),
      false
    )

    assert.equal(json.ok, true)

    if (json.ok) {
      assert.equal(json.expr, "Json(Schema.Tuple([JsonInteger, JsonInteger]))")
    }

    const object = schemaOf(
      {
        kind: "json",
        content: {
          type: {
            kind: "struct",
            fields: [{ name: "a", type: { kind: "integer", bits: 64 } }]
          }
        }
      },
      false
    )

    assert.equal(object.ok, true)

    if (object.ok) {
      assert.equal(object.expr, "Json(Schema.Struct({ a: JsonInteger }))")
    }

    const enumMapping = schemaOf(
      {
        kind: "enum",
        label: "color",
        type: { kind: "string" },
        values: [{ value: "red" }, { value: "blue" }]
      },
      true
    )

    assert.equal(enumMapping.ok, true)

    if (enumMapping.ok) {
      assert.equal(enumMapping.expr, 'Schema.NullOr(Schema.Literals(["red", "blue"]))')
    }
    assert.deepEqual(
      schemaOf({ kind: "enum", label: "empty", type: { kind: "string" }, values: [] }, false),
      {
        ok: false,
        reason: "the enum has no labels"
      }
    )
    assert.equal(
      schemaOf({ kind: "range", subtype: { kind: "integer", bits: 32 } }, false).ok,
      false
    )

    // Reylo Type Defs 0.12: one constant is a `literal`; `never`, `ref` and pattern fields are new.
    const literal = schemaOf({ kind: "literal", type: { kind: "string" }, value: "user" }, false)

    assert.equal(literal.ok && literal.expr, 'Schema.Literals(["user"])')
    assert.deepEqual(schemaOf({ kind: "never" }, false), {
      ok: false,
      reason: "the type holds no value"
    })
    assert.equal(schemaOf({ kind: "ref", ref: "#/types/role" }, false).ok, false)
    assert.deepEqual(
      schemaOf(
        { kind: "struct", fields: [{ pattern: "^x-", type: { kind: "string" } }] },
        false,
        emitContext({ dialect: "postgres", role: "column", insideJson: true })
      ),
      { ok: false, reason: "open JSON objects have no representation" }
    )

    // An integer of no stated width is any whole number: it takes the 64-bit path.
    const wide = schemaOf(
      { kind: "integer" },
      false,
      emitContext({ dialect: "postgres", role: "parameter" })
    )

    assert.equal(wide.ok && wide.expr, "Integer")
  })

  it("emits every representable JSON schema shape and names the ones it cannot", () => {
    const json = jsonSchemaResult

    const accepted: Array<[JsonSchema, string]> = [
      [{ type: "string" }, "Json(Text)"],
      [{ type: "number" }, "Json(Real)"],
      [{ type: "boolean" }, "Json(Schema.Boolean)"],
      [{ type: "null" }, "Json(Schema.Null)"],
      [{}, "Json(Schema.Unknown)"],
      [{ type: ["string", "null"] }, "Json(Schema.Union([Text, Schema.Null]))"],
      [{ type: ["string"] }, "Json(Text)"],
      [
        { anyOf: [{ type: "integer" }, { type: "string" }] },
        "Json(Schema.Union([JsonInteger, Text]))"
      ],
      [{ enum: ["a", 1, true, null] }, 'Json(Schema.NullOr(Schema.Literals(["a", 1, true])))'],
      [{ type: "array", items: { type: "integer" } }, "Json(Schema.Array(JsonInteger))"],
      [
        {
          type: "object",
          properties: { id: { type: "integer" }, tag: { type: "string" } },
          required: ["id"],
          additionalProperties: false
        },
        "Json(Schema.Struct({ id: JsonInteger, tag: Schema.optionalKey(Text) }))"
      ],
      // `properties` alone implies an object.
      [
        { properties: { n: { type: "number" } } },
        "Json(Schema.Struct({ n: Schema.optionalKey(Real) }))"
      ]
    ]

    for (const [schema, expr] of accepted) {
      const mapped = json(schema)
      assert.equal(mapped.ok, true, JSON.stringify(schema))

      if (mapped.ok) {
        assert.equal(mapped.expr, expr, JSON.stringify(schema))
      }
    }

    const rejected: Array<[JsonSchema, RegExp]> = [
      [{ anyOf: [] }, /union has no members/u],
      [{ enum: [] }, /enum has no representable members/u],
      [{ enum: [{ nested: true }] }, /enum has no representable members/u],
      [{ type: "array" }, /no item schema/u],
      [
        { type: "array", items: { type: "integer" }, prefixItems: [{ type: "string" }] },
        /prefix and additional items/u
      ],
      [{ type: "object" }, /no properties/u],
      [{ type: "object", properties: {}, additionalProperties: true }, /open JSON objects/u],
      [{ type: "object", properties: { bad: false } }, /admits no value/u],
      [{ type: "date" }, /`date` has no representation/u],
      [{ type: 7 }, /type is not a string/u]
    ]

    for (const [schema, reason] of rejected) {
      const mapped = json(schema)
      assert.equal(mapped.ok, false, JSON.stringify(schema))

      if (!mapped.ok) {
        assert.match(mapped.reason, reason, JSON.stringify(schema))
      }
    }

    // A boolean schema admits everything or nothing; a Postgres `json` column with no schema is unknown.
    assert.deepEqual(json(true), {
      ok: true,
      expr: "Json(Schema.Unknown)",
      bindings: ["Json"]
    })
    assert.equal(json(false).ok, false)
    assert.deepEqual(schemaOf({ kind: "json" }, false, emitContext({ dialect: "postgres" })), {
      ok: true,
      expr: "Schema.Unknown",
      bindings: []
    })
  })

  it("names the SQLite type it cannot store and combines union scalars by affinity", () => {
    assert.equal(storageOf({ kind: "geometry" }).ok, false)
    assert.deepEqual(storageOf({ kind: "union", members: [] }), {
      ok: false,
      reason: "the analyzer reported an empty union"
    })
    assert.deepEqual(
      storageOf({ kind: "union", members: [{ kind: "integer", bits: 64 }, { kind: "string" }] }),
      { ok: true, storage: "numeric" }
    )
    assert.deepEqual(
      storageOf({ kind: "union", members: [{ kind: "string" }, { kind: "bytes" }] }),
      {
        ok: true,
        storage: "dynamic"
      }
    )
    assert.equal(
      storageOf({ kind: "union", members: [{ kind: "boolean" }, { kind: "string" }] }).ok,
      false
    )

    // A Postgres column typed as one of several scalars becomes a union of their codecs.
    const either = schemaOf(
      { kind: "union", members: [{ kind: "integer", bits: 32 }, { kind: "string" }] },
      false,
      emitContext({ dialect: "postgres" })
    )

    assert.deepEqual(either, {
      ok: true,
      expr: "Schema.Union([Schema.Int, Text])",
      bindings: ["Text"]
    })
  })

  it("accepts the full signed 64-bit range and rejects a number or an out-of-range bigint", async () => {
    assert.equal(Effect.runSync(Schema.encodeEffect(Integer)(INT64_MIN)), INT64_MIN)
    assert.equal(Effect.runSync(Schema.encodeEffect(Integer)(INT64_MAX)), INT64_MAX)

    const tooWide = await Effect.runPromise(
      Effect.flip(Schema.encodeEffect(Integer)(INT64_MAX + 1n))
    )

    const asNumber = await Effect.runPromise(Effect.flip(Schema.encodeUnknownEffect(Integer)(1)))
    assert.equal(Schema.isSchemaError(tooWide), true)
    assert.equal(Schema.isSchemaError(asNumber), true)
  })

  it("rejects integers D1 has rounded and decodes D1 and Durable Object blobs", () => {
    type Driver = number | string | ReadonlyArray<number>

    const decodes = (schema: Schema.Codec<unknown, unknown>, value: Driver) =>
      Exit.isSuccess(Schema.decodeExit(schema)(value))

    const wide = 9_007_199_254_740_992

    for (const schema of [SafeInteger, SafeReal, SafeNumeric, SafeDynamic]) {
      assert.equal(decodes(schema, 7), true)
      assert.equal(decodes(schema, wide), false)
      assert.equal(decodes(schema, 2 ** 60), false)
    }

    assert.equal(decodes(SafeReal, 1.5), true)
    assert.equal(decodes(SafeNumeric, "12.50"), true)
    assert.equal(Exit.isFailure(Schema.encodeUnknownExit(SafeReal)(2 ** 60)), true)

    const bytes = new Uint8Array([1, 2, 255])

    for (const driver of [[1, 2, 255], bytes.buffer.slice(0), bytes]) {
      assert.deepEqual(Schema.decodeSync(SafeBlob)(driver), bytes)
      assert.deepEqual(Schema.decodeSync(SafeDynamic)(driver), bytes)
    }

    assert.equal(decodes(SafeBlob, [1, 256]), false)
    assert.deepEqual(Schema.encodeSync(SafeBlob)(bytes), bytes)
  })

  it("does not coerce real numbers and numeric text", () => {
    assert.equal(Effect.runSync(Schema.decodeEffect(Real)(1.5)), 1.5)
    assert.equal(
      Schema.isSchemaError(Effect.runSync(Effect.flip(Schema.decodeUnknownEffect(Real)(1n)))),
      true
    )
    assert.equal(Effect.runSync(Schema.decodeEffect(Numeric)(1n)), 1n)
    assert.equal(Effect.runSync(Schema.decodeEffect(Numeric)(1.5)), 1.5)
    assert.equal(Effect.runSync(Schema.decodeEffect(Numeric)("keep")), "keep")
    const rejectedBool = Effect.runSync(Effect.flip(Schema.decodeUnknownEffect(Numeric)(true)))
    assert.equal(Schema.isSchemaError(rejectedBool), true)
  })

  it("converts booleans, JSON integers, and ISO dates", () => {
    assert.equal(Effect.runSync(Schema.decodeEffect(Bool)(1n)), true)
    assert.equal(Effect.runSync(Schema.decodeEffect(Bool)(0)), false)
    assert.equal(Effect.runSync(Schema.encodeEffect(Bool)(true)), 1n)
    assert.equal(Effect.runSync(Schema.encodeEffect(Bool)(false)), 0n)
    const pair = Json(Schema.Tuple([JsonInteger, JsonInteger]))
    assert.deepEqual(Effect.runSync(Schema.decodeEffect(pair)("[1,2]")), [1n, 2n])
    assert.equal(Effect.runSync(Schema.encodeEffect(pair)([1n, 2n])), "[1,2]")
    const wide = Json(Schema.Struct({ v: JsonInteger }))
    assert.equal(Effect.runSync(Schema.decodeEffect(wide)(`{"v":"${INT64_MAX}"}`)).v, INT64_MAX)
    assert.equal(
      Effect.runSync(Schema.encodeEffect(wide)({ v: INT64_MAX })),
      `{"v":"${INT64_MAX}"}`
    )
    // A codec that leaves a bigint in the encoded value relies on the replacer instead.
    const raw = Json(Schema.Struct({ v: Schema.BigInt }))
    assert.equal(Effect.runSync(Schema.encodeEffect(raw)({ v: 7n })), `{"v":7}`)
    assert.equal(Effect.runSync(Schema.encodeEffect(raw)({ v: INT64_MAX })), `{"v":"${INT64_MAX}"}`)
    const day = new Date("2020-01-02T00:00:00.000Z")
    assert.equal(
      Effect.runSync(Schema.decodeEffect(Instant)("2020-01-02T00:00:00.000Z")).toISOString(),
      day.toISOString()
    )
    assert.equal(Effect.runSync(Schema.encodeEffect(Instant)(day)), "2020-01-02T00:00:00.000Z")
    const invalid = Effect.runSync(Effect.flip(Schema.decodeEffect(Instant)("not-a-date")))
    assert.equal(Schema.isSchemaError(invalid), true)

    const broken = Effect.runSync(
      Schema.decodeEffect(Json(Schema.Unknown))("{").pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => undefined
        })
      )
    )

    assert.equal(Schema.isSchemaError(broken), true)

    const empty = schemaOf(
      { kind: "json", content: { type: { kind: "struct", fields: [] } } },
      false
    )

    assert.equal(empty.ok, true)

    if (empty.ok) {
      assert.equal(empty.expr, "Json(Schema.Struct({}))")
    }

    const open = schemaOf(
      jsonSchemaType({
        type: "array",
        prefixItems: [{ type: "integer" }],
        items: { type: "integer" }
      }),
      false
    )

    assert.equal(open.ok, false)
    const postgres = emitContext({ dialect: "postgres" })
    const postgresInt = schemaOf({ kind: "integer", bits: 32 }, false, postgres)
    const postgresWhen = schemaOf({ kind: "instant", tick: "PT0.000001S" }, false, postgres)
    const postgresJson = schemaOf({ kind: "json" }, true, postgres)

    const postgresTags = schemaOf(
      { kind: "array", element: { type: { kind: "string" }, nullable: true } },
      false,
      postgres
    )

    const mysqlBig = schemaOf(
      { kind: "integer", bits: 64 },
      false,
      emitContext({ dialect: "mysql" })
    )

    assert.equal(postgresInt.ok && postgresInt.expr, "Schema.Int")
    assert.equal(postgresWhen.ok && postgresWhen.expr, "Schema.Date")
    assert.equal(postgresJson.ok && postgresJson.expr, "Schema.NullOr(Schema.Unknown)")
    assert.equal(postgresTags.ok && postgresTags.expr, "Schema.Array(Schema.NullOr(Text))")
    assert.equal(mysqlBig.ok && mysqlBig.expr, "MysqlBigInt")
    assert.equal(Effect.runSync(Schema.decodeEffect(MysqlBigInt)(1)), 1n)
    assert.equal(Effect.runSync(Schema.decodeEffect(MysqlBigInt)(String(INT64_MAX))), INT64_MAX)
    assert.equal(Effect.runSync(Schema.encodeEffect(MysqlBigInt)(INT64_MAX)), String(INT64_MAX))
    const postgresTime = schemaOf({ kind: "time", tick: "PT0.000001S" }, false, postgres)

    const postgresTimeParam = schemaOf(
      { kind: "time", tick: "PT0.000001S" },
      false,
      emitContext({ dialect: "postgres", role: "parameter" })
    )

    const postgresZone = schemaOf(
      { kind: "time", tick: "PT0.000001S", offset: true },
      false,
      postgres
    )

    assert.equal(postgresTime.ok && postgresTime.expr, "Integer")
    assert.equal(postgresTimeParam.ok && postgresTimeParam.expr, "PostgresTime")
    assert.equal(postgresZone.ok && postgresZone.expr, "Text")
    assert.equal(Effect.runSync(Schema.encodeEffect(PostgresTime)(0n)), "00:00:00")
    assert.equal(
      Effect.runSync(Schema.encodeEffect(PostgresTime)(3_661_000_001n)),
      "01:01:01.000001"
    )
    assert.equal(Effect.runSync(Schema.encodeEffect(PostgresTime)(86_400_000_000n)), "24:00:00")
    assert.equal(
      Effect.runSync(Schema.decodeEffect(PostgresTime)("01:01:01.000001")),
      3_661_000_001n
    )
    const negativeTime = Effect.runSync(Effect.flip(Schema.encodeEffect(PostgresTime)(-1n)))
    assert.equal(Schema.isSchemaError(negativeTime), true)
  })

  it("uses one codec context per dialect and does not fall through to SQLite", () => {
    const postgres = emitContext({ dialect: "postgres" })
    const unknown = schemaOf({ kind: "unknown" }, false, postgres)
    assert.equal(unknown.ok && unknown.expr, "Dynamic")
    const missing = schemaOf({ kind: "opaque", label: "bpchar" }, false, postgres)
    assert.equal(missing.ok, false)

    if (!missing.ok) {
      assert.match(missing.reason, /postgres type `bpchar`/)
    }

    const numeric = schemaOf({ kind: "decimal" }, false)
    const dated = applyCast(numeric, "date", false, "sqlite")
    const kept = applyCast(numeric, "integer", false, "sqlite")
    assert.equal(dated.ok && dated.expr, "Instant")
    assert.equal(kept.ok && kept.expr, numeric.ok && numeric.expr)

    const pgDate = applyCast(
      schemaOf({ kind: "decimal" }, false, postgres),
      "date",
      true,
      "postgres"
    )

    const pgTime = applyCast(
      schemaOf({ kind: "decimal" }, false, postgres),
      "time",
      false,
      "postgres"
    )

    const myBool = applyCast(
      schemaOf({ kind: "integer", bits: 32 }, false, emitContext({ dialect: "mysql" })),
      "bool",
      false,
      "mysql"
    )

    assert.equal(pgDate.ok && pgDate.expr, "Schema.NullOr(Text)")
    assert.equal(pgTime.ok && pgTime.expr, "PostgresTime")
    assert.equal(myBool.ok && myBool.expr, "JsonBool")

    const nested = schemaOf(
      {
        kind: "json",
        content: {
          type: {
            kind: "struct",
            fields: [
              {
                name: "child",
                type: {
                  kind: "struct",
                  fields: [{ name: "n", type: { kind: "integer", bits: 64 } }]
                }
              }
            ]
          }
        }
      },
      false
    )

    assert.equal(
      nested.ok && nested.expr,
      "Json(Schema.Struct({ child: Schema.Struct({ n: JsonInteger }) }))"
    )

    const shift = schemaOf(
      {
        kind: "struct",
        fields: [{ name: "at", type: { kind: "time", tick: "PT0.000001S" } }]
      },
      false,
      emitContext({ dialect: "postgres", role: "parameter" })
    )

    assert.equal(shift.ok && shift.expr, "Schema.Struct({ at: PostgresTime })")

    const rows = schemaOf(
      {
        kind: "array",
        element: {
          type: {
            kind: "struct",
            fields: [
              {
                name: "id",
                type: { kind: "integer", bits: 64 },
                optional: true
              }
            ]
          }
        }
      },
      false,
      emitContext({ dialect: "postgres", role: "parameter", jsonText: true })
    )

    assert.equal(
      rows.ok && rows.expr,
      "Json(Schema.Array(Schema.Struct({ id: Schema.optionalKey(Integer) })))"
    )
  })
})
