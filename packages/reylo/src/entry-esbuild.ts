import { loadTooling } from "./tooling.ts"

const tooling = await loadTooling("esbuild", () => import("@chr33s/effected-reylo-tooling/esbuild"))

/** `@chr33s/effected-reylo/esbuild`, from `@chr33s/effected-reylo-tooling`. */
export default tooling.default
