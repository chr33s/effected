import { Effect, Predicate, Schema } from "effect"
import { Digest } from "effect/crypto"
import type { AccountResource } from "./props.ts"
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
  if (Predicate.isObject(value)) {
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

/** Hex SHA-256 of text or bytes. Needs `Digest`. */
export const sha256 = (input: string | Uint8Array) =>
  Digest.Digest.use((digest) =>
    digest.digestHex(
      Digest.sha256,
      typeof input === "string" ? new TextEncoder().encode(input) : input
    )
  )

/** The origin string as declared. 0.1.0 hashed it before decoding, so saved hashes depend on it. */
const declaredOrigin = (declaration: Resource | undefined): string | undefined => {
  const props: unknown = declaration?.props
  return Predicate.isObject(props) && typeof props["origin"] === "string"
    ? props["origin"]
    : undefined
}

/**
 * The hash of what one create call sets, before any follow-up call such as R2 CORS rules. A
 * resource recorded with it is brought up to its declared props by the next apply's update.
 */
export const createdPropsHash = (resource: AccountResource): string =>
  resource.kind === "r2"
    ? JSON.stringify({ locationHint: resource.props.locationHint ?? null })
    : ""

/** Hashes only props the API sees. A Hyperdrive origin is digested, never stored. Needs `Digest`. */
export const apiPropsHash = Effect.fnUntraced(function* (
  resource: AccountResource,
  declaration: Resource | undefined
) {
  switch (resource.kind) {
    case "r2": {
      const cors = resource.props.cors ?? []
      const lifecycle = resource.props.lifecycle ?? []
      // Without rules, the hash 0.3 wrote, so existing buckets plan no change.
      if (cors.length === 0 && lifecycle.length === 0) {
        return createdPropsHash(resource)
      }
      const hashed: MutablePropMap = { locationHint: resource.props.locationHint ?? null }
      if (cors.length > 0) {
        hashed["cors"] = canonicalize(cors)
      }
      if (lifecycle.length > 0) {
        hashed["lifecycle"] = canonicalize(lifecycle)
      }
      return JSON.stringify(hashed)
    }
    case "vectorize":
      return JSON.stringify({
        dimensions: resource.props.dimensions,
        metric: resource.props.metric
      })
    case "queue":
      return JSON.stringify({
        messageRetentionSeconds: resource.props.messageRetentionSeconds ?? null
      })
    case "hyperdrive": {
      const origin = declaredOrigin(declaration)
      const hashed: MutablePropMap = {
        origin: origin === undefined ? null : yield* sha256(origin)
      }
      if (resource.props.caching !== undefined) {
        hashed["caching"] = canonicalize(resource.props.caching)
      }
      return JSON.stringify(hashed)
    }
    case "d1":
    case "kv":
      return "{}"
  }
})
