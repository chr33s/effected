import { Schema } from "effect"

/** A result had a different number of rows than analysis promised. */
export class CardinalityError extends Schema.TaggedError<
  CardinalityError,
  { readonly brand: unique symbol }
>("@chr33s/effected-reylo/CardinalityError")("CardinalityError", {
  expected: Schema.Literals(["one", "maybeOne", "many", "none"]),
  received: Schema.Number,
  identity: Schema.String
}) {}

/** The runtime catalog no longer matches analysis. Raised only when `CheckSchemaDrift` is on. */
export class SchemaDriftError extends Schema.TaggedError<
  SchemaDriftError,
  { readonly brand: unique symbol }
>("@chr33s/effected-reylo/SchemaDriftError")("SchemaDriftError", {
  identity: Schema.String,
  expected: Schema.String,
  actual: Schema.String
}) {}
