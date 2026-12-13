import assert from "node:assert/strict"
import { it } from "node:test"
import {
  admits,
  arrayOf,
  codec,
  effectSchema,
  json,
  nullOr,
  printSchema,
  sameSchema,
  schemaBindings,
  struct,
  union,
  SchemaIR
} from "../src/schema-ir.ts"

it("prints the schema text generated modules contain", () => {
  const schema = nullOr(
    json(
      struct([
        { name: "id", schema: codec("JsonInteger") },
        { name: "label text", schema: nullOr(codec("Text")), optional: true },
        { name: "__proto__", schema: arrayOf(effectSchema("Int")) },
        { name: "kind", schema: SchemaIR.Literals({ values: ["a", 1, null] }) },
        { name: "pair", schema: SchemaIR.Tuple({ items: [codec("Real"), effectSchema("Null")] }) },
        { name: "either", schema: union([codec("Blob"), SchemaIR.Ref({ identifier: "__G0" })]) }
      ])
    )
  )

  assert.equal(
    printSchema(schema),
    'Schema.NullOr(Json(Schema.Struct({ id: JsonInteger, "label text": Schema.optionalKey(Schema.NullOr(Text)), ["__proto__"]: Schema.Array(Schema.Int), kind: Schema.Literals(["a", 1, null]), pair: Schema.Tuple([Real, Schema.Null]), either: Schema.Union([Blob, __G0]) })))'
  )
  assert.deepEqual(schemaBindings(schema), ["Json", "JsonInteger", "Text", "Real", "Blob"])
  assert.equal(printSchema(struct([])), "Schema.Struct({})")
  assert.equal(printSchema(SchemaIR.Literal({ value: "eq" })), 'Schema.Literal("eq")')
})

it("compares schemas structurally, with nullability as widening", () => {
  assert.ok(sameSchema(arrayOf(codec("Text")), arrayOf(codec("Text"))))
  assert.ok(!sameSchema(codec("Text"), nullOr(codec("Text"))))
  assert.ok(admits(nullOr(codec("Text")), codec("Text")))
  assert.ok(admits(codec("Text"), codec("Text")))
  assert.ok(!admits(codec("Text"), nullOr(codec("Text"))))
  assert.ok(!admits(nullOr(codec("Text")), codec("Blob")))
})
