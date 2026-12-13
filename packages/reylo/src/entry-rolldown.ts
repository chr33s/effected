import { loadTooling } from "./tooling.ts"

const tooling = await loadTooling(
  "rolldown",
  () => import("@chr33s/effected-reylo-tooling/rolldown")
)

/** `@chr33s/effected-reylo/rolldown`, from `@chr33s/effected-reylo-tooling`. */
export default tooling.default
