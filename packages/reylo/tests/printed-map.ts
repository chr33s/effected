import * as map from "../src/map.ts"
import { codec, printSchema, schemaBindings } from "../src/schema-ir.ts"
import type { SchemaIR } from "../src/schema-ir.ts"

/** A mapping as the emitted module sees it: the printed schema and the codecs it imports. */
export type PrintedMapping =
  | { readonly ok: true; readonly expr: string; readonly bindings: ReadonlyArray<string> }
  | { readonly ok: false; readonly reason: string }

const schemas = new WeakMap<object, SchemaIR>()

function printed(mapping: map.SchemaMapping): PrintedMapping {
  if (!mapping.ok) {
    return mapping
  }

  const out = {
    ok: true as const,
    expr: printSchema(mapping.schema),
    bindings: schemaBindings(mapping.schema)
  }

  schemas.set(out, mapping.schema)

  return out
}

/** Back to IR; a hand-written mapping names a single runtime codec. */
function structured(mapping: PrintedMapping): map.SchemaMapping {
  if (!mapping.ok) {
    return mapping
  }

  return { ok: true, schema: schemas.get(mapping) ?? codec(mapping.expr) }
}

export const { emitContext, storageOf } = map

export const schemaOf = (...args: Parameters<typeof map.schemaOf>) => printed(map.schemaOf(...args))

export const applyCast = (
  mapping: PrintedMapping,
  ...rest: Parameters<typeof map.applyCast> extends [unknown, ...infer R] ? R : never
) => printed(map.applyCast(structured(mapping), ...rest))
