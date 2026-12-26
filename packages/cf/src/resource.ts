import { Schema } from "effect"

export const resourceKinds = [
  "ai",
  "aiGateway",
  "analyticsEngine",
  "artifacts",
  "assets",
  "browser",
  "container",
  "cron",
  "d1",
  "dispatchNamespace",
  "durableObject",
  "email",
  "hyperdrive",
  "iceberg",
  "images",
  "kv",
  "pipeline",
  "queue",
  "r2",
  "rateLimit",
  "route",
  "secret",
  "vectorize",
  "versionMetadata",
  "worker",
  "workerLoader",
  "workflow"
] as const

export type ResourceKind = (typeof resourceKinds)[number]

/** Kinds that apply creates, updates, and deletes through the Cloudflare API. */
export const accountKinds = ["d1", "hyperdrive", "kv", "queue", "r2", "vectorize"] as const

export const AccountKind = Schema.Literals(accountKinds)
export type AccountKind = typeof AccountKind.Type

export const isAccountKind = Schema.is(AccountKind)

/** Kinds that state records: account resources and Workers. */
export const managedKinds = [...accountKinds, "worker"] as const

export const ManagedKind = Schema.Literals(managedKinds)
export type ManagedKind = typeof ManagedKind.Type

export type Mutable<T> = { -readonly [K in keyof T]: T[K] }

export interface Resource<Kind extends ResourceKind = ResourceKind, Props = unknown> {
  readonly logicalName: string
  readonly kind: Kind
  readonly physicalName: string
  readonly props: Props
}
