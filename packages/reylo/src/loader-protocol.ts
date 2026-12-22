import type { MessagePort } from "node:worker_threads"

/** States of the shared signal between `register.ts` and `loader-worker.ts`. */
export const IDLE = 0
export const PENDING = 1
export const EXITED = 2

export type LoaderWorkerData = {
  readonly port: MessagePort
  readonly signal: Int32Array<SharedArrayBuffer>
}

/** Answers one path posted to the worker. */
export type LoaderAnswer =
  | { readonly ok: true; readonly source: string }
  | { readonly ok: false; readonly message: string }
