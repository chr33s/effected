export const resourceKinds = [
  "ai",
  "aiGateway",
  "analyticsEngine",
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
  "worker",
  "workerLoader",
  "workflow"
] as const

export type ResourceKind = (typeof resourceKinds)[number]

export interface Resource<Kind extends ResourceKind = ResourceKind, Props = unknown> {
  readonly logicalName: string
  readonly kind: Kind
  readonly physicalName: string
  readonly props: Props
}
