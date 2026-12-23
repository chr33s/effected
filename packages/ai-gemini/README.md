# @chr33s/effected-ai-gemini

Google Gemini provider for [Effect AI](https://effect.website). It mirrors `@effect/ai-openai` and `@effect/ai-anthropic`, and calls the [Interactions API](https://ai.google.dev/gemini-api/docs/interactions) directly through Effect's `HttpClient`, without the Google SDK. It targets Gemini 4 and later.

| Module                 | Description                                                                |
| ---------------------- | -------------------------------------------------------------------------- |
| `GeminiClient`         | `interactions.create`, whole or streamed, and `batchEmbedContents`         |
| `GeminiLanguageModel`  | `LanguageModel`: text, objects, streaming, tools, reasoning, files, images |
| `GeminiEmbeddingModel` | `EmbeddingModel`                                                           |
| `GeminiTool`           | Google Search, Google Maps, URL context, file search and code execution    |
| `GeminiConfig`         | Scoped `HttpClient` transforms                                             |

## Install

```sh
npm install @chr33s/effected-ai-gemini effect
```

Requires `effect` 4.2+ as a peer dependency.

## Usage

```ts
import { Config, Effect, Layer, Schema } from "effect"
import { LanguageModel } from "effect/ai"
import { FetchHttpClient } from "effect/http"
import { GeminiClient, GeminiLanguageModel } from "@chr33s/effected-ai-gemini"

const Gemini = GeminiClient.layerConfig({
  apiKey: Config.Redacted("GEMINI_API_KEY")
}).pipe(Layer.provide(FetchHttpClient.layer))

const program = Effect.gen(function* () {
  const { text } = yield* LanguageModel.generateText({ prompt: "Why is the sky blue?" })
  const { value } = yield* LanguageModel.generateObject({
    prompt: `Summarize: ${text}`,
    schema: Schema.Struct({ title: Schema.String, points: Schema.Array(Schema.String) })
  })
  return value
}).pipe(
  Effect.provide(
    GeminiLanguageModel.model("gemini-helium", {
      generation_config: { thinking_level: "low", thinking_summaries: "auto" }
    })
  ),
  Effect.provide(Gemini)
)
```

`GeminiLanguageModel.withConfigOverride` changes the request config for one effect. Config uses the API's own field names. Fields of `generation_config` merge one by one; other fields are replaced.

### Built-in tools

```ts
import { Toolkit } from "effect/ai"
import { GeminiTool } from "@chr33s/effected-ai-gemini"

const toolkit = Toolkit.make(GeminiTool.GoogleSearch({}), GeminiTool.CodeExecution({}))
```

Citations arrive as `source` parts, and with their positions in the text part's `metadata.gemini.annotations`. Built-in tools can be mixed with your own.

### Storage and server-side history

**Google stores interactions by default**: 55 days on the paid tier, 1 day on the free tier. Set `store: false` to opt out.

The whole prompt is sent on every request, stored or not. To send only new messages and let Google keep the history, provide Effect's `ResponseIdTracker`:

```ts
import { Effect } from "effect"
import { Chat, ResponseIdTracker } from "effect/ai"

const conversation = Effect.gen(function* () {
  const chat = yield* Chat.empty
  yield* chat.generateText({ prompt: "Hi, I'm Phil" })
  return yield* chat.generateText({ prompt: "What is my name?" })
}).pipe(Effect.provideServiceEffect(ResponseIdTracker.ResponseIdTracker, ResponseIdTracker.make))
```

It falls back to the whole prompt when Google no longer has the interaction, and has no effect with `store: false`.

### Embeddings

```ts
import { Effect } from "effect"
import { EmbeddingModel } from "effect/ai"
import { GeminiEmbeddingModel } from "@chr33s/effected-ai-gemini"

const embeddings = EmbeddingModel.EmbeddingModel.use((model) =>
  model.embedMany(["first", "second"])
).pipe(Effect.provide(GeminiEmbeddingModel.model("gemini-embedding-2", { dimensions: 768 })))
```

## Behavior

- **Thoughts and built-in tool steps** are kept in part metadata and sent back exactly as received, as Gemini requires. Thoughts of other providers are dropped.
- **System messages** are sent as `system_instruction`. One between a model reply and the next user message is sent in place, as `system_input` (a preview feature of Gemini 4), so earlier turns stay cached. Gemini only allows that together with tool results when `store` is `false`, so otherwise it goes to `system_instruction` too.
- **Structured output** uses `response_format`. Constraints Gemini does not enforce, such as `pattern`, are moved to the schema's descriptions and still checked when decoding.
- **Blocked prompts and responses** fail with `ContentPolicyError`.
- **Sampling parameters** (`temperature`, `top_p`, `top_k`) are not in the config, because Gemini 4 ignores or rejects them.
- **Output past 64K tokens** finishes with the reason `pause`. To go on, use `store: false` and repeat the request with the `continuation_token` from the finish part's `metadata.gemini`.
- **Inline file strings** are read as base64 or data URLs. Text, JSON, XML and YAML files are sent as text.
- **Not supported:** background interactions, agents, remote MCP servers, computer use, tool search and the Live API.
