// oxlint-disable typescript/no-explicit-any -- handlers are erased to `AnyHandler` at runtime
import {
  Cause,
  Context,
  Data,
  Effect,
  Option,
  Predicate,
  Result,
  Schema,
  SchemaAST,
  Scope,
  Stream
} from "effect"
import type { unhandled } from "effect/Types"
import {
  execute as executeDocument,
  experimentalExecuteIncrementally,
  getOperationAST,
  GraphQLError,
  NoSchemaIntrospectionCustomRule,
  OperationTypeNode,
  parse,
  specifiedRules,
  subscribe as subscribeDocument,
  Kind,
  validate
} from "graphql"
import type {
  DirectiveNode,
  DocumentNode,
  FragmentDefinitionNode,
  OperationDefinitionNode,
  SelectionSetNode,
  ExecutionArgs,
  GraphQLResolveInfo,
  ResponsePath,
  ValidationRule
} from "graphql"
import type { Any as AnyApi } from "../GraphQLApi.ts"
import { AnyError, codes } from "../GraphQLApiError.ts"
import type { AnyService, FieldInfo } from "../GraphQLApiMiddleware.ts"
import type { Any as AnyObject } from "../GraphQLObject.ts"
import { GraphQLPersistedDocuments, hash } from "../GraphQLPersistedDocuments.ts"
import { GraphQLServerRequest } from "../GraphQLServerRequest.ts"
import type { Request } from "../GraphQLServerRequest.ts"
import { GraphQLServer, Response } from "./model.ts"
import type { ExecutionResult, RunOptions } from "./model.ts"
import { checkLimits, documentSize } from "./limits.ts"
import type { OperationLimits } from "./limits.ts"
import { build, stripNulls } from "./schema.ts"
import type { ExecutionContextValue, MakeResolvers } from "./schema.ts"

/** Options of `GraphQLBuilder.layer`. */
export interface Options {
  /**
   * Replace the message of unexpected errors and defects with
   * `Unexpected error.` and hide field suggestions. Defaults to `true`.
   */
  readonly maskedErrors?: boolean | undefined
  /** Allow introspection queries. Defaults to `true`. */
  readonly introspection?: boolean | undefined
  /** Support `@defer` and `@stream`. Defaults to `true`. */
  readonly incremental?: boolean | undefined
  /** Extra validation rules, run after the specified rules. */
  readonly validationRules?: ReadonlyArray<ValidationRule> | undefined
  /** How many parsed documents to cache. Defaults to `1000`. */
  readonly documentCacheSize?: number | undefined
  /**
   * How much memory parsed documents may hold in the cache in all, in bytes,
   * estimated from their length and tokens. Defaults to `33_554_432` (32 MiB).
   */
  readonly documentCacheMaxSize?: number | undefined
  /** The longest document text accepted, in characters. Defaults to `100_000`. */
  readonly maxDocumentLength?: number | undefined
  /**
   * The most lexical tokens a document may have. Defaults to `20_000`.
   *
   * This and the limits below do not apply to trusted documents, when
   * `GraphQLPersistedDocuments` has `allowArbitraryOperations: false`. Set a
   * limit to `Infinity` to turn it off.
   */
  readonly maxDocumentTokens?: number | undefined
  /** How deep an operation may nest fields, not counting introspection. Defaults to `20`. */
  readonly maxDepth?: number | undefined
  /**
   * The most fields an operation may select, with the fields of a fragment
   * counted each time it is spread. Defaults to `10_000`.
   */
  readonly maxFields?: number | undefined
  /** The most aliases an operation may use, counted like `maxFields`. Defaults to `200`. */
  readonly maxAliases?: number | undefined
  /**
   * The most fields an operation may select under `__schema` and `__type`,
   * counted like `maxFields`. Defaults to `1_000`; GraphiQL selects about 230.
   */
  readonly maxIntrospectionFields?: number | undefined
}

/** A handler with its types erased. */
export type AnyHandler = (options: {
  readonly args: any
  readonly parent: any
  readonly path: ReadonlyArray<string | number>
}) => Effect.Effect<unknown, unknown> | Stream.Stream<unknown, unknown>

/** The handlers of one type, and the services captured when they were built. */
export interface GroupImpl {
  readonly handlers: ReadonlyMap<string, AnyHandler>
  readonly context: Context.Context<never>
}

/** The service holding the handlers of one type in one API. */
export interface Group<ApiId extends string, Name extends string> {
  readonly _: unique symbol
  readonly apiId: ApiId
  readonly name: Name
}

export const groupTag = <ApiId extends string, Name extends string>(apiId: ApiId, name: Name) =>
  Context.Service<Group<ApiId, Name>, GroupImpl>(
    `@chr33s/effected-graphql/GraphQLBuilder/${apiId}/${name}`
  )

type AnyMiddleware = (
  effect: Effect.Effect<unknown, unhandled>,
  options: { readonly field: FieldInfo | undefined }
) => Effect.Effect<unknown, unhandled, GraphQLServerRequest>

// -----------------------------------------------------------------------------
// Errors
// -----------------------------------------------------------------------------

class ArgumentsError extends Data.TaggedError("ArgumentsError")<{
  readonly cause: Schema.SchemaError
}> {}

/** A handler failure, carried as a value so the promise graphql-js sees can reject with it. */
class Thrown extends Data.TaggedClass("Thrown")<{ readonly error: GraphQLError }> {}

/** A subscription stream's failure, sent as its last event. */
class StreamFailure extends Data.TaggedClass("StreamFailure")<{ readonly error: GraphQLError }> {}

const isThrown = (u: unknown): u is Thrown => Predicate.isTagged(u, "Thrown")
const isStreamFailure = (u: unknown): u is StreamFailure => Predicate.isTagged(u, "StreamFailure")
const isArgumentsError = (u: unknown): u is ArgumentsError =>
  Predicate.isTagged(u, "ArgumentsError")
const isBuiltIn = Schema.is(AnyError)
const isJsonObject = Schema.is(Schema.Record(Schema.String, Schema.Json))
const isJson = Schema.is(Schema.Json)
const isHttpApiStatus = Schema.is(Schema.Struct({ httpApiStatus: Schema.Int }))

/** The HTTP status of an exposed error, for responses without data. */
const statuses = new WeakMap<Error, number>()

const exposed = (message: string, extensions: Schema.JsonObject, status: number): GraphQLError => {
  const error = new GraphQLError(message, { extensions })
  statuses.set(error, status)
  return error
}

// The `httpApiStatus` annotation of the member of `schema` that `error` matches.
const statusOfAst = (ast: SchemaAST.AST, error: unknown): number | undefined => {
  if (SchemaAST.isSuspend(ast)) {
    return statusOfAst(ast.thunk(), error)
  }
  if (SchemaAST.isUnion(ast)) {
    for (const member of ast.types) {
      const found = statusOfAst(member, error)
      if (found !== undefined) {
        return found
      }
    }
  }
  const annotations = SchemaAST.resolve(ast)
  if (isHttpApiStatus(annotations) && Schema.is(Schema.make(ast))(error)) {
    return annotations.httpApiStatus
  }
  return undefined
}

const statusOf = (schema: Schema.Top, error: unknown): number | undefined =>
  statusOfAst(schema.ast, error)

const encodeDeclared = Effect.fnUntraced(function* (error: unknown, schema: Schema.Top) {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the encoding services are required by `GraphQLBuilder.layer`
  const codec = schema as Schema.Codec<unknown, unknown>
  const encoded = yield* Effect.option(Schema.encodeUnknownEffect(codec)(error))
  if (Option.isNone(encoded)) {
    return undefined
  }
  if (!isJsonObject(encoded.value)) {
    // A declared error that encodes to a string or another JSON value.
    const value = encoded.value
    const code = Predicate.isString(value) ? value : "BAD_REQUEST"
    const message = Predicate.isError(error) && error.message !== "" ? error.message : code
    return exposed(
      message,
      isJson(value) ? { code, value } : { code },
      statusOf(schema, error) ?? 400
    )
  }
  const { _tag, message, ...rest } = encoded.value
  const fallback = Predicate.isError(error) && error.message !== "" ? error.message : undefined
  const text = Predicate.isString(message)
    ? message
    : (fallback ?? (Predicate.isString(_tag) ? _tag : "Error"))
  return exposed(
    text,
    { code: Predicate.isString(_tag) ? _tag : "BAD_REQUEST", ...rest },
    statusOf(schema, error) ?? 400
  )
})

export const makeErrorMapper =
  (maskedErrors: boolean) =>
  (cause: Cause.Cause<unknown>, schemas: ReadonlyArray<Schema.Top>): Effect.Effect<GraphQLError> =>
    Effect.gen(function* () {
      const failure = Cause.findErrorOption(cause)
      if (Option.isSome(failure)) {
        const error = failure.value
        if (isArgumentsError(error)) {
          return exposed(
            `Invalid arguments: ${error.cause.message}`,
            { code: "BAD_USER_INPUT" },
            400
          )
        }
        if (isBuiltIn(error)) {
          return exposed(
            error.message,
            { code: codes[error._tag], ...error.extensions },
            statusOf(AnyError, error) ?? 400
          )
        }
        for (const schema of schemas) {
          if (Schema.is(schema)(error)) {
            const mapped = yield* encodeDeclared(error, schema)
            if (mapped !== undefined) {
              return mapped
            }
          }
        }
      }
      if (!Cause.hasInterruptsOnly(cause)) {
        yield* Effect.logError("GraphQL handler failed", cause)
      }
      return exposed(
        maskedErrors ? "Unexpected error." : Cause.pretty(cause),
        { code: "INTERNAL_SERVER_ERROR" },
        500
      )
    })

// -----------------------------------------------------------------------------
// Results
// -----------------------------------------------------------------------------

// JSON.stringify applies `toJSON` (GraphQLError) and flattens graphql-js's
// null-prototype objects.
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))
const toJson = (value: unknown): Schema.Json => decodeJson(JSON.stringify(value) ?? "null")

const isFormattedErrors = Schema.is(Schema.Array(Schema.Struct({ message: Schema.String })))
const isJsonArray = Schema.is(Schema.Array(Schema.Json))

const format = (payload: unknown): ExecutionResult => {
  const json = toJson(payload)
  if (!isJsonObject(json)) {
    return {}
  }
  const out: { -readonly [K in keyof ExecutionResult]: ExecutionResult[K] } = {}
  const { data, errors, extensions, hasNext, pending, incremental, completed } = json
  if (isJsonObject(data) || data === null) {
    out.data = data
  }
  if (isFormattedErrors(errors) && errors.length > 0) {
    out.errors = errors
  }
  if (isJsonObject(extensions)) {
    out.extensions = extensions
  }
  if (Predicate.isBoolean(hasNext)) {
    out.hasNext = hasNext
  }
  if (isJsonArray(pending)) {
    out.pending = pending
  }
  if (isJsonArray(incremental)) {
    out.incremental = incremental
  }
  if (isJsonArray(completed)) {
    out.completed = completed
  }
  return out
}

const statusOfErrors = (errors: ReadonlyArray<GraphQLError>): number =>
  errors.reduce(
    (status, error) => Math.max(status, statuses.get(error.originalError ?? error) ?? 400),
    0
  ) || 400

const single = (outcome: {
  readonly data?: unknown
  readonly errors?: ReadonlyArray<GraphQLError> | undefined
}): Response =>
  Response.Result({
    result: format(outcome),
    // A response with `data`, even `null`, is a 200; only one without is an error status.
    status:
      outcome.data === undefined && outcome.errors !== undefined
        ? statusOfErrors(outcome.errors)
        : 200,
    wellFormed: true,
    executed: true
  })

export const requestError = (
  message: string,
  options?: { readonly status?: number; readonly code?: string }
): Response =>
  Response.Result({
    result: {
      errors: [
        options?.code === undefined ? { message } : { message, extensions: { code: options.code } }
      ]
    },
    status: options?.status ?? 400,
    wellFormed: options?.code !== undefined,
    executed: false
  })

const pathToArray = (path: ResponsePath | undefined): Array<string | number> => {
  const out: Array<string | number> = []
  for (let p = path; p !== undefined; p = p.prev) {
    out.unshift(p.key)
  }
  return out
}

interface Resolved {
  readonly query: string
  /** Stores an automatic persisted query, once the operation is allowed to run. */
  readonly register: Effect.Effect<void>
}

const resolved = (query: string, register: Effect.Effect<void> = Effect.void): Resolved => ({
  query,
  register
})

// Whether the selected operation uses an active @defer or @stream, through
// its selections and the fragments they spread.
const usesIncremental = (
  document: DocumentNode,
  operation: OperationDefinitionNode,
  variables: { readonly [name: string]: Schema.Json } | undefined
): boolean => {
  const fragments = new Map<string, FragmentDefinitionNode>()
  for (const definition of document.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(definition.name.value, definition)
    }
  }
  const active = (directive: DirectiveNode): boolean => {
    if (directive.name.value !== "defer" && directive.name.value !== "stream") {
      return false
    }
    const condition = directive.arguments?.find((argument) => argument.name.value === "if")?.value
    if (condition?.kind === Kind.BOOLEAN) {
      return condition.value
    }
    if (condition?.kind === Kind.VARIABLE) {
      const provided = variables?.[condition.name.value]
      if (provided !== undefined) {
        return provided !== false
      }
      const def = operation.variableDefinitions?.find(
        (v) => v.variable.name.value === condition.name.value
      )?.defaultValue
      return def?.kind === Kind.BOOLEAN ? def.value : true
    }
    return true
  }
  const seen = new Set<string>()
  const visitSet = (set: SelectionSetNode | undefined): boolean =>
    set?.selections.some((selection) => {
      if (selection.directives?.some(active) === true) {
        return true
      }
      if (selection.kind === Kind.FRAGMENT_SPREAD) {
        const name = selection.name.value
        if (seen.has(name)) {
          return false
        }
        seen.add(name)
        return visitSet(fragments.get(name)?.selectionSet)
      }
      return visitSet(selection.selectionSet)
    }) ?? false
  return visitSet(operation.selectionSet)
}

const PersistedQuery = Schema.Struct({
  persistedQuery: Schema.Struct({ version: Schema.Literal(1), sha256Hash: Schema.String })
})
const decodePersistedQuery = Schema.decodeUnknownOption(PersistedQuery)

// -----------------------------------------------------------------------------
// Engine
// -----------------------------------------------------------------------------

const aborted = (signal: AbortSignal): Effect.Effect<void> =>
  Effect.callback((resume) => {
    if (signal.aborted) {
      resume(Effect.void)
      return
    }
    const onAbort = () => resume(Effect.void)
    signal.addEventListener("abort", onAbort, { once: true })
    return Effect.sync(() => signal.removeEventListener("abort", onAbort))
  })

export const make = Effect.fnUntraced(function* (api: AnyApi, options?: Options) {
  const context = yield* Effect.context<never>()
  const layerContext = Context.omit(Scope.Scope)(context)
  const persisted = yield* Effect.serviceOption(GraphQLPersistedDocuments)
  const maskedErrors = options?.maskedErrors ?? true
  const incrementalEnabled = options?.incremental ?? true
  const mapError = makeErrorMapper(maskedErrors)

  const middleware = (tag: AnyService): AnyMiddleware => {
    const implementation: unknown = Context.getUnsafe(context, tag)
    if (!Predicate.isFunction(implementation)) {
      throw new Error(`GraphQLBuilder: middleware ${tag.key} is not provided`)
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- type boundary: a middleware service is an `Implementation`
    return implementation as AnyMiddleware
  }

  const groups = new Map<string, GroupImpl>()
  const owners: Array<AnyObject> = [...api.objects, ...api.objects.flatMap((o) => o.interfaces)]
  for (const owner of owners) {
    if (Object.keys(owner.fields).length > 0 && !groups.has(owner.name)) {
      groups.set(owner.name, Context.getUnsafe(context, groupTag(api.id, owner.name)))
    }
  }

  // Decoded parents, shared by the handled fields of each type.
  const parentCaches = new Map<string, WeakMap<object, unknown>>()

  const makeResolvers: MakeResolvers = (owner, field) => {
    const group = groups.get(owner.name)
    const handler = group?.handlers.get(field.name)
    if (group === undefined || handler === undefined) {
      throw new Error(`GraphQLBuilder: no handler for ${owner.name}.${field.name}`)
    }
    const chain = [...owner.middlewares, ...field.middlewares]
      .map((tag) => ({ tag, run: middleware(tag) }))
      .reverse()
    const errorSchemas = [field.error, ...chain.map(({ tag }) => tag.error)].filter(
      Predicate.isNotUndefined
    )
    const argsAst = SchemaAST.toEncoded(field.args.ast)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the decoding services are required by `GraphQLBuilder.layer`
    const decodeArgs = Schema.decodeUnknownEffect(field.args as Schema.Codec<unknown, unknown>)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the encoding services are required by `GraphQLBuilder.layer`
    const encode = Schema.encodeUnknownEffect(field.success as Schema.Codec<unknown, unknown>)
    const parentSchema =
      owner.kind === "Object" || owner.kind === "Interface" ? owner.schema : undefined
    const decodeParent =
      parentSchema === undefined
        ? undefined
        : // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the decoding services are required by `GraphQLBuilder.layer`
          Schema.decodeUnknownEffect(parentSchema as Schema.Codec<unknown, unknown>)
    const parents = parentCaches.get(owner.name) ?? new WeakMap<object, unknown>()
    parentCaches.set(owner.name, parents)
    const streaming = owner.kind === "Subscription" || field.stream

    const parent = (source: unknown): Effect.Effect<unknown> => {
      if (decodeParent === undefined) {
        return Effect.void
      }
      if (Predicate.isObject(source) && parents.has(source)) {
        return Effect.succeed(parents.get(source))
      }
      return Effect.map(Effect.orDie(decodeParent(source)), (decoded) => {
        if (Predicate.isObject(source)) {
          parents.set(source, decoded)
        }
        return decoded
      })
    }

    // Decodes the arguments and parent and calls the handler, inside the
    // middleware chain. `use` receives the handler's Effect or Stream.
    const call = <A>(
      source: unknown,
      raw: unknown,
      ctx: ExecutionContextValue,
      info: GraphQLResolveInfo,
      use: (
        result: Effect.Effect<unknown, unknown> | Stream.Stream<unknown, unknown>
      ) => Effect.Effect<A, unknown>
      // oxlint-disable-next-line quality/no-unknown-returns -- a graphql-js resolver returns the encoded field value
    ): Promise<unknown> => {
      const path = pathToArray(info.path)
      let effect: Effect.Effect<unknown, unknown, GraphQLServerRequest> = Effect.gen(function* () {
        const args = yield* Effect.mapError(
          decodeArgs(stripNulls(argsAst, raw)),
          (cause) => new ArgumentsError({ cause })
        )
        return yield* use(handler({ args, parent: yield* parent(source), path }))
      })
      const fieldInfo = { parentType: owner.name, fieldName: field.name, path }
      for (const { run } of chain) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- middleware treats the failures of the rest of the chain as opaque
        effect = run(effect as Effect.Effect<unknown, unhandled>, { field: fieldInfo })
      }
      return Effect.runPromiseWith(
        Context.merge(Context.merge(layerContext, group.context), ctx.context)
      )(
        effect.pipe(
          // Without its own scope, a call would add its finalizers to the scope
          // of the connection or of the handlers' Layer.
          Effect.scoped,
          Effect.provideService(GraphQLServerRequest, ctx.request),
          Effect.withSpan("GraphQLServer.resolve", {
            attributes: {
              "graphql.field.parent_type": owner.name,
              "graphql.field.name": field.name,
              "graphql.field.path": path.join(".")
            }
          }),
          Effect.catchCause((cause) =>
            Effect.map(mapError(cause, errorSchemas), (e) => new Thrown({ error: e }))
          )
        ),
        { signal: ctx.signal }
      ).then((value) => (isThrown(value) ? Promise.reject(value.error) : value))
    }

    // Each element is encoded; a failure ends the stream with a GraphQL error.
    const toIterable = (
      result: Effect.Effect<unknown, unknown> | Stream.Stream<unknown, unknown>,
      onFailure: "event" | "throw",
      signal: AbortSignal
    ) =>
      Effect.gen(function* () {
        if (!Stream.isStream(result)) {
          return yield* Effect.die(
            new Error(`GraphQLBuilder: ${owner.name}.${field.name} must return a Stream`)
          )
        }
        const streamContext = yield* Effect.context<never>()
        const events: Stream.Stream<unknown, GraphQLError> = result.pipe(
          Stream.mapEffect((value) => Effect.orDie(encode(value))),
          Stream.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Stream.fromEffect(Effect.interrupt)
              : Stream.fromEffect(
                  Effect.flatMap(mapError(cause, errorSchemas), (error) =>
                    onFailure === "event"
                      ? Effect.succeed(new StreamFailure({ error }))
                      : Effect.fail(error)
                  )
                )
          ),
          // The scope of the call is closed by the time the stream runs.
          Stream.scoped,
          Stream.interruptWhen(aborted(signal))
        )
        return Stream.toAsyncIterableWith(
          events,
          Context.merge(Context.merge(layerContext, group.context), streamContext)
        )
      })

    if (owner.kind === "Subscription") {
      return {
        subscribe: (source, raw, ctx, info) =>
          call(source, raw, ctx, info, (result) => toIterable(result, "event", ctx.signal)),
        resolve: (payload: unknown) => {
          if (isStreamFailure(payload)) {
            throw payload.error
          }
          return payload
        }
      }
    }
    if (streaming) {
      return {
        resolve: (source, raw, ctx, info) =>
          call(source, raw, ctx, info, (result) => toIterable(result, "throw", ctx.signal))
      }
    }
    return {
      resolve: (source, raw, ctx, info) =>
        call(source, raw, ctx, info, (result) =>
          Effect.isEffect(result)
            ? Effect.flatMap(result, (value) => Effect.orDie(encode(value)))
            : Effect.die(
                new Error(`GraphQLBuilder: ${owner.name}.${field.name} must return an Effect`)
              )
        )
    }
  }

  const schema = build(api, makeResolvers, { incremental: incrementalEnabled })

  // Operation middleware, outermost first, applied innermost first.
  const operationChain = api.middlewares.map((tag) => ({ tag, run: middleware(tag) })).reverse()
  const operationErrors = operationChain
    .map(({ tag }) => tag.error)
    .filter(Predicate.isNotUndefined)

  const rules = [
    ...specifiedRules,
    ...(options?.introspection === false ? [NoSchemaIntrospectionCustomRule] : []),
    ...(options?.validationRules ?? [])
  ]

  // With an allowlist, every document that gets this far is a stored one.
  const trusted = Option.isSome(persisted) && !persisted.value.allowArbitraryOperations
  const limits: OperationLimits | undefined = trusted
    ? undefined
    : {
        maxDepth: options?.maxDepth ?? 20,
        maxFields: options?.maxFields ?? 10_000,
        maxAliases: options?.maxAliases ?? 200,
        maxIntrospectionFields: options?.maxIntrospectionFields ?? 1000
      }
  const maxLexicalTokens = trusted ? undefined : (options?.maxDocumentTokens ?? 20_000)

  // Parsed and validated documents, keyed by text, least recently used first.
  type Prepared =
    | { readonly document: DocumentNode; readonly size: number; readonly errors?: undefined }
    | { readonly document?: undefined; readonly errors: ReadonlyArray<GraphQLError> }
  const cacheSize = options?.documentCacheSize ?? 1000
  const cacheMaxSize = options?.documentCacheMaxSize ?? 32 * 1024 * 1024
  let cachedSize = 0
  const maxDocumentLength = options?.maxDocumentLength ?? 100_000
  const documents = new Map<string, Extract<Prepared, { readonly document: DocumentNode }>>()
  const prepare = (query: string): Prepared => {
    const cached = documents.get(query)
    if (cached !== undefined) {
      documents.delete(query)
      documents.set(query, cached)
      return cached
    }
    const parsed = Result.try({
      try: () => {
        const document = parse(query, { maxLexicalTokens })
        return { document, exceeded: limits === undefined ? [] : checkLimits(document, limits) }
      },
      catch: (error) => new GraphQLError(Predicate.isError(error) ? error.message : String(error))
    })
    if (Result.isFailure(parsed)) {
      return { errors: [parsed.failure] }
    }
    const { document, exceeded } = parsed.success
    const errors =
      exceeded.length > 0
        ? exceeded
        : validate(schema, document, rules, { hideSuggestions: maskedErrors })
    // Only valid documents are cached, so invalid ones cannot fill the cache.
    if (errors.length > 0) {
      return { errors }
    }
    const entry = { document, size: documentSize(query, document) }
    if (cacheSize <= 0 || entry.size > cacheMaxSize) {
      return entry
    }
    documents.set(query, entry)
    cachedSize += entry.size
    for (const [oldest, { size }] of documents) {
      if (documents.size <= cacheSize && cachedSize <= cacheMaxSize) {
        break
      }
      documents.delete(oldest)
      cachedSize -= size
    }
    return entry
  }

  // The document text of a request: sent, or looked up by id or hash.

  const resolveDocument = (request: Request): Effect.Effect<Resolved | Response> =>
    Effect.gen(function* () {
      const apq = decodePersistedQuery(request.extensions)
      const store = Option.getOrUndefined(persisted)
      if (request.documentId !== undefined) {
        if (store === undefined) {
          return requestError("Persisted documents are not supported.", {
            code: "PERSISTED_QUERY_NOT_SUPPORTED"
          })
        }
        const document = yield* store.get(request.documentId)
        return Option.isSome(document)
          ? resolved(document.value)
          : requestError("Persisted document not found.", {
              code: "PERSISTED_QUERY_NOT_FOUND",
              status: 404
            })
      }
      const query = request.query
      if (Option.isSome(apq)) {
        const sha = apq.value.persistedQuery.sha256Hash.toLowerCase()
        if (query === undefined || query === "") {
          if (store === undefined) {
            return requestError("Persisted queries are not supported.", {
              code: "PERSISTED_QUERY_NOT_SUPPORTED"
            })
          }
          const document = yield* store.get(sha)
          return Option.isSome(document)
            ? resolved(document.value)
            : requestError("PersistedQueryNotFound", { code: "PERSISTED_QUERY_NOT_FOUND" })
        }
        if ((yield* hash(query)) !== sha) {
          return requestError("Provided sha256Hash does not match the query.", {
            code: "BAD_REQUEST"
          })
        }
        if (
          store !== undefined &&
          !store.allowArbitraryOperations &&
          Option.isNone(yield* store.get(sha))
        ) {
          return requestError("Only persisted documents may run.", {
            code: "PERSISTED_QUERY_ONLY",
            status: 403
          })
        }
        const register = store?.register
        return resolved(query, register === undefined ? Effect.void : register(sha, query))
      }
      if (query === undefined || query === "") {
        return requestError("Must provide query string.")
      }
      if (
        store !== undefined &&
        !store.allowArbitraryOperations &&
        Option.isNone(yield* store.get(yield* hash(query)))
      ) {
        return requestError("Only persisted documents may run.", {
          code: "PERSISTED_QUERY_ONLY",
          status: 403
        })
      }
      return resolved(query)
    })

  const withOperationMiddleware = (
    request: Request,
    effect: Effect.Effect<Response>
  ): Effect.Effect<Response> => {
    let wrapped: Effect.Effect<unknown, unknown, GraphQLServerRequest> = effect
    for (const { run } of operationChain) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- middleware treats the failures of the rest of the chain as opaque
      wrapped = run(wrapped as Effect.Effect<unknown, unhandled>, { field: undefined })
    }
    return Effect.flatMap(Effect.context<never>(), (callerContext) =>
      wrapped.pipe(
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- middleware returns what the rest of the chain returned
        Effect.map((response) => response as Response),
        Effect.catchCause((cause) =>
          Effect.map(mapError(cause, operationErrors), (error) =>
            Response.Result({
              result: { errors: [error.toJSON()] },
              status: statusOfErrors([error]),
              wellFormed: true,
              executed: false
            })
          )
        ),
        Effect.provideService(GraphQLServerRequest, request),
        Effect.provide(Context.merge(layerContext, callerContext))
      )
    )
  }

  const run = (request: Request, runOptions?: RunOptions): Effect.Effect<Response> =>
    Effect.gen(function* () {
      const span = yield* Effect.orDie(Effect.currentSpan)
      const variables = Predicate.isNullish(request.variables) ? undefined : request.variables
      if (variables !== undefined && !isJsonObject(variables)) {
        return requestError("Variables must be an object.")
      }
      const extensions = Predicate.isNullish(request.extensions) ? undefined : request.extensions
      if (extensions !== undefined && !isJsonObject(extensions)) {
        return requestError("Extensions must be an object.")
      }
      const operationName = Predicate.isNullish(request.operationName)
        ? undefined
        : request.operationName
      if (operationName !== undefined && !Predicate.isString(operationName)) {
        return requestError("Operation name must be a string.")
      }
      if (request.query !== undefined && request.query.length > maxDocumentLength) {
        return requestError("The document is too large.", { status: 413 })
      }
      const resolvedDocument = yield* resolveDocument(request)
      if (!("query" in resolvedDocument)) {
        return resolvedDocument
      }
      // Middleware wraps parsing and validation too, so a caller it rejects
      // learns nothing about the schema from validation errors.
      const operationEffect: Effect.Effect<Response> = Effect.gen(function* () {
        const prepared = prepare(resolvedDocument.query)
        if (prepared.errors !== undefined) {
          return Response.Result({
            result: { errors: prepared.errors.map((e) => e.toJSON()) },
            status: 400,
            wellFormed: true,
            executed: false
          })
        }
        const { document } = prepared
        const operation = getOperationAST(document, operationName)
        if (Predicate.isNullish(operation)) {
          return requestError(
            operationName === undefined
              ? "Must provide operation name if query contains multiple operations."
              : `Unknown operation named "${operationName}".`
          )
        }
        if (
          runOptions?.allowIncremental === false &&
          usesIncremental(document, operation, variables)
        ) {
          return requestError(
            "@defer and @stream need multipart/mixed, an event stream or a WebSocket.",
            {
              status: 406
            }
          )
        }
        if (
          operation.operation === OperationTypeNode.MUTATION &&
          runOptions?.allowMutations === false
        ) {
          return requestError("Mutations need a POST request.", { status: 405 })
        }
        span.attribute("graphql.operation.type", operation.operation)
        span.attribute("graphql.operation.name", operation.name?.value ?? "")
        const isSubscription = operation.operation === OperationTypeNode.SUBSCRIPTION
        if (isSubscription && runOptions?.allowSubscriptions === false) {
          return requestError("Subscriptions need an event stream or a WebSocket.", { status: 406 })
        }

        const args = (signal: AbortSignal, context: Context.Context<never>): ExecutionArgs => ({
          schema,
          document,
          operationName,
          variableValues: variables,
          contextValue: { context, request, signal } satisfies ExecutionContextValue,
          abortSignal: signal,
          hideSuggestions: maskedErrors
        })

        yield* resolvedDocument.register
        const context = yield* Effect.context<never>()
        // Event streams outlive this effect, so they are aborted when the
        // stream ends rather than with the fiber.
        // @effect-diagnostics-next-line abortControllerInEffect:off -- event streams outlive the fiber
        const controller = new AbortController()
        const stream = (
          first: ReadonlyArray<unknown>,
          rest: AsyncIterable<unknown>,
          incremental: boolean
        ) =>
          Response.Stream({
            results: Stream.fromIterable(first).pipe(
              Stream.concat(Stream.fromAsyncIterable(rest, (error) => error)),
              Stream.map(format),
              Stream.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Stream.fromEffect(Effect.interrupt)
                  : Stream.fromEffect(
                      Effect.map(mapError(cause, []), (error) => ({ errors: [error.toJSON()] }))
                    )
              ),
              Stream.ensuring(Effect.sync(() => controller.abort()))
            ),
            incremental
          })
        // Interrupting the operation aborts graphql-js and the running handlers.
        const abortOnInterrupt = Effect.onInterrupt(() => Effect.sync(() => controller.abort()))
        if (isSubscription) {
          const outcome = yield* Effect.promise(() =>
            Promise.resolve(subscribeDocument(args(controller.signal, context)))
          ).pipe(abortOnInterrupt)
          return Symbol.asyncIterator in outcome ? stream([], outcome, false) : single(outcome)
        }
        // graphql-js only runs a schema with @defer and @stream incrementally.
        if (!incrementalEnabled) {
          return single(
            yield* Effect.promise((signal) =>
              Promise.resolve(executeDocument(args(signal, context)))
            )
          )
        }
        const outcome = yield* Effect.promise(() =>
          Promise.resolve(experimentalExecuteIncrementally(args(controller.signal, context)))
        ).pipe(abortOnInterrupt)
        if ("initialResult" in outcome) {
          return stream([outcome.initialResult], outcome.subsequentResults, true)
        }
        controller.abort()
        return single(outcome)
      })

      return yield* withOperationMiddleware(request, operationEffect)
    }).pipe(
      // `run` never fails: a defect, such as a failing persisted document
      // store, is a masked error response.
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.map(mapError(cause, []), (error) =>
            Response.Result({
              result: { errors: [error.toJSON()] },
              status: 500,
              wellFormed: true,
              executed: false
            })
          )
      ),
      Effect.withSpan("GraphQLServer.run")
    )

  const execute = (request: Request): Effect.Effect<ExecutionResult> =>
    Effect.map(
      run(request, { allowSubscriptions: false, allowIncremental: false }),
      Response.$match({
        Result: ({ result }) => result,
        Stream: () => ({ errors: [{ message: "Use subscribe for a streamed response." }] })
      })
    )

  const subscribe = (request: Request): Stream.Stream<ExecutionResult> =>
    Stream.unwrap(
      Effect.map(
        run(request),
        Response.$match({
          Result: ({ result }) => Stream.make(result),
          Stream: ({ results }) => results
        })
      )
    )

  return GraphQLServer.of({ schema, run, execute, subscribe })
})
