import { loadTooling } from "./tooling.ts"

const tooling = await loadTooling("vite", () => import("@chr33s/effected-reylo-tooling/vite"))

/** `@chr33s/effected-reylo/vite`, from `@chr33s/effected-reylo-tooling`. */
export default tooling.default
