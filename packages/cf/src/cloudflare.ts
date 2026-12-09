import { Effect } from "effect"
import type { LocationHint } from "./canonical.ts"
import type { DuplicateDeclaration } from "./errors.ts"
import type { Resource, ResourceKind } from "./resource.ts"
import { Registry } from "./stack.ts"
import { Stage } from "./stage.ts"

export interface AdoptProps {
  /** Take over an existing resource with this name. Removing the declaration later deletes it. */
  readonly adopt?: boolean
}

export interface R2Props extends AdoptProps {
  readonly locationHint?: LocationHint
}

export interface D1Props extends AdoptProps {
  readonly migrations?: string
}

export type KVProps = AdoptProps

export interface QueueProps extends AdoptProps {
  /** 60 to 1,209,600. */
  readonly messageRetentionSeconds?: number
}

export interface DurableObjectProps {
  readonly className: string
  readonly sqlite?: boolean
}

export interface WorkflowProps {
  readonly className: string
}

export interface HyperdriveProps extends AdoptProps {
  /** Postgres or MySQL connection string. Never logged or stored. */
  readonly origin: string
}

export interface ContainerProps {
  readonly className: string
  readonly image?: string
  readonly maxInstances?: number
}

export interface RateLimitProps {
  readonly namespaceId: string
  readonly limit: number
  readonly period: 10 | 60
}

export interface VectorizeProps {
  readonly dimensions: number
  readonly metric: "cosine" | "euclidean" | "dot-product"
}

export interface IcebergProps {
  readonly warehouse: Resource<"r2">
}

export interface AssetsProps {
  readonly directory: string
}

export interface RouteProps {
  readonly pattern: string
  readonly zone?: string
}

export interface CronProps {
  readonly schedule: string
}

export interface EmailProps {
  readonly destinationAddress?: string
}

export interface WorkerProps {
  readonly entrypoint: string
  readonly bindings: { readonly [name: string]: Resource }
  readonly assets?: Resource<"assets", AssetsProps>
  readonly crons?: ReadonlyArray<Resource<"cron", CronProps>>
  readonly routes?: ReadonlyArray<Resource<"route", RouteProps>>
  readonly secrets?: ReadonlyArray<Resource<"secret", Record<string, never>>>
  readonly consumes?: ReadonlyArray<Resource<"queue", QueueProps>>
  readonly tail?: Resource<"worker">
  readonly compatibilityDate?: string
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] }

const withAdopt = <Props extends AdoptProps>(declared: Props, props: AdoptProps | undefined) =>
  props?.adopt === true ? { ...declared, adopt: true } : declared

const declareResource = <Kind extends ResourceKind, Props>(
  kind: Kind,
  logicalName: string,
  props: Props
): Effect.Effect<Resource<Kind, Props>, DuplicateDeclaration, Stage | Registry> =>
  Effect.gen(function* () {
    const stage = yield* Stage
    const registry = yield* Registry
    const resource: Resource<Kind, Props> = {
      logicalName,
      kind,
      physicalName: `${stage.app}-${logicalName.toLowerCase()}-${stage.name}`,
      props
    }
    return yield* registry.register(resource)
  })

export const R2 = {
  bucket: (logicalName: string, props?: R2Props) => {
    const locationHint = props?.locationHint
    const declared: R2Props = locationHint === undefined ? {} : { locationHint }
    return declareResource("r2", logicalName, withAdopt(declared, props))
  }
}

export const D1 = {
  /** `migrations` is recorded, not applied. */
  database: (logicalName: string, props?: D1Props) => {
    const migrations = props?.migrations
    const declared: D1Props = migrations === undefined ? {} : { migrations }
    return declareResource("d1", logicalName, withAdopt(declared, props))
  }
}

export const KV = {
  namespace: (logicalName: string, props?: KVProps) =>
    declareResource("kv", logicalName, withAdopt<KVProps>({}, props))
}

export const Queues = {
  queue: (logicalName: string, props?: QueueProps) => {
    const messageRetentionSeconds = props?.messageRetentionSeconds
    const declared: QueueProps =
      messageRetentionSeconds === undefined ? {} : { messageRetentionSeconds }
    return declareResource("queue", logicalName, withAdopt(declared, props))
  }
}

export const Hyperdrive = {
  of: (logicalName: string, props: HyperdriveProps) =>
    declareResource(
      "hyperdrive",
      logicalName,
      withAdopt<HyperdriveProps>({ origin: props.origin }, props)
    )
}

export const Pipelines = {
  pipeline: (logicalName: string) => declareResource("pipeline", logicalName, {})
}

export const DurableObject = {
  of: (logicalName: string, props: DurableObjectProps) => {
    const declared: Mutable<DurableObjectProps> = { className: props.className }
    if (props.sqlite !== undefined) {
      declared.sqlite = props.sqlite
    }
    return declareResource("durableObject", logicalName, declared)
  }
}

export const Workflow = {
  of: (logicalName: string, props: WorkflowProps) => declareResource("workflow", logicalName, props)
}

export const Container = {
  of: (logicalName: string, props: ContainerProps) => {
    const declared: Mutable<ContainerProps> = { className: props.className }
    if (props.image !== undefined) {
      declared.image = props.image
    }
    if (props.maxInstances !== undefined) {
      declared.maxInstances = props.maxInstances
    }
    return declareResource("container", logicalName, declared)
  }
}

export const RateLimit = {
  of: (logicalName: string, props: RateLimitProps) =>
    declareResource("rateLimit", logicalName, props)
}

export const Vectorize = {
  index: (logicalName: string, props: VectorizeProps) =>
    declareResource("vectorize", logicalName, props)
}

export const AnalyticsEngine = {
  dataset: (logicalName: string) => declareResource("analyticsEngine", logicalName, {})
}

export const Ai = {
  of: (logicalName: string) => declareResource("ai", logicalName, {})
}

export const AiGateway = {
  of: (logicalName: string) => declareResource("aiGateway", logicalName, {})
}

export const Browser = {
  of: (logicalName: string) => declareResource("browser", logicalName, {})
}

export const WorkerLoader = {
  of: (logicalName: string) => declareResource("workerLoader", logicalName, {})
}

export const DispatchNamespace = {
  /** Workers for Platforms dispatch namespace. */
  of: (logicalName: string) => declareResource("dispatchNamespace", logicalName, {})
}

export const Images = {
  of: (logicalName: string) => declareResource("images", logicalName, {})
}

export const Email = {
  of: (logicalName: string, props?: EmailProps) => {
    const destinationAddress = props?.destinationAddress
    const declared: EmailProps = destinationAddress === undefined ? {} : { destinationAddress }
    return declareResource("email", logicalName, declared)
  }
}

export const Assets = {
  of: (logicalName: string, props: AssetsProps) => declareResource("assets", logicalName, props)
}

export const Iceberg = {
  catalog: (logicalName: string, props: IcebergProps) =>
    declareResource("iceberg", logicalName, props)
}

export const Route = {
  of: (logicalName: string, props: RouteProps) => {
    const declared: Mutable<RouteProps> = { pattern: props.pattern }
    if (props.zone !== undefined) {
      declared.zone = props.zone
    }
    return declareResource("route", logicalName, declared)
  }
}

export const Cron = {
  of: (logicalName: string, props: CronProps) => declareResource("cron", logicalName, props)
}

export const Secret = {
  /** Name only. The value is never accepted. */
  of: (logicalName: string) => declareResource("secret", logicalName, {})
}

export const Worker = {
  /** Does not upload a script. */
  of: (
    logicalName: string,
    config: {
      readonly entrypoint: string
      readonly bindings?: WorkerProps["bindings"]
      readonly assets?: WorkerProps["assets"]
      readonly crons?: WorkerProps["crons"]
      readonly routes?: WorkerProps["routes"]
      readonly secrets?: WorkerProps["secrets"]
      readonly consumes?: WorkerProps["consumes"]
      readonly tail?: WorkerProps["tail"]
      readonly compatibilityDate?: string
    }
  ) => {
    const declared: Mutable<WorkerProps> = {
      entrypoint: config.entrypoint,
      bindings: config.bindings ?? {}
    }
    if (config.assets !== undefined) {
      declared.assets = config.assets
    }
    if (config.crons !== undefined) {
      declared.crons = config.crons
    }
    if (config.routes !== undefined) {
      declared.routes = config.routes
    }
    if (config.secrets !== undefined) {
      declared.secrets = config.secrets
    }
    if (config.consumes !== undefined) {
      declared.consumes = config.consumes
    }
    if (config.tail !== undefined) {
      declared.tail = config.tail
    }
    if (config.compatibilityDate !== undefined) {
      declared.compatibilityDate = config.compatibilityDate
    }
    return declareResource("worker", logicalName, declared)
  }
}

export const Cloudflare = {
  Ai,
  AiGateway,
  AnalyticsEngine,
  Assets,
  Browser,
  Container,
  Cron,
  D1,
  DispatchNamespace,
  DurableObject,
  Email,
  Hyperdrive,
  Iceberg,
  Images,
  KV,
  Pipelines,
  Queues,
  R2,
  RateLimit,
  Route,
  Secret,
  Vectorize,
  Worker,
  WorkerLoader,
  Workflow
}
