import { DateTime, Effect, Number, Predicate } from "effect"
import { AiError, IdGenerator, Tool } from "effect/ai"
import type { LanguageModel, Response } from "effect/ai"
import type { HttpClientResponse } from "effect/http"
import type { Schema } from "effect"
import type { Content, Interaction, InteractionEvent, Step, StepDelta } from "../GeminiSchema.ts"
import { httpResponseDetails } from "./errors.ts"

type Json = Schema.Json

const FINISH_REASONS = new Map<string, Response.FinishReason>([
  ["completed", "stop"],
  ["requires_action", "tool-calls"],
  ["incomplete", "length"],
  ["budget_exceeded", "length"],
  ["requires_continuation", "pause"],
  ["failed", "error"],
  ["cancelled", "other"]
])

/** Other deltas of a model output, such as ones Google adds later, are skipped. */
const MEDIA_TYPES = new Set(["image", "audio", "video", "document"])

interface Context {
  readonly options: LanguageModel.ProviderOptions
  readonly toolNameMapper: Tool.NameMapper<ReadonlyArray<Tool.Any>>
  readonly response: HttpClientResponse.HttpClientResponse
}

type SourcePart = Response.UrlSourcePartEncoded | Response.DocumentSourcePartEncoded

type OtherPart =
  | Response.FilePartEncoded
  | Response.ReasoningPartEncoded
  | Response.ToolCallPartEncoded
  | Response.ToolResultPartEncoded

const asString = (value: Json | undefined): string | undefined =>
  Predicate.isString(value) ? value : undefined

const asNonEmptyString = (value: Json | undefined): string | undefined =>
  Predicate.isString(value) && value !== "" ? value : undefined

const isArray = (value: Json | undefined): value is ReadonlyArray<Json> => Array.isArray(value)

const asArray = (value: Json | undefined): ReadonlyArray<Json> => (isArray(value) ? value : [])

const isTagged = (value: Json): value is Content =>
  Predicate.hasProperty(value, "type") && Predicate.isString(value.type)

const contentOf = (value: Json | undefined): ReadonlyArray<Content> =>
  asArray(value).filter(isTagged)

const textOf = (contents: ReadonlyArray<Content>): string =>
  contents.map((content) => asString(content["text"]) ?? "").join("")

const fail = (reason: AiError.AiErrorReason) =>
  AiError.make({ module: "GeminiLanguageModel", method: "makeResponse", reason })

/** Keeps something with no Effect AI equivalent, so that it is sent back on the next turn. */
const carry = (step: Step): Response.ReasoningPartEncoded => ({
  type: "reasoning",
  text: "",
  metadata: { gemini: { step } }
})

const responseMetadata = Effect.fnUntraced(function* (interaction: Interaction) {
  return {
    type: "response-metadata",
    // Empty when the interaction is not stored
    id: interaction.id === "" ? undefined : interaction.id,
    modelId: interaction.model,
    timestamp: DateTime.formatIso(yield* DateTime.now)
  } satisfies Response.ResponseMetadataPartEncoded
})

/** Converts a complete interaction. */
export const convertInteraction = Effect.fnUntraced(function* (
  context: Context,
  interaction: Interaction
): Effect.fn.Return<Array<Response.PartEncoded>, AiError.AiError, IdGenerator.IdGenerator> {
  const sources = yield* sourceCollector
  const parts: Array<Response.PartEncoded> = [yield* responseMetadata(interaction)]
  let hasFunctionCall = false
  for (const step of interaction.steps ?? []) {
    if (step.type === "model_output") {
      for (const content of contentOf(step["content"])) {
        const annotations = contentOf(content["annotations"])
        if (content.type === "text") {
          const text = asString(content["text"]) ?? ""
          if (text !== "") {
            parts.push({ type: "text", text, metadata: { gemini: textMetadata(annotations) } })
          }
        } else {
          parts.push(convertMedia(content))
        }
        parts.push(...(yield* sources(annotations)))
      }
    } else if (step.type === "function_call") {
      const { id, name } = yield* functionCall(context, step)
      hasFunctionCall = true
      const params = step["arguments"] ?? {}
      parts.push({ type: "tool-call", id, name, params, metadata: { gemini: signatureOf(step) } })
    } else {
      parts.push(convertStep(context, step))
    }
  }
  parts.push(finish(context, interaction, hasFunctionCall))
  return parts
})

interface OpenStep {
  step: Step
  /** Validated id and name for a `function_call` step. */
  call: { readonly id: string; readonly name: string } | undefined
  /** Accumulated `arguments_delta`s. */
  json: string
  /** The text or reasoning block being streamed. */
  block: string | undefined
  /** Whether media followed the text. The block stays open, as its annotations may still come. */
  followed: boolean
  annotations: ReadonlyArray<Content>
}

/** Converts the events of a streamed interaction. Call `end` after the last one. */
export const streamConverter = Effect.fnUntraced(function* (context: Context) {
  const sources = yield* sourceCollector
  const open = new Map<number, OpenStep>()
  let blocks = 0
  let completed = false
  let hasFunctionCall = false

  const closeText = (state: OpenStep): ReadonlyArray<Response.StreamPartEncoded> => {
    const { block: id, annotations } = state
    if (id === undefined) {
      return []
    }
    state.block = undefined
    state.followed = false
    state.annotations = []
    return [{ type: "text-end", id, metadata: { gemini: textMetadata(annotations) } }]
  }

  const outputContent = Effect.fnUntraced(function* (state: OpenStep, content: Content) {
    const parts: Array<Response.StreamPartEncoded> = []
    const annotations = contentOf(content["annotations"])
    if (content.type === "text") {
      const delta = asString(content["text"]) ?? ""
      if (delta !== "") {
        if (state.followed) {
          parts.push(...closeText(state))
        }
        if (state.block === undefined) {
          state.block = String(blocks++)
          parts.push({ type: "text-start", id: state.block })
        }
        parts.push({ type: "text-delta", id: state.block, delta })
      }
      state.annotations = [...state.annotations, ...annotations]
    } else if (content.type === "text_annotation_delta") {
      state.annotations = [...state.annotations, ...annotations]
    } else if (MEDIA_TYPES.has(content.type)) {
      state.followed = state.block !== undefined
      parts.push(...toStreamParts(convertMedia(content)))
    }
    parts.push(...(yield* sources(annotations)))
    return parts
  })

  const reasoningDelta = (state: OpenStep, contents: ReadonlyArray<Content>) => {
    const delta = textOf(contents)
    return delta === "" || state.block === undefined
      ? []
      : [{ type: "reasoning-delta", id: state.block, delta } as const]
  }

  const toStreamParts = (part: OtherPart): ReadonlyArray<Response.StreamPartEncoded> => {
    if (part.type === "reasoning") {
      const id = String(blocks++)
      return [
        { type: "reasoning-start", id, metadata: part.metadata },
        { type: "reasoning-end", id }
      ]
    }
    if (part.type === "tool-call") {
      const { id, name } = part
      return [
        { type: "tool-params-start", id, name, providerExecuted: true },
        { type: "tool-params-delta", id, delta: JSON.stringify(part.params) },
        { type: "tool-params-end", id },
        part
      ]
    }
    return [part]
  }

  const start = Effect.fnUntraced(function* (index: number, step: Step) {
    const state: OpenStep = {
      step,
      call: undefined,
      json: "",
      block: undefined,
      followed: false,
      annotations: []
    }
    open.set(index, state)
    const parts: Array<Response.StreamPartEncoded> = []
    if (step.type === "model_output") {
      for (const content of contentOf(step["content"])) {
        parts.push(...(yield* outputContent(state, content)))
      }
    } else if (step.type === "thought") {
      state.block = String(blocks++)
      parts.push(
        { type: "reasoning-start", id: state.block },
        ...reasoningDelta(state, contentOf(step["summary"]))
      )
    } else if (step.type === "function_call") {
      const call = yield* functionCall(context, step)
      state.call = call
      parts.push({
        type: "tool-params-start",
        id: call.id,
        name: call.name,
        providerExecuted: false
      })
    }
    return parts
  })

  const update = Effect.fnUntraced(function* (state: OpenStep, delta: StepDelta) {
    const { step } = state
    if (step.type === "model_output") {
      return yield* outputContent(state, delta)
    }
    if (delta.type === "thought_summary") {
      const content = delta["content"]
      const added = isArray(content)
        ? contentOf(content)
        : content !== undefined && isTagged(content)
          ? [content]
          : []
      state.step = { ...step, summary: [...asArray(step["summary"]), ...added] }
      return reasoningDelta(state, added)
    }
    if (delta.type === "thought_signature") {
      state.step = { ...step, ...signatureOf(delta) }
      return []
    }
    if (delta.type === "arguments_delta" && state.call !== undefined) {
      const json = asString(delta["arguments"]) ?? ""
      state.json += json
      return json === ""
        ? []
        : [{ type: "tool-params-delta", id: state.call.id, delta: json } as const]
    }
    // The deltas of built-in tools have the type of their step
    if (delta.type === step.type) {
      state.step = mergeStep(step, delta)
    }
    return []
  })

  const stop = Effect.fnUntraced(function* (state: OpenStep) {
    const { step, json, block } = state
    if (step.type === "model_output") {
      return closeText(state)
    }
    if (step.type === "thought") {
      return block === undefined
        ? []
        : [{ type: "reasoning-end", id: block, metadata: { gemini: { step } } } as const]
    }
    if (state.call === undefined) {
      return toStreamParts(convertStep(context, step))
    }
    const { id, name } = state.call
    const params =
      json === ""
        ? (step["arguments"] ?? {})
        : yield* Effect.try({
            try: () => Tool.unsafeSecureJsonParse(json),
            catch: (error) =>
              fail(
                new AiError.ToolParameterValidationError({
                  toolName: name,
                  description: `Failed to parse the arguments as JSON: ${String(error)}`
                })
              )
          })
    hasFunctionCall = true
    const parts: Array<Response.StreamPartEncoded> = []
    if (json === "") {
      parts.push({ type: "tool-params-delta", id, delta: JSON.stringify(params) })
    }
    parts.push(
      { type: "tool-params-end", id },
      { type: "tool-call", id, name, params, metadata: { gemini: signatureOf(step) } }
    )
    return parts
  })

  return {
    event: Effect.fnUntraced(function* (
      event: InteractionEvent
    ): Effect.fn.Return<ReadonlyArray<Response.StreamPartEncoded>, AiError.AiError> {
      switch (event.event_type) {
        case "interaction.created":
          return [yield* responseMetadata(event.interaction)]
        case "interaction.status_update":
          return []
        case "step.start":
          return yield* start(event.index, event.step)
        case "step.delta": {
          const state = open.get(event.index)
          return state === undefined ? [] : yield* update(state, event.delta)
        }
        case "step.stop": {
          const state = open.get(event.index)
          open.delete(event.index)
          return state === undefined ? [] : yield* stop(state)
        }
        case "interaction.completed": {
          completed = true
          // A cut off step may never stop. Its text is kept, but not a partial thought or call.
          const outputs = [...open.values()].filter(({ step }) => step.type === "model_output")
          return [
            ...outputs.flatMap(closeText),
            finish(context, event.interaction, hasFunctionCall)
          ]
        }
      }
    }),
    end: Effect.suspend(() =>
      completed
        ? Effect.void
        : Effect.fail(
            fail(
              new AiError.InvalidResponseError({
                description: "The stream ended before the interaction completed"
              })
            )
          )
    )
  }
})

const signatureOf = (source: Step): { readonly signature?: string } => {
  const signature = asString(source["signature"])
  return signature === undefined || signature === "" ? {} : { signature }
}

const textMetadata = (annotations: ReadonlyArray<Content>) =>
  annotations.length === 0 ? {} : { annotations }

/** Results accumulate. Other fields are sent whole, after a `step.start` without them. */
const mergeStep = (step: Step, delta: StepDelta): Step => {
  const { signature: _, ...fields } = delta
  const merged: Step = { ...step, ...fields, ...signatureOf(delta) }
  const before = step["result"]
  const after = delta["result"]
  if (Predicate.isString(before) && Predicate.isString(after)) {
    return { ...merged, result: before + after }
  }
  return isArray(before) && isArray(after) ? { ...merged, result: [...before, ...after] } : merged
}

const functionCall = Effect.fnUntraced(function* (
  { options }: Context,
  step: Step
): Effect.fn.Return<{ readonly id: string; readonly name: string }, AiError.AiError> {
  const id = asString(step["id"])
  const name = asString(step["name"])
  if (id === undefined || name === undefined) {
    return yield* fail(
      new AiError.InvalidOutputError({ description: "Received a function call without id or name" })
    )
  }
  if (
    !options.tools.some((tool) => !Tool.isProviderDefined(tool) && tool.name === name) &&
    options.toolCallValidation !== "deferred"
  ) {
    return yield* fail(
      new AiError.ToolNotFoundError({
        toolName: name,
        availableTools: options.tools
          .filter((tool) => !Tool.isProviderDefined(tool))
          .map((tool) => String(tool.name))
      })
    )
  }
  return { id, name }
})

const convertMedia = (content: Content): OtherPart => {
  const { type, data: _data, mime_type: _mimeType, ...rest } = content
  const data = MEDIA_TYPES.has(type) ? asString(content["data"]) : undefined
  // Effect AI's files are always inline, so one delivered by URI is only kept in the metadata
  return data === undefined
    ? carry({ type: "model_output", content: [content] })
    : {
        type: "file",
        mediaType: asString(content["mime_type"]) ?? "application/octet-stream",
        data,
        metadata: { gemini: rest }
      }
}

/** Converts a thought, or the call or result of a built-in tool. */
const convertStep = ({ options, toolNameMapper }: Context, step: Step): OtherPart => {
  const metadata = { gemini: { step } }
  if (step.type === "thought") {
    return { type: "reasoning", text: textOf(contentOf(step["summary"])), metadata }
  }
  const [, tool, kind] = /^(.+)_(call|result)$/.exec(step.type) ?? []
  const name = toolNameMapper.getCustomName(tool ?? "")
  const id = asString(step[kind === "call" ? "id" : "call_id"])
  if (
    id === undefined ||
    !options.tools.some((declared) => Tool.isProviderDefined(declared) && declared.name === name)
  ) {
    return carry(step)
  }
  return kind === "call"
    ? {
        type: "tool-call",
        id,
        name,
        params: step["arguments"] ?? {},
        providerExecuted: true,
        metadata
      }
    : {
        type: "tool-result",
        id,
        name,
        result: step["result"] ?? null,
        isFailure: step["is_error"] === true,
        providerExecuted: true,
        metadata
      }
}

/** Converts citations to sources, once per URI. */
const sourceCollector = Effect.map(IdGenerator.IdGenerator, (idGenerator) => {
  const seen = new Set<string>()
  return Effect.fnUntraced(function* (annotations: ReadonlyArray<Content>) {
    const parts: Array<SourcePart> = []
    for (const annotation of annotations) {
      const uri =
        asNonEmptyString(annotation["url"]) ??
        asNonEmptyString(annotation["document_uri"]) ??
        asNonEmptyString(annotation["file_name"])
      if (uri === undefined || seen.has(uri)) {
        continue
      }
      seen.add(uri)
      const id = yield* idGenerator.generateId()
      const title =
        asNonEmptyString(annotation["title"]) ??
        asNonEmptyString(annotation["name"]) ??
        asNonEmptyString(annotation["file_name"]) ??
        uri
      const metadata = { gemini: { source: annotation.type, uri } }
      parts.push(
        URL.canParse(uri)
          ? { type: "source", sourceType: "url", id, url: uri, title, metadata }
          : {
              type: "source",
              sourceType: "document",
              id,
              mediaType: "text/plain",
              title,
              metadata
            }
      )
    }
    return parts
  })
})

const add = (...counts: ReadonlyArray<number | undefined>): number | undefined => {
  const defined = counts.filter(Predicate.isNotUndefined)
  return defined.length === 0 ? undefined : Number.sumAll(defined)
}

const finish = (
  { response }: Context,
  { steps: _, ...interaction }: Interaction,
  hasFunctionCall: boolean
): Response.FinishPartEncoded => {
  const { usage, status } = interaction
  const reason = FINISH_REASONS.get(status) ?? "unknown"
  const input = add(usage?.total_input_tokens, usage?.total_tool_use_tokens)
  const cacheRead = usage?.total_cached_tokens
  return {
    type: "finish",
    reason: reason === "stop" && hasFunctionCall ? "tool-calls" : reason,
    usage: {
      inputTokens: {
        total: input,
        uncached: input === undefined ? undefined : Math.max(0, input - (cacheRead ?? 0)),
        cacheRead,
        cacheWrite: undefined
      },
      outputTokens: {
        total: add(usage?.total_output_tokens, usage?.total_thought_tokens),
        text: usage?.total_output_tokens,
        reasoning: usage?.total_thought_tokens
      }
    },
    response: httpResponseDetails(response),
    metadata: { gemini: interaction }
  }
}
