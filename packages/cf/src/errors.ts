import { Schema } from "effect"

export class DuplicateDeclaration extends Schema.TaggedError<
  DuplicateDeclaration,
  { readonly brand: unique symbol }
>()("@chr33s/effected-cf/DuplicateDeclaration", {
  kind: Schema.String,
  logicalName: Schema.String
}) {}

/** Nothing was read or written. */
export class InvalidInput extends Schema.TaggedError<
  InvalidInput,
  { readonly brand: unique symbol }
>()("@chr33s/effected-cf/InvalidInput", {
  message: Schema.String
}) {}

export class StateError extends Schema.TaggedError<StateError, { readonly brand: unique symbol }>()(
  "@chr33s/effected-cf/StateError",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect())
  }
) {}

export class MissingAccount extends Schema.TaggedError<
  MissingAccount,
  { readonly brand: unique symbol }
>()("@chr33s/effected-cf/MissingAccount", {
  message: Schema.String
}) {}

export class AccountOperationFailed extends Schema.TaggedError<
  AccountOperationFailed,
  { readonly brand: unique symbol }
>()("@chr33s/effected-cf/AccountOperationFailed", {
  kind: Schema.String,
  logicalName: Schema.String,
  operation: Schema.String,
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect())
}) {}

export class ResourceRejected extends Schema.TaggedError<
  ResourceRejected,
  { readonly brand: unique symbol }
>()("@chr33s/effected-cf/ResourceRejected", {
  kind: Schema.String,
  logicalName: Schema.String,
  message: Schema.String
}) {}

export class MultipleWorkers extends Schema.TaggedError<
  MultipleWorkers,
  { readonly brand: unique symbol }
>()("@chr33s/effected-cf/MultipleWorkers", {
  message: Schema.String
}) {}

export class StateConflict extends Schema.TaggedError<
  StateConflict,
  { readonly brand: unique symbol }
>()("@chr33s/effected-cf/StateConflict", {
  message: Schema.String
}) {}

export class StateLocked extends Schema.TaggedError<
  StateLocked,
  { readonly brand: unique symbol }
>()("@chr33s/effected-cf/StateLocked", {
  owner: Schema.String,
  expiresAt: Schema.Finite,
  message: Schema.String
}) {}
