/**
 * Server/build-time dual-theme (light/dark) syntax highlighting powered by
 * `@pierre/highlights` (WebAssembly Text, 190+ languages).
 *
 * Kept out of the root browser barrel so no WASM lexers ship to the client —
 * `loadSiteFromDir` and `highlightSite` pre-tokenize code blocks into
 * `CompiledPage.highlightedCode` for SSR and client hydration.
 *
 * @since 0.1.0
 */
import { codeToTokens, isSupportedLanguage, pierreDark, pierreLight } from "@pierre/highlights"
import { plainHighlightLines } from "../markdown/tokens.ts"
import type { HighlightLines } from "../markdown/tokens.ts"

/**
 * Tokenize `code` with `@pierre/highlights` using dual `pierreLight` /
 * `pierreDark` themes. Falls back to plain text lines when `language` is
 * omitted or unsupported.
 *
 * @since 0.1.0
 * @category highlighting
 */
export const highlightCode = (code: string, language?: string): HighlightLines => {
  const cleaned = code.replace(/\n$/, "")
  const lang = language?.trim().toLowerCase()
  if (lang === undefined || lang.length === 0 || !isSupportedLanguage(lang)) {
    return plainHighlightLines(cleaned)
  }

  try {
    const { tokens } = codeToTokens(cleaned, {
      lang,
      themes: { light: pierreLight, dark: pierreDark },
      defaultColor: "light",
      cssVariablePrefix: "--hc-tok-"
    })

    return tokens.map((line) =>
      line.map((tok) => {
        const style = tok.htmlStyle
        const lightColor = style?.["color"] ?? tok.color
        const darkColor = style?.["--hc-tok-dark"]
        const fontStyle = style?.["font-style"]
        const fontWeight = style?.["font-weight"]
        return {
          content: tok.content,
          ...(lightColor !== undefined ? { lightColor } : null),
          ...(darkColor !== undefined ? { darkColor } : null),
          ...(fontStyle !== undefined ? { fontStyle } : null),
          ...(fontWeight !== undefined ? { fontWeight } : null)
        }
      })
    )
  } catch {
    return plainHighlightLines(cleaned)
  }
}
