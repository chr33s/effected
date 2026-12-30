/**
 * Persisted documents: operations stored on the server and sent by id.
 *
 * **Details**
 *
 * When this service is provided, the server resolves:
 *
 * - `documentId`, from the GraphQL over HTTP persisted documents proposal
 *   (a `documentId` body field or `GET` param, usually `sha256:<hex>`).
 * - `extensions.persistedQuery.sha256Hash`, automatic persisted queries. A
 *   request with the hash and no query is answered from the store, or with a
 *   `PERSISTED_QUERY_NOT_FOUND` error; the client then retries with the
 *   query, which the server checks against the hash and stores when
 *   `register` is set.
 *
 * With `allowArbitraryOperations: false`, requests must use a stored
 * document: a trusted-documents allowlist.
 *
 * @since 0.1.0
 */
import { Context, Effect, Layer, Option } from "effect"
import { Digest } from "effect/crypto"

/**
 * The persisted document store.
 *
 * @category services
 * @since 0.1.0
 */
export class GraphQLPersistedDocuments extends Context.Service<
  GraphQLPersistedDocuments,
  {
    /** Looks up a document by id, `sha256:<hex>` or a bare hash. */
    readonly get: (id: string) => Effect.Effect<Option.Option<string>>
    /** Stores a document sent with its hash. Unset, the store is read-only. */
    readonly register: ((id: string, document: string) => Effect.Effect<void>) | undefined
    /** Whether requests may send document text that is not stored. */
    readonly allowArbitraryOperations: boolean
  }
>()("@chr33s/effected-graphql/GraphQLPersistedDocuments") {}

/**
 * Options of {@link layerMemory}.
 *
 * @category models
 * @since 0.1.0
 */
export interface MemoryOptions {
  /** Documents known up front, by id. */
  readonly documents?: Readonly<Record<string, string>> | undefined
  /** Store documents sent with their hash (automatic persisted queries). Defaults to `true`. */
  readonly register?: boolean | undefined
  /** How many registered documents to keep, least recently used first out. Defaults to `1000`. */
  readonly capacity?: number | undefined
  /** How many characters of registered documents to keep in all. Defaults to `10_000_000`. */
  readonly maxSize?: number | undefined
  /** Whether requests may send document text that is not stored. Defaults to `true`. */
  readonly allowArbitraryOperations?: boolean | undefined
}

const sha256Prefix = /^sha256:/i
const sha256Hex = /^[0-9a-f]{64}$/i

const bareHash = (id: string) => {
  const bare = id.replace(sha256Prefix, "")
  return sha256Hex.test(bare) ? bare.toLowerCase() : bare
}

/**
 * The SHA-256 hash of a document, as lowercase hex.
 *
 * @category utils
 * @since 0.1.0
 */
export const hash = (document: string): Effect.Effect<string> =>
  Digest.Digest.use((digest) =>
    digest.digestHex(Digest.sha256, new TextEncoder().encode(document))
  ).pipe(Effect.provide(Digest.layerWebCrypto))

/**
 * Keeps documents in memory.
 *
 * **Example** (Trusted documents only)
 *
 * ```ts
 * import { GraphQLPersistedDocuments } from "@chr33s/effected-graphql"
 * import manifest from "./persisted-documents.json" with { type: "json" }
 *
 * export const PersistedDocumentsLive = GraphQLPersistedDocuments.layerMemory({
 *   documents: manifest,
 *   register: false,
 *   allowArbitraryOperations: false
 * })
 * ```
 *
 * @category layers
 * @since 0.1.0
 */
export const layerMemory = (options?: MemoryOptions): Layer.Layer<GraphQLPersistedDocuments> =>
  Layer.sync(GraphQLPersistedDocuments, () => {
    const fixed = new Map(
      Object.entries(options?.documents ?? {}).map(([id, document]) => [bareHash(id), document])
    )
    const registered = new Map<string, string>()
    const capacity = options?.capacity ?? 1000
    const maxSize = options?.maxSize ?? 10_000_000
    let size = 0
    return GraphQLPersistedDocuments.of({
      get: (id) =>
        Effect.sync(() => {
          const key = bareHash(id)
          const document = fixed.get(key) ?? registered.get(key)
          if (document !== undefined && registered.has(key)) {
            registered.delete(key)
            registered.set(key, document)
          }
          return Option.fromUndefinedOr(document)
        }),
      register:
        options?.register === false
          ? undefined
          : (id, document) =>
              Effect.sync(() => {
                const key = bareHash(id)
                if (
                  capacity <= 0 ||
                  document.length > maxSize ||
                  registered.has(key) ||
                  fixed.has(key)
                ) {
                  return
                }
                registered.set(key, document)
                size += document.length
                for (const [oldest, evicted] of registered) {
                  if (registered.size <= capacity && size <= maxSize) {
                    break
                  }
                  registered.delete(oldest)
                  size -= evicted.length
                }
              }),
      allowArbitraryOperations: options?.allowArbitraryOperations ?? true
    })
  })
