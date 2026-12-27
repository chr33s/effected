/**
 * Holocron site compiler and lookup utilities (browser- and server-safe).
 *
 * Compiles `docs.json` / `docs.jsonc` + Markdown pages (using `effect/ui/html`
 * `MarkdownParser`) into a serializable `HolocronSite` ready for SSR, client
 * hydration, search, and AI exports.
 *
 * @since 0.1.0
 */
import { Markdown, MarkdownParser } from "effect/ui/html"
import { Effect, Option, Predicate, Schema, String as Str } from "effect"
import { HolocronBlockIslandSchemas, HolocronInlineIslandSchemas } from "../markdown/schema.ts"
import { HighlightLines, codeBlockKey } from "../markdown/tokens.ts"
import { ConfigError, HolocronConfig, parseConfigSource } from "./config.ts"
import type { ConfigNavGroup, ConfigNavTab } from "./config.ts"
import { RawPageFrontmatter, normalizeFrontmatter } from "./frontmatter.ts"
import {
  NavDropdownItem,
  NavPage,
  NavTab,
  NavVersionItem,
  collectAllPages,
  collectVisiblePages,
  isVisibleNavPage,
  normalizePathname,
  slugToHref
} from "./navigation.ts"
import type { NavGroup, NavPageEntry } from "./navigation.ts"
import { SearchEntry } from "./search.ts"
import { extractDocumentText, extractFirstH1, extractHeadings } from "./toc.ts"

/**
 * A compiled documentation page: enriched metadata, encoded `Markdown.Document`,
 * raw Markdown source (for `.md` / `llms-full.txt`), and any parser diagnostics.
 *
 * @since 0.1.0
 * @category schemas
 */
export const CompiledPage = Schema.Struct({
  meta: NavPage,
  document: Markdown.Document,
  raw: Schema.String,
  highlightedCode: Schema.optional(Schema.Record(Schema.String, HighlightLines)),
  problems: Schema.Array(
    Schema.Struct({
      line: Schema.Int,
      message: Schema.String
    })
  )
})

/**
 * @since 0.1.0
 * @category models
 */
export type CompiledPage = typeof CompiledPage.Type

/**
 * Complete compiled Holocron documentation site.
 *
 * @since 0.1.0
 * @category schemas
 */
export const HolocronSite = Schema.Struct({
  config: HolocronConfig,
  navigation: Schema.Array(NavTab),
  versions: Schema.Array(NavVersionItem),
  dropdowns: Schema.Array(NavDropdownItem),
  pagesBySlug: Schema.Record(Schema.String, CompiledPage),
  slugByHref: Schema.Record(Schema.String, Schema.String),
  searchIndex: Schema.Array(SearchEntry)
})

/**
 * @since 0.1.0
 * @category models
 */
export type HolocronSite = typeof HolocronSite.Type

/**
 * Input for building a `HolocronSite` in memory (ideal for tests, virtual
 * modules, and custom loaders).
 *
 * @since 0.1.0
 * @category models
 */
export interface BuildSiteInput {
  readonly configSource: string
  readonly configFilename?: string | undefined
  /** Map of slug (e.g. `"index"`, `"guides/install"`) or relative path (`"guides/install.md"`) to Markdown source. */
  readonly files: Readonly<Record<string, string>>
  /** Strict mode rejects unknown islands, invalid attributes, or raw HTML; defaults to `false` (lenient with diagnostics). */
  readonly strict?: boolean | undefined
  /** Optional syntax highlighter (e.g. `highlightCode` from `@chr33s/effected-holocron/highlight`) to pre-tokenize code blocks at compile time. */
  readonly highlight?: ((code: string, language?: string) => HighlightLines) | undefined
}

const normalizeSlug = (filePath: string): string =>
  filePath
    .replaceAll("\\", "/")
    .replaceAll(/^\/+|\/+$/g, "")
    .replace(/\.(mdx?|markdown)$/i, "")

const titleFromSlug = (slug: string): string => {
  const leaf = slug.split("/").pop() ?? slug
  if (leaf === "index" || leaf.length === 0) {
    return "Home"
  }
  return leaf
    .split(/[-_]+/)
    .filter((w) => w.length > 0)
    .map(Str.capitalize)
    .join(" ")
}

const parserOptions = {
  islands: HolocronBlockIslandSchemas,
  inlineIslands: HolocronInlineIslandSchemas,
  frontmatter: RawPageFrontmatter
} satisfies MarkdownParser.Options<typeof RawPageFrontmatter>

const RE_CODE_FENCE_OPEN = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/
const RE_CONTAINER_ISLAND_OPEN =
  /^[ ]{0,3}(:{3,})([^\s\p{P}\p{S}](?:[-_]*[^\s\p{P}\p{S}])*)(?:\[(?:[^[\]\n]|\[[^[\]\n]*\])*\])?(?:\{(?:"[^"\n]*"|'[^'\n]*'|[^}"'\n])*\})?[ \t]*$/u
const RE_ISLAND_FENCE_CLOSE = /^[ ]{0,3}(:{3,})[ \t]*$/

const findIslandFenceProblems = (
  raw: string
): ReadonlyArray<{ readonly line: number; readonly message: string }> => {
  const lines = raw.split(/\r?\n/)
  const problems: Array<{ readonly line: number; readonly message: string }> = []
  let i = 0

  // Skip leading YAML frontmatter block
  if (lines[0] !== undefined && /^---[ \t]*$/.test(lines[0])) {
    for (let j = 1; j < lines.length; j++) {
      if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[j] ?? "")) {
        i = j + 1
        break
      }
    }
  }

  let codeFenceChar: "`" | "~" | undefined
  let codeFenceLen = 0
  const openStack: Array<{
    readonly name: string
    readonly line: number
    readonly fenceLength: number
  }> = []

  for (; i < lines.length; i++) {
    const line = lines[i] ?? ""
    const lineNumber = i + 1

    if (codeFenceChar !== undefined) {
      const trimmed = line.replace(/^[ ]{0,3}/, "")
      if (
        trimmed.startsWith(codeFenceChar.repeat(codeFenceLen)) &&
        new RegExp(`^\\${codeFenceChar}{${codeFenceLen},}[ \\t]*$`).test(trimmed)
      ) {
        codeFenceChar = undefined
        codeFenceLen = 0
      }
      continue
    }

    const codeOpen = RE_CODE_FENCE_OPEN.exec(line)
    if (codeOpen !== null) {
      const fence = codeOpen[1] ?? ""
      const info = codeOpen[2] ?? ""
      const char: "`" | "~" = fence.startsWith("~") ? "~" : "`"
      if (char === "~" || !info.includes("`")) {
        codeFenceChar = char
        codeFenceLen = fence.length
        continue
      }
    }

    const closeMatch = RE_ISLAND_FENCE_CLOSE.exec(line)
    if (closeMatch !== null) {
      const closeFence = closeMatch[1] ?? ":::"
      const closeLen = closeFence.length
      let closeIdx = -1
      for (let j = openStack.length - 1; j >= 0; j--) {
        const entry = openStack[j]
        if (entry !== undefined && entry.fenceLength <= closeLen) {
          closeIdx = j
        }
      }
      if (closeIdx === -1) {
        problems.push({
          line: lineNumber,
          message: `Unmatched closing island fence "${closeFence}" (no enclosing island with ${closeLen} or fewer colons is open).`
        })
      } else {
        openStack.length = closeIdx
      }
      continue
    }

    const openMatch = RE_CONTAINER_ISLAND_OPEN.exec(line)
    if (openMatch !== null) {
      const fence = openMatch[1] ?? ":::"
      const name = openMatch[2] ?? ""
      const fenceLength = fence.length
      const parent = openStack.at(-1)
      if (parent !== undefined && parent.fenceLength <= fenceLength) {
        problems.push({
          line: lineNumber,
          message: `Nested island "${name}" uses a ${fenceLength}-colon fence inside "${parent.name}" (line ${parent.line}, ${parent.fenceLength}-colon fence); use a longer outer fence (e.g. ${":".repeat(fenceLength + 1)}${parent.name}).`
        })
      }
      openStack.push({ name, line: lineNumber, fenceLength })
    }
  }

  return problems
}

const collectHighlightedCode = (
  blocks: ReadonlyArray<Markdown.Block>,
  highlight: (code: string, language?: string) => HighlightLines,
  out: Record<string, HighlightLines>
): void => {
  for (const block of blocks) {
    if (Predicate.isTagged(block, "CodeBlock")) {
      const lang = Option.getOrUndefined(block.language)
      const key = codeBlockKey(block.value, lang)
      if (out[key] === undefined) {
        out[key] = highlight(block.value, lang)
      }
    } else if (Predicate.isTagged(block, "Island") || Predicate.isTagged(block, "Blockquote")) {
      collectHighlightedCode(block.blocks, highlight, out)
    } else if (Predicate.isTagged(block, "List")) {
      for (const item of block.items) {
        collectHighlightedCode(item.blocks, highlight, out)
      }
    }
  }
}

/**
 * Compile a single Markdown source into a `CompiledPage`.
 *
 * @since 0.1.0
 * @category compiling
 */
export const compileMarkdownPage = (
  slug: string,
  raw: string,
  basePath = "",
  highlight?: (code: string, language?: string) => HighlightLines
): CompiledPage => {
  const cleanSlug = normalizeSlug(slug)
  const parsed = MarkdownParser.parseMarkdownLenient(raw, parserOptions)
  const frontmatter = normalizeFrontmatter(parsed.frontmatter)
  const firstH1 = extractFirstH1(parsed.document)
  const title = frontmatter.title ?? firstH1 ?? titleFromSlug(cleanSlug)
  const headings = extractHeadings(parsed.document)
  const href = slugToHref(cleanSlug, basePath)

  const meta: NavPage = {
    slug: cleanSlug,
    href,
    title,
    headings,
    frontmatter,
    ...(frontmatter.description !== undefined ? { description: frontmatter.description } : null),
    ...(frontmatter.icon !== undefined ? { icon: frontmatter.icon } : null)
  }

  let highlightedCode: Record<string, HighlightLines> | undefined
  if (highlight !== undefined) {
    highlightedCode = {}
    collectHighlightedCode(parsed.document.blocks, highlight, highlightedCode)
  }

  const fenceProblems = findIslandFenceProblems(raw)
  const problems =
    fenceProblems.length === 0
      ? parsed.problems
      : [...parsed.problems, ...fenceProblems].sort((a, b) => a.line - b.line)

  return {
    meta,
    document: parsed.document,
    raw,
    ...(highlightedCode !== undefined && Object.keys(highlightedCode).length > 0
      ? { highlightedCode }
      : null),
    problems
  }
}

/**
 * Compile a `HolocronSite` from an in-memory config source and file map.
 *
 * @since 0.1.0
 * @category compiling
 */
export const buildSite = (input: BuildSiteInput): Effect.Effect<HolocronSite, ConfigError> =>
  Effect.gen(function* () {
    const config = yield* parseConfigSource(input.configSource, input.configFilename)

    const pagesBySlug: Record<string, CompiledPage> = {}
    const slugByHref: Record<string, string> = {}

    for (const [rawKey, source] of Object.entries(input.files)) {
      const slug = normalizeSlug(rawKey)
      const compiled = compileMarkdownPage(slug, source, config.basePath, input.highlight)
      if (input.strict === true && compiled.problems.length > 0) {
        const first = compiled.problems[0]
        return yield* new ConfigError({
          message: `Markdown error in "${rawKey}" (line ${first?.line ?? 1}): ${first?.message ?? "Invalid syntax"}`,
          source: rawKey
        })
      }
      pagesBySlug[slug] = compiled
      slugByHref[compiled.meta.href] = slug
    }

    const resolvePageMeta = (rawSlug: string): NavPage => {
      const slug = normalizeSlug(rawSlug)
      const existing = pagesBySlug[slug]
      if (existing !== undefined) {
        return existing.meta
      }
      return {
        slug,
        href: slugToHref(slug, config.basePath),
        title: titleFromSlug(slug),
        headings: [],
        frontmatter: {}
      }
    }

    const enrichGroup = (group: ConfigNavGroup): NavGroup => {
      const pages: Array<NavPageEntry> = []
      for (const entry of group.pages) {
        if (typeof entry === "string") {
          pages.push(resolvePageMeta(entry))
        } else {
          pages.push(enrichGroup(entry))
        }
      }
      const rootPage = group.root !== undefined ? resolvePageMeta(group.root) : undefined
      return {
        group: group.group,
        pages,
        ...(group.icon !== undefined ? { icon: group.icon } : null),
        ...(group.tag !== undefined ? { tag: group.tag } : null),
        ...(group.root !== undefined ? { root: group.root } : null),
        ...(rootPage !== undefined ? { rootPage } : null),
        ...(group.expanded !== undefined ? { expanded: group.expanded } : null),
        ...(group.hidden !== undefined ? { hidden: group.hidden } : null)
      }
    }

    const enrichTabs = (tabs: ReadonlyArray<ConfigNavTab>): ReadonlyArray<NavTab> =>
      tabs.map((tab) => ({
        tab: tab.tab,
        groups: tab.groups.map(enrichGroup),
        ...(tab.icon !== undefined ? { icon: tab.icon } : null),
        ...(tab.hidden !== undefined ? { hidden: tab.hidden } : null),
        ...(tab.align !== undefined ? { align: tab.align } : null),
        ...(tab.href !== undefined ? { href: tab.href } : null)
      }))

    const navigation = enrichTabs(config.navigation.tabs)

    const versions: ReadonlyArray<NavVersionItem> = config.navigation.versions.map((v) => {
      const tabs = enrichTabs(v.navigation.tabs)
      const pageHrefs = collectAllPages(tabs).map((p) => p.href)
      return {
        version: v.version,
        pageHrefs,
        navigation: { tabs, anchors: v.navigation.anchors },
        ...(v.lang !== undefined ? { lang: v.lang } : null),
        ...(v.default !== undefined ? { default: v.default } : null),
        ...(v.tag !== undefined ? { tag: v.tag } : null),
        ...(v.hidden !== undefined ? { hidden: v.hidden } : null)
      }
    })

    const dropdowns: ReadonlyArray<NavDropdownItem> = config.navigation.dropdowns.map((d) => ({
      dropdown: d.dropdown,
      ...(d.icon !== undefined ? { icon: d.icon } : null),
      ...(d.iconColor !== undefined ? { iconColor: d.iconColor } : null),
      ...(d.hidden !== undefined ? { hidden: d.hidden } : null),
      ...(d.href !== undefined ? { href: d.href } : null),
      ...(d.navigation !== undefined
        ? {
            navigation: {
              tabs: enrichTabs(d.navigation.tabs),
              anchors: d.navigation.anchors
            }
          }
        : null)
    }))

    // Build search index across visible navigation pages + standalone pages
    // (excluding any page placed inside a hidden tab or hidden group).
    const searchIndex: Array<SearchEntry> = []
    const indexedSlugs = new Set<string>()
    const hiddenNavSlugs = new Set<string>()

    const markGroupHidden = (group: NavGroup): void => {
      if (group.rootPage !== undefined) {
        hiddenNavSlugs.add(group.rootPage.slug)
      }
      for (const entry of group.pages) {
        if ("slug" in entry) {
          hiddenNavSlugs.add(entry.slug)
        } else {
          markGroupHidden(entry)
        }
      }
    }

    const addSearchPage = (page: NavPage, section?: string): void => {
      if (indexedSlugs.has(page.slug) || hiddenNavSlugs.has(page.slug) || !isVisibleNavPage(page)) {
        return
      }
      indexedSlugs.add(page.slug)
      const compiled = pagesBySlug[page.slug]
      if (compiled === undefined) {
        return
      }
      searchIndex.push({
        id: page.slug,
        slug: page.slug,
        href: page.href,
        title: page.title,
        ...(section !== undefined ? { section } : null),
        description: page.description ?? "",
        headings: page.headings.map((h) => ({ text: h.text, slug: h.slug })),
        body: extractDocumentText(compiled.document.blocks)
      })
    }

    const walkGroupForSearch = (group: NavGroup): void => {
      if (group.hidden === true) {
        markGroupHidden(group)
        return
      }
      if (group.rootPage !== undefined) {
        addSearchPage(group.rootPage, group.group)
      }
      for (const entry of group.pages) {
        if ("slug" in entry) {
          addSearchPage(entry, group.group)
        } else {
          walkGroupForSearch(entry)
        }
      }
    }

    for (const tab of navigation) {
      if (tab.hidden === true) {
        for (const group of tab.groups) {
          markGroupHidden(group)
        }
        continue
      }
      for (const group of tab.groups) {
        walkGroupForSearch(group)
      }
    }
    // Pages only reachable through a hidden version or dropdown (or a hidden tab
    // or group inside one) are not standalone pages, so keep them out as well.
    const switcherSlugs = new Set<string>()
    const visibleSwitcherSlugs = new Set<string>()
    for (const { hidden, navigation: nav } of [...versions, ...dropdowns]) {
      const tabs = nav?.tabs ?? []
      for (const page of collectAllPages(tabs)) {
        switcherSlugs.add(page.slug)
      }
      for (const page of hidden === true ? [] : collectVisiblePages(tabs)) {
        visibleSwitcherSlugs.add(page.slug)
      }
    }
    for (const slug of switcherSlugs) {
      if (!visibleSwitcherSlugs.has(slug)) {
        hiddenNavSlugs.add(slug)
      }
    }
    for (const compiled of Object.values(pagesBySlug)) {
      addSearchPage(compiled.meta)
    }

    return {
      config,
      navigation,
      versions,
      dropdowns,
      pagesBySlug,
      slugByHref,
      searchIndex
    }
  })

/**
 * Look up a compiled page in a `HolocronSite` by URL pathname.
 *
 * @since 0.1.0
 * @category lookup
 */
export const lookupPageByPathname = (
  site: HolocronSite,
  pathname: string
): Option.Option<CompiledPage> => {
  const normalized = normalizePathname(pathname)
  const slug = site.slugByHref[normalized]
  if (slug === undefined) {
    return Option.none()
  }
  const page = site.pagesBySlug[slug]
  return page !== undefined ? Option.some(page) : Option.none()
}
