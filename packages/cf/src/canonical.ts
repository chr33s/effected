import { Effect, Layer, Option, Predicate, Schema } from "effect"
import { Digest, Kdf, Password, SecureRandom } from "effect/crypto"
import type { AccountResource, HyperdriveResource } from "./props.ts"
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

/** What {@link apiPropsHash} needs, on WebCrypto. Origins are hashed with PBKDF2 at 600,000 iterations. */
export const layerHashing = Layer.merge(
  Digest.layerWebCrypto,
  Password.layer({ algorithm: Kdf.pbkdf2Sha256 }).pipe(
    Layer.provide([Kdf.layerWebCrypto, SecureRandom.layerWebCrypto])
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

const hyperdriveHash = (resource: HyperdriveResource, origin: string | null): string => {
  const hashed: MutablePropMap = { origin }
  if (resource.props.caching !== undefined) {
    hashed["caching"] = canonicalize(resource.props.caching)
  }
  return JSON.stringify(hashed)
}

const decodeOriginHash = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ origin: Schema.String }))
)

/**
 * A salted PBKDF2 hash of the origin, since it holds the database password and state may be read
 * by people who must not learn it. `previous` is returned when it is a hash of the same origin.
 */
const originHash = Effect.fnUntraced(function* (origin: string, previous: string | undefined) {
  const passwords = yield* Password.Password
  const stored = Option.getOrUndefined(decodeOriginHash(previous))?.origin
  if (stored !== undefined) {
    // State is untrusted, and verify runs any cost a hash names, so only the current one counts.
    const current = yield* passwords.needsRehash(stored).pipe(
      Effect.map((stale) => !stale),
      Effect.orElseSucceed(() => false)
    )
    if (
      current &&
      (yield* passwords.verify(origin, stored).pipe(Effect.orElseSucceed(() => false)))
    ) {
      return stored
    }
  }
  return yield* Effect.orDie(passwords.hash(origin))
})

/**
 * Whether `propsHash` is what versions up to 0.5.1 wrote for these props, with an unsalted
 * SHA-256 of the origin. Such an entry needs its hash replaced, but no update. Needs `Digest`.
 */
export const matchesLegacyHash = Effect.fnUntraced(function* (
  resource: HyperdriveResource,
  declaration: Resource | undefined,
  propsHash: string
) {
  const origin = declaredOrigin(declaration)
  return origin !== undefined && propsHash === hyperdriveHash(resource, yield* sha256(origin))
})

/**
 * Hashes only props the API sees. A Hyperdrive origin is salted and hashed, never stored, so pass
 * the recorded hash as `previous` to get it back when nothing changed. Needs `Password`.
 */
export const apiPropsHash = Effect.fnUntraced(function* (
  resource: AccountResource,
  declaration: Resource | undefined,
  previous?: string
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
      return hyperdriveHash(
        resource,
        origin === undefined ? null : yield* originHash(origin, previous)
      )
    }
    case "d1":
    case "kv":
      return "{}"
  }
})
