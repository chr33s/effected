import { loadTooling } from "./tooling.ts"

/** `node --import @chr33s/effected-reylo/register`: installs `@chr33s/effected-reylo-tooling`'s `.sql` loader. */
await loadTooling("register", () => import("@chr33s/effected-reylo-tooling/register"))
