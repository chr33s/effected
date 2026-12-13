/** The `@chr33s/effected-reylo-tooling` version these entries forward to. */
export const TOOLING_VERSION = "0.10.0"

/** Load a `@chr33s/effected-reylo-tooling` entry (an optional peer), naming the package when it is missing. */
export async function loadTooling<A>(entry: string, load: () => Promise<A>): Promise<A> {
  try {
    return await load()
  } catch (error) {
    if (!isMissing(error)) {
      throw error
    }

    throw new Error(
      `@chr33s/effected-reylo/${entry} runs the SQL compiler, which is installed separately: npm install -D @chr33s/effected-reylo-tooling@${TOOLING_VERSION}`,
      { cause: error }
    )
  }
}

function isMissing(cause: unknown): boolean {
  return (
    cause instanceof Error &&
    "code" in cause &&
    cause.code === "ERR_MODULE_NOT_FOUND" &&
    cause.message.includes("'@chr33s/effected-reylo-tooling")
  )
}
