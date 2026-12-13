import { loadTooling } from "./tooling.ts"

/** The TypeScript content mapper registered as `@chr33s/effected-reylo`; it runs `@chr33s/effected-reylo-tooling`'s. */
await loadTooling("mapper", () => import("@chr33s/effected-reylo-tooling/mapper"))
