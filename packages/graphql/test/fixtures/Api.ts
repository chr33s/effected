import {
  Context,
  Effect,
  Exit,
  Layer,
  Option,
  Queue,
  Ref,
  Request,
  RequestResolver,
  Schema,
  Stream
} from "effect"
import {
  GraphQLApi,
  GraphQLApiError,
  GraphQLApiMiddleware,
  GraphQLBuilder,
  GraphQLField,
  GraphQLInterface,
  GraphQLObject,
  GraphQLScalar,
  GraphQLServerRequest
} from "../../src/index.ts"
import type { GraphQLPersistedDocuments } from "../../src/index.ts"

// Domain --------------------------------------------------------------------

export const DateTime = GraphQLScalar.make("DateTime", Schema.DateTimeUtcFromString, {
  description: "An ISO-8601 instant"
})

export const Role = Schema.Literals(["ADMIN", "MEMBER"]).annotate({ identifier: "Role" })

export class Post extends Schema.Class<Post, { readonly brand: unique symbol }>("Post")({
  id: GraphQLScalar.ID,
  authorId: Schema.String,
  title: Schema.String
}) {}

export class User extends Schema.Class<User, { readonly brand: unique symbol }>("User")({
  id: GraphQLScalar.ID,
  name: Schema.String.annotate({ description: "Display name" }),
  role: Role,
  age: Schema.optional(GraphQLScalar.Int),
  createdAt: DateTime
}) {}

export const SearchResult = Schema.Union([User, Post]).annotate({ identifier: "SearchResult" })

export const CreateUserInput = Schema.Struct({
  name: Schema.String,
  role: Schema.optional(Role),
  age: Schema.optional(GraphQLScalar.Int)
}).annotate({ identifier: "CreateUserInput" })

export class UserNotFound extends Schema.TaggedError<
  UserNotFound,
  { readonly brand: unique symbol }
>()("UserNotFound", {
  id: Schema.String,
  message: Schema.String
}) {}

export class CurrentUser extends Context.Service<CurrentUser, { readonly name: string }>()(
  "test/CurrentUser"
) {}

// Middleware ----------------------------------------------------------------

const ConnectionParams = Schema.Struct({ authorization: Schema.String })
const decodeConnectionParams = Schema.decodeUnknownOption(ConnectionParams)

// Reads the token from the `authorization` header, or from graphql-ws
// connection params.
export class Auth extends GraphQLApiMiddleware.Service<Auth, { provides: CurrentUser }>()(
  "test/Auth"
) {}

export const AuthLive = Layer.succeed(Auth, (effect) =>
  Effect.gen(function* () {
    const request = yield* GraphQLServerRequest.GraphQLServerRequest
    const token =
      request.headers.authorization ??
      Option.getOrUndefined(
        Option.map(decodeConnectionParams(request.connectionParams), (p) => p.authorization)
      )
    if (token === undefined || token === "bad") {
      return yield* new GraphQLApiError.Unauthenticated({ message: "Missing or invalid token" })
    }
    return yield* Effect.provideService(effect, CurrentUser, { name: token })
  })
)

export class AdminOnly extends GraphQLApiMiddleware.Service<AdminOnly, { requires: CurrentUser }>()(
  "test/AdminOnly"
) {}

export const AdminOnlyLive = Layer.succeed(AdminOnly, (effect) =>
  Effect.gen(function* () {
    const user = yield* CurrentUser
    if (user.name !== "admin") {
      return yield* new GraphQLApiError.Forbidden({ message: "Admins only" })
    }
    return yield* effect
  })
)

// Api -----------------------------------------------------------------------

export const Node = GraphQLInterface.make("Node", {
  schema: Schema.Struct({ id: GraphQLScalar.ID })
}).add(GraphQLField.make("fingerprint", { success: Schema.String }))

export const NodeResult = GraphQLInterface.union(Node, [User, Post])

export const Query = GraphQLObject.Query.add(
  GraphQLField.make("me", { success: Schema.String }),
  GraphQLField.make("user", { args: { id: GraphQLScalar.ID }, success: User, error: UserNotFound }),
  GraphQLField.make("users", {
    args: { role: Schema.optional(Role), first: Schema.optional(GraphQLScalar.Int) },
    success: Schema.Array(User)
  }),
  GraphQLField.make("node", { args: { id: GraphQLScalar.ID }, success: Schema.NullOr(NodeResult) }),
  GraphQLField.make("search", {
    args: { text: Schema.String },
    success: Schema.Array(SearchResult)
  }),
  GraphQLField.make("countUp", {
    args: { to: GraphQLScalar.Int },
    success: GraphQLScalar.Int,
    stream: true
  }),
  GraphQLField.make("slow", { success: Schema.String }),
  GraphQLField.make("boom", { success: Schema.NullOr(Schema.String) }),
  GraphQLField.make("secret", { success: Schema.String }).middleware(AdminOnly),
  GraphQLField.make("echo", {
    args: { meta: Schema.Record(Schema.String, Schema.Unknown) },
    success: GraphQLScalar.JSON
  }),
  GraphQLField.make("wait", { success: Schema.String }),
  GraphQLField.make("limited", { success: Schema.String, error: Schema.Literal("RATE_LIMITED") }),
  GraphQLField.make("big", { success: Schema.Int })
)

export const Mutation = GraphQLObject.Mutation.add(
  GraphQLField.make("createUser", { args: { input: CreateUserInput }, success: User })
)

export const Subscription = GraphQLObject.Subscription.add(
  GraphQLField.make("countdown", { args: { from: GraphQLScalar.Int }, success: GraphQLScalar.Int }),
  GraphQLField.make("userCreated", { success: User }),
  GraphQLField.make("ticks", { success: GraphQLScalar.Int })
)

export const UserObject = GraphQLObject.make("User", { schema: User, implements: [Node] }).add(
  GraphQLField.make("posts", {
    success: Schema.Array(Post),
    description: "Posts written by the user"
  })
)

export const PostObject = GraphQLObject.make("Post", { schema: Post, implements: [Node] })

export const Api = GraphQLApi.make("test")
  .add(Query, Mutation, Subscription, Node, UserObject, PostObject)
  .middleware(Auth)

// Services ------------------------------------------------------------------

const epoch = Schema.decodeSync(Schema.DateTimeUtcFromString)("2026-01-01T00:00:00.000Z")

class GetPosts extends Request.Class<{ readonly authorId: string }, ReadonlyArray<Post>> {}

export class Users extends Context.Service<
  Users,
  {
    readonly all: Effect.Effect<ReadonlyArray<User>>
    readonly create: (input: typeof CreateUserInput.Type) => Effect.Effect<User>
    readonly created: Stream.Stream<User>
    readonly postBatches: Effect.Effect<ReadonlyArray<ReadonlyArray<string>>>
    readonly posts: Effect.Effect<ReadonlyArray<Post>>
    readonly postsOf: (authorId: string) => Effect.Effect<ReadonlyArray<Post>>
    readonly openTicks: Ref.Ref<number>
    readonly waits: Ref.Ref<ReadonlyArray<"completed" | "interrupted">>
  }
>()("test/Users") {
  static readonly layer = Layer.effect(
    Users,
    Effect.gen(function* () {
      const users: Array<User> = [
        new User({ id: "1", name: "Ada", role: "ADMIN", age: 36, createdAt: epoch }),
        new User({ id: "2", name: "Grace", role: "MEMBER", createdAt: epoch })
      ]
      const posts = [
        new Post({ id: "p1", authorId: "1", title: "Notes" }),
        new Post({ id: "p2", authorId: "2", title: "Compilers" }),
        new Post({ id: "p3", authorId: "1", title: "Engines" })
      ]
      const created = yield* Queue.unbounded<User>()
      const batches: Array<ReadonlyArray<string>> = []
      const openTicks = yield* Ref.make(0)
      const waits = yield* Ref.make<ReadonlyArray<"completed" | "interrupted">>([])

      // One call per batch of concurrent `User.posts` lookups.
      const resolver = RequestResolver.make<GetPosts>((entries) =>
        Effect.sync(() => {
          batches.push(entries.map((entry) => entry.request.authorId))
          for (const entry of entries) {
            entry.completeUnsafe(
              Exit.succeed(posts.filter((p) => p.authorId === entry.request.authorId))
            )
          }
        })
      )

      return Users.of({
        all: Effect.succeed(users),
        create: (input) =>
          Effect.gen(function* () {
            const user = new User({
              id: String(users.length + 1),
              name: input.name,
              role: input.role ?? "MEMBER",
              age: input.age,
              createdAt: epoch
            })
            users.push(user)
            yield* Queue.offer(created, user)
            return user
          }),
        created: Stream.fromQueue(created),
        postBatches: Effect.sync(() => batches.slice()),
        posts: Effect.succeed(posts),
        postsOf: (authorId) => Effect.request(new GetPosts({ authorId }), resolver),
        openTicks,
        waits
      })
    })
  )
}

// Handlers ------------------------------------------------------------------

export const QueryLive = GraphQLBuilder.group(Api, "Query", (handlers) =>
  handlers
    .handle("me", () => Effect.map(Effect.service(CurrentUser), (user) => user.name))
    .handle("user", ({ args }) =>
      Effect.gen(function* () {
        const users = yield* Users
        const found = (yield* users.all).find((u) => u.id === args.id)
        if (found === undefined) {
          return yield* new UserNotFound({ id: args.id, message: `No user ${args.id}` })
        }
        return found
      })
    )
    .handleAll({
      users: ({ args }) =>
        Effect.map(Effect.service(Users), (users) => users.all).pipe(
          Effect.flatten,
          Effect.map((all) =>
            all.filter((u) => args.role === undefined || u.role === args.role).slice(0, args.first)
          )
        ),
      node: ({ args }) =>
        Effect.gen(function* () {
          const users = yield* Users
          const nodes: ReadonlyArray<User | Post> = [...(yield* users.all), ...(yield* users.posts)]
          return nodes.find((n) => n.id === args.id) ?? null
        }),
      search: ({ args }) =>
        Effect.gen(function* () {
          const users = yield* Users
          const all = yield* users.all
          const posts = yield* Effect.forEach(all, (u) => users.postsOf(u.id))
          return [
            ...all.filter((u) => u.name.includes(args.text)),
            ...posts.flat().filter((p) => p.title.includes(args.text))
          ]
        }),
      countUp: ({ args }) => Stream.range(1, args.to),
      slow: () => Effect.as(Effect.sleep("20 millis"), "done"),
      boom: () => Effect.die(new Error("database exploded")),
      secret: () => Effect.succeed("42"),
      echo: ({ args }) => Effect.succeed(Schema.decodeUnknownSync(Schema.Json)(args.meta)),
      // Records whether it ran to the end or was interrupted.
      wait: () =>
        Effect.gen(function* () {
          const users = yield* Users
          return yield* Effect.sleep("100 millis").pipe(
            Effect.andThen(Ref.update(users.waits, (w) => [...w, "completed" as const])),
            Effect.as("done"),
            Effect.onInterrupt(() => Ref.update(users.waits, (w) => [...w, "interrupted" as const]))
          )
        }),
      limited: () => Effect.fail("RATE_LIMITED" as const),
      big: () => Effect.succeed(3_000_000_000)
    })
)

export const MutationLive = GraphQLBuilder.group(Api, "Mutation", (handlers) =>
  handlers.handle("createUser", ({ args }) =>
    Effect.flatMap(Effect.service(Users), (users) => users.create(args.input))
  )
)

export const SubscriptionLive = GraphQLBuilder.group(Api, "Subscription", (handlers) =>
  Effect.gen(function* () {
    const users = yield* Users
    return handlers.handleAll({
      countdown: ({ args }) =>
        Stream.range(1, args.from).pipe(Stream.map((i) => args.from - i + 1)),
      userCreated: () => users.created,
      // Counts open streams, so tests can check that cancelling closes them.
      ticks: () =>
        Stream.unwrap(
          Effect.as(
            Ref.update(users.openTicks, (n) => n + 1),
            Stream.iterate(0, (n) => n + 1)
          )
        ).pipe(Stream.ensuring(Ref.update(users.openTicks, (n) => n - 1)))
    })
  })
)

export const NodeLive = GraphQLBuilder.group(Api, "Node", (handlers) =>
  handlers.handle("fingerprint", ({ parent }) => Effect.succeed(`node:${parent.id}`))
)

export const UserLive = GraphQLBuilder.group(Api, "User", (handlers) =>
  handlers.handle("posts", ({ parent }) =>
    Effect.flatMap(Effect.service(Users), (users) => users.postsOf(parent.id))
  )
)

export const layerServer = (options?: {
  readonly builder?: GraphQLBuilder.Options | undefined
  readonly persisted?: Layer.Layer<GraphQLPersistedDocuments.GraphQLPersistedDocuments> | undefined
}) =>
  GraphQLBuilder.layer(Api, options?.builder).pipe(
    Layer.provide([
      QueryLive,
      MutationLive,
      SubscriptionLive,
      NodeLive,
      UserLive,
      AuthLive,
      AdminOnlyLive
    ]),
    Layer.provide(options?.persisted ?? Layer.empty),
    Layer.provideMerge(Users.layer)
  )

export const ServerLive = layerServer()
