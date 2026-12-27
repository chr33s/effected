import { Context, Layer, Schema } from "effect"

/** Physical names are `<app>-<logical>-<stage>`. */
export class Stage extends Context.Service<
  Stage,
  { readonly app: string; readonly name: string }
>()("@chr33s/effected-cf/Stage") {
  static layer(options: { readonly app: string; readonly name: string }) {
    return Layer.succeed(Stage, { app: options.app, name: options.name })
  }
}

/** The name a stack gives a resource. Apply deletes only what has it. */
export const physicalNameOf = (
  key: { readonly app: string; readonly stage: string },
  logicalName: string
): string => `${key.app}-${logicalName.toLowerCase()}-${key.stage}`

const AppName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/, {
    message:
      "app must be 1-32 characters of lowercase letters, numbers, and hyphens, and must not start or end with a hyphen"
  })
)

const StageName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, {
    message:
      "stage must be 1-64 letters, numbers, dots, underscores, and hyphens, and start with a letter or number"
  })
)

/** An app and stage that are safe to use as file names and physical name parts. */
export const ValidStageKey = Schema.Struct({ app: AppName, stage: StageName })
