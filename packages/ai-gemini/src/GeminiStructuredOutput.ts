/**
 * Converts Effect Schemas to the JSON Schema subset that Gemini supports.
 *
 * @see https://ai.google.dev/gemini-api/docs/structured-output
 * @since 0.1.0
 */
import { Predicate, Schema } from "effect"
import type { JsonSchema } from "effect"
import type { LanguageModel } from "effect/ai"

/**
 * Codec transformer for Gemini. Records, tuples and optional keys need no rewriting. Constraints
 * Gemini cannot enforce stay in the description, and are still checked when decoding.
 */
export const toCodecGemini: LanguageModel.CodecTransformer = (schema) => {
  const codec = Schema.toCodecJson(schema)
  const document = Schema.toJsonSchemaDocument(codec, {
    includeAnnotationKey: (key) => key === "expected",
    onExcessProperty: "error"
  })
  const definitions = Object.entries(document.definitions)
  const jsonSchema = rewrite(resolveRoot(document.schema, document.definitions))
  return {
    codec,
    jsonSchema:
      definitions.length === 0
        ? jsonSchema
        : {
            ...jsonSchema,
            $defs: Object.fromEntries(definitions.map(([name, value]) => [name, rewrite(value)]))
          }
  }
}

const DEFINITION_PREFIX = "#/$defs/"

/** Gemini wants a concrete root, so a root `$ref` is replaced with its definition. */
const resolveRoot = (
  root: JsonSchema.JsonSchema,
  definitions: JsonSchema.Definitions
): JsonSchema.JsonSchema => {
  let schema = root
  const seen = new Set<string>()
  while (
    typeof schema["$ref"] === "string" &&
    schema["$ref"].startsWith(DEFINITION_PREFIX) &&
    !seen.has(schema["$ref"])
  ) {
    const ref = schema["$ref"]
    seen.add(ref)
    const name = decodeURIComponent(ref.slice(DEFINITION_PREFIX.length))
      .replaceAll("~1", "/")
      .replaceAll("~0", "~")
    const target = definitions[name]
    if (target === undefined) {
      break
    }
    schema = target
  }
  return schema
}

const KEYWORDS = new Set([
  "additionalProperties",
  "anyOf",
  "description",
  "enum",
  "format",
  "items",
  "maxItems",
  "maximum",
  "minItems",
  "minimum",
  "prefixItems",
  "properties",
  "required",
  "title",
  "type"
])

const FORMATS = new Set<unknown>(["date", "date-time", "time"])

/** Effect describes these checks, but the `type` already says as much. */
const REDUNDANT_DESCRIPTIONS = new Set<unknown>(["a finite number", "an integer"])

const isMeaningful = (key: string, value: unknown): boolean =>
  key === "format"
    ? FORMATS.has(value)
    : key !== "description" || !REDUNDANT_DESCRIPTIONS.has(value)

/**
 * Moves the wording of a check to the description, after the schema's own. Gemini ignores several
 * constraints, and Effect cannot express all of them in JSON Schema.
 */
const describeCheck = ({ expected, ...schema }: JsonSchema.JsonSchema): JsonSchema.JsonSchema => {
  if (typeof expected !== "string" || REDUNDANT_DESCRIPTIONS.has(expected)) {
    return schema
  }
  const { description } = schema
  return {
    ...schema,
    description: typeof description === "string" ? `${description}. ${expected}` : expected
  }
}

const isSchema = (value: unknown): value is JsonSchema.JsonSchema =>
  Predicate.isObject(value) && !Array.isArray(value)

const rewriteValue = <A>(value: A): A | JsonSchema.JsonSchema =>
  isSchema(value) ? rewrite(value) : value

const rewriteAll = <A>(value: A): A | ReadonlyArray<JsonSchema.JsonSchema> =>
  Array.isArray(value) ? value.filter(isSchema).map(rewrite) : value

const rewrite = (input: JsonSchema.JsonSchema): JsonSchema.JsonSchema => {
  const schema = mergeAllOf(input)
  // A `$ref` cannot have siblings
  if (typeof schema["$ref"] === "string") {
    return { $ref: schema["$ref"] }
  }
  const out: JsonSchema.JsonSchema = {}
  for (const [key, value] of Object.entries(schema)) {
    if (key === "properties" && isSchema(value)) {
      out[key] = Object.fromEntries(
        Object.entries(value).map(([name, property]) => [name, rewriteValue(property)])
      )
    } else if (key === "items" || key === "additionalProperties") {
      out[key] = rewriteValue(value)
    } else if (key === "anyOf" || key === "prefixItems") {
      out[key] = rewriteAll(value)
    } else if (key === "oneOf") {
      out["anyOf"] = rewriteAll(value)
    } else if (key === "const") {
      out["enum"] = [value]
    } else if (KEYWORDS.has(key) && isMeaningful(key, value)) {
      out[key] = value
    }
  }
  // Only string and number enums are supported
  if (
    Array.isArray(out["enum"]) &&
    out["enum"].some((value) => !Predicate.isString(value) && !Predicate.isNumber(value))
  ) {
    out["description"] = [out["description"], `One of: ${out["enum"].join(", ")}`]
      .filter(Predicate.isNotUndefined)
      .join(". ")
    delete out["enum"]
  }
  return out
}

/** `allOf` is ignored by Gemini. Effect emits it for refinements of a shared or annotated schema. */
const mergeAllOf = (schema: JsonSchema.JsonSchema): JsonSchema.JsonSchema => {
  const { allOf, ...rest } = schema
  if (!Array.isArray(allOf)) {
    return describeCheck(schema)
  }
  const merged: JsonSchema.JsonSchema = { ...describeCheck(rest) }
  for (const member of allOf.filter(isSchema).map(mergeAllOf)) {
    for (const [key, value] of Object.entries(member)) {
      const current = merged[key]
      if (key === "description" && typeof current === "string" && typeof value === "string") {
        merged[key] = current === value ? current : `${current} and ${value}`
      } else if (typeof current === "number" && typeof value === "number") {
        merged[key] = key.toLowerCase().includes("max")
          ? Math.min(current, value)
          : Math.max(current, value)
      } else {
        merged[key] = current ?? value
      }
    }
  }
  return merged
}
