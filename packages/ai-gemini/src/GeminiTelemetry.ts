/**
 * GenAI span attributes, plus Gemini-specific `gen_ai.gemini.*` ones.
 *
 * @since 0.1.0
 */
import { String } from "effect"
import { Telemetry } from "effect/ai"
import { dual } from "effect/Function"
import type { Span } from "effect/Tracer"

export interface RequestAttributes {
  readonly thinkingLevel?: string | null | undefined
}

export interface ResponseAttributes {
  /** The interaction's status, such as `requires_action`. */
  readonly status?: string | null | undefined
}

export type GeminiTelemetryAttributeOptions = Telemetry.GenAITelemetryAttributeOptions & {
  readonly gemini?:
    | {
        readonly request?: RequestAttributes | undefined
        readonly response?: ResponseAttributes | undefined
      }
    | undefined
}

const addRequestAttributes = Telemetry.addSpanAttributes(
  "gen_ai.gemini.request",
  String.camelToSnake
)<RequestAttributes>

const addResponseAttributes = Telemetry.addSpanAttributes(
  "gen_ai.gemini.response",
  String.camelToSnake
)<ResponseAttributes>

/** Adds the attributes to the span, mutating it in place. */
export const addGenAIAnnotations: {
  (options: GeminiTelemetryAttributeOptions): (span: Span) => void
  (span: Span, options: GeminiTelemetryAttributeOptions): void
} = dual(2, (span: Span, options: GeminiTelemetryAttributeOptions) => {
  Telemetry.addGenAIAnnotations(span, options)
  if (options.gemini?.request !== undefined) {
    addRequestAttributes(span, options.gemini.request)
  }
  if (options.gemini?.response !== undefined) {
    addResponseAttributes(span, options.gemini.response)
  }
})
