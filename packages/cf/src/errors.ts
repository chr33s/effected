import { Predicate, Schema } from "effect"
import { AccountKind } from "./resource.ts"

const describe = (cause: unknown): string =>
  Predicate.isError(cause) ? cause.message : String(cause)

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

/** A Cloudflare API call failed. `status` is the HTTP status when the client reported one. */
export class ApiError extends Schema.TaggedError<ApiError, { readonly brand: unique symbol }>(
  "@chr33s/effected-cf/ApiError"
)("ApiError", {
  status: Schema.optional(Schema.Finite),
  /** Codes from the response's `errors` array. */
  codes: Schema.Array(Schema.Finite),
  cause: Schema.Defect()
}) {
  override get message(): string {
    const status = this.status === undefined ? "" : ` with status ${this.status}`
    return `the Cloudflare API failed${status}: ${describe(this.cause)}`
  }
}

/** A response did not include the id the next step needs. */
export class MissingId extends Schema.TaggedError<MissingId, { readonly brand: unique symbol }>(
  "@chr33s/effected-cf/MissingId"
)("MissingId", { field: Schema.String }) {
  override get message(): string {
    return `the response did not include ${this.field}`
  }
}

/** Create said the name was taken, but listing did not find it. */
export class NotListed extends Schema.TaggedError<NotListed, { readonly brand: unique symbol }>(
  "@chr33s/effected-cf/NotListed"
)("NotListed", { physicalName: Schema.String }) {
  override get message(): string {
    return `${this.physicalName} already exists but was not listed`
  }
}

const immutableProps = ["physicalName", "locationHint", "messageRetentionSeconds"] as const

const immutableMessages: Record<(typeof immutableProps)[number], string> = {
  physicalName: "the physical name changed. Refusing to replace the resource.",
  locationHint: "locationHint cannot be changed after the bucket is created",
  messageRetentionSeconds: "messageRetentionSeconds cannot be cleared after the queue is created"
}

/** The declaration changes something Cloudflare cannot change in place. Nothing was called. */
export class ImmutableProp extends Schema.TaggedError<
  ImmutableProp,
  { readonly brand: unique symbol }
>("@chr33s/effected-cf/ImmutableProp")("ImmutableProp", { prop: Schema.Literals(immutableProps) }) {
  override get message(): string {
    return immutableMessages[this.prop]
  }
}

export const accountOperations = ["create", "adopt", "list", "update", "delete"] as const
export type AccountOperation = (typeof accountOperations)[number]

export class AccountOperationFailed extends Schema.TaggedError<
  AccountOperationFailed,
  { readonly brand: unique symbol }
>()("@chr33s/effected-cf/AccountOperationFailed", {
  kind: AccountKind,
  logicalName: Schema.String,
  operation: Schema.Literals(accountOperations),
  reason: Schema.Union([ApiError, MissingId, NotListed, ImmutableProp])
}) {
  override get message(): string {
    return `${this.operation} ${this.kind} ${this.logicalName}: ${this.reason.message}`
  }
}

/** A file system call failed. */
export class Io extends Schema.TaggedError<Io, { readonly brand: unique symbol }>(
  "@chr33s/effected-cf/Io"
)("Io", {
  cause: Schema.Defect()
}) {
  override get message(): string {
    return describe(this.cause)
  }
}

/** Stored state could not be decoded, or state could not be encoded. */
export class Malformed extends Schema.TaggedError<Malformed, { readonly brand: unique symbol }>(
  "@chr33s/effected-cf/Malformed"
)("Malformed", { subject: Schema.String, cause: Schema.Defect() }) {
  override get message(): string {
    return `${this.subject} is not valid: ${describe(this.cause)}`
  }
}

/** D1 answered a query with `success: false`. */
export class QueryFailed extends Schema.TaggedError<QueryFailed, { readonly brand: unique symbol }>(
  "@chr33s/effected-cf/QueryFailed"
)("QueryFailed", { database: Schema.String }) {
  override get message(): string {
    return `D1 query failed on ${this.database}`
  }
}

/** Every renewal failed until the lock would have expired. */
export class LockRenewal extends Schema.TaggedError<LockRenewal, { readonly brand: unique symbol }>(
  "@chr33s/effected-cf/LockRenewal"
)("LockRenewal", { app: Schema.String, stage: Schema.String, cause: Schema.Defect() }) {
  override get message(): string {
    return `could not renew the lock for ${this.app}/${this.stage} before it expired: ${describe(this.cause)}`
  }
}

/** The lock file kept changing while the lock was taken. */
export class LockContention extends Schema.TaggedError<
  LockContention,
  { readonly brand: unique symbol }
>("@chr33s/effected-cf/LockContention")("LockContention", {}) {
  override get message(): string {
    return "the lock file kept changing"
  }
}

/** An account resource in the stack has no Cloudflare id in state. */
export class NotApplied extends Schema.TaggedError<NotApplied, { readonly brand: unique symbol }>(
  "@chr33s/effected-cf/NotApplied"
)("NotApplied", { kind: AccountKind, logicalName: Schema.String }) {
  override get message(): string {
    return `${this.kind} ${this.logicalName} has no Cloudflare id. Apply the stack first.`
  }
}

/** `importState` found no state to copy. */
export class NoState extends Schema.TaggedError<NoState, { readonly brand: unique symbol }>(
  "@chr33s/effected-cf/NoState"
)("NoState", { app: Schema.String, stage: Schema.String }) {
  override get message(): string {
    return `no state for ${this.app}/${this.stage} to import`
  }
}

export class StateError extends Schema.TaggedError<StateError, { readonly brand: unique symbol }>()(
  "@chr33s/effected-cf/StateError",
  {
    reason: Schema.Union([
      Io,
      Malformed,
      ApiError,
      QueryFailed,
      MissingId,
      LockRenewal,
      LockContention,
      NotApplied,
      NoState
    ])
  }
) {
  override get message(): string {
    return this.reason.message
  }
}

export class MissingAccount extends Schema.TaggedError<
  MissingAccount,
  { readonly brand: unique symbol }
>()("@chr33s/effected-cf/MissingAccount", {
  message: Schema.String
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
