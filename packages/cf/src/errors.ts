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

const immutableProps = [
  "physicalName",
  "locationHint",
  "messageRetentionSeconds",
  "indexConfig"
] as const

const immutableMessages: Record<(typeof immutableProps)[number], string> = {
  physicalName: "the physical name changed. Refusing to replace the resource.",
  locationHint: "locationHint cannot be changed after the bucket is created",
  messageRetentionSeconds: "messageRetentionSeconds cannot be cleared after the queue is created",
  indexConfig: "dimensions and metric cannot be changed after the Vectorize index is created"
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

/** An existing resource differs from the declaration in a way apply cannot change. */
export class ConfigMismatch extends Schema.TaggedError<
  ConfigMismatch,
  { readonly brand: unique symbol }
>("@chr33s/effected-cf/ConfigMismatch")("ConfigMismatch", {
  physicalName: Schema.String,
  declared: Schema.String,
  /** `undefined` when Cloudflare did not report it. */
  found: Schema.optional(Schema.String)
}) {
  override get message(): string {
    return this.found === undefined
      ? `${this.physicalName} exists, but Cloudflare did not report its config, so it cannot be checked against ${this.declared}`
      : `${this.physicalName} exists with ${this.found}, not the declared ${this.declared}`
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
  reason: Schema.Union([ApiError, MissingId, NotListed, ImmutableProp, ConfigMismatch])
}) {
  override get message(): string {
    return `${this.operation} ${this.kind} ${this.logicalName}: ${this.reason.message}`
  }
}

export const workerOperations = ["read", "update", "delete", "build", "deploy"] as const
export type WorkerOperation = (typeof workerOperations)[number]

/** A response could not be decoded. */
export class UnexpectedResponse extends Schema.TaggedError<
  UnexpectedResponse,
  { readonly brand: unique symbol }
>("@chr33s/effected-cf/UnexpectedResponse")("UnexpectedResponse", {
  subject: Schema.String,
  cause: Schema.Defect()
}) {
  override get message(): string {
    return `${this.subject} could not be read: ${describe(this.cause)}`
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

/** A `cf` command did not succeed. `output` is the end of what it printed. */
export class CommandFailed extends Schema.TaggedError<
  CommandFailed,
  { readonly brand: unique symbol }
>("@chr33s/effected-cf/CommandFailed")("CommandFailed", {
  command: Schema.String,
  /** `false` when the command could not be started. */
  started: Schema.Boolean,
  /** Absent when the command did not exit normally, or never started. */
  exitCode: Schema.optional(Schema.Finite),
  output: Schema.String
}) {
  override get message(): string {
    const status = !this.started
      ? "could not run"
      : this.exitCode === undefined
        ? "failed while running"
        : `exited with code ${this.exitCode}`
    return `${this.command} ${status}${this.output === "" ? "" : `: ${this.output}`}`
  }
}

export class WorkerOperationFailed extends Schema.TaggedError<
  WorkerOperationFailed,
  { readonly brand: unique symbol }
>()("@chr33s/effected-cf/WorkerOperationFailed", {
  logicalName: Schema.String,
  operation: Schema.Literals(workerOperations),
  reason: Schema.Union([ApiError, UnexpectedResponse, ImmutableProp, CommandFailed, Io])
}) {
  override get message(): string {
    return `${this.operation} worker ${this.logicalName}: ${this.reason.message}`
  }
}

export const workerFailed = (
  worker: { readonly logicalName: string },
  operation: WorkerOperation,
  reason: WorkerOperationFailed["reason"]
) => new WorkerOperationFailed({ logicalName: worker.logicalName, operation, reason })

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

/** A Worker is declared with `deploy: "apply"`, but no `Deployer` layer is provided. */
export class MissingDeployer extends Schema.TaggedError<
  MissingDeployer,
  { readonly brand: unique symbol }
>()("@chr33s/effected-cf/MissingDeployer", {
  message: Schema.String
}) {}

/** The stack declares or records Workers, but no `WorkerScripts` layer is provided. */
export class MissingWorkerScripts extends Schema.TaggedError<
  MissingWorkerScripts,
  { readonly brand: unique symbol }
>()("@chr33s/effected-cf/MissingWorkerScripts", {
  message: Schema.String
}) {}

/** Two Workers would write `cloudflare.config.ts` to the same directory. */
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
