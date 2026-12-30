import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  Config,
  ConfigProvider,
  Duration,
  Effect,
  Layer,
  Predicate,
  Redacted,
  Schema,
  Stream
} from "effect"
import {
  AiError,
  Chat,
  EmbeddingModel,
  LanguageModel,
  Prompt,
  ResponseIdTracker,
  Tool,
  Toolkit
} from "effect/ai"
import type { Response as AiResponse } from "effect/ai"
import { Headers, HttpClient, HttpClientResponse } from "effect/http"
import {
  GeminiClient,
  GeminiConfig,
  GeminiEmbeddingModel,
  GeminiLanguageModel,
  GeminiStructuredOutput,
  GeminiTool
} from "../src/index.ts"
import type { GeminiSchema } from "../src/index.ts"

type SentBody = GeminiSchema.CreateInteractionRequest & {
  readonly stream?: boolean
  readonly requests?: ReadonlyArray<object>
}

const isSentBody = (body: unknown): body is SentBody => Predicate.isObject(body)

interface Sent {
  readonly url: string
  readonly headers: Record<string, string>
  readonly body: SentBody
}

const json = (body: unknown, init?: ResponseInit) => () => Response.json(body, init)

const sse =
  (...chunks: ReadonlyArray<unknown>) =>
  () =>
    new Response(
      [...chunks.map((chunk) => JSON.stringify(chunk)), "[DONE]"]
        .map((data) => `data: ${data}\n\n`)
        .join(""),
      { headers: { "content-type": "text/event-stream" } }
    )

/** A client that answers with the given responses in order, and records what was sent. */
const fake = (...responses: ReadonlyArray<() => Response>) => {
  const sent: Array<Sent> = []
  const http = HttpClient.make((request, url) =>
    Effect.sync(() => {
      assert.ok(Predicate.isTagged(request.body, "Uint8Array"))
      const body: unknown = JSON.parse(new TextDecoder().decode(request.body.body))
      assert.ok(isSentBody(body))
      sent.push({ url: url.toString(), headers: { ...request.headers }, body })
      const respond = responses[sent.length - 1]
      assert.ok(respond, "unexpected request")
      return HttpClientResponse.fromWeb(request, respond())
    })
  )
  const layer = GeminiClient.layer({ apiKey: Redacted.make("secret") }).pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http))
  )
  return { sent, http, layer }
}

type Steps = ReadonlyArray<GeminiSchema.Step>

const interaction = (steps: Steps, status = "completed", extra?: object) => ({
  id: "v1_1",
  object: "interaction",
  model: "gemini-helium",
  status,
  steps,
  ...extra
})

const text = (value: string) => ({ type: "text", text: value })
const output = (...content: ReadonlyArray<GeminiSchema.Content>) => ({
  type: "model_output",
  content
})
const ok = json(interaction([output(text("ok"))]))

const created = {
  event_type: "interaction.created",
  interaction: { id: "v1_1", model: "gemini-helium", status: "in_progress" }
}
const done = (status: string, extra?: object) => ({
  event_type: "interaction.completed",
  interaction: { id: "v1_1", status, ...extra }
})
const step = (index: number, start: object, ...deltas: ReadonlyArray<object>) => [
  { event_type: "step.start", index, step: start },
  ...deltas.map((delta) => ({ event_type: "step.delta", index, delta })),
  { event_type: "step.stop", index }
]

const run = <A, E>(
  client: { readonly layer: Layer.Layer<GeminiClient.GeminiClient> },
  effect: Effect.Effect<A, E, LanguageModel.LanguageModel>,
  config?: Parameters<typeof GeminiLanguageModel.model>[1],
  model = "gemini-helium"
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(GeminiLanguageModel.model(model, config).pipe(Layer.provide(client.layer)))
    )
  )

const GetWeather = Tool.make("GetWeather", {
  description: "Gets the weather",
  parameters: Schema.Struct({ city: Schema.String }),
  success: Schema.Struct({ celsius: Schema.Finite })
})
const WeatherTools = Toolkit.make(GetWeather)
const WeatherLive = WeatherTools.toLayer({
  GetWeather: () => Effect.succeed({ celsius: 21 })
})

const finishReasonFor = async (status: string) => {
  const client = fake(json(interaction([], status, { continuation_token: "t" })))
  const response = await run(client, LanguageModel.generateText({ prompt: "x" }))
  const last = response.content.at(-1)
  assert.ok(last?.type === "finish")
  assert.equal(last.metadata.gemini?.status, status)
  assert.equal(last.metadata.gemini?.continuation_token, "t")
  return response.finishReason
}

describe("generateText", () => {
  it("sends the request and converts text, thoughts and usage", async () => {
    const client = fake(
      json(
        interaction(
          [{ type: "thought", signature: "c2ln", summary: [text("hmm")] }, output(text("Hello"))],
          "completed",
          {
            usage: {
              total_input_tokens: 10,
              total_cached_tokens: 4,
              total_tool_use_tokens: 1,
              total_output_tokens: 3,
              total_thought_tokens: 5
            }
          }
        )
      )
    )
    const response = await run(
      client,
      LanguageModel.generateText({
        prompt: [
          { role: "system", content: "Be brief" },
          { role: "user", content: "Hi" }
        ]
      }).pipe(
        GeminiLanguageModel.withConfigOverride({ generation_config: { thinking_level: "low" } })
      ),
      { generation_config: { max_output_tokens: 100 }, service_tier: "flex", store: false }
    )

    const [request] = client.sent
    assert.equal(request?.url, "https://generativelanguage.googleapis.com/v1beta/interactions")
    assert.equal(request?.headers["x-goog-api-key"], "secret")
    assert.deepEqual(request?.body, {
      model: "gemini-helium",
      service_tier: "flex",
      store: false,
      input: [{ type: "user_input", content: [text("Hi")] }],
      system_instruction: "Be brief",
      generation_config: { max_output_tokens: 100, thinking_level: "low" }
    })
    assert.equal(response.text, "Hello")
    assert.equal(response.reasoningText, "hmm")
    assert.equal(response.finishReason, "stop")
    assert.deepEqual(
      { ...response.usage.inputTokens },
      { total: 11, uncached: 7, cacheRead: 4, cacheWrite: undefined }
    )
    assert.deepEqual({ ...response.usage.outputTokens }, { total: 8, text: 3, reasoning: 5 })
  })

  it("maps statuses to finish reasons", async () => {
    assert.equal(await finishReasonFor("incomplete"), "length")
    assert.equal(await finishReasonFor("requires_continuation"), "pause")
    assert.equal(await finishReasonFor("failed"), "error")
    assert.equal(await finishReasonFor("something_new"), "unknown")
  })

  it("converts files, and generated images", async () => {
    const image = { type: "image", mime_type: "image/png", data: "AQID" }
    const linked = { type: "image", mime_type: "image/png", uri: "https://example.com/a.png" }
    const client = fake(json(interaction([output(image, linked)])), ok)
    const response = await run(
      client,
      Effect.gen(function* () {
        const chat = yield* Chat.empty
        const first = yield* chat.generateText({
          prompt: [
            {
              role: "user",
              content: [
                { type: "file", mediaType: "image/png", data: new Uint8Array([1, 2, 3]) },
                { type: "file", mediaType: "image/*", data: "data:image/webp;base64,AQID" },
                { type: "file", mediaType: "application/pdf", data: "AQID" },
                { type: "file", mediaType: "text/markdown", data: "IyBIw6k=" },
                {
                  type: "file",
                  mediaType: "video/mp4",
                  data: new URL("https://example.com/a.mp4"),
                  options: { gemini: { processing: "agentic" } }
                }
              ]
            }
          ]
        })
        yield* chat.generateText({ prompt: "again" })
        return first
      })
    )
    assert.deepEqual(client.sent[0]?.body.input, [
      {
        type: "user_input",
        content: [
          { type: "image", mime_type: "image/png", data: "AQID" },
          { type: "image", mime_type: "image/webp", data: "AQID" },
          { type: "document", mime_type: "application/pdf", data: "AQID" },
          text("# H\u00e9"),
          {
            type: "video",
            mime_type: "video/mp4",
            uri: "https://example.com/a.mp4",
            processing: "agentic"
          }
        ]
      }
    ])
    const file = response.content.find((part) => part.type === "file")
    assert.deepEqual(file?.data, new Uint8Array([1, 2, 3]))
    assert.deepEqual(client.sent[1]?.body.input?.slice(1, 3), [output(image), output(linked)])
  })
})

describe("system messages", () => {
  it("sends them mid-conversation only where Gemini allows it", async () => {
    const client = fake(ok)
    await run(
      client,
      LanguageModel.generateText({
        prompt: [
          { role: "system", content: "first" },
          { role: "user", content: "a" },
          { role: "system", content: "between user messages" },
          { role: "user", content: "b" },
          { role: "assistant", content: "c" },
          { role: "system", content: "new rule" },
          { role: "user", content: "d" },
          { role: "system", content: "last" }
        ]
      })
    )
    const body = client.sent[0]?.body
    assert.equal(body?.system_instruction, "first\n\nbetween user messages\n\nlast")
    assert.deepEqual(body?.input, [
      { type: "user_input", content: [text("a")] },
      { type: "user_input", content: [text("b")] },
      output(text("c")),
      { type: "system_input", content: [text("new rule")] },
      { type: "user_input", content: [text("d")] }
    ])
  })
})

describe("system messages and tool results", () => {
  const prompt = Prompt.make([
    { role: "user", content: "a" },
    {
      role: "assistant",
      content: [{ type: "tool-call", id: "a", name: "GetWeather", params: { city: "Oslo" } }]
    },
    {
      role: "tool",
      content: [{ type: "tool-result", id: "a", name: "GetWeather", isFailure: false, result: 1 }]
    },
    { role: "assistant", content: "b" },
    { role: "system", content: "rule" },
    { role: "user", content: [] },
    { role: "user", content: "c" }
  ])

  it("are only sent together when stateless, and never without a user message", async () => {
    const client = fake(ok, ok)
    await run(client, LanguageModel.generateText({ prompt }))
    await run(client, LanguageModel.generateText({ prompt }), { store: false })
    const types = client.sent.map(({ body }) =>
      typeof body.input === "string" ? [] : body.input?.map(({ type }) => type)
    )
    const history = ["user_input", "function_call", "function_result", "model_output"]
    assert.deepEqual(types[0], [...history, "user_input"])
    assert.equal(client.sent[0]?.body.system_instruction, "rule")
    assert.deepEqual(types[1], [...history, "system_input", "user_input"])
    assert.equal(client.sent[1]?.body.system_instruction, undefined)
  })

  it("keeps earlier rules when continuing an interaction", async () => {
    const client = fake(ok, ok)
    await run(
      client,
      Effect.gen(function* () {
        const chat = yield* Chat.fromPrompt(prompt)
        yield* chat.generateText({ prompt: "d" })
        return yield* chat.generateText({ prompt: "e" })
      }).pipe(
        Effect.provideServiceEffect(ResponseIdTracker.ResponseIdTracker, ResponseIdTracker.make)
      )
    )
    assert.equal(client.sent[1]?.body.previous_interaction_id, "v1_1")
    assert.equal(client.sent[1]?.body.system_instruction, "rule")
    assert.deepEqual(client.sent[1]?.body.input, [{ type: "user_input", content: [text("e")] }])
  })
})

const sentContent = async (...content: ReadonlyArray<Prompt.UserMessagePartEncoded>) => {
  const client = fake(ok)
  await run(client, LanguageModel.generateText({ prompt: [{ role: "user", content }] }))
  const input = client.sent[0]?.body.input
  return typeof input === "string" ? undefined : input?.[0]?.["content"]
}

describe("files", () => {
  it("decodes data URLs, and sends text formats as text", async () => {
    const uri = "https://example.com/f"
    assert.deepEqual(
      await sentContent(
        { type: "file", mediaType: "text/plain", data: "data:text/plain,h%C3%A9 llo" },
        { type: "file", mediaType: "image/*", data: "data:image/png,%89PNG" },
        { type: "file", mediaType: "image/png", data: new URL("data:image/png;base64,AQID") },
        { type: "file", mediaType: "application/json", data: new TextEncoder().encode("{}") },
        { type: "file", mediaType: "image/svg+xml", data: "AQID" },
        { type: "file", mediaType: "text/plain", data: new URL(uri) },
        { type: "file", mediaType: "text/markdown", data: new URL(uri) }
      ),
      [
        text("h\u00e9 llo"),
        { type: "image", mime_type: "image/png", data: "iVBORw==" },
        { type: "image", mime_type: "image/png", data: "AQID" },
        text("{}"),
        { type: "image", mime_type: "image/svg+xml", data: "AQID" },
        { type: "document", mime_type: "text/plain", uri },
        { type: "document", uri }
      ]
    )
  })

  it("keeps the sample rate of generated audio", async () => {
    const audio = {
      type: "audio",
      mime_type: "audio/l16",
      data: "AQID",
      sample_rate: 24_000,
      channels: 1
    }
    const client = fake(json(interaction([output(audio)])), ok)
    const file = await run(
      client,
      Effect.gen(function* () {
        const chat = yield* Chat.empty
        const { content } = yield* chat.generateText({ prompt: "a" })
        yield* chat.generateText({ prompt: "b" })
        return content.find((part) => part.type === "file")
      })
    )
    assert.equal(file?.metadata.gemini?.sample_rate, 24_000)
    assert.deepEqual(client.sent[1]?.body.input?.[1], output(audio))
  })
})

describe("previous interactions", () => {
  const twoTurns = Effect.gen(function* () {
    const chat = yield* Chat.fromPrompt([{ role: "system", content: "Be brief" }])
    yield* chat.generateText({ prompt: "a" })
    return yield* chat.generateText({ prompt: "b" })
  }).pipe(Effect.provideServiceEffect(ResponseIdTracker.ResponseIdTracker, ResponseIdTracker.make))

  it("sends only new messages with a ResponseIdTracker", async () => {
    const client = fake(ok, ok)
    await run(client, twoTurns)
    assert.deepEqual(client.sent[1]?.body, {
      model: "gemini-helium",
      previous_interaction_id: "v1_1",
      system_instruction: "Be brief",
      input: [{ type: "user_input", content: [text("b")] }]
    })
  })

  it("sends everything when the interaction is gone, or not stored", async () => {
    const gone = json({ error: { code: "not_found", message: "gone" } }, { status: 404 })
    const expired = fake(ok, gone, ok)
    await run(expired, twoTurns)
    const unstored = fake(ok, ok)
    await run(unstored, twoTurns, { store: false })
    for (const body of [expired.sent[2]?.body, unstored.sent[1]?.body]) {
      assert.equal(body?.previous_interaction_id, undefined)
      assert.equal(body?.input?.length, 3)
    }
  })
})

const toolRequest = async (
  toolChoice: LanguageModel.ToolChoice<"GetWeather">,
  config?: { readonly strictJsonSchema: boolean }
) => {
  const client = fake(ok)
  await run(
    client,
    LanguageModel.generateText({
      prompt: "x",
      toolkit: WeatherTools,
      toolChoice,
      disableToolCallResolution: true
    }).pipe(Effect.provide(WeatherLive)),
    config
  )
  return client.sent[0]?.body
}

const toolChoiceFor = async (...args: Parameters<typeof toolRequest>) =>
  (await toolRequest(...args))?.generation_config?.tool_choice

const thought = { type: "thought", signature: "c2ln" }
const call = (id: string, city: string) => ({
  type: "function_call",
  id,
  name: "GetWeather",
  arguments: { city }
})
const resultOf = (id: string) => ({
  type: "function_result",
  call_id: id,
  name: "GetWeather",
  result: [text('{"celsius":21}')]
})

describe("tools", () => {
  it("runs a tool loop, returning thoughts and calls as received", async () => {
    const steps = [thought, call("a", "Oslo"), call("b", "Rome")]
    const client = fake(
      json(interaction(steps, "requires_action")),
      json(interaction([output(text("Mild"))]))
    )
    const [first, second] = await run(
      client,
      Effect.gen(function* () {
        const chat = yield* Chat.empty
        const first = yield* chat.generateText({ prompt: "Weather?", toolkit: WeatherTools })
        const second = yield* chat.generateText({ prompt: [], toolkit: WeatherTools })
        return [first, second] as const
      }).pipe(Effect.provide(WeatherLive))
    )
    assert.equal(first.finishReason, "tool-calls")
    assert.equal(second.text, "Mild")
    assert.deepEqual(client.sent[0]?.body.tools, [
      {
        type: "function",
        name: "GetWeather",
        description: "Gets the weather",
        parameters: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
          additionalProperties: false
        }
      }
    ])
    assert.deepEqual(client.sent[1]?.body.input, [
      { type: "user_input", content: [text("Weather?")] },
      ...steps,
      resultOf("a"),
      resultOf("b")
    ])
  })

  it("converts the history of other providers", async () => {
    const client = fake(ok)
    const prompt = Prompt.make([
      { role: "user", content: "Weather?" },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "foreign" },
          { type: "text", text: "Checking" },
          { type: "tool-call", id: "a", name: "GetWeather", params: { city: "Oslo" } }
        ]
      },
      {
        role: "tool",
        content: [
          { type: "tool-result", id: "a", name: "GetWeather", isFailure: true, result: "no" }
        ]
      }
    ])
    await run(client, LanguageModel.generateText({ prompt }))
    assert.deepEqual(client.sent[0]?.body.input?.slice(1), [
      output(text("Checking")),
      call("a", "Oslo"),
      { ...resultOf("a"), result: [text("no")], is_error: true }
    ])
  })

  it("maps tool choices", async () => {
    assert.equal(await toolChoiceFor("auto"), undefined)
    assert.equal(await toolChoiceFor("none"), "none")
    assert.equal(await toolChoiceFor("auto", { strictJsonSchema: true }), "validated")
    assert.equal(await toolChoiceFor("required"), "any")
    assert.deepEqual(await toolChoiceFor({ tool: "GetWeather" }), {
      allowed_tools: { mode: "any", tools: ["GetWeather"] }
    })
  })

  it("rejects requiring a call when there are only built-in tools", async () => {
    const error = await run(
      fake(),
      LanguageModel.generateText({
        prompt: "x",
        toolkit: Toolkit.make(GeminiTool.GoogleSearch({})),
        toolChoice: "required"
      }).pipe(Effect.flip)
    )
    assert.ok(AiError.isAiError(error))
    assert.equal(error.reason._tag, "InvalidUserInputError")
  })

  it("encodes the params of handwritten calls", async () => {
    const client = fake(ok)
    const params = { when: new Date(0), skipped: undefined }
    const prompt = Prompt.make([
      { role: "assistant", content: [{ type: "tool-call", id: "a", name: "At", params }] }
    ])
    await run(client, LanguageModel.generateText({ prompt }))
    assert.deepEqual(client.sent[0]?.body.input, [
      {
        type: "function_call",
        id: "a",
        name: "At",
        arguments: { when: "1970-01-01T00:00:00.000Z" }
      }
    ])
  })

  const toolkit = Toolkit.make(
    GetWeather,
    GeminiTool.GoogleSearch({ search_types: ["web_search"] }),
    GeminiTool.CodeExecution({})
  )
  const annotations = [
    { type: "url_citation", url: "https://a.com", title: "A", start_index: 0, end_index: 4 },
    { type: "file_citation", file_name: "doc.txt" },
    { type: "url_citation", url: "https://a.com" }
  ]
  // What both forms below amount to
  const builtInSteps = [
    { type: "google_search_call", id: "s", signature: "MQ==", arguments: { queries: ["q"] } },
    { type: "google_search_result", call_id: "s", signature: "Mg==", result: [{ r: 1 }] },
    { type: "processing_call", id: "p", signature: "Mw==" },
    { type: "code_execution_call", id: "c", signature: "NA==", arguments: { code: "1/0" } },
    { type: "code_execution_result", call_id: "c", result: "ZeroDivision", is_error: true },
    { ...thought, summary: [text("a"), text("b")] },
    output({ ...text("Done"), annotations })
  ]
  const builtInEvents = [
    created,
    { event_type: "interaction.status_update", status: "in_progress" },
    ...step(
      0,
      { type: "google_search_call", id: "s", signature: "" },
      { type: "google_search_call", signature: "MQ==", arguments: { queries: ["q"] } }
    ),
    ...step(
      1,
      { type: "google_search_result", call_id: "s", signature: "" },
      { type: "google_search_result", signature: "Mg==", result: [{ r: 1 }] }
    ),
    ...step(
      2,
      { type: "processing_call", id: "p" },
      { type: "processing_call", signature: "Mw==" }
    ),
    { event_type: "something.new", index: "x" },
    ...step(
      3,
      { type: "code_execution_call", id: "c" },
      { type: "code_execution_call", signature: "NA==", arguments: { code: "1/0" } }
    ),
    ...step(
      4,
      { type: "code_execution_result", call_id: "c" },
      { type: "code_execution_result", result: "Zero" },
      { type: "code_execution_result", result: "Division", is_error: true }
    ),
    ...step(
      5,
      { type: "thought", signature: "", summary: [text("a")] },
      { type: "thought_summary", content: text("b") },
      { type: "thought_signature", signature: "c2ln" }
    ),
    ...step(
      6,
      { type: "model_output" },
      text("Do"),
      text("ne"),
      { type: "text_annotation_delta", annotations },
      { type: "something_new" }
    ),
    done("completed")
  ]
  const turns = (stream: boolean) =>
    Effect.gen(function* () {
      const chat = yield* Chat.empty
      const content: ReadonlyArray<AiResponse.AnyPart> = stream
        ? yield* chat.streamText({ prompt: "x", toolkit }).pipe(Stream.runCollect)
        : (yield* chat.generateText({ prompt: "x", toolkit })).content
      yield* chat.generateText({ prompt: "y", toolkit })
      return content
    }).pipe(Effect.provide(WeatherLive))

  for (const stream of [false, true]) {
    it(`sends built-in tool steps back unchanged${stream ? ", when streamed" : ""}`, async () => {
      const client = fake(stream ? sse(...builtInEvents) : json(interaction(builtInSteps)), ok)
      const content = await run(client, turns(stream))
      assert.deepEqual(client.sent[0]?.body.tools?.slice(0, 2), [
        { type: "google_search", search_types: ["web_search"] },
        { type: "code_execution" }
      ])
      assert.deepEqual(client.sent[1]?.body.input?.slice(1, -1), builtInSteps)
      assert.deepEqual(
        content
          .filter((part) => part.type === "tool-result")
          .map((part) => [String(part.name), part.isFailure]),
        [
          ["GeminiGoogleSearch", false],
          ["GeminiCodeExecution", true]
        ]
      )
      assert.deepEqual(
        content
          .filter((part) => part.type === "source")
          .map((part) => [part.sourceType, part.title]),
        [
          ["url", "A"],
          ["document", "doc.txt"]
        ]
      )
    })
  }
})

describe("generateObject", () => {
  it("requests a JSON Schema and decodes the result", async () => {
    const client = fake(
      json(interaction([output(text('{"name":"Ada",'), text('"tags":{"a":1}}'))]))
    )
    const response = await run(
      client,
      LanguageModel.generateObject({
        prompt: "x",
        schema: Schema.Struct({
          name: Schema.String,
          tags: Schema.Record(Schema.String, Schema.Finite),
          age: Schema.optionalKey(Schema.Finite)
        })
      }),
      { response_format: [{ type: "text" }, { type: "image" }] }
    )
    assert.deepEqual(response.value, { name: "Ada", tags: { a: 1 } })
    assert.deepEqual(client.sent[0]?.body.response_format, [
      {
        type: "text",
        mime_type: "application/json",
        schema: {
          type: "object",
          properties: {
            name: { type: "string" },
            tags: { type: "object", additionalProperties: { type: "number" } },
            age: { type: "number" }
          },
          required: ["name", "tags"],
          additionalProperties: false
        }
      },
      { type: "image" }
    ])
  })

  it("keeps only supported keywords", () => {
    class Item extends Schema.Class<Item, { readonly brand: unique symbol }>("Item")({
      id: Schema.String
    }) {}
    const { jsonSchema } = GeminiStructuredOutput.toCodecGemini(
      Schema.Struct({
        flag: Schema.Literal(true),
        code: Schema.String.pipe(Schema.check(Schema.isMinLength(2), Schema.isPattern(/^a/))),
        pair: Schema.Tuple([Schema.String, Schema.Boolean]),
        item: Item.annotate({ description: "an item" }),
        items: Schema.Array(Item)
      })
    )
    const encoded = JSON.stringify(jsonSchema)
    for (const keyword of ["allOf", "pattern", "minLength", "oneOf", "const"]) {
      assert.ok(!encoded.includes(`"${keyword}":`), `${keyword} in ${encoded}`)
    }
    assert.match(encoded, /"flag":\{"type":"boolean","description":"One of: true"\}/)
    assert.match(encoded, /"code":\{"type":"string","description":"[^"]*length/)
    assert.match(encoded, /"prefixItems":\[\{"type":"string"\},\{"type":"boolean"\}\]/)
    const ref = /"items":\{"\$ref":"#\/\$defs\/([^"]+)"\}/.exec(encoded)?.[1]
    assert.ok(Predicate.hasProperty(jsonSchema["$defs"], ref ?? ""), encoded)
  })
})

const convert = (schema: Schema.Top) => GeminiStructuredOutput.toCodecGemini(schema).jsonSchema

describe("toCodecGemini", () => {
  it("resolves a root whose identifier is escaped in its reference", () => {
    const schema = Schema.Struct({ id: Schema.String }).annotate({
      identifier: "My Item<\u00e9/~>"
    })
    assert.equal(convert(schema)["type"], "object")
  })

  it("keeps constraints in the description of annotated schemas", () => {
    const code = Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/))
    assert.equal(
      convert(code.annotate({ description: "currency code" }))["description"],
      "currency code. a string matching the RegExp ^[A-Z]{3}$"
    )
    assert.equal(convert(code)["description"], "a string matching the RegExp ^[A-Z]{3}$")
    assert.equal(convert(Schema.String.check(Schema.isUUID()))["description"], "a UUID")
  })
})

const collect = (client: ReturnType<typeof fake>) =>
  run(
    client,
    LanguageModel.streamText({ prompt: "x", toolkit: WeatherTools }).pipe(
      Stream.runCollect,
      Effect.provide(WeatherLive)
    )
  )

const errorEvent = (code: string) => ({
  event_type: "error",
  error: { code, message: "m" }
})

const streamFailure = async (...events: ReadonlyArray<object>) => {
  const error = await run(
    fake(sse(created, ...events)),
    LanguageModel.streamText({ prompt: "x" }).pipe(Stream.runDrain, Effect.flip)
  )
  assert.ok(AiError.isAiError(error))
  return error.reason._tag
}

describe("streamText", () => {
  it("streams thoughts, text and images as blocks", async () => {
    const client = fake(
      sse(
        created,
        ...step(
          0,
          { type: "thought" },
          { type: "thought_summary", content: text("think") },
          { type: "thought_signature", signature: "c2ln" }
        ),
        ...step(
          1,
          { type: "model_output" },
          text("Hel"),
          text("lo"),
          { type: "image", mime_type: "image/png", data: "AQID" },
          text("!")
        ).slice(0, -1),
        done("incomplete", { usage: { total_input_tokens: 1, total_output_tokens: 2 } })
      )
    )
    const parts = await collect(client)
    assert.equal(client.sent[0]?.body.stream, true)
    assert.deepEqual(
      parts.map((part) => ("delta" in part ? `${part.type}:${part.delta}` : part.type)),
      [
        "response-metadata",
        "reasoning-start",
        "reasoning-delta:think",
        "reasoning-end",
        "text-start",
        "text-delta:Hel",
        "text-delta:lo",
        "file",
        "text-end",
        "text-start",
        "text-delta:!",
        "text-end",
        "finish"
      ]
    )
    const last = parts.at(-1)
    assert.ok(last?.type === "finish")
    assert.equal(last.reason, "length")
    assert.equal(last.usage.outputTokens.total, 2)
  })

  it("keeps late annotations with their text", async () => {
    const annotations = [{ type: "url_citation", url: "https://a.com" }]
    const image = { type: "image", mime_type: "image/png", data: "AQID" }
    const parts = await collect(
      fake(
        sse(
          created,
          ...step(
            0,
            { type: "model_output" },
            text("a"),
            image,
            { type: "text_annotation_delta", annotations },
            text("b")
          ),
          done("completed")
        )
      )
    )
    assert.deepEqual(
      parts
        .filter((part) => part.type === "text-end")
        .map((part) => part.metadata.gemini?.annotations),
      [annotations, undefined]
    )
  })

  it("ignores retry fields", async () => {
    const events = [created, done("completed")].map((event) => `data: ${JSON.stringify(event)}\n\n`)
    const chunks = ["retry: 3000\n\n", ...events]
    const body = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        const chunk = chunks.shift()
        if (chunk === undefined) {
          controller.close()
        } else {
          controller.enqueue(new TextEncoder().encode(chunk))
        }
      }
    })
    const parts = await collect(fake(() => new Response(body)))
    assert.equal(parts.at(-1)?.type, "finish")
  })

  it("streams tool calls with partial arguments", async () => {
    const client = fake(
      sse(
        created,
        ...step(
          0,
          { ...call("a", ""), arguments: {} },
          { type: "arguments_delta", arguments: '{"city":' },
          { type: "arguments_delta", arguments: '"Oslo"}' }
        ),
        done("requires_action")
      )
    )
    const parts = await collect(client)
    assert.deepEqual(
      parts.map((part) => part.type),
      [
        "response-metadata",
        "tool-params-start",
        "tool-params-delta",
        "tool-params-delta",
        "tool-params-end",
        "tool-call",
        "tool-result",
        "finish"
      ]
    )
    const received = parts.find((part) => part.type === "tool-call")
    assert.deepEqual(received?.params, { city: "Oslo" })
    const last = parts.find((part) => part.type === "finish")
    assert.equal(last?.reason, "tool-calls")
  })

  it("fails on error events, malformed events and streams cut short", async () => {
    assert.equal(await streamFailure(errorEvent("gateway_timeout")), "InternalProviderError")
    assert.equal(await streamFailure(errorEvent("too_many_requests")), "RateLimitError")
    assert.equal(await streamFailure(errorEvent("bad_request")), "InvalidRequestError")
    assert.equal(await streamFailure(errorEvent("payload_too_large")), "InvalidRequestError")
    assert.equal(await streamFailure(errorEvent("safety")), "ContentPolicyError")
    assert.equal(await streamFailure({ event_type: "step.start" }), "InvalidResponseError")
    assert.equal(await streamFailure(), "InvalidResponseError")
  })
})

const reason = async (respond: () => Response) => {
  const error = await run(
    fake(respond),
    LanguageModel.generateText({ prompt: "x" }).pipe(Effect.flip)
  )
  assert.ok(AiError.isAiError(error))
  return error.reason
}

describe("errors", () => {
  it("maps codes and statuses", async () => {
    const failed = (status: number, code: string) =>
      reason(json({ error: { code, message: "m" } }, { status }))

    const limited = await reason(
      json(
        { error: { code: "rate_limit_exceeded", message: "slow down" } },
        { status: 429, headers: { "retry-after": "2" } }
      )
    )
    assert.ok(Predicate.isTagged(limited, "RateLimitError"))
    assert.equal(limited.retryAfter && Duration.toMillis(limited.retryAfter), 2000)
    assert.equal(limited.metadata.gemini?.code, "rate_limit_exceeded")

    assert.equal((await failed(400, "invalid_request"))._tag, "InvalidRequestError")
    assert.equal((await failed(400, "prohibited_content"))._tag, "ContentPolicyError")
    assert.equal((await failed(400, "malformed_function_call"))._tag, "InvalidOutputError")
    assert.equal((await failed(401, "authentication"))._tag, "AuthenticationError")
    assert.equal((await failed(402, "payment_required"))._tag, "QuotaExhaustedError")
    assert.equal((await failed(429, "quota_exceeded"))._tag, "QuotaExhaustedError")
    assert.equal((await failed(404, "model_not_found"))._tag, "InvalidRequestError")
    assert.equal(
      (await reason(() => new Response("<html>", { status: 502 })))._tag,
      "InternalProviderError"
    )
  })
})

describe("client", () => {
  it("redacts the API key for requests made with the exposed client", async () => {
    let redacted: ReadonlyArray<string | RegExp> = []
    const http = HttpClient.make((request) =>
      Effect.map(Effect.service(Headers.CurrentRedactedNames), (names) => {
        redacted = names
        return HttpClientResponse.fromWeb(request, new Response("{}"))
      })
    )
    await Effect.runPromise(
      GeminiClient.GeminiClient.use(({ client }) => client.get("/models")).pipe(
        Effect.provide(GeminiClient.layer({ apiKey: Redacted.make("secret") })),
        Effect.provideService(HttpClient.HttpClient, http)
      )
    )
    assert.ok(redacted.includes("x-goog-api-key"))
  })

  it("loads settings from Config, and scopes client transforms", async () => {
    const client = fake(ok)
    const seen: Array<string> = []
    const layer = GeminiClient.layerConfig({
      apiKey: Config.Redacted("KEY"),
      apiUrl: Config.String("URL")
    }).pipe(
      Layer.provide(Layer.succeed(HttpClient.HttpClient, client.http)),
      Layer.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ KEY: "k", URL: "https://proxy.test/v1" }))
      )
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        const gemini = yield* GeminiClient.GeminiClient
        yield* gemini.createInteraction({ model: "gemini-helium", input: "x" })
      }).pipe(
        GeminiConfig.withClientTransform(
          HttpClient.tapRequest((request) =>
            Effect.sync(() => seen.push(`inner:${request.method}`))
          )
        ),
        GeminiConfig.withClientTransform(
          HttpClient.tapRequest((request) =>
            Effect.sync(() => seen.push(`outer:${request.method}`))
          )
        ),
        Effect.provide(layer)
      )
    )
    assert.equal(client.sent[0]?.url, "https://proxy.test/v1/interactions")
    assert.equal(client.sent[0]?.headers["x-goog-api-key"], "k")
    assert.deepEqual(seen, ["outer:POST", "inner:POST"])
  })
})

const embed = (client: ReturnType<typeof fake>, inputs: ReadonlyArray<string>) =>
  EmbeddingModel.EmbeddingModel.use((model) => model.embedMany(inputs)).pipe(
    Effect.provide(
      GeminiEmbeddingModel.model("gemini-embedding-001", {
        dimensions: 2,
        config: { taskType: "CLUSTERING" }
      }).pipe(Layer.provide(client.layer))
    )
  )

const batch = (count: number) =>
  json({
    embeddings: Array.from({ length: count }, (_, index) => ({ values: [count, index] })),
    usageMetadata: { promptTokenCount: count }
  })

const embedFailure = async (code: number, status: string, detail: object) => {
  const respond = json(
    { error: { code, status, message: "m", details: [detail] } },
    { status: code }
  )
  return (await Effect.runPromise(embed(fake(respond), ["a"]).pipe(Effect.flip))).reason
}

describe("embeddings", () => {
  it("embeds in batches of 100", async () => {
    const client = fake(batch(100), batch(1))
    const inputs = Array.from({ length: 101 }, (_, index) => `text ${index}`)
    const response = await Effect.runPromise(embed(client, inputs))
    assert.equal(response.embeddings.length, 101)
    assert.deepEqual(response.embeddings[100]?.vector, [1, 0])
    assert.equal(response.usage.inputTokens, 101)
    assert.deepEqual(client.sent[1]?.body.requests, [
      {
        model: "models/gemini-embedding-001",
        content: { parts: [{ text: "text 100" }] },
        embedContentConfig: { taskType: "CLUSTERING", outputDimensionality: 2 }
      }
    ])
  })

  it("maps google.rpc errors", async () => {
    const limited = await embedFailure(429, "RESOURCE_EXHAUSTED", { retryDelay: "2.5s" })
    assert.ok(Predicate.isTagged(limited, "RateLimitError"))
    assert.equal(limited.retryAfter && Duration.toMillis(limited.retryAfter), 2500)
    assert.equal(limited.metadata.gemini?.code, "RESOURCE_EXHAUSTED")
    const key = await embedFailure(400, "INVALID_ARGUMENT", { reason: "API_KEY_INVALID" })
    assert.equal(key._tag, "AuthenticationError")
  })

  it("fails when embeddings are missing", async () => {
    const error = await Effect.runPromise(embed(fake(json({})), ["a"]).pipe(Effect.flip))
    assert.equal(error.reason._tag, "InvalidOutputError")
  })

  it("normalizes leading slashes in model names and omits empty embedContentConfig", async () => {
    const client = fake(batch(1))
    await Effect.runPromise(
      EmbeddingModel.EmbeddingModel.use((model) => model.embedMany(["hello"])).pipe(
        Effect.provide(
          GeminiEmbeddingModel.layer({ model: "/models/gemini-embedding-001" }).pipe(
            Layer.provide(client.layer)
          )
        )
      )
    )
    assert.equal(
      client.sent[0]?.url,
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents"
    )
    assert.deepEqual(client.sent[0]?.body.requests, [
      {
        model: "models/gemini-embedding-001",
        content: { parts: [{ text: "hello" }] }
      }
    ])
  })
})

describe("code review regressions", () => {
  it("resolves content type after data URL media type overrides a wildcard", async () => {
    const content = await sentContent(
      { type: "file", mediaType: "*/*", data: "data:image/png;base64,AQID" },
      { type: "file", mediaType: "IMAGE/PNG", data: new Uint8Array([1, 2, 3]) },
      { type: "file", mediaType: "TEXT/PLAIN; charset=utf-8", data: new URL("https://a.com/x.txt") }
    )
    assert.deepEqual(content, [
      { type: "image", mime_type: "image/png", data: "AQID" },
      { type: "image", mime_type: "IMAGE/PNG", data: "AQID" },
      { type: "document", mime_type: "TEXT/PLAIN; charset=utf-8", uri: "https://a.com/x.txt" }
    ])
  })

  it("fails with InvalidUserInputError when a handwritten tool result is not JSON-serializable", async () => {
    const prompt = Prompt.make([
      {
        role: "tool",
        content: [
          { type: "tool-result", id: "a", name: "GetWeather", isFailure: false, result: 1n }
        ]
      }
    ])
    const error = await run(fake(), LanguageModel.generateText({ prompt }).pipe(Effect.flip))
    assert.ok(AiError.isAiError(error))
    assert.equal(error.reason._tag, "InvalidUserInputError")
  })

  it("does not treat empty assistant messages as a prior model turn for system_input placement", async () => {
    const client = fake(ok)
    const prompt = Prompt.make([
      { role: "user", content: "a" },
      { role: "assistant", content: [{ type: "reasoning", text: "foreign" }] },
      { role: "system", content: "rule" },
      { role: "user", content: "b" }
    ])
    await run(client, LanguageModel.generateText({ prompt }))
    assert.equal(client.sent[0]?.body.system_instruction, "rule")
    assert.deepEqual(client.sent[0]?.body.input, [
      { type: "user_input", content: [text("a")] },
      { type: "user_input", content: [text("b")] }
    ])
  })

  it("keeps provider-defined and user-defined tool namespaces separate", async () => {
    const client = fake(
      json(
        interaction([
          { type: "function_call", id: "c1", name: "GeminiGoogleSearch", arguments: {} }
        ])
      )
    )
    const error = await run(
      client,
      LanguageModel.generateText({
        prompt: "x",
        toolkit: Toolkit.make(GeminiTool.GoogleSearch({}))
      }).pipe(Effect.flip)
    )
    assert.ok(AiError.isAiError(error))
    assert.equal(error.reason._tag, "ToolNotFoundError")
  })

  it("preserves unknown model_output blocks with data fields via metadata and skips empty citation URIs", async () => {
    const unknownBlock = { type: "custom_widget", data: "raw" }
    const client = fake(
      json(
        interaction(
          [
            output(
              {
                ...text("Hello"),
                annotations: [{ type: "url_citation", url: "", document_uri: "doc.pdf", title: "" }]
              },
              unknownBlock
            )
          ],
          "completed",
          { usage: { total_input_tokens: 2, total_cached_tokens: 5 } }
        )
      )
    )
    const response = await run(client, LanguageModel.generateText({ prompt: "x" }))
    const sources = response.content.filter((part) => part.type === "source")
    assert.equal(sources.length, 1)
    assert.equal(sources[0]?.title, "doc.pdf")
    assert.ok(response.content.some((part) => part.type === "reasoning"))
    assert.ok(!response.content.some((part) => part.type === "file"))
    assert.equal(response.usage.inputTokens.uncached, 0)
  })

  it("skips blank SSE data frames and handles uppercase error codes", async () => {
    const parts = await collect(
      fake(
        () =>
          new Response(
            `data: \n\ndata: ${JSON.stringify(created)}\n\ndata: ${JSON.stringify(done("completed"))}\n\ndata: [DONE] \n\n`,
            { headers: { "content-type": "text/event-stream" } }
          )
      )
    )
    assert.equal(parts.at(-1)?.type, "finish")

    const err = await reason(
      json({ error: { code: "SAFETY", message: "blocked" } }, { status: 400 })
    )
    assert.equal(err._tag, "ContentPolicyError")
    assert.equal(err.metadata.gemini?.code, "SAFETY")
  })

  it("reports clear errors when toolChoice targets a built-in or undeclared tool", async () => {
    const builtInError = await run(
      fake(),
      LanguageModel.generateText({
        prompt: "x",
        toolkit: Toolkit.make(GeminiTool.GoogleSearch({})),
        toolChoice: { tool: "GeminiGoogleSearch" }
      }).pipe(Effect.flip)
    )
    assert.ok(AiError.isAiError(builtInError))
    assert.equal(builtInError.reason._tag, "InvalidUserInputError")
    assert.match(builtInError.reason.description ?? "", /built-in tool/)

    const dynamicName: string = "GetWeather"
    const dynamicToolkit = Toolkit.make(
      Tool.dynamic(dynamicName, { parameters: { type: "object", properties: {} } })
    )
    const missingError = await run(
      fake(),
      LanguageModel.generateText({
        prompt: "x",
        toolkit: dynamicToolkit,
        toolChoice: { tool: "MissingTool" },
        disableToolCallResolution: true
      }).pipe(Effect.flip)
    )
    assert.ok(AiError.isAiError(missingError))
    assert.equal(missingError.reason._tag, "InvalidUserInputError")
    assert.match(missingError.reason.description ?? "", /not in the toolkit/)
  })
})
