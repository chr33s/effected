import { Effect, Option, Schema, SchemaIssue, SchemaTransformation } from "effect"
import { ResourceRejected } from "./errors.ts"
import type { AccountKind, Resource, ResourceKind } from "./resource.ts"

export const locationHints = ["apac", "eeur", "enam", "weur", "wnam", "oc"] as const
export const LocationHint = Schema.Literals(locationHints)
export type LocationHint = typeof LocationHint.Type

export const R2Name = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/, {
    message:
      "an R2 bucket name must be 3-63 characters, use only lowercase letters, numbers, and hyphens, and start and end with a letter or number"
  })
)

/** Queue, Hyperdrive, and Worker names. */
export const DnsName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/, {
    message:
      "the name must be 1-63 characters of lowercase letters, numbers, and hyphens, and must not start or end with a hyphen"
  })
)

const retentionMessage = "messageRetentionSeconds must be an integer from 60 to 1209600"

export const MessageRetention = Schema.Number.check(
  Schema.isInt({ message: retentionMessage }),
  Schema.isBetween({ minimum: 60, maximum: 1_209_600 }, { message: retentionMessage })
)

export const DatabaseOrigin = Schema.Struct({
  database: Schema.NonEmptyString,
  host: Schema.NonEmptyString,
  password: Schema.NonEmptyString,
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
  scheme: Schema.Literals(["postgres", "postgresql", "mysql"]),
  user: Schema.NonEmptyString
})
export type DatabaseOrigin = typeof DatabaseOrigin.Type

const decodeOrigin = Schema.decodeUnknownOption(DatabaseOrigin)
const decodeComponent = Option.liftThrowable(decodeURIComponent)

const parseOrigin = (value: string): Option.Option<DatabaseOrigin> => {
  if (!URL.canParse(value)) {
    return Option.none()
  }
  const url = new URL(value)
  const scheme = url.protocol.slice(0, -1)
  const rawDatabase = url.pathname.slice(1)
  if (rawDatabase.includes("/")) {
    return Option.none()
  }
  const defaultPort = scheme === "mysql" ? 3306 : 5432
  return Option.all({
    user: decodeComponent(url.username),
    password: decodeComponent(url.password),
    database: decodeComponent(rawDatabase)
  }).pipe(
    Option.flatMap((parts) =>
      decodeOrigin({
        ...parts,
        scheme,
        host: url.hostname,
        port: url.port === "" ? defaultPort : Number(url.port)
      })
    )
  )
}

const originMessage =
  "origin must be a postgres or mysql connection string with a user, password, host, and database"

/** A connection string decoded into its parts. Failures never echo the input, which holds a password. */
export const Origin = Schema.String.pipe(
  Schema.decodeTo(
    DatabaseOrigin,
    SchemaTransformation.transformEffect({
      decode: (value) =>
        Effect.fromOption(parseOrigin(value)).pipe(
          Effect.mapError(() => new SchemaIssue.InvalidValue({ message: originMessage }))
        ),
      encode: (origin) =>
        Effect.succeed(
          `${origin.scheme}://${encodeURIComponent(origin.user)}:${encodeURIComponent(origin.password)}@${origin.host}:${origin.port}/${encodeURIComponent(origin.database)}`
        )
    })
  )
)

export const AdoptProps = Schema.Struct({
  /** Take over an existing resource with this name. Removing the declaration later deletes it. */
  adopt: Schema.optionalKey(Schema.Boolean)
})
export type AdoptProps = typeof AdoptProps.Encoded

const corsMessage = "an R2 CORS rule needs at least one method and one origin"

const maxAgeMessage = "an R2 CORS maxAgeSeconds must be an integer from 0 to 86400"

export const CorsRule = Schema.Struct({
  allowed: Schema.Struct({
    methods: Schema.Array(Schema.Literals(["GET", "PUT", "POST", "DELETE", "HEAD"])).check(
      Schema.isMinLength(1, { message: corsMessage })
    ),
    origins: Schema.Array(Schema.String).check(Schema.isMinLength(1, { message: corsMessage })),
    headers: Schema.optionalKey(Schema.Array(Schema.String))
  }),
  id: Schema.optionalKey(Schema.String),
  exposeHeaders: Schema.optionalKey(Schema.Array(Schema.String)),
  maxAgeSeconds: Schema.optionalKey(
    Schema.Number.check(
      Schema.isInt({ message: maxAgeMessage }),
      Schema.isBetween({ minimum: 0, maximum: 86_400 }, { message: maxAgeMessage })
    )
  )
})
export type CorsRule = typeof CorsRule.Encoded

const lifecycleAgeMessage = "an R2 lifecycle maxAge must be a positive integer"

export const LifecycleAgeCondition = Schema.Struct({
  type: Schema.Literal("Age"),
  maxAge: Schema.Number.check(
    Schema.isInt({ message: lifecycleAgeMessage }),
    Schema.isGreaterThan(0, { message: lifecycleAgeMessage })
  )
})

export const LifecycleDateCondition = Schema.Struct({
  type: Schema.Literal("Date"),
  date: Schema.NonEmptyString
})

const LifecycleCondition = Schema.Union([LifecycleAgeCondition, LifecycleDateCondition])

export const LifecycleRule = Schema.Struct({
  id: Schema.NonEmptyString,
  enabled: Schema.Boolean,
  conditions: Schema.Struct({ prefix: Schema.String }),
  abortMultipartUploadsTransition: Schema.optionalKey(
    Schema.Struct({ condition: Schema.optionalKey(LifecycleAgeCondition) })
  ),
  deleteObjectsTransition: Schema.optionalKey(
    Schema.Struct({ condition: Schema.optionalKey(LifecycleCondition) })
  ),
  storageClassTransitions: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        condition: LifecycleCondition,
        storageClass: Schema.Literal("InfrequentAccess")
      })
    )
  )
})
export type LifecycleRule = typeof LifecycleRule.Encoded

export const R2Props = Schema.Struct({
  ...AdoptProps.fields,
  locationHint: Schema.optionalKey(LocationHint),
  /** Replaces the bucket's CORS rules on apply. Empty or absent clears rules apply set. */
  cors: Schema.optionalKey(Schema.Array(CorsRule)),
  /** Replaces the bucket's lifecycle rules on apply. Empty or absent clears rules apply set. */
  lifecycle: Schema.optionalKey(Schema.Array(LifecycleRule))
})
export type R2Props = typeof R2Props.Encoded

export const D1Props = Schema.Struct({
  ...AdoptProps.fields,
  /** Recorded, not applied. */
  migrations: Schema.optionalKey(Schema.String)
})
export type D1Props = typeof D1Props.Encoded

export const KVProps = AdoptProps
export type KVProps = typeof KVProps.Encoded

export const QueueProps = Schema.Struct({
  ...AdoptProps.fields,
  /** 60 to 1,209,600. */
  messageRetentionSeconds: Schema.optionalKey(MessageRetention)
})
export type QueueProps = typeof QueueProps.Encoded

const nonNegativeInt = (field: string) =>
  Schema.Number.check(
    Schema.isInt({ message: `Hyperdrive caching ${field} must be a non-negative integer` }),
    Schema.isGreaterThanOrEqualTo(0, {
      message: `Hyperdrive caching ${field} must be a non-negative integer`
    })
  )

export const HyperdriveCaching = Schema.Struct({
  disabled: Schema.optionalKey(Schema.Boolean),
  maxAge: Schema.optionalKey(nonNegativeInt("maxAge")),
  staleWhileRevalidate: Schema.optionalKey(nonNegativeInt("staleWhileRevalidate"))
})
export type HyperdriveCaching = typeof HyperdriveCaching.Encoded

export const HyperdriveProps = Schema.Struct({
  ...AdoptProps.fields,
  /** Postgres or MySQL connection string. Never logged or stored. */
  origin: Origin,
  caching: Schema.optionalKey(HyperdriveCaching)
})
export type HyperdriveProps = typeof HyperdriveProps.Encoded

export const DurableObjectProps = Schema.Struct({
  className: Schema.String,
  sqlite: Schema.optionalKey(Schema.Boolean),
  /** Logical name of the Worker that exports the class. Required when more than one Worker binds it. */
  worker: Schema.optionalKey(Schema.String)
})
export type DurableObjectProps = typeof DurableObjectProps.Encoded

export const WorkflowProps = Schema.Struct({
  className: Schema.String,
  /** Logical name of the Worker that exports the class. Required when more than one Worker binds it. */
  worker: Schema.optionalKey(Schema.String)
})
export type WorkflowProps = typeof WorkflowProps.Encoded

export const ContainerInstanceType = Schema.Union([
  Schema.Literals(["basic", "lite", "standard-1", "standard-2", "standard-3", "standard-4"]),
  Schema.Struct({
    vcpu: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
    memoryMib: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
    diskMb: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0)))
  })
])
export type ContainerInstanceType = typeof ContainerInstanceType.Encoded

export const ContainerImage = Schema.Union([
  Schema.NonEmptyString,
  Schema.Struct({
    dockerfile: Schema.NonEmptyString,
    buildContext: Schema.optionalKey(Schema.NonEmptyString),
    buildVars: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
  }),
  Schema.Struct({
    reference: Schema.NonEmptyString
  })
])
export type ContainerImage = typeof ContainerImage.Encoded

export const ContainerProps = Schema.Struct({
  className: Schema.String,
  image: Schema.optionalKey(ContainerImage),
  maxInstances: Schema.optionalKey(
    Schema.Int.check(
      Schema.isGreaterThan(0, { message: "container maxInstances must be a positive integer" })
    )
  ),
  instanceType: Schema.optionalKey(ContainerInstanceType),
  /** Logical name of the Worker that exports `className`. Required when more than one Worker exports it. */
  worker: Schema.optionalKey(Schema.String)
})
export type ContainerProps = typeof ContainerProps.Encoded

export const CustomDomain = Schema.Union([
  Schema.NonEmptyString,
  Schema.Struct({
    hostname: Schema.NonEmptyString,
    production: Schema.Boolean,
    previews: Schema.Boolean
  }).check(
    Schema.makeFilter((domain) => domain.production || domain.previews, {
      message: "a custom domain must enable production, previews, or both"
    })
  )
])
export type CustomDomain = typeof CustomDomain.Encoded

export const RateLimitProps = Schema.Struct({
  namespaceId: Schema.String.check(
    Schema.isNonEmpty({ message: "rate limit namespaceId is required" })
  ),
  limit: Schema.Number.check(
    Schema.isInt({ message: "rate limit limit must be a positive integer" }),
    Schema.isGreaterThan(0, { message: "rate limit limit must be a positive integer" })
  ),
  period: Schema.Literals([10, 60]).annotate({
    message: "rate limit period must be 10 or 60 seconds"
  })
})
export type RateLimitProps = typeof RateLimitProps.Encoded

const dimensionsMessage = "Vectorize dimensions must be a positive integer"

export const VectorizeProps = Schema.Struct({
  ...AdoptProps.fields,
  /** Cannot be changed after create. */
  dimensions: Schema.Number.check(
    Schema.isInt({ message: dimensionsMessage }),
    Schema.isGreaterThan(0, { message: dimensionsMessage })
  ),
  /** Cannot be changed after create. */
  metric: Schema.Literals(["cosine", "euclidean", "dot-product"])
})
export type VectorizeProps = typeof VectorizeProps.Encoded

export const AnalyticsEngineProps = Schema.Struct({
  /** The dataset name. Defaults to the physical name. Cloudflare creates it on first write. */
  dataset: Schema.optionalKey(Schema.NonEmptyString)
})
export type AnalyticsEngineProps = typeof AnalyticsEngineProps.Encoded

export const AiGatewayProps = Schema.Struct({
  /** The gateway id. Defaults to the physical name. */
  id: Schema.optionalKey(Schema.NonEmptyString)
})
export type AiGatewayProps = typeof AiGatewayProps.Encoded

export const ArtifactsProps = Schema.Struct({
  /** The namespace name. Defaults to the physical name. */
  namespace: Schema.optionalKey(Schema.NonEmptyString)
})
export type ArtifactsProps = typeof ArtifactsProps.Encoded

export const AssetsProps = Schema.Struct({ directory: Schema.String })
export type AssetsProps = typeof AssetsProps.Encoded

export const RouteProps = Schema.Struct({
  pattern: Schema.String,
  zone: Schema.optionalKey(Schema.String)
})
export type RouteProps = typeof RouteProps.Encoded

export const CronProps = Schema.Struct({ schedule: Schema.String })
export type CronProps = typeof CronProps.Encoded

export const EmailProps = Schema.Struct({ destinationAddress: Schema.optionalKey(Schema.String) })
export type EmailProps = typeof EmailProps.Encoded

const NoProps = Schema.Struct({})

const directoryMessage =
  "directory must be a relative path inside cwd: not absolute, and without .. segments"

/** Where a Worker's `cloudflare.config.ts` is written, relative to `cwd`. */
export const WorkerDirectory = Schema.String.check(
  Schema.isPattern(/^(?![\\/])(?![A-Za-z]:)(?!(?:.*[\\/])?\.\.(?:[\\/]|$))[^\0\r\n]+$/, {
    message: directoryMessage
  })
)

/** A path that stays inside `cwd`: not absolute, and without `..` segments. */
export const isInsideCwd = Schema.is(WorkerDirectory)

const declared = <
  const Kind extends ResourceKind,
  Name extends Schema.Codec<string>,
  Props extends Schema.Top
>(
  kind: Kind,
  physicalName: Name,
  props: Props
) =>
  Schema.Struct({
    kind: Schema.Literal(kind),
    logicalName: Schema.String,
    physicalName,
    props
  })

export const R2Resource = declared("r2", R2Name, R2Props)
export type R2Resource = typeof R2Resource.Type
export const D1Resource = declared("d1", Schema.String, D1Props)
export type D1Resource = typeof D1Resource.Type
export const KVResource = declared("kv", Schema.String, KVProps)
export type KVResource = typeof KVResource.Type
export const QueueResource = declared("queue", DnsName, QueueProps)
export type QueueResource = typeof QueueResource.Type
export const HyperdriveResource = declared("hyperdrive", DnsName, HyperdriveProps)
export type HyperdriveResource = typeof HyperdriveResource.Type
export const VectorizeResource = declared("vectorize", DnsName, VectorizeProps)
export type VectorizeResource = typeof VectorizeResource.Type

/** A Worker named by a tail or service binding. Only its identity is used. */
const WorkerRef = declared("worker", Schema.String, Schema.Unknown)

const namePattern = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,62}[A-Za-z0-9])?$/

const nameMessage = (label: string) =>
  `the ${label} name must be 1-64 letters, numbers, hyphens, and underscores, starting and ending with a letter or number`

/**
 * Bound by its physical name unless an option overrides it. The name in use is checked here, so
 * one with spaces or dots fails plan, not `cf deploy`.
 */
const validName = <T extends { readonly physicalName: string }>(
  label: string,
  nameOf: (resource: T) => string
) =>
  Schema.makeFilter((resource: T) => namePattern.test(nameOf(resource)), {
    message: nameMessage(label)
  })

const AiGatewayResource = declared("aiGateway", Schema.String, AiGatewayProps).check(
  validName("AI Gateway", (r) => r.props.id ?? r.physicalName)
)
const AnalyticsEngineResource = declared(
  "analyticsEngine",
  Schema.String,
  AnalyticsEngineProps
).check(validName("Analytics Engine dataset", (r) => r.props.dataset ?? r.physicalName))
const ArtifactsResource = declared("artifacts", Schema.String, ArtifactsProps).check(
  validName("Artifacts namespace", (r) => r.props.namespace ?? r.physicalName)
)
const WorkflowResource = declared("workflow", Schema.String, WorkflowProps).check(
  validName("Workflow", (r) => r.physicalName)
)

const bindable = [
  R2Resource,
  D1Resource,
  KVResource,
  QueueResource,
  HyperdriveResource,
  VectorizeResource,
  declared("ai", Schema.String, NoProps),
  AiGatewayResource,
  AnalyticsEngineResource,
  ArtifactsResource,
  declared("assets", Schema.String, AssetsProps),
  declared("browser", Schema.String, NoProps),
  declared("container", Schema.String, ContainerProps),
  declared("cron", Schema.String, CronProps),
  declared("dispatchNamespace", Schema.String, NoProps),
  declared("durableObject", Schema.String, DurableObjectProps),
  declared("email", Schema.String, EmailProps),
  declared("iceberg", Schema.String, Schema.Struct({ warehouse: R2Resource })),
  declared("images", Schema.String, NoProps),
  declared("pipeline", Schema.String, NoProps),
  declared("rateLimit", Schema.String, RateLimitProps),
  declared("route", Schema.String, RouteProps),
  declared("secret", Schema.String, NoProps),
  declared("versionMetadata", Schema.String, NoProps),
  declared("workerLoader", Schema.String, NoProps),
  WorkflowResource
] as const

const Binding = Schema.Union([...bindable, WorkerRef])
export type Binding = typeof Binding.Type

export const WorkerResource = declared(
  "worker",
  DnsName,
  Schema.Struct({
    ...AdoptProps.fields,
    entrypoint: Schema.String,
    directory: Schema.optionalKey(WorkerDirectory),
    deploy: Schema.optionalKey(Schema.Literals(["external", "apply"])),
    bindings: Schema.Record(Schema.String, Binding),
    vars: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    assets: Schema.optionalKey(declared("assets", Schema.String, AssetsProps)),
    crons: Schema.optionalKey(Schema.Array(declared("cron", Schema.String, CronProps))),
    routes: Schema.optionalKey(Schema.Array(declared("route", Schema.String, RouteProps))),
    domains: Schema.optionalKey(Schema.Array(CustomDomain)),
    secrets: Schema.optionalKey(Schema.Array(declared("secret", Schema.String, NoProps))),
    consumes: Schema.optionalKey(Schema.Array(QueueResource)),
    tail: Schema.optionalKey(WorkerRef),
    compatibilityDate: Schema.optionalKey(Schema.String),
    compatibilityFlags: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    workersDev: Schema.optionalKey(Schema.Boolean),
    previewUrls: Schema.optionalKey(Schema.Boolean)
  })
)
export type WorkerResource = typeof WorkerResource.Type

/** A declaration whose props have been decoded and checked for its kind. */
export const DeclaredResource = Schema.Union([...bindable, WorkerResource])
export type DeclaredResource = typeof DeclaredResource.Type

export type AccountResource = Extract<DeclaredResource, { readonly kind: AccountKind }>

const decodeDeclared = Schema.decodeUnknownEffect(DeclaredResource)

/** The one place props are checked. Everything after it uses the decoded types. */
export const decodeResource = (resource: Resource) =>
  decodeDeclared(resource).pipe(
    Effect.mapError(
      (error) =>
        new ResourceRejected({
          kind: resource.kind,
          logicalName: resource.logicalName,
          message: `${resource.physicalName}: ${error.message}`
        })
    )
  )
