import { Schema } from "effect"

/** A request could not be signed. Nothing was sent. */
export class SignError extends Schema.TaggedError<SignError, { readonly brand: unique symbol }>()(
  "@chr33s/effected-aws/SignError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect())
  }
) {}
