/**
 * Reports `.sql` diagnostics to TypeScript as empty-range expect directives so `tsc` still reports
 * TypeScript type errors in the rest of the project alongside SQL errors (Reylo PR #249).
 */

export type MapperDiagnostic = {
  readonly messageText: string
  readonly start: number
  readonly length: number
  readonly code: number
}

/** `[originalStart, originalLength, virtualStart, virtualEnd, policy, unusedExpectDirectiveIndex]` */
type Directive = readonly [number, number, number, number, number, number]

export type ReportedDirectives = {
  readonly diagnosticDirectives?: {
    readonly unusedExpectDirectiveDiagnostics: ReadonlyArray<{
      readonly code: number
      readonly messageText: string
    }>
    readonly directives: ReadonlyArray<Directive>
  }
}

const EXPECT = 1

export function reportDiagnostics(
  diagnostics: ReadonlyArray<MapperDiagnostic>
): ReportedDirectives {
  if (diagnostics.length === 0) {
    return {} satisfies ReportedDirectives
  }

  return {
    diagnosticDirectives: {
      unusedExpectDirectiveDiagnostics: diagnostics.map(({ code, messageText }) => ({
        code,
        messageText
      })),
      directives: diagnostics.map((item, index) => [item.start, item.length, 0, 0, EXPECT, index])
    }
  } satisfies ReportedDirectives
}
