/** JSON-RPC 2.0 over stdio with LSP-style Content-Length framing: tsc's content mapper protocol. */
import { Option, Predicate, Schema } from "effect"
import { redactSecrets } from "./sql-request.ts"

/** Each handler decodes its own `params`, which are JSON. */
type Handler = (params: Schema.Json | undefined) => object | Promise<object>

/** A JSON-RPC request (with an `id`) or notification. */
const Message = Schema.Struct({
  id: Schema.optionalKey(Schema.Union([Schema.Finite, Schema.String, Schema.Null])),
  method: Schema.String,
  params: Schema.optionalKey(Schema.Json)
})

type Message = Schema.Schema.Type<typeof Message>

const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(Message))

type RpcResponse =
  | {
      readonly jsonrpc: "2.0"
      readonly id: number | string | null | undefined
      readonly result: object
    }
  | {
      readonly jsonrpc: "2.0"
      readonly id: number | string | null | undefined
      readonly error: { readonly code: number; readonly message: string }
    }

function writeFrame(response: RpcResponse): void {
  const payload = Buffer.from(JSON.stringify(response), "utf8")

  process.stdout.write(`Content-Length: ${payload.length}\r\n\r\n`)
  process.stdout.write(payload)
}

function invalidFrameError(body: string): RpcResponse {
  try {
    const parsed: unknown = JSON.parse(body)
    const id =
      Predicate.isObject(parsed) &&
      Predicate.hasProperty(parsed, "id") &&
      (Predicate.isNumber(parsed.id) || Predicate.isString(parsed.id) || parsed.id === null)
        ? parsed.id
        : null

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32_600, message: "Invalid Request" }
    }
  } catch {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32_700, message: "Parse error" }
    }
  }
}

export function serve(handlers: Readonly<Record<string, Handler>>): void {
  let buffer = Buffer.alloc(0)
  let inFlight = 0
  let stdinEnded = false
  let exiting = false

  const maybeExit = () => {
    if (stdinEnded && inFlight === 0 && !exiting) {
      exiting = true
      process.stdout.end(() => {
        process.exit(0)
      })
    }
  }

  // tsc closes the pipe when it is done; wait for in-flight requests to flush before exiting.
  process.stdin.on("end", () => {
    stdinEnded = true
    maybeExit()
  })

  process.stdin.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])

    for (;;) {
      const headerEnd = buffer.indexOf("\r\n\r\n")

      if (headerEnd === -1) {
        return
      }

      const header = buffer.subarray(0, headerEnd).toString("ascii")
      const match = /Content-Length:\s*(\d+)/iu.exec(header)

      if (!match) {
        throw new Error(`Bad header: ${header}`)
      }

      const bodyStart = headerEnd + 4
      const bodyEnd = bodyStart + Number(match[1])

      if (buffer.length < bodyEnd) {
        return
      }

      const body = buffer.subarray(bodyStart, bodyEnd).toString("utf8")

      buffer = buffer.subarray(bodyEnd)

      const message = decodeMessage(body)

      if (Option.isSome(message)) {
        void dispatch(message.value)
      } else {
        writeFrame(invalidFrameError(body))
      }
    }
  })

  const respond = async (message: Message): Promise<RpcResponse> => {
    try {
      const handler = Object.hasOwn(handlers, message.method) ? handlers[message.method] : undefined

      if (!handler) {
        throw new Error(`Unknown method ${message.method}`)
      }

      return { jsonrpc: "2.0", id: message.id, result: await handler(message.params) }
    } catch (error) {
      const raw = error instanceof Error ? (error.stack ?? error.message) : String(error)

      return {
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: -32_603,
          message: redactSecrets(raw)
        }
      }
    }
  }

  async function dispatch(message: Message): Promise<void> {
    inFlight++

    try {
      const response = await respond(message)

      if (Predicate.isUndefined(message.id)) {
        return
      }

      writeFrame(response)
    } finally {
      inFlight--
      maybeExit()
    }
  }
}
