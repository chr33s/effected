/**
 * AI-readable documentation exports:
 * - Per-page `.md` raw Markdown
 * - `/llms.txt` index of all visible pages
 * - `/llms-full.txt` concatenated full documentation corpus
 * - `/.well-known/agent-skills/index.json` agent skill discovery manifest
 * - Accept header negotiation (`text/markdown` / `text/plain`)
 *
 * @since 0.1.0
 */
import type { HolocronConfig } from "./config.ts"
import type { NavPage, Navigation } from "./navigation.ts"
import { collectVisiblePages } from "./navigation.ts"

/**
 * Whether an incoming HTTP request prefers raw Markdown over HTML
 * (e.g. `Accept: text/markdown` or `Accept: text/plain`).
 *
 * @since 0.1.0
 * @category predicates
 */
export const isAgentMarkdownRequest = (acceptHeader: string | null | undefined): boolean => {
  if (acceptHeader === null || acceptHeader === undefined) {
    return false
  }
  const lower = acceptHeader.toLowerCase()
  return (
    lower.includes("text/markdown") ||
    (lower.includes("text/plain") && !lower.includes("text/html"))
  )
}

/**
 * Strip YAML frontmatter from raw Markdown source if present.
 *
 * @since 0.1.0
 * @category utilities
 */
export const stripFrontmatter = (source: string): string => {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(source)
  return match !== null ? source.slice(match[0].length).trimStart() : source
}

/**
 * Format a single page as clean Markdown for `.md` routes and `/llms-full.txt`.
 *
 * @since 0.1.0
 * @category formatting
 */
export const formatPageMarkdown = (page: NavPage, rawSource: string): string => {
  const body = stripFrontmatter(rawSource).trim()
  const hasH1 = /^#\s+/m.test(body)
  const headerLines: Array<string> = []
  if (!hasH1) {
    headerLines.push(`# ${page.title}`)
  }
  if (
    page.description !== undefined &&
    page.description.length > 0 &&
    !body.includes(page.description)
  ) {
    headerLines.push("", `> ${page.description}`)
  }
  return headerLines.length > 0 ? `${headerLines.join("\n")}\n\n${body}\n` : `${body}\n`
}

/**
 * Build the `/llms.txt` index document listing all visible pages with their
 * `.md` URLs and descriptions.
 *
 * @since 0.1.0
 * @category formatting
 */
export const generateLlmsTxt = (
  config: HolocronConfig,
  navigation: Navigation,
  origin = ""
): string => {
  const cleanOrigin = origin.replace(/\/+$/, "")
  const lines: Array<string> = [`# ${config.name}`]
  if (config.description !== undefined && config.description.length > 0) {
    lines.push("", `> ${config.description}`)
  }

  for (const tab of navigation) {
    if (tab.hidden === true) {
      continue
    }
    const tabPages = collectVisiblePages([tab])
    if (tabPages.length === 0) {
      continue
    }
    lines.push("", `## ${tab.tab}`, "")
    for (const page of tabPages) {
      const mdPath =
        page.href === "/" || page.href === config.basePath
          ? `${config.basePath}/index.md`
          : `${page.href}.md`
      const url = `${cleanOrigin}${mdPath}`
      const desc =
        page.description !== undefined && page.description.length > 0 ? `: ${page.description}` : ""
      lines.push(`- [${page.title}](${url})${desc}`)
    }
  }

  return `${lines.join("\n")}\n`
}

/**
 * Build `/llms-full.txt` by concatenating all visible pages as Markdown.
 *
 * @since 0.1.0
 * @category formatting
 */
export const generateLlmsFullTxt = (
  config: HolocronConfig,
  navigation: Navigation,
  rawSourcesBySlug: Readonly<Record<string, string>>
): string => {
  const pages = collectVisiblePages(navigation)
  const sections: Array<string> = [`# ${config.name}`]
  if (config.description !== undefined && config.description.length > 0) {
    sections.push(`> ${config.description}`)
  }
  for (const page of pages) {
    const raw = rawSourcesBySlug[page.slug] ?? ""
    sections.push(`<!-- source: ${page.href} -->\n\n${formatPageMarkdown(page, raw).trim()}`)
  }
  return `${sections.join("\n\n---\n\n")}\n`
}

/**
 * Build the `/.well-known/agent-skills/index.json` discovery manifest.
 *
 * @since 0.1.0
 * @category formatting
 */
export const generateAgentSkillsIndex = (
  config: HolocronConfig,
  origin = ""
): {
  readonly skills: ReadonlyArray<{
    readonly name: string
    readonly description: string
    readonly url: string
  }>
} => {
  const cleanOrigin = origin.replace(/\/+$/, "")
  const slug = config.name
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-|-$/g, "")
  return {
    skills: [
      {
        name: slug || "docs",
        description: config.description ?? `Documentation for ${config.name}`,
        url: `${cleanOrigin}${config.basePath}/llms.txt`
      }
    ]
  }
}
