import { register } from "node:module"

/** Usage: `node --import @chr33s/effected-reylo/register`. */
register(new URL("./loader.js", import.meta.url), {
  parentURL: import.meta.url
})
