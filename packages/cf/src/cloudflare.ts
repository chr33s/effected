import { Effect } from "effect"
import type { DuplicateDeclaration } from "./errors.ts"
import type {
  AdoptProps,
  AiGatewayProps,
  AnalyticsEngineProps,
  ArtifactsProps,
  AssetsProps,
  ContainerProps,
  CronProps,
  D1Props,
  DurableObjectProps,
  EmailProps,
  HyperdriveProps,
  KVProps,
  QueueProps,
  R2Props,
  RateLimitProps,
  RouteProps,
  VectorizeProps,
  WorkflowProps
} from "./props.ts"
import type { Mutable, Resource, ResourceKind } from "./resource.ts"
import { Registry } from "./stack.ts"
import { Stage } from "./stage.ts"

export type {
  AdoptProps,
  AiGatewayProps,
  AnalyticsEngineProps,
  ArtifactsProps,
  AssetsProps,
  CorsRule,
  ContainerProps,
  CronProps,
  D1Props,
  DurableObjectProps,
  EmailProps,
  HyperdriveProps,
  KVProps,
  QueueProps,
  R2Props,
  RateLimitProps,
  RouteProps,
  VectorizeProps,
  WorkflowProps
} from "./props.ts"

export interface IcebergProps {
  readonly warehouse: Resource<"r2">
}

export interface WorkerProps extends AdoptProps {
  /** Relative to `directory`, the way `cloudflare.config.ts` imports it. */
  readonly entrypoint: string
  /** Where `cloudflare.config.ts` is written, relative to `cwd`. Defaults to `.`. One Worker per directory. */
  readonly directory?: string
  /** `apply` builds and deploys the Worker with `cf`. `external`, the default, leaves deploys to you. */
  readonly deploy?: "external" | "apply"
  readonly bindings: { readonly [name: string]: Resource }
  readonly assets?: Resource<"assets", AssetsProps>
  readonly crons?: ReadonlyArray<Resource<"cron", CronProps>>
  readonly routes?: ReadonlyArray<Resource<"route", RouteProps>>
  readonly secrets?: ReadonlyArray<Resource<"secret", Record<string, never>>>
  readonly consumes?: ReadonlyArray<Resource<"queue", QueueProps>>
  readonly tail?: Resource<"worker">
  readonly compatibilityDate?: string
}

const withAdopt = <Props extends AdoptProps>(declared: Props, props: AdoptProps | undefined) =>
  props?.adopt === true ? { ...declared, adopt: true } : declared

const declareResource = Effect.fnUntraced(function* <Kind extends ResourceKind, Props>(
  kind: Kind,
  logicalName: string,
  props: Props
): Effect.fn.Return<Resource<Kind, Props>, DuplicateDeclaration, Stage | Registry> {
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
  /** `cors` replaces the bucket's CORS rules on apply. */
  bucket: (logicalName: string, props?: R2Props) => {
    const declared: Mutable<R2Props> = {}
    if (props?.locationHint !== undefined) {
      declared.locationHint = props.locationHint
    }
    if (props?.cors !== undefined) {
      declared.cors = props.cors
    }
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
    if (props.worker !== undefined) {
      declared.worker = props.worker
    }
    return declareResource("durableObject", logicalName, declared)
  }
}

export const Workflow = {
  /** Exported by one Worker, as a Durable Object is. Its name is the physical name. */
  of: (logicalName: string, props: WorkflowProps) => {
    const declared: Mutable<WorkflowProps> = { className: props.className }
    if (props.worker !== undefined) {
      declared.worker = props.worker
    }
    return declareResource("workflow", logicalName, declared)
  }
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
  /** Created on apply. `dimensions` and `metric` cannot change after that. */
  index: (logicalName: string, props: VectorizeProps) =>
    declareResource(
      "vectorize",
      logicalName,
      withAdopt<VectorizeProps>({ dimensions: props.dimensions, metric: props.metric }, props)
    )
}

export const AnalyticsEngine = {
  /** `dataset` names it; the physical name otherwise. Cloudflare creates it on first write. */
  dataset: (logicalName: string, props?: AnalyticsEngineProps) => {
    const dataset = props?.dataset
    const declared: AnalyticsEngineProps = dataset === undefined ? {} : { dataset }
    return declareResource("analyticsEngine", logicalName, declared)
  }
}

export const Artifacts = {
  /** `namespace` names it; the physical name otherwise. Not created by apply. */
  namespace: (logicalName: string, props?: ArtifactsProps) => {
    const namespace = props?.namespace
    const declared: ArtifactsProps = namespace === undefined ? {} : { namespace }
    return declareResource("artifacts", logicalName, declared)
  }
}

export const Ai = {
  of: (logicalName: string) => declareResource("ai", logicalName, {})
}

export const AiGateway = {
  /**
   * Bound as a text variable holding the gateway id: `id`, or the physical name. Pass it to
   * `env.AI.gateway(id)`. Not created by apply.
   */
  of: (logicalName: string, props?: AiGatewayProps) => {
    const id = props?.id
    const declared: AiGatewayProps = id === undefined ? {} : { id }
    return declareResource("aiGateway", logicalName, declared)
  }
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
  /** Apply records its deployment, deploys it when `deploy` is `apply`, and deletes it once it is removed. */
  of: (
    logicalName: string,
    config: {
      readonly entrypoint: string
      readonly directory?: string
      readonly deploy?: "external" | "apply"
      /** Track a Worker that is already deployed under this name. */
      readonly adopt?: boolean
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
    if (config.directory !== undefined) {
      declared.directory = config.directory
    }
    if (config.deploy !== undefined) {
      declared.deploy = config.deploy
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
    return declareResource("worker", logicalName, withAdopt(declared, config))
  }
}

export const Cloudflare = {
  Ai,
  AiGateway,
  AnalyticsEngine,
  Artifacts,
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
