/** JSON-RPC 2.0 over stdio with LSP-style Content-Length framing: tsc's content mapper protocol. */
import { Option, Predicate, Schema } from "effect"

/** Each handler decodes its own `params`, which are JSON. */
type Handler = (params: Schema.Json | undefined) => object | Promise<object>

/** A JSON-RPC request (with an `id`) or notification. */
const Message = Schema.Struct({
  id: Schema.optionalKey(Schema.Union([Schema.Number, Schema.String])),
  method: Schema.String,
  params: Schema.optionalKey(Schema.Json)
})

type Message = Schema.Schema.Type<typeof Message>

const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(Message))

export function serve(handlers: Readonly<Record<string, Handler>>): void {
  let buffer = Buffer.alloc(0)

  // tsc closes the pipe when it is done; a driver's reconnect timer must not keep the process.
  process.stdin.on("end", () => process.exit(0))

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

      // A frame that is not a JSON-RPC message has no id to answer.
      if (Option.isSome(message)) {
        void dispatch(message.value)
      }
    }
  })

  const respond = async (message: Message) => {
    try {
      const handler = Object.hasOwn(handlers, message.method) ? handlers[message.method] : undefined

      if (!handler) {
        throw new Error(`Unknown method ${message.method}`)
      }

      return { jsonrpc: "2.0", id: message.id, result: await handler(message.params) }
    } catch (error) {
      return {
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: -32_603,
          message: error instanceof Error ? (error.stack ?? error.message) : String(error)
        }
      }
    }
  }

  async function dispatch(message: Message): Promise<void> {
    const response = await respond(message)

    if (Predicate.isUndefined(message.id)) {
      return
    }

    const payload = Buffer.from(JSON.stringify(response), "utf8")

    process.stdout.write(`Content-Length: ${payload.length}\r\n\r\n`)
    process.stdout.write(payload)
  }
}
