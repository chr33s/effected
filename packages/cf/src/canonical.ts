import { Schema } from "effect"
import { createHash } from "node:crypto"
import { resourceKinds } from "./resource.ts"
import type { Resource } from "./resource.ts"

export const resourceKey = (resource: {
  readonly kind: string
  readonly logicalName: string
}): string => `${resource.kind}:${resource.logicalName}`

type PropValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | Resource
  | ReadonlyArray<PropValue>
  | PropMap

interface PropMap {
  readonly [key: string]: PropValue
}

interface MutablePropMap {
  [key: string]: PropValue
}

export const isRecord = (value: unknown): value is PropMap =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const ResourceShape = Schema.Struct({
  kind: Schema.Literals(resourceKinds),
  logicalName: Schema.String,
  physicalName: Schema.String,
  props: Schema.Unknown
})

export const isResource = (value: unknown): value is Resource =>
  Schema.is(ResourceShape)(value) && "props" in value

const canonicalize = (value: unknown): PropValue => {
  if (isResource(value)) {
    const identity: PropMap = { kind: value.kind, logicalName: value.logicalName }
    return identity
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item))
  }
  if (isRecord(value)) {
    const sorted: MutablePropMap = {}
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalize(value[key])
    }
    return sorted
  }
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    value === null ||
    value === undefined
  ) {
    return value
  }
  return null
}

export const canonicalProps = (resource: Resource): string =>
  JSON.stringify(canonicalize(resource.props))

export const isAccountKind = (kind: string): kind is "d1" | "hyperdrive" | "kv" | "queue" | "r2" =>
  kind === "d1" || kind === "hyperdrive" || kind === "kv" || kind === "queue" || kind === "r2"

export const locationHints = ["apac", "eeur", "enam", "weur", "wnam", "oc"] as const
export type LocationHint = (typeof locationHints)[number]

export const isLocationHint = (value: string): value is LocationHint =>
  (locationHints as ReadonlyArray<string>).includes(value)

export const locationHintOf = (resource: Resource): string | undefined => {
  if (!isRecord(resource.props)) {
    return undefined
  }
  const hint = resource.props["locationHint"]
  return typeof hint === "string" ? hint : undefined
}

export const adoptOf = (resource: Resource): boolean =>
  isRecord(resource.props) && resource.props["adopt"] === true

export const retentionOf = (resource: Resource): number | undefined => {
  if (!isRecord(resource.props)) {
    return undefined
  }
  const retention = resource.props["messageRetentionSeconds"]
  return typeof retention === "number" ? retention : undefined
}

export const retentionOutOfRange = (retention: number): boolean =>
  !Number.isInteger(retention) || retention < 60 || retention > 1_209_600

const r2Name = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/
const dnsName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/** `undefined` when Cloudflare and `cf deploy` accept the name. */
export const physicalNameProblem = (kind: string, name: string): string | undefined => {
  if (kind === "r2" && !r2Name.test(name)) {
    return `R2 bucket name ${name} must be 3-63 characters, use only lowercase letters, numbers, and hyphens, and start and end with a letter or number`
  }
  if ((kind === "queue" || kind === "hyperdrive" || kind === "worker") && !dnsName.test(name)) {
    return `${kind} name ${name} must be 1-63 characters of lowercase letters, numbers, and hyphens, and must not start or end with a hyphen`
  }
  return undefined
}

export interface DatabaseOrigin {
  readonly database: string
  readonly host: string
  readonly password: string
  readonly port: number
  readonly scheme: "postgres" | "postgresql" | "mysql"
  readonly user: string
}

export const originOf = (resource: Resource): string | undefined => {
  if (!isRecord(resource.props)) {
    return undefined
  }
  const origin = resource.props["origin"]
  return typeof origin === "string" ? origin : undefined
}

/** Never echoes the raw string, which holds a password. */
export const parseOrigin = (value: string): DatabaseOrigin | undefined => {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  const scheme = url.protocol.slice(0, -1)
  if (scheme !== "postgres" && scheme !== "postgresql" && scheme !== "mysql") {
    return undefined
  }
  const rawDatabase = url.pathname.slice(1)
  const port = url.port === "" ? (scheme === "mysql" ? 3306 : 5432) : Number(url.port)
  if (
    url.username === "" ||
    url.password === "" ||
    url.hostname === "" ||
    rawDatabase === "" ||
    rawDatabase.includes("/") ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535
  ) {
    return undefined
  }
  let user: string
  let password: string
  let database: string
  try {
    user = decodeURIComponent(url.username)
    password = decodeURIComponent(url.password)
    database = decodeURIComponent(rawDatabase)
  } catch {
    return undefined
  }
  if (user === "" || password === "" || database === "") {
    return undefined
  }
  return {
    database,
    host: url.hostname,
    password,
    port,
    scheme,
    user
  }
}

const originDigest = (origin: string): string => createHash("sha256").update(origin).digest("hex")

export const rateLimitProblem = (resource: Resource): string | undefined => {
  if (!isRecord(resource.props)) {
    return "rate limit is missing namespaceId, limit, and period"
  }
  const namespaceId = resource.props["namespaceId"]
  const limit = resource.props["limit"]
  const period = resource.props["period"]
  if (typeof namespaceId !== "string" || namespaceId === "") {
    return "rate limit namespaceId is required"
  }
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit <= 0) {
    return "rate limit limit must be a positive integer"
  }
  if (period !== 10 && period !== 60) {
    return "rate limit period must be 10 or 60 seconds"
  }
  return undefined
}

/** Hashes only props the API sees. Connection strings are digested, never stored. */
export const apiPropsHash = (resource: Resource): string => {
  if (resource.kind === "r2") {
    return JSON.stringify({ locationHint: locationHintOf(resource) ?? null })
  }
  if (resource.kind === "queue") {
    return JSON.stringify({ messageRetentionSeconds: retentionOf(resource) ?? null })
  }
  if (resource.kind === "hyperdrive") {
    const origin = originOf(resource)
    return JSON.stringify({ origin: origin === undefined ? null : originDigest(origin) })
  }
  return "{}"
}

export interface WorkerView {
  readonly entrypoint: string
  readonly compatibilityDate: string | undefined
  readonly assetsDirectory: string | undefined
  readonly bindings: ReadonlyArray<readonly [string, Resource]>
  readonly crons: ReadonlyArray<string>
  readonly routes: ReadonlyArray<{ readonly pattern: string; readonly zone: string | undefined }>
  readonly secrets: ReadonlyArray<string>
  readonly consumes: ReadonlyArray<string>
}

const stringProp = (record: PropMap, key: string): string | undefined => {
  const value = record[key]
  return typeof value === "string" ? value : undefined
}

const resourceArray = (value: unknown): ReadonlyArray<Resource> => {
  if (!Array.isArray(value)) {
    return []
  }
  return value.filter(isResource)
}

export const workerView = (resource: Resource): WorkerView | undefined => {
  if (resource.kind !== "worker" || !isRecord(resource.props)) {
    return undefined
  }
  const entrypoint = stringProp(resource.props, "entrypoint")
  if (entrypoint === undefined) {
    return undefined
  }
  const bindings = resource.props["bindings"]
  const pairs: Array<readonly [string, Resource]> = []
  if (isRecord(bindings)) {
    for (const [name, value] of Object.entries(bindings)) {
      if (isResource(value)) {
        pairs.push([name, value])
      }
    }
  }
  const assets = resource.props["assets"]
  let assetsDirectory: string | undefined
  if (isResource(assets) && isRecord(assets.props)) {
    assetsDirectory = stringProp(assets.props, "directory")
  }
  const routes = resourceArray(resource.props["routes"]).flatMap((route) => {
    if (!isRecord(route.props)) {
      return []
    }
    const pattern = stringProp(route.props, "pattern")
    if (pattern === undefined) {
      return []
    }
    return [{ pattern, zone: stringProp(route.props, "zone") }]
  })
  const crons = resourceArray(resource.props["crons"]).flatMap((cron) => {
    if (!isRecord(cron.props)) {
      return []
    }
    const schedule = stringProp(cron.props, "schedule")
    return schedule === undefined ? [] : [schedule]
  })
  const secrets = resourceArray(resource.props["secrets"]).map((secret) => secret.logicalName)
  const consumes = resourceArray(resource.props["consumes"]).flatMap((queue) =>
    queue.kind === "queue" ? [queue.physicalName] : []
  )
  return {
    entrypoint,
    compatibilityDate: stringProp(resource.props, "compatibilityDate"),
    assetsDirectory,
    bindings: pairs,
    crons,
    routes,
    secrets,
    consumes
  }
}
