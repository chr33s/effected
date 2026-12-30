import { registerHooks } from "node:module"
import { fileURLToPath } from "node:url"
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads"
import type { MessagePort } from "node:worker_threads"
import { EXITED, IDLE, PENDING } from "./loader-protocol.ts"
import type { LoaderAnswer, LoaderWorkerData } from "./loader-protocol.ts"

type Compiler = {
  readonly port: MessagePort
  readonly signal: Int32Array<SharedArrayBuffer>
}

let compiler: Compiler | undefined

/** Started by the first `.sql` import, so a thread that imports none starts no worker. */
function startCompiler(): Compiler {
  const { port1, port2 } = new MessageChannel()
  const signal = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const env = { ...process.env }

  // The application's `--import` preloads must not run again in the worker: one that imports
  // `.sql` would start a worker of its own, and so on. Match case-insensitively for Windows.
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "NODE_OPTIONS") {
      delete env[key]
    }
  }

  const workerData: LoaderWorkerData = { port: port2, signal }

  const worker = new Worker(new URL("./loader-worker.js", import.meta.url), {
    env,
    execArgv: [],
    transferList: [port2],
    workerData
  })

  // Prevent unhandled `'error'` events from crashing the parent asynchronously;
  // `process.on("exit")` inside the worker wakes `Atomics.wait` so `compile` throws synchronously.
  worker.on("error", () => undefined)
  worker.unref()

  return { port: port1, signal }
}

/** Compile on the worker and block this thread until it answers: `registerHooks` is synchronous. */
function compile(path: string): string {
  if (compiler !== undefined && Atomics.load(compiler.signal, 0) === EXITED) {
    compiler.port.close()
    compiler = undefined
  }

  compiler ??= startCompiler()
  const { port, signal } = compiler

  if (Atomics.compareExchange(signal, 0, IDLE, PENDING) === IDLE) {
    port.postMessage(path)
    Atomics.wait(signal, 0, PENDING)
  }

  const received: { readonly message: LoaderAnswer } | undefined = receiveMessageOnPort(port)

  if (received === undefined) {
    // The next import starts a new worker.
    port.close()
    compiler = undefined

    throw new Error(`${path}\nThe SQL compiler's worker thread exited before it answered.`)
  }

  if (!received.message.ok) {
    throw new Error(received.message.message)
  }

  return received.message.source
}

/**
 * Usage: `node --import @chr33s/effected-reylo/register`. The unbundled Node loader, for
 * development and for production `register` deployments. Node resolves URLs and package exports
 * before this hook.
 */
registerHooks({
  load(url, context, nextLoad) {
    if (!url.startsWith("file:")) {
      return nextLoad(url, context)
    }
    const location = new URL(url)

    if (!location.pathname.endsWith(".sql")) {
      return nextLoad(url, context)
    }

    return { format: "module", source: compile(fileURLToPath(location)), shortCircuit: true }
  }
})
