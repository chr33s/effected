/**
 * Built-in Gemini tools that Google runs.
 *
 * @see https://ai.google.dev/gemini-api/docs/tools
 * @since 0.1.0
 */
import { Schema } from "effect"
import { Tool } from "effect/ai"

export type GeminiTool =
  | ReturnType<typeof CodeExecution>
  | ReturnType<typeof FileSearch>
  | ReturnType<typeof GoogleMaps>
  | ReturnType<typeof GoogleSearch>
  | ReturnType<typeof UrlContext>

const Queries = Schema.Struct({ queries: Schema.optionalKey(Schema.Array(Schema.String)) })

/** Runs Python or Bash in Google's sandbox. The result is its output. */
export const CodeExecution = Tool.providerDefined({
  id: "gemini.code_execution",
  customName: "GeminiCodeExecution",
  providerName: "code_execution",
  args: Schema.Struct({}),
  parameters: Schema.Struct({
    language: Schema.optionalKey(Schema.String),
    code: Schema.optionalKey(Schema.String)
  }),
  success: Schema.Json,
  failure: Schema.Json
})

/** Searches documents in file search stores. */
export const FileSearch = Tool.providerDefined({
  id: "gemini.file_search",
  customName: "GeminiFileSearch",
  providerName: "file_search",
  args: Schema.Struct({
    /** Such as `fileSearchStores/my-store-123`. */
    file_search_store_names: Schema.Array(Schema.String),
    metadata_filter: Schema.optionalKey(Schema.String),
    top_k: Schema.optionalKey(Schema.Int)
  }),
  parameters: Schema.Record(Schema.String, Schema.Json),
  success: Schema.Json,
  failure: Schema.Json
})

/** Grounds responses in Google Maps, near the given location. */
export const GoogleMaps = Tool.providerDefined({
  id: "gemini.google_maps",
  customName: "GeminiGoogleMaps",
  providerName: "google_maps",
  args: Schema.Struct({
    enable_widget: Schema.optionalKey(Schema.Boolean),
    latitude: Schema.optionalKey(Schema.Finite),
    longitude: Schema.optionalKey(Schema.Finite)
  }),
  parameters: Queries,
  success: Schema.Json,
  failure: Schema.Json
})

/** Grounds responses in Google Search. The pages used arrive as source parts. */
export const GoogleSearch = Tool.providerDefined({
  id: "gemini.google_search",
  customName: "GeminiGoogleSearch",
  providerName: "google_search",
  args: Schema.Struct({
    /** Web search only, unless set. */
    search_types: Schema.optionalKey(Schema.Array(Schema.Literals(["web_search", "image_search"])))
  }),
  parameters: Queries,
  success: Schema.Json,
  failure: Schema.Json
})

/** Reads the URLs in the prompt. */
export const UrlContext = Tool.providerDefined({
  id: "gemini.url_context",
  customName: "GeminiUrlContext",
  providerName: "url_context",
  args: Schema.Struct({}),
  parameters: Schema.Struct({ urls: Schema.optionalKey(Schema.Array(Schema.String)) }),
  success: Schema.Json,
  failure: Schema.Json
})
