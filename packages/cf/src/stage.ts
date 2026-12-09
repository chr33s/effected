import { Context, Layer } from "effect"

/** Physical names are `<app>-<logical>-<stage>`. */
export class Stage extends Context.Service<
  Stage,
  { readonly app: string; readonly name: string }
>()("@chr33s/effected-cf/Stage") {
  static layer(options: { readonly app: string; readonly name: string }) {
    return Layer.succeed(Stage, { app: options.app, name: options.name })
  }
}

const appPattern = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/
const stagePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export const stageKeyProblem = (key: {
  readonly app: string
  readonly stage: string
}): string | undefined => {
  if (!appPattern.test(key.app)) {
    return `app ${key.app} must be 1-32 characters of lowercase letters, numbers, and hyphens, and must not start or end with a hyphen`
  }
  if (!stagePattern.test(key.stage)) {
    return `stage ${key.stage} is not a safe file name`
  }
  return undefined
}
