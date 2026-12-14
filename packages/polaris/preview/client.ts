/**
 * Mounts one `Demo` into each `[data-demo]` cell of `preview.html`.
 */
import { Effect, Layer } from "effect"
import { BrowserHost } from "effect/ui/html"
import { Demo } from "./demo.ts"

const mounts: Array<Layer.Layer<never>> = [
  ...document.querySelectorAll<HTMLElement>("[data-demo]")
].map((element) =>
  BrowserHost.mount(Demo, { id: element.dataset.demo ?? "" }, element, {
    head: false,
    key: element.dataset.demo
  })
)

Effect.runFork(Layer.launch(Layer.mergeAll(Layer.empty, ...mounts)))
