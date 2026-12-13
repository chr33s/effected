import { loadTooling } from "./tooling.ts"

const tooling = await loadTooling("rollup", () => import("@chr33s/effected-reylo-tooling/rollup"))

/** `@chr33s/effected-reylo/rollup`, from `@chr33s/effected-reylo-tooling`. */
export default tooling.default
