import { Effect, Predicate, Result, Schema } from "effect"
import { AiError } from "effect/ai"
import type { Prompt, Tool } from "effect/ai"
import { Base64 } from "effect/encoding"
import type { Content, Step } from "../GeminiSchema.ts"

const textEncoder = new TextEncoder()

const decodeJsonObject = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))
)

const invalidInput = (description: string): AiError.AiError =>
  AiError.make({
    module: "GeminiLanguageModel",
    method: "prepareInput",
    reason: new AiError.InvalidUserInputError({ description })
  })

/**
 * Converts a prompt to steps. System messages go to `systemInstruction`, except where Gemini takes
 * them as `system_input`: between a model turn and the next user message, and not together with
 * tool results unless the request is stateless.
 */
export const prepareInput = Effect.fnUntraced(function* (options: {
  readonly prompt: Prompt.Prompt
  /** The end of `prompt` that is not part of the previous interaction yet. */
  readonly incrementalPrompt: Prompt.Prompt | undefined
  readonly stored: boolean
  readonly toolNameMapper: Tool.NameMapper<ReadonlyArray<Tool.Any>>
}): Effect.fn.Return<
  { readonly input: ReadonlyArray<Step>; readonly systemInstruction: string | undefined },
  AiError.AiError
> {
  const messages = options.prompt.content
  const start = Math.max(
    0,
    messages.length - (options.incrementalPrompt?.content.length ?? messages.length)
  )
  const hasToolResults = (part: ReadonlyArray<Prompt.Message>) =>
    options.stored &&
    part.some(({ role, content }) => role === "tool" && content.some(isToolResult))
  const allowed = !hasToolResults(messages.slice(start))
  // An earlier request may have had to send its system messages as instructions, which do not last
  const repeated = hasToolResults(messages.slice(0, start))
  const instructions: Array<string> = []
  const input: Array<Step> = []
  let pending: Array<string> = []
  let previousRole: Prompt.Message["role"] | undefined

  for (const [index, message] of messages.entries()) {
    if (message.role === "system") {
      pending.push(message.content)
      continue
    }
    // Not sent, so a system message before it waits for the next one
    if (message.role === "user" && message.content.length === 0) {
      continue
    }
    if (message.role === "tool" && !message.content.some(isToolResult)) {
      continue
    }
    const assistantSteps =
      message.role === "assistant" && index >= start ? yield* prepareAssistant(message) : undefined
    if (
      message.role === "assistant" &&
      (assistantSteps !== undefined ? assistantSteps.length === 0 : !hasAssistantSteps(message))
    ) {
      continue
    }
    if (pending.length > 0) {
      const placed = previousRole === "assistant" && message.role === "user"
      if (!placed || (index < start ? repeated : !allowed)) {
        instructions.push(...pending)
      } else if (index >= start) {
        input.push({
          type: "system_input",
          content: pending.map((text) => ({ type: "text", text }))
        })
      }
      pending = []
    }
    previousRole = message.role
    if (index < start) {
      continue
    }
    if (message.role === "user") {
      const content: Array<Content> = []
      for (const part of message.content) {
        content.push(
          part.type === "text" ? { type: "text", text: part.text } : yield* prepareFile(part)
        )
      }
      input.push({ type: "user_input", content })
    } else if (message.role === "tool") {
      for (const part of message.content) {
        if (part.type === "tool-result") {
          input.push(yield* prepareToolResult(part, options.toolNameMapper))
        }
      }
    } else if (assistantSteps !== undefined) {
      input.push(...assistantSteps)
    }
  }
  instructions.push(...pending)

  return {
    input,
    systemInstruction: instructions.length === 0 ? undefined : instructions.join("\n\n")
  }
})

const isToolResult = (part: string | { readonly type: string }): boolean =>
  !Predicate.isString(part) && part.type === "tool-result"

const hasAssistantSteps = (message: Prompt.AssistantMessage): boolean => {
  for (const part of message.content) {
    if (part.type === "text") {
      if (part.text !== "") {
        return true
      }
    } else if (part.type === "file") {
      return true
    } else if (part.type !== "tool-approval-request") {
      if (
        part.options.gemini?.step !== undefined ||
        (part.type === "tool-call" && !part.providerExecuted)
      ) {
        return true
      }
    }
  }
  return false
}

/** Params are JSON, except in prompts written by hand, where they may have values such as dates. */
const prepareArguments = (part: Prompt.ToolCallPart) => {
  if (part.params === undefined || part.params === null) {
    return Effect.succeed({})
  }
  return Effect.try({
    try: () => decodeJsonObject(JSON.stringify(part.params)),
    catch: () => invalidInput(`The params of tool call '${part.id}' are not a JSON object`)
  })
}

const prepareAssistant = Effect.fnUntraced(function* (
  message: Prompt.AssistantMessage
): Effect.fn.Return<ReadonlyArray<Step>, AiError.AiError> {
  const steps: Array<Step> = []
  let output: Array<Content> = []
  const flush = () => {
    if (output.length > 0) {
      steps.push({ type: "model_output", content: output })
      output = []
    }
  }

  for (const part of message.content) {
    if (part.type === "text") {
      const annotations = part.options.gemini?.annotations
      if (part.text !== "") {
        output.push({
          type: "text",
          text: part.text,
          ...(annotations === undefined ? null : { annotations })
        })
      }
    } else if (part.type === "file") {
      output.push(yield* prepareFile(part))
    } else if (part.type !== "tool-approval-request") {
      const step = part.options.gemini?.step
      if (step !== undefined) {
        flush()
        steps.push(step)
      } else if (part.type === "tool-call" && !part.providerExecuted) {
        flush()
        const signature = part.options.gemini?.signature
        steps.push({
          type: "function_call",
          id: part.id,
          name: part.name,
          arguments: yield* prepareArguments(part),
          ...(signature === undefined ? null : { signature })
        })
      }
      // Thoughts and built-in tools of other providers mean nothing to Gemini
    }
  }
  flush()
  return steps
})

const prepareToolResult = Effect.fnUntraced(function* (
  part: Prompt.ToolResultPart,
  toolNameMapper: Tool.NameMapper<ReadonlyArray<Tool.Any>>
): Effect.fn.Return<Step, AiError.AiError> {
  const result: Array<Content> = []
  if (part.modelOutput === undefined) {
    const text = Predicate.isString(part.result)
      ? part.result
      : yield* Effect.try({
          try: () => JSON.stringify(part.result),
          catch: () => invalidInput(`The result of tool call '${part.id}' is not JSON-serializable`)
        })
    result.push({ type: "text", text: text ?? "null" })
  } else {
    for (const output of part.modelOutput) {
      result.push(
        output.type === "text" ? { type: "text", text: output.text } : yield* prepareFile(output)
      )
    }
  }
  return {
    type: "function_result",
    call_id: part.id,
    name: toolNameMapper.getProviderName(part.name),
    result,
    ...(part.isFailure ? { is_error: true } : null)
  }
})

/** Normalizes a MIME type to its lowercase `type/subtype` essence without parameters. */
const mimeEssence = (mediaType: string): string =>
  mediaType.split(";")[0]?.trim().toLowerCase() ?? ""

/** Gemini has no block for the contents of text files, so they are sent as text. */
const isText = (mediaType: string): boolean =>
  /^(?:text\/(?!csv(?:;|$))|application\/(?:.+\+)?(?:json|xml|x-yaml|yaml)(?:;|$))/i.test(
    mediaType.trim()
  )

/** Text files that Gemini reads from a URI. */
const URI_TEXT_TYPES = new Set([
  "application/json",
  "text/css",
  "text/html",
  "text/javascript",
  "text/plain",
  "text/rtf",
  "text/xml"
])

/** Splits a data URL into its media type and base64 data. */
const parseDataUrl = Effect.fnUntraced(function* (url: string) {
  const comma = url.indexOf(",")
  if (comma === -1) {
    return yield* invalidInput("Received a data URL without data")
  }
  const [rawMediaType = "", ...parameters] = url.slice("data:".length, comma).split(";")
  const mediaType = rawMediaType.trim()
  const payload = url.slice(comma + 1)
  const encoded = parameters.at(-1)?.trim().toLowerCase() === "base64"
  return { mediaType, data: encoded ? payload : Base64.encode(percentDecode(payload)) }
})

/** Unlike `decodeURIComponent`, allows bytes that are not UTF-8. */
const percentDecode = (text: string): Uint8Array =>
  Uint8Array.from(
    text
      .split(/(%[\da-f]{2})/i)
      .flatMap((piece) =>
        /^%[\da-f]{2}$/i.test(piece)
          ? [Number.parseInt(piece.slice(1), 16)]
          : [...textEncoder.encode(piece)]
      )
  )

const contentType = (mediaType: string): string => {
  const [kind = ""] = mimeEssence(mediaType).split("/")
  return ["image", "audio", "video"].includes(kind) ? kind : "document"
}

const prepareFile = Effect.fnUntraced(function* (
  part: Prompt.FilePart
): Effect.fn.Return<Content, AiError.AiError> {
  const { resolution, processing, annotations, sample_rate, channels } = part.options.gemini ?? {}
  const makeExtra = (type: string) => ({
    ...(resolution === undefined ? null : { resolution }),
    ...(processing === undefined ? null : { processing }),
    ...(annotations === undefined ? null : { annotations }),
    ...(sample_rate === undefined ? null : { sample_rate }),
    ...(channels === undefined ? null : { channels }),
    ...(type === "video" && part.fileName !== undefined ? { name: part.fileName } : null)
  })

  let mediaType = part.mediaType.trim()
  let data: string
  if (Predicate.isUint8Array(part.data)) {
    data = Base64.encode(part.data)
  } else {
    data = String(part.data)
    if (/^data:/i.test(data)) {
      const parsed = yield* parseDataUrl(data)
      const wildcard = mimeEssence(mediaType).endsWith("/*")
      mediaType = wildcard && parsed.mediaType !== "" ? parsed.mediaType : mediaType
      data = parsed.data
    } else if (Predicate.hasProperty(part.data, "href") || /^(?:https?|gs):\/\//i.test(data)) {
      const essence = mimeEssence(mediaType)
      const wildcard = essence.endsWith("/*")
      const type = contentType(mediaType)
      // Gemini detects the type of a URI when it is left out
      const unlisted = isText(mediaType) && !URI_TEXT_TYPES.has(essence)
      return {
        type,
        uri: data,
        ...(wildcard || unlisted ? null : { mime_type: mediaType }),
        ...makeExtra(type)
      }
    }
  }

  if (isText(mediaType)) {
    const text = Base64.decodeString(data)
    return Result.isSuccess(text)
      ? { type: "text", text: text.success }
      : yield* invalidInput(`Expected base64 data for a '${mediaType}' file`)
  }
  const essence = mimeEssence(mediaType)
  mediaType = essence === "image/*" ? "image/jpeg" : mediaType
  if (mimeEssence(mediaType).endsWith("/*")) {
    return yield* invalidInput(`Inline files need an exact media type, received '${mediaType}'`)
  }
  const type = contentType(mediaType)
  return { type, data, mime_type: mediaType, ...makeExtra(type) }
})
