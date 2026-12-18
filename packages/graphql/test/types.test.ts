// Compile-time checks: `npm run typecheck` fails if an expectation breaks.
// @effect-diagnostics missingEffectError:off
import { it } from "node:test"
import { Effect, Stream } from "effect"
import type { Layer } from "effect"
import { GraphQLApiError, GraphQLBuilder } from "../src/index.ts"
import { Api, CurrentUser, UserNotFound, Users } from "./fixtures/Api.ts"

it("checks handlers at compile time", () => {
  GraphQLBuilder.group(Api, "Mutation", (handlers) =>
    // @ts-expect-error the result must be a User
    handlers.handle("createUser", () => Effect.succeed("not a user"))
  )

  GraphQLBuilder.group(Api, "Mutation", (handlers) =>
    handlers.handle("createUser", ({ args }) =>
      // @ts-expect-error UserNotFound is not declared on createUser
      Effect.fail(new UserNotFound({ id: args.input.name, message: "no" }))
    )
  )

  // Built-in errors are always allowed.
  GraphQLBuilder.group(Api, "Mutation", (handlers) =>
    handlers.handle("createUser", () =>
      Effect.fail(new GraphQLApiError.Forbidden({ message: "no" }))
    )
  )

  // @ts-expect-error every field needs a handler
  GraphQLBuilder.group(Api, "Mutation", (handlers) => handlers)

  GraphQLBuilder.group(Api, "User", (handlers) =>
    // @ts-expect-error a field can only be handled once
    handlers.handle("posts", () => Effect.succeed([])).handle("posts", () => Effect.succeed([]))
  )

  GraphQLBuilder.group(Api, "Subscription", (handlers) =>
    handlers.handleAll({
      // @ts-expect-error subscription handlers return a Stream
      countdown: () => Effect.succeed(1),
      userCreated: () => Stream.empty,
      ticks: () => Stream.make(1)
    })
  )

  // @ts-expect-error Post has no fields resolved by handlers
  GraphQLBuilder.group(Api, "Post", (handlers) => handlers)

  // Object handlers receive the decoded parent.
  GraphQLBuilder.group(Api, "User", (handlers) =>
    handlers.handle("posts", ({ parent }) => {
      const id: string = parent.id
      return Effect.succeed(id === "" ? [] : [])
    })
  )

  // Services middleware provides are not required by the Layer; others are.
  const layer: Layer.Layer<
    GraphQLBuilder.Group<"test", "Mutation">,
    never,
    Users
  > = GraphQLBuilder.group(Api, "Mutation", (handlers) =>
    handlers.handle("createUser", ({ args }) =>
      Effect.gen(function* () {
        yield* CurrentUser
        const users = yield* Users
        return yield* users.create(args.input)
      })
    )
  )
  void layer
})
