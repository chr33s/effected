import { register } from "node:module"

// Run the fbtee compiler on test sources, as the Vite plugin does in an app.
register("./fbtee-hooks.ts", import.meta.url)
