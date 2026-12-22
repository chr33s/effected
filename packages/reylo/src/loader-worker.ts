import { workerData } from "node:worker_threads"
import { EXITED, IDLE, PENDING } from "./loader-protocol.ts"
import type { LoaderAnswer, LoaderWorkerData } from "./loader-protocol.ts"

/** The thread that analyzes `.sql` files for `register.ts`, whose thread blocks on `signal`. */
const { port, signal }: LoaderWorkerData = workerData

// Before the compiler loads, so a failure to load it also wakes the waiting thread.
process.on("exit", () => {
  Atomics.store(signal, 0, EXITED)
  Atomics.notify(signal, 0)
})

const { compileFile } = await import("./loader.ts")

const compile = (path: string): Promise<LoaderAnswer> =>
  compileFile(path).then(
    (source) => ({ ok: true, source }),
    (error: unknown) => ({
      ok: false,
      message: error instanceof Error ? error.message : String(error)
    })
  )

const answer = async (path: string): Promise<void> => {
  port.postMessage(await compile(path))
  Atomics.compareExchange(signal, 0, PENDING, IDLE)
  Atomics.notify(signal, 0)
}

port.on("message", (path: string) => {
  void answer(path)
})
