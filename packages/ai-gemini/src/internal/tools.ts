import { Effect, Predicate } from "effect"
import { AiError, Tool } from "effect/ai"
import type { LanguageModel } from "effect/ai"
import type { FunctionTool, Tool as WireTool, ToolChoice } from "../GeminiSchema.ts"
import { toCodecGemini } from "../GeminiStructuredOutput.ts"

const METHOD = "prepareTools"

const unsupportedSchema = (method: string, error: unknown, prefix = ""): AiError.AiError =>
  AiError.make({
    module: "GeminiLanguageModel",
    method,
    reason: new AiError.UnsupportedSchemaError({
      description: `${prefix}${error instanceof Error ? error.message : String(error)}`
    })
  })

const invalidInput = (description: string): AiError.AiError =>
  AiError.make({
    module: "GeminiLanguageModel",
    method: METHOD,
    reason: new AiError.InvalidUserInputError({ description })
  })

export const prepareResponseSchema = (
  format: Extract<LanguageModel.ProviderOptions["responseFormat"], { readonly type: "json" }>
) =>
  Effect.try({
    try: () => Tool.getJsonSchemaFromSchema(format.schema, { transformer: toCodecGemini }),
    catch: (error) => unsupportedSchema("prepareResponseSchema", error)
  })

export interface PreparedTools {
  readonly tools: ReadonlyArray<WireTool>
  readonly toolChoice: ToolChoice | undefined
}

export const prepareTools = Effect.fnUntraced(function* (
  options: LanguageModel.ProviderOptions,
  strictJsonSchema: boolean
): Effect.fn.Return<PreparedTools, AiError.AiError> {
  const { toolChoice } = options
  const functions: Array<FunctionTool> = []
  const builtIn: Array<WireTool> = []
  let strict = strictJsonSchema
  for (const tool of options.tools) {
    if (Tool.isProviderDefined(tool)) {
      builtIn.push(yield* prepareBuiltIn(tool))
    } else {
      strict ||= Tool.getStrictMode(tool) === true
      functions.push(yield* prepareFunction(tool))
    }
  }

  // `tool_choice` only applies to functions
  if (toolChoice === "none") {
    return { tools: functions, toolChoice: functions.length === 0 ? undefined : "none" }
  }
  const tools = [...builtIn, ...functions]
  if (typeof toolChoice === "object" && "tool" in toolChoice) {
    const name = String(toolChoice.tool)
    if (functions.some((declaration) => declaration.name === name)) {
      return { tools, toolChoice: { allowed_tools: { mode: "any", tools: [name] } } }
    }
    const isBuiltIn = options.tools.some(
      (tool) => Tool.isProviderDefined(tool) && String(tool.name) === name
    )
    return yield* invalidInput(
      isBuiltIn
        ? `Gemini cannot be forced to call the built-in tool '${name}'`
        : `Tool '${name}' is not in the toolkit`
    )
  }
  const required =
    toolChoice === "required" ||
    (typeof toolChoice === "object" && "oneOf" in toolChoice && toolChoice.mode === "required")
  if (functions.length === 0) {
    return required && builtIn.length > 0
      ? yield* invalidInput("Gemini cannot be required to call a built-in tool")
      : { tools, toolChoice: undefined }
  }
  return { tools, toolChoice: required ? "any" : strict ? "validated" : undefined }
})

const prepareFunction = Effect.fnUntraced(function* (
  tool: Tool.Any
): Effect.fn.Return<FunctionTool, AiError.AiError> {
  const prefix = `Tool "${tool.name}" parameters: `
  const schema = yield* Effect.try({
    try: () => Tool.getJsonSchema(tool, { transformer: toCodecGemini }),
    catch: (error) => unsupportedSchema(METHOD, error, prefix)
  })
  // A raw JSON Schema given to a dynamic tool is sent unchanged
  const raw = Tool.isDynamic(tool) && tool.jsonSchema !== undefined
  if (!raw && schema["type"] !== "object") {
    return yield* unsupportedSchema(
      METHOD,
      `expected a JSON Schema with type "object", received ${JSON.stringify(schema)}. ` +
        "For a tool without parameters, omit `parameters` or use `Tool.EmptyParams`",
      prefix
    )
  }
  return {
    type: "function",
    name: String(tool.name),
    description: Tool.getDescription(tool),
    parameters: schema
  }
})

const prepareBuiltIn = (
  tool: Tool.AnyProviderDefined
): Effect.Effect<WireTool, AiError.AiError> => {
  const args: unknown = tool.args
  const options = Predicate.isObject(args) ? args : {}
  switch (tool.id) {
    case "gemini.code_execution":
    case "gemini.file_search":
    case "gemini.google_maps":
    case "gemini.google_search":
    case "gemini.url_context":
      return Effect.succeed({ ...options, type: tool.providerName })
    default:
      return Effect.fail(
        invalidInput(`Received unknown provider-defined tool '${String(tool.name)}'`)
      )
  }
}
