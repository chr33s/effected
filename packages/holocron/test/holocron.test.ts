import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { Effect, Exit, Layer, Option, Schema } from "effect"
import type { Scope } from "effect"
import { Router } from "effect/ui"
import { MarkdownParser } from "effect/ui/html"
import type { HtmlHead } from "effect/ui/html"
import { HtmlLocator, HtmlPlay, TestMediaQueries } from "effect/ui/html/testing"
import { Locator, TestHost } from "effect/ui/testing"
import {
  HolocronApp,
  HolocronRoute,
  buildSite,
  buildTocTree,
  findPage,
  findPageByHref,
  generateLlmsFullTxt,
  getActiveTab,
  getBreadcrumbs,
  getPrevNextPages,
  handleHolocronRequest,
  isHolocronPath,
  isSafeRedirectDestination,
  parseCodeMeta,
  parseConfigSource,
  renderHolocronHtml,
  resolveRedirect,
  searchDocs,
  slugToHref
} from "../src/index.ts"
import { highlightCode, loadSiteFromDir, prerenderSite } from "../src/server/index.ts"
import {
  VIRTUAL_CLIENT_ID,
  VIRTUAL_SERVER_ID,
  VIRTUAL_SITE_ID,
  holocron
} from "../src/vite/plugin.ts"

const runPlay = <A, E>(
  effect: Effect.Effect<A, E, TestHost.TestHost | Router.Services | Scope.Scope>,
  initialUrl = "/"
) =>
  effect.pipe(
    Effect.scoped,
    Effect.provide(
      Layer.merge(TestHost.layer(), Router.memory({ routes: HolocronRoute, url: initialUrl }))
    ),
    Effect.runPromise
  )

const SAMPLE_CONFIG = `{
  // Mintlify-compatible JSONC config with comments and trailing commas
  "$schema": "https://mintlify.com/docs.json",
  "name": "Effected Docs",
  "description": "Documentation built with effect/ui",
  "colors": { "primary": "#6366f1" },
  "banner": { "content": "Effected Holocron v0.1 is live!", "dismissible": true },
  "navbar": {
    "links": [{ "label": "GitHub", "href": "https://github.com/chr33s/effected" }],
    "primary": { "label": "Get Started", "href": "/guides/install" }
  },
  "navigation": {
    "tabs": [
      {
        "tab": "Guides",
        "groups": [
          {
            "group": "Getting Started",
            "pages": ["index", "guides/install", "guides/islands"]
          },
          {
            "group": "Hidden Group",
            "hidden": true,
            "pages": ["secret", "group-hidden-only"]
          }
        ]
      },
      {
        "tab": "Reference",
        "groups": [
          {
            "group": "API",
            "pages": ["api/config"]
          }
        ]
      }
    ],
    "anchors": [
      { "anchor": "Changelog", "href": "https://example.com/changelog" }
    ]
  },
  "redirects": [
    { "source": "/old-install", "destination": "/guides/install", "permanent": true },
    { "source": "/blog/*", "destination": "/guides/:splat", "permanent": false },
    { "source": "/v1/:page", "destination": "/guides/:page" }
  ],
  "seo": {
    "siteUrl": "https://docs.example.com",
    "ogImage": "https://docs.example.com/og.png",
    "twitterHandle": "@effected",
    "metatags": {
      "og:image": "https://docs.example.com/og.png",
      "theme-color": "#6366f1"
    }
  },
  "footer": {
    "socials": { "github": "https://github.com/chr33s/effected" },
    "poweredBy": { "name": "Holocron", "url": "https://holocron.so" }
  },
  "unknownMintlifyField": { "ignored": true },
}`

const SAMPLE_FILES: Record<string, string> = {
  "index.md": `---
title: Welcome
description: Getting started with Effected Holocron.
---

# Welcome

Build fast documentation sites with :Badge[Effect v4]{color="blue"} and :Tooltip[effect/ui]{tip="Typed UI runtime for Effect"}.

## Quick Overview

:::Note{title="Zero React"}
Powered entirely by \`effect/ui\` and \`effect/ui/kit\`.
:::

::::CardGroup{cols="2"}
:::Card{title="Installation" href="/guides/install"}
Install and configure your first site.
:::
:::Card{title="Components" href="/guides/islands"}
Explore Markdown islands.
:::
::::
`,
  "guides/install.md": `---
title: Installation
description: Install the package and run Vite.
sidebarTitle: Install
---

## Install Package

:::::Steps
::::Step{title="Install package"}
:::CodeGroup
\`\`\`bash title="npm"
npm install @chr33s/effected-holocron
\`\`\`
\`\`\`bash title="pnpm"
pnpm add @chr33s/effected-holocron
\`\`\`
:::
::::
::::Step{title="Run Vite"}
Start the dev server with \`npx vite\`.
::::
:::::
`,
  "guides/islands.md": `---
title: Markdown Islands
description: Interactive components powered by effect/ui/kit.
---

## Tabs

:::::Tabs
::::Tab{title="TypeScript"}
:::Note{title="Nested Callout"}
Hello from TypeScript inside a tab.
:::
::::
::::Tab{title="JSONC"}
Hello from JSONC.
::::
:::::

## Accordions

:::::AccordionGroup{multiple="true"}
::::Accordion{title="First Question" defaultOpen="true"}
:::Tip{title="Accordion Tip"}
First answer body with nested tip.
:::
::::
::::Accordion{title="Second Question"}
Second answer body.
::::
:::::

## Expandable & Fields

:::ParamField{name="basePath" type="string" required="true"}
Base URL path prefix for the site.
:::

:::ResponseField{name="html" type="string"}
Rendered HTML document string.
:::

:::Expandable{title="advanced options"}
Hidden details revealed on demand.
:::

## File Tree

::::Tree
:::TreeFolder{name="docs" defaultOpen="true"}
::TreeFile{name="docs.json"}
::TreeFile{name="index.md"}
:::
::::
`,
  "api/config.md": `---
title: Configuration
description: Reference for docs.json and docs.jsonc.
---

## Fields

### Colors

Configure primary color tokens.

### Colors

Duplicate heading to verify unique slug suffixing.
`,
  "secret.md": `---
title: Secret Page
hidden: true
---

Hidden content.
`,
  "group-hidden-only.md": `---
title: Hidden By Group Only
---

This page is not marked hidden in frontmatter, only placed in a hidden group.
`
}

const versionEntry = (name: string, extra: object = {}) => ({
  version: name,
  groups: [{ group: name, pages: [`${name}/index`] }],
  anchors: [{ anchor: name, href: `https://example.com/${name}` }],
  ...extra
})

const buildTabs = (tabs: ReadonlyArray<object>) =>
  Effect.runPromise(
    buildSite({
      configSource: JSON.stringify({ name: "Docs", navigation: { tabs } }),
      files: {
        "plan.md": "---\ntitle: Secret Plan\n---\n\nPlan.\n",
        "index.md": "---\ntitle: Home\n---\n\nHome.\n"
      }
    })
  )

describe("config & normalization", () => {
  it("parses JSONC with comments, trailing commas, and unknown Mintlify fields", async () => {
    const config = await Effect.runPromise(parseConfigSource(SAMPLE_CONFIG, "docs.jsonc"))
    assert.equal(config.name, "Effected Docs")
    assert.equal(config.colors.primary, "#6366f1")
    assert.equal(config.navigation.tabs.length, 2)
    assert.equal(config.navigation.anchors.length, 1)
    assert.equal(config.redirects.length, 3)
    assert.equal(config.banner?.content, "Effected Holocron v0.1 is live!")
  })

  it("keeps the root barrel free of Node-only and WASM highlighter imports", () => {
    const rootSrc = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "index.ts"), "utf8")
    const siteSrc = fs.readFileSync(
      path.join(import.meta.dirname, "..", "src", "domain", "site.ts"),
      "utf8"
    )
    const componentsSrc = fs.readFileSync(
      path.join(import.meta.dirname, "..", "src", "markdown", "components.ts"),
      "utf8"
    )
    assert.equal(rootSrc.includes("./vite/"), false)
    assert.equal(rootSrc.includes("./server/fs"), false)
    assert.equal(siteSrc.includes("node:fs"), false)
    assert.equal(siteSrc.includes("node:path"), false)
    assert.equal(componentsSrc.includes("@pierre/highlights"), false)
  })
})

describe("redirects", () => {
  it("resolves exact, param, and wildcard redirects with specificity", () => {
    const rules = [
      { source: "/docs/*", destination: "/guides/:splat", permanent: false },
      { source: "/docs/:id", destination: "/ref/:id", permanent: true },
      { source: "/docs/intro", destination: "/start", permanent: true }
    ]

    const exact = resolveRedirect(rules, "/docs/intro")
    assert.equal(Option.isSome(exact), true)
    assert.equal(Option.getOrThrow(exact).destination, "/start")
    assert.equal(Option.getOrThrow(exact).status, 301)

    const param = resolveRedirect(rules, "/docs/42")
    assert.equal(Option.isSome(param), true)
    assert.equal(Option.getOrThrow(param).destination, "/ref/42")

    const splat = resolveRedirect(rules, "/docs/a/b/c")
    assert.equal(Option.isSome(splat), true)
    assert.equal(Option.getOrThrow(splat).destination, "/guides/a/b/c")
    assert.equal(Option.getOrThrow(splat).status, 302)
  })
})

describe("site compilation, navigation, TOC, and search", () => {
  it("builds navigation, unique heading slugs, breadcrumbs, prev/next, and search", async () => {
    const site = await Effect.runPromise(
      buildSite({ configSource: SAMPLE_CONFIG, files: SAMPLE_FILES })
    )

    assert.equal(slugToHref("index"), "/")
    assert.equal(slugToHref("guides/install"), "/guides/install")
    assert.equal(slugToHref("guides/index", "/docs"), "/docs/guides")

    const installPage = findPage(site.navigation, "guides/install")
    assert.equal(Option.isSome(installPage), true)
    assert.equal(Option.getOrThrow(installPage).title, "Installation")

    const byHref = findPageByHref(site.navigation, "/api/config")
    assert.equal(Option.isSome(byHref), true)
    const configHeadings = Option.getOrThrow(byHref).headings
    assert.deepEqual(
      configHeadings.map((h) => h.slug),
      ["fields", "colors", "colors-1"]
    )

    const toc = buildTocTree(configHeadings)
    assert.equal(toc.length, 1)
    assert.equal(toc[0]?.children.length, 2)

    const activeTab = getActiveTab(site.navigation, "/api/config")
    assert.equal(activeTab.tab, "Reference")

    const crumbs = getBreadcrumbs(site.navigation, "/guides/install")
    assert.deepEqual(crumbs, ["Guides", "Getting Started"])

    const prevNext = getPrevNextPages(site.navigation, "/guides/install")
    assert.equal(Option.getOrThrow(prevNext.prev).href, "/")
    assert.equal(Option.getOrThrow(prevNext.next).href, "/guides/islands")

    // Neither frontmatter-hidden nor hidden-group pages should appear in searchIndex
    assert.equal(
      site.searchIndex.some((e) => e.slug === "secret"),
      false
    )
    assert.equal(
      site.searchIndex.some((e) => e.slug === "group-hidden-only"),
      false
    )

    const results = searchDocs(site.searchIndex, "installation vite")
    assert.ok(results.length > 0)
    assert.equal(results[0]?.href, "/guides/install")
  })

  it("never lifts a hidden version into the main navigation", async () => {
    const files = {
      "v3/index.md": "---\ntitle: Beta Page\n---\n\nUnreleased text.\n",
      "v2/index.md": "---\ntitle: Stable Page\n---\n\nReleased text.\n"
    }
    const build = (versions: ReadonlyArray<object>) =>
      Effect.runPromise(
        buildSite({
          configSource: JSON.stringify({ name: "Docs", navigation: { versions } }),
          files
        })
      )
    const get = async (site: Awaited<ReturnType<typeof build>>, pathname: string) => {
      const request = new Request(`https://docs.example.com${pathname}`)
      const response = await Effect.runPromise(handleHolocronRequest(site, request))
      return response.text()
    }

    for (const extra of [{ hidden: true }, { hidden: true, default: true }]) {
      const site = await build([versionEntry("v3", extra), versionEntry("v2")])
      assert.deepEqual(
        site.config.navigation.anchors.map((a) => a.anchor),
        ["v2"]
      )
      assert.deepEqual(
        site.searchIndex.map((e) => e.slug),
        ["v2/index"]
      )
      for (const pathname of ["/llms.txt", "/llms-full.txt", "/sitemap.xml"]) {
        const body = await get(site, pathname)
        assert.ok(body.includes("/v2"), pathname)
        assert.equal(body.includes("/v3"), false, pathname)
      }
      assert.equal((await get(site, "/llms-full.txt")).includes("Unreleased"), false)
    }

    const allHidden = await build([versionEntry("v3", { hidden: true })])
    assert.deepEqual(allHidden.navigation, [])
    assert.deepEqual(allHidden.config.navigation.anchors, [])
  })

  it("never falls back to a hidden tab", async () => {
    const internal = {
      tab: "Internal",
      hidden: true,
      groups: [{ group: "Internal", pages: ["plan"] }]
    }
    const guides = { tab: "Guides", groups: [{ group: "Guides", pages: ["index"] }] }
    const sidebar = async (site: Awaited<ReturnType<typeof buildTabs>>, pathname: string) => {
      const { html } = await Effect.runPromise(renderHolocronHtml(site, pathname))
      return [...html.matchAll(/<nav[^>]*hc-sidenav.*?<\/nav>/gs)].join("")
    }

    const site = await buildTabs([internal, guides])
    assert.equal(getActiveTab(site.navigation, "/missing").tab, "Guides")
    assert.equal(getActiveTab(site.navigation, "/plan").tab, "Internal")
    const nav = await sidebar(site, "/missing")
    assert.ok(nav.includes("Home"))
    assert.equal(nav.includes("Secret Plan"), false)

    const onlyHidden = await buildTabs([internal])
    assert.deepEqual(getActiveTab(onlyHidden.navigation, "/missing"), { tab: "", groups: [] })
    assert.equal(getActiveTab(onlyHidden.navigation, "/plan").tab, "Internal")
    assert.equal((await sidebar(onlyHidden, "/missing")).includes("Secret Plan"), false)

    // A page in both a hidden and a visible tab shows the visible one.
    const shared = await buildTabs([
      { ...internal, groups: [{ group: "Internal", pages: ["plan", "index"] }] },
      guides
    ])
    assert.equal(getActiveTab(shared.navigation, "/").tab, "Guides")
  })

  it("enforces strict mode when enabled", async () => {
    const exit = await Effect.runPromiseExit(
      buildSite({
        configSource: SAMPLE_CONFIG,
        files: {
          "index.md": `---\ntitle: Bad\n---\n\n:::UnknownIsland\nOops\n:::\n`
        },
        strict: true
      })
    )
    assert.equal(Exit.isFailure(exit), true)
  })

  it("compiles SAMPLE_FILES cleanly in strict mode and flags equal-fence nested islands", async () => {
    const strictSite = await Effect.runPromise(
      buildSite({ configSource: SAMPLE_CONFIG, files: SAMPLE_FILES, strict: true })
    )
    for (const page of Object.values(strictSite.pagesBySlug)) {
      assert.deepEqual(page.problems, [], `unexpected problems in ${page.meta.slug}`)
    }

    // Equal-fence nesting closes the outer island early and must fail strict mode
    const equalFenceExit = await Effect.runPromiseExit(
      buildSite({
        configSource: SAMPLE_CONFIG,
        files: {
          "index.md": `---\ntitle: Bad Nesting\n---\n\n:::Steps\n:::Step{title="One"}\nHello\n:::\n:::\n`
        },
        strict: true
      })
    )
    assert.equal(Exit.isFailure(equalFenceExit), true)
    const equalFenceLenient = await Effect.runPromise(
      buildSite({
        configSource: SAMPLE_CONFIG,
        files: {
          "index.md": `---\ntitle: Bad Nesting\n---\n\n:::Steps\n:::Step{title="One"}\nHello\n:::\n:::\n`
        }
      })
    )
    const problems = equalFenceLenient.pagesBySlug["index"]?.problems ?? []
    assert.ok(problems.some((p) => p.line === 6 && p.message.includes("::::Steps")))

    // Unmatched closing fence outside code blocks fails strict mode
    const strayCloseExit = await Effect.runPromiseExit(
      buildSite({
        configSource: SAMPLE_CONFIG,
        files: {
          "index.md": `---\ntitle: Stray Close\n---\n\nHello\n\n:::\n`
        },
        strict: true
      })
    )
    assert.equal(Exit.isFailure(strayCloseExit), true)

    // Directives inside fenced code blocks must not trigger false positives
    const codeExampleSite = await Effect.runPromise(
      buildSite({
        configSource: SAMPLE_CONFIG,
        files: {
          "index.md": `---\ntitle: Code Example\n---\n\n\`\`\`markdown\n:::Steps\n:::Step{title="Example"}\n:::\n:::\n\`\`\`\n`
        },
        strict: true
      })
    )
    assert.deepEqual(codeExampleSite.pagesBySlug["index"]?.problems, [])
  })

  it("supports separate light and dark primary colors without hardcoding inline --primary", async () => {
    const mintlifyColors = await Effect.runPromise(
      buildSite({
        configSource: JSON.stringify({
          name: "Brand Docs",
          colors: {
            primary: "#047857",
            light: "#34d399",
            background: { light: "#fcfcfc", dark: "#0a0a0c" }
          },
          navigation: [{ group: "Start", pages: ["index"] }]
        }),
        files: { "index.md": "---\ntitle: Home\n---\nHello." }
      })
    )
    const { html: htmlA } = await Effect.runPromise(renderHolocronHtml(mintlifyColors, "/"))
    assert.ok(htmlA.includes("--hc-primary-light:#047857"))
    assert.ok(htmlA.includes("--hc-primary-dark:#34d399"))
    assert.ok(htmlA.includes("--hc-bg-light:#fcfcfc"))
    assert.ok(htmlA.includes("--hc-bg-dark:#0a0a0c"))
    assert.equal(htmlA.includes("--primary:"), false)

    const objectPrimary = await Effect.runPromise(
      buildSite({
        configSource: JSON.stringify({
          name: "Brand Docs",
          colors: {
            primary: { light: "#15803d", dark: "#4ade80" }
          },
          navigation: [{ group: "Start", pages: ["index"] }]
        }),
        files: { "index.md": "---\ntitle: Home\n---\nHello." }
      })
    )
    assert.equal(objectPrimary.config.colors.primary, "#15803d")
    assert.equal(objectPrimary.config.colors.light, "#4ade80")
    const { html: htmlB } = await Effect.runPromise(renderHolocronHtml(objectPrimary, "/"))
    assert.ok(htmlB.includes("--hc-primary-light:#15803d"))
    assert.ok(htmlB.includes("--hc-primary-dark:#4ade80"))
  })

  it("parses code block meta strings", () => {
    const parsed = parseCodeMeta('title="app.ts" {1,3-5} showLineNumbers')
    assert.equal(parsed.title, "app.ts")
    assert.equal(parsed.showLineNumbers, true)
    assert.deepEqual([...parsed.highlightLines], [1, 3, 4, 5])
  })

  it("highlights code with @pierre/highlights dual themes and falls back for unknown langs", () => {
    const tsLines = highlightCode("const x: number = 42", "ts")
    assert.equal(tsLines.length, 1)
    assert.ok((tsLines[0]?.length ?? 0) > 1)
    assert.ok(tsLines[0]?.some((t) => t.lightColor !== undefined && t.darkColor !== undefined))

    const plain = highlightCode("hello\nworld", "not-a-real-lang")
    assert.equal(plain.length, 2)
    assert.equal(plain[0]?.[0]?.content, "hello")
    assert.equal(plain[1]?.[0]?.content, "world")
  })
})

describe("SSR rendering, recursive effect/ui/kit islands, and HTTP handler", () => {
  it("renders SSR HTML, strips duplicate leading H1, and renders nested islands", async () => {
    const site = await Effect.runPromise(
      buildSite({ configSource: SAMPLE_CONFIG, files: SAMPLE_FILES, highlight: highlightCode })
    )

    const home = await Effect.runPromise(renderHolocronHtml(site, "/", { nonce: "test-nonce-123" }))
    assert.equal(home.status, 200)
    assert.ok(home.html.includes("<title data-eui>Welcome — Effected Docs</title>"))
    assert.ok(home.html.includes('property="og:title"'))
    assert.ok(home.html.includes('property="og:image" content="https://docs.example.com/og.png"'))
    // og:image should not be duplicated when also present in seo.metatags
    assert.equal(home.html.match(/property="og:image"/g)?.length, 1)
    assert.ok(home.html.includes('name="theme-color" content="#6366f1"'))
    assert.ok(home.html.includes('rel="canonical" href="https://docs.example.com/"'))
    assert.ok(home.html.includes('type="application/ld+json"'))
    assert.ok(home.html.includes("TechArticle"))
    assert.ok(home.html.includes('<script nonce="test-nonce-123">'))
    assert.ok(home.html.includes("hc-callout-note"))
    assert.ok(home.html.includes("Zero React"))
    assert.ok(home.html.includes("hc-card-group"))
    assert.ok(home.html.includes('id="state"'))
    // Leading `# Welcome` matching frontmatter title should be stripped (no duplicate h2 Welcome)
    assert.equal(home.html.includes('id="welcome"'), false)

    // Nested CodeGroup inside Steps/Step should render as real Tabs with highlighted tokens
    const install = await Effect.runPromise(renderHolocronHtml(site, "/guides/install"))
    assert.equal(install.status, 200)
    assert.ok(install.html.includes("hc-steps"))
    assert.ok(install.html.includes("hc-code-group"))
    assert.ok(install.html.includes('role="tablist"'))
    assert.ok(install.html.includes("hc-code-token"))
    assert.ok(install.html.includes("--hc-tok-dark"))
    assert.equal(install.html.includes("<p>:::</p>"), false)
    assert.equal(install.html.match(/class="hc-step"/g)?.length, 2)

    // Nested Note inside Tab and Tip inside AccordionGroup should both render
    const islands = await Effect.runPromise(renderHolocronHtml(site, "/guides/islands"))
    assert.equal(islands.status, 200)
    assert.ok(islands.html.includes('role="tablist"'))
    assert.ok(islands.html.includes('aria-selected="true"'))
    assert.ok(islands.html.includes("Nested Callout"))
    assert.ok(islands.html.includes("hc-accordion-group"))
    assert.ok(islands.html.includes("Accordion Tip"))
    assert.ok(islands.html.includes("hc-field-name"))
    assert.ok(islands.html.includes("hc-expandable"))
    assert.ok(islands.html.includes("hc-tree"))
    assert.equal(islands.html.includes("<p>:::</p>"), false)
    assert.equal(islands.html.match(/role="tab"/g)?.length, 2)
    assert.equal(islands.html.match(/class="hc-accordion-item"/g)?.length, 2)

    const missing = await Effect.runPromise(renderHolocronHtml(site, "/does-not-exist"))
    assert.equal(missing.status, 404)
    assert.ok(missing.html.includes("Page not found"))
    assert.ok(missing.html.includes('name="robots" content="noindex"'))
    assert.equal(missing.html.includes('rel="canonical"'), false)
    assert.equal(missing.html.includes('property="og:url"'), false)
  })

  it("serves redirects, /llms.txt, /llms-full.txt, .md routes, basePath, and agent Accept negotiation", async () => {
    const site = await Effect.runPromise(
      buildSite({ configSource: SAMPLE_CONFIG, files: SAMPLE_FILES })
    )

    const redir = await Effect.runPromise(
      handleHolocronRequest(site, new Request("https://docs.example.com/old-install"))
    )
    assert.equal(redir.status, 301)
    assert.equal(redir.headers.get("location"), "/guides/install")

    const llms = await Effect.runPromise(
      handleHolocronRequest(site, new Request("https://docs.example.com/llms.txt"))
    )
    assert.equal(llms.status, 200)
    const llmsText = await llms.text()
    assert.ok(llmsText.includes("# Effected Docs"))
    assert.ok(llmsText.includes("https://docs.example.com/guides/install.md"))

    const full = await Effect.runPromise(
      handleHolocronRequest(site, new Request("https://docs.example.com/llms-full.txt"))
    )
    assert.equal(full.status, 200)
    const fullText = await full.text()
    assert.ok(fullText.includes("Install Package"))

    const skills = await Effect.runPromise(
      handleHolocronRequest(
        site,
        new Request("https://docs.example.com/.well-known/agent-skills/index.json")
      )
    )
    assert.equal(skills.status, 200)
    const SkillsSchema = Schema.Struct({
      skills: Schema.Array(Schema.Struct({ url: Schema.String }))
    })
    const skillsJson = Schema.decodeUnknownSync(SkillsSchema)(await skills.json())
    assert.equal(skillsJson.skills[0]?.url, "https://docs.example.com/llms.txt")

    const mdRes = await Effect.runPromise(
      handleHolocronRequest(site, new Request("https://docs.example.com/guides/install.md"))
    )
    assert.equal(mdRes.status, 200)
    assert.ok((mdRes.headers.get("content-type") ?? "").includes("text/markdown"))
    assert.ok((await mdRes.text()).includes("# Installation"))

    const agentRes = await Effect.runPromise(
      handleHolocronRequest(
        site,
        new Request("https://docs.example.com/guides/install", {
          headers: { Accept: "text/markdown" }
        })
      )
    )
    assert.equal(agentRes.status, 200)
    assert.ok((agentRes.headers.get("content-type") ?? "").includes("text/markdown"))

    // Verify basePath support on AI endpoints
    const basePathSite = await Effect.runPromise(
      buildSite({
        configSource: JSON.stringify({
          name: "Subpath Docs",
          basePath: "/docs",
          navigation: [{ group: "Start", pages: ["index"] }]
        }),
        files: { "index.md": "---\ntitle: Intro\n---\nHello subpath." }
      })
    )
    const subLlms = await Effect.runPromise(
      handleHolocronRequest(basePathSite, new Request("https://example.com/docs/llms.txt"))
    )
    assert.equal(subLlms.status, 200)
    assert.ok((await subLlms.text()).includes("https://example.com/docs/index.md"))

    const subMd = await Effect.runPromise(
      handleHolocronRequest(basePathSite, new Request("https://example.com/docs/index.md"))
    )
    assert.equal(subMd.status, 200)
    assert.ok((await subMd.text()).includes("Hello subpath."))

    // SEO routes: /sitemap.xml and /robots.txt
    const sitemapRes = await Effect.runPromise(
      handleHolocronRequest(site, new Request("https://docs.example.com/sitemap.xml"))
    )
    assert.equal(sitemapRes.status, 200)
    assert.ok((sitemapRes.headers.get("content-type") ?? "").includes("application/xml"))
    const sitemapXml = await sitemapRes.text()
    assert.ok(sitemapXml.includes("<loc>https://docs.example.com/</loc>"))
    assert.ok(sitemapXml.includes("<loc>https://docs.example.com/guides/install</loc>"))
    assert.equal(sitemapXml.includes("secret"), false)

    const robotsRes = await Effect.runPromise(
      handleHolocronRequest(site, new Request("https://docs.example.com/robots.txt"))
    )
    assert.equal(robotsRes.status, 200)
    const robotsTxt = await robotsRes.text()
    assert.ok(robotsTxt.includes("Sitemap: https://docs.example.com/sitemap.xml"))
  })
})

describe("interactive HolocronApp behavior (effect/ui/testing)", () => {
  it("navigates SPA-style via sidebar and cards, and dismisses the banner", async () => {
    const site = await Effect.runPromise(
      buildSite({ configSource: SAMPLE_CONFIG, files: SAMPLE_FILES })
    )

    await runPlay(
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(HolocronApp, { site, initialPathname: "/" })

        // Initial page title & banner are rendered
        yield* play.expect(Locator.text("Welcome")).toHaveCount(2)
        yield* play.expect(Locator.text("Effected Holocron v0.1 is live!")).toHaveCount(1)

        // Dismiss announcement banner
        yield* play.click(HtmlLocator.role("button", { name: "Dismiss announcement" }))
        yield* play.expect(Locator.text("Effected Holocron v0.1 is live!")).toHaveCount(0)

        // Click internal Card link to navigate SPA-style to Installation
        yield* play.click(HtmlLocator.role("link", { name: /Installation/ }))
        yield* play.expect(HtmlLocator.role("heading", { name: /Install Package/ })).toHaveCount(1)

        // Click sidebar link to navigate to Markdown Islands
        yield* play.click(HtmlLocator.role("link", { name: "Markdown Islands" }))
        yield* play.expect(Locator.text("Nested Callout")).toHaveCount(1)
      })
    )
  })
})

describe("theme", () => {
  const DARK_QUERY = "(prefers-color-scheme: dark)"

  it("follows live system color-scheme changes only while `system` is selected", async () => {
    const site = await Effect.runPromise(
      buildSite({ configSource: SAMPLE_CONFIG, files: SAMPLE_FILES })
    )

    await Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HolocronApp, { site, initialPathname: "/" })
      const htmlClasses = () => play.root.head<HtmlHead.HtmlHead>().html.class

      assert.equal(play.root.model()?.theme, "system")
      assert.deepEqual(htmlClasses(), [])

      yield* TestMediaQueries.set(DARK_QUERY, true)
      yield* TestHost.settle
      assert.deepEqual(htmlClasses(), ["dark"])

      yield* TestMediaQueries.set(DARK_QUERY, false)
      yield* TestHost.settle
      assert.deepEqual(htmlClasses(), [])

      // An explicit preference wins over the system scheme.
      yield* play.click(HtmlLocator.role("combobox", { name: "Color theme" }))
      yield* play.click(HtmlLocator.role("option", { name: /Light/ }))
      assert.equal(play.root.model()?.theme, "light")
      yield* TestMediaQueries.set(DARK_QUERY, true)
      yield* TestHost.settle
      assert.deepEqual(htmlClasses(), [])

      yield* play.click(HtmlLocator.role("combobox", { name: "Color theme" }))
      yield* play.click(HtmlLocator.role("option", { name: /Dark/ }))
      yield* TestMediaQueries.set(DARK_QUERY, false)
      yield* TestHost.settle
      assert.deepEqual(htmlClasses(), ["dark"])
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          TestHost.layer(),
          TestMediaQueries.layer,
          Router.memory({ routes: HolocronRoute, url: "/" })
        )
      ),
      Effect.runPromise
    )
  })
})

describe("stylesheet", () => {
  it("declares @media overrides after the base rule they override", () => {
    const css = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "styles.css"), "utf8")
    // Single-class selectors have equal specificity in and out of a media
    // block, so an override only wins when it comes later in the file.
    const overrides = new Map<string, number>()
    const shadowed: Array<string> = []
    let inMedia = false
    css.split("\n").forEach((line, index) => {
      if (line.startsWith("@media")) {
        inMedia = true
      } else if (line === "}") {
        inMedia = false
      }
      const selector = /^\s*(\.[\w-]+) \{$/.exec(line)?.[1]
      if (selector === undefined) {
        return
      }
      if (inMedia) {
        overrides.set(selector, index + 1)
      } else if (overrides.has(selector)) {
        shadowed.push(
          `${selector} (media rule line ${overrides.get(selector)}, base line ${index + 1})`
        )
      }
    })
    assert.deepEqual(shadowed, [])
  })
})

describe("filesystem loader & Vite plugin", () => {
  it("loads a docs directory and serves virtual:holocron/site & virtual:holocron/client", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "holocron-test-"))
    try {
      fs.writeFileSync(path.join(tmpDir, "docs.jsonc"), SAMPLE_CONFIG, "utf8")
      fs.mkdirSync(path.join(tmpDir, "guides"), { recursive: true })
      fs.writeFileSync(path.join(tmpDir, "index.md"), SAMPLE_FILES["index.md"]!, "utf8")
      fs.writeFileSync(
        path.join(tmpDir, "guides/install.md"),
        SAMPLE_FILES["guides/install.md"]!,
        "utf8"
      )

      const loaded = await Effect.runPromise(loadSiteFromDir(tmpDir))
      assert.equal(loaded.config.name, "Effected Docs")
      assert.ok(loaded.pagesBySlug["index"] !== undefined)
      assert.ok(loaded.pagesBySlug["guides/install"] !== undefined)

      const plugin = holocron({ root: tmpDir })
      plugin.configResolved({ root: tmpDir })

      const siteResolved = plugin.resolveId(VIRTUAL_SITE_ID)
      assert.ok(siteResolved !== undefined)
      const siteModule = await plugin.load(siteResolved)
      assert.ok(siteModule !== undefined && siteModule.includes("Effected Docs"))

      const clientResolved = plugin.resolveId(VIRTUAL_CLIENT_ID)
      assert.ok(clientResolved !== undefined)
      const clientModule = await plugin.load(clientResolved)
      assert.ok(
        clientModule !== undefined &&
          clientModule.includes("HtmlHydrate.hydrate") &&
          clientModule.includes("BrowserRouter.layer") &&
          clientModule.includes("normalizePathname")
      )

      const serverResolved = plugin.resolveId(VIRTUAL_SERVER_ID)
      assert.ok(serverResolved !== undefined)
      const serverModule = await plugin.load(serverResolved)
      assert.ok(
        serverModule !== undefined &&
          serverModule.includes("handleHolocronRequest") &&
          serverModule.includes("export default { fetch }")
      )

      // Prerender full static site
      const outDir = path.join(tmpDir, "dist-static")
      const prerendered = await Effect.runPromise(prerenderSite(loaded, outDir))
      assert.ok(prerendered.files.includes("index.html"))
      assert.ok(prerendered.files.includes("guides/install/index.html"))
      assert.ok(prerendered.files.includes("guides/install.md"))
      assert.ok(prerendered.files.includes("404.html"))
      assert.ok(prerendered.files.includes("llms.txt"))
      assert.ok(prerendered.files.includes("llms-full.txt"))
      assert.ok(prerendered.files.includes("sitemap.xml"))
      assert.ok(prerendered.files.includes("robots.txt"))
      assert.ok(prerendered.files.includes(".well-known/agent-skills/index.json"))
      assert.ok(fs.existsSync(path.join(outDir, "sitemap.xml")))
      const static404 = fs.readFileSync(path.join(outDir, "404.html"), "utf8")
      assert.equal(static404.includes('at "/__404__"'), false)
      assert.ok(static404.includes("The requested documentation page could not be found."))
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it("coexists cleanly under basePath: '/docs' with root index.html, privacy.html, and terms.html", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "holocron-basepath-"))
    try {
      const docsConfig = JSON.stringify({
        name: "My App Docs",
        basePath: "/docs",
        navbar: {
          links: [
            { label: "Home", href: "/" },
            { label: "Privacy", href: "/privacy.html" },
            { label: "Terms", href: "/terms.html" }
          ]
        },
        navigation: [{ group: "Start", pages: ["index", "quickstart"] }]
      })
      fs.writeFileSync(path.join(tmpDir, "docs.json"), docsConfig, "utf8")
      fs.writeFileSync(
        path.join(tmpDir, "index.md"),
        "---\ntitle: Docs Home\n---\nWelcome.",
        "utf8"
      )
      fs.writeFileSync(
        path.join(tmpDir, "quickstart.md"),
        "---\ntitle: Quickstart\n---\nGo fast.",
        "utf8"
      )

      const loaded = await Effect.runPromise(loadSiteFromDir(tmpDir))

      // Scope checks
      assert.equal(isHolocronPath(loaded, "/"), false)
      assert.equal(isHolocronPath(loaded, "/privacy.html"), false)
      assert.equal(isHolocronPath(loaded, "/terms.html"), false)
      assert.equal(isHolocronPath(loaded, "/docs-other"), false)
      assert.equal(isHolocronPath(loaded, "/docs"), true)
      assert.equal(isHolocronPath(loaded, "/docs/quickstart"), true)
      assert.equal(isHolocronPath(loaded, "/docs/sitemap.xml"), true)
      assert.equal(isHolocronPath(loaded, "/docs/robots.txt"), true)

      // Prerender writes ONLY under docs/ and never clobbers root files
      const outDir = path.join(tmpDir, "dist")
      fs.mkdirSync(outDir, { recursive: true })
      fs.writeFileSync(path.join(outDir, "index.html"), "<h1>Root Landing</h1>", "utf8")
      fs.writeFileSync(path.join(outDir, "privacy.html"), "<h1>Privacy</h1>", "utf8")
      fs.writeFileSync(path.join(outDir, "terms.html"), "<h1>Terms</h1>", "utf8")
      fs.writeFileSync(path.join(outDir, "robots.txt"), "User-agent: *\n", "utf8")

      const result = await Effect.runPromise(prerenderSite(loaded, outDir))
      assert.ok(result.files.every((f) => f.startsWith("docs/")))
      assert.ok(result.files.includes("docs/index.html"))
      assert.ok(result.files.includes("docs/quickstart/index.html"))
      assert.ok(result.files.includes("docs/404.html"))
      assert.ok(result.files.includes("docs/robots.txt"))
      assert.ok(result.files.includes("docs/sitemap.xml"))
      assert.equal(
        fs.readFileSync(path.join(outDir, "index.html"), "utf8"),
        "<h1>Root Landing</h1>"
      )
      assert.equal(fs.readFileSync(path.join(outDir, "robots.txt"), "utf8"), "User-agent: *\n")

      // Vite dev middleware passes /, /privacy.html, /terms.html through to next()
      const plugin = holocron({ root: tmpDir })
      plugin.configResolved({ root: tmpDir })
      let middleware:
        | ((
            req: { url?: string; method?: string; headers: Record<string, string> },
            res: {
              statusCode: number
              setHeader: (k: string, v: string) => void
              end: (b?: string) => void
            },
            next: (err?: unknown) => void
          ) => void)
        | undefined
      plugin.configureServer({
        middlewares: {
          use(fn) {
            middleware = fn
          }
        },
        moduleGraph: { getModuleById: () => undefined, invalidateModule: () => {} },
        ws: { send: () => {} }
      })
      assert.ok(middleware !== undefined)

      for (const passThroughUrl of ["/", "/privacy.html", "/terms.html"]) {
        const calledNext = await new Promise<boolean>((resolve) => {
          middleware!(
            { url: passThroughUrl, method: "GET", headers: { host: "localhost" } },
            { statusCode: 200, setHeader: () => {}, end: () => resolve(false) },
            () => resolve(true)
          )
        })
        assert.equal(calledNext, true, `expected ${passThroughUrl} to pass through to Vite`)
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it("injects the built client entry and CSS into prerendered HTML during Vite build", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "holocron-vite-prerender-"))
    try {
      fs.writeFileSync(path.join(tmpDir, "docs.jsonc"), SAMPLE_CONFIG, "utf8")
      fs.mkdirSync(path.join(tmpDir, "guides"), { recursive: true })
      fs.writeFileSync(path.join(tmpDir, "index.md"), SAMPLE_FILES["index.md"]!, "utf8")
      fs.writeFileSync(
        path.join(tmpDir, "guides/install.md"),
        SAMPLE_FILES["guides/install.md"]!,
        "utf8"
      )

      const plugin = holocron({ root: tmpDir, prerender: true })
      plugin.configResolved({ root: tmpDir, base: "/", build: { outDir: "dist" } })

      const emitted: Array<{ type: "chunk"; id: string; name?: string }> = []
      plugin.buildStart.call({
        emitFile(file) {
          emitted.push(file)
          return "ref-1"
        }
      })
      assert.equal(emitted.length, 1)
      assert.equal(emitted[0]?.id, VIRTUAL_CLIENT_ID)

      const resolvedClientId = plugin.resolveId(VIRTUAL_CLIENT_ID)
      assert.ok(resolvedClientId !== undefined)

      plugin.writeBundle(
        {},
        {
          "assets/holocron-client-123.js": {
            type: "chunk",
            fileName: "assets/holocron-client-123.js",
            isEntry: true,
            facadeModuleId: resolvedClientId,
            viteMetadata: {
              importedCss: new Set(["assets/holocron-client-abc.css"])
            }
          }
        }
      )

      await plugin.closeBundle()

      const indexHtml = fs.readFileSync(path.join(tmpDir, "dist/index.html"), "utf8")
      assert.ok(
        indexHtml.includes('<script type="module" src="/assets/holocron-client-123.js"></script>')
      )
      assert.ok(
        indexHtml.includes('<link rel="stylesheet" href="/assets/holocron-client-abc.css">')
      )

      const notFoundHtml = fs.readFileSync(path.join(tmpDir, "dist/404.html"), "utf8")
      assert.ok(
        notFoundHtml.includes(
          '<script type="module" src="/assets/holocron-client-123.js"></script>'
        )
      )
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

describe("regression tests for security, rendering, navigation, and HTTP edge cases", () => {
  it("renders multiple :Tooltip islands across blocks and islands/code inside lists & blockquotes", async () => {
    const md = `---
title: Rich Content
---

First paragraph with :Tooltip[one]{tip="Tip one"}.

Second paragraph with :Tooltip[two]{tip="Tip two"}.

- Item with highlighted code:

  \`\`\`ts title="app's config"
  const x = 1
  \`\`\`

- Item with nested note:

  :::Note{title="Inside List"}
  Note body inside list.
  :::

> :::Warning{title="Inside Quote"}
> Warning body inside quote.
> :::
`
    const site = await Effect.runPromise(
      buildSite({
        configSource: JSON.stringify({
          name: "Docs",
          navigation: [{ group: "G", pages: ["index"] }]
        }),
        files: { "index.md": md },
        highlight: highlightCode
      })
    )
    const { html, status } = await Effect.runPromise(renderHolocronHtml(site, "/"))
    assert.equal(status, 200)
    assert.ok(html.includes("Tip one"))
    assert.ok(html.includes("Tip two"))
    assert.ok(html.includes("Inside List"))
    assert.ok(html.includes("Inside Quote"))
    assert.ok(html.includes("hc-code-block"))
    assert.ok(html.includes("app&#39;s config") || html.includes("app's config"))
  })

  it("renders sibling sidebar groups containing nested subgroups with the same name", async () => {
    const site = await Effect.runPromise(
      buildSite({
        configSource: JSON.stringify({
          name: "Multi SDK",
          navigation: {
            groups: [
              { group: "SDK", pages: [{ group: "API", pages: ["sdk/api"] }] },
              { group: "CLI", pages: [{ group: "API", pages: ["cli/api"] }] }
            ]
          }
        }),
        files: {
          "sdk/api.md": "# SDK API\nHello SDK.",
          "cli/api.md": "# CLI API\nHello CLI."
        }
      })
    )
    const { html, status } = await Effect.runPromise(renderHolocronHtml(site, "/sdk/api"))
    assert.equal(status, 200)
    assert.ok(html.includes("Hello SDK."))
  })

  it("rejects path traversal in basePath, page keys, and prerender output", async () => {
    const badBase = await Effect.runPromiseExit(
      buildSite({
        configSource: JSON.stringify({ name: "Bad", basePath: "/../outside" }),
        files: { "index.md": "# Home" }
      })
    )
    assert.equal(Exit.isFailure(badBase), true)

    const badPage = await Effect.runPromiseExit(
      buildSite({
        configSource: JSON.stringify({ name: "Bad" }),
        files: { "../../escape.md": "# Escape" }
      })
    )
    assert.equal(Exit.isFailure(badPage), true)
  })

  it("preserves hidden: true when unknown Mintlify frontmatter fields exist and excludes hidden nav from sitemap indexing: all", async () => {
    const site = await Effect.runPromise(
      buildSite({
        configSource: JSON.stringify({
          name: "Docs",
          seo: { siteUrl: "https://docs.example.com", indexing: "all" },
          navigation: {
            tabs: [
              {
                tab: "Public",
                groups: [
                  { group: "Main", pages: ["index", "openapi-hidden"] },
                  { group: "Secret Group", hidden: true, pages: ["group-secret"] }
                ]
              }
            ]
          }
        }),
        files: {
          "index.md": "---\ntitle: Home\n---\nPublic home.",
          "openapi-hidden.md":
            "---\ntitle: Internal Admin\nhidden: true\nopenapi: GET /internal/admin\n---\nSecret admin.",
          "group-secret.md": "---\ntitle: Group Secret\n---\nOnly hidden by group."
        }
      })
    )

    assert.equal(site.pagesBySlug["openapi-hidden"]?.meta.frontmatter.hidden, true)
    assert.equal(site.pagesBySlug["openapi-hidden"]?.meta.title, "Internal Admin")
    assert.deepEqual(
      site.searchIndex.map((e) => e.slug),
      ["index"]
    )

    const sitemapRes = await Effect.runPromise(
      handleHolocronRequest(site, new Request("https://docs.example.com/sitemap.xml"))
    )
    const sitemapXml = await sitemapRes.text()
    assert.ok(sitemapXml.includes("<loc>https://docs.example.com/</loc>"))
    assert.equal(sitemapXml.includes("openapi-hidden"), false)
    assert.equal(sitemapXml.includes("group-secret"), false)

    // Direct visit to hidden page emits noindex
    const hiddenPage = await Effect.runPromise(renderHolocronHtml(site, "/openapi-hidden"))
    assert.ok(hiddenPage.html.includes('name="robots" content="noindex"'))
  })

  it("supports navigation.dropdowns switching and active resolution across all dropdown pages", async () => {
    const site = await Effect.runPromise(
      buildSite({
        configSource: JSON.stringify({
          name: "Multi Product",
          navigation: {
            dropdowns: [
              {
                dropdown: "Core",
                groups: [{ group: "Core Docs", pages: ["core/intro", "core/advanced"] }]
              },
              {
                dropdown: "Cloud",
                groups: [{ group: "Cloud Docs", pages: ["cloud/intro", "cloud/deploy"] }]
              }
            ]
          }
        }),
        files: {
          "core/intro.md": "# Core Intro",
          "core/advanced.md": "# Core Advanced",
          "cloud/intro.md": "# Cloud Intro",
          "cloud/deploy.md": "# Cloud Deploy"
        }
      })
    )

    const { html, status } = await Effect.runPromise(renderHolocronHtml(site, "/cloud/deploy"))
    assert.equal(status, 200)
    assert.ok(html.includes("Cloud Docs"))
    assert.ok(html.includes("Cloud Intro"))
    assert.equal(html.includes("Core Docs"), false)
  })

  it("respects appearance.default and appearance.strict in SSR theme script and keeps out-of-basePath links external", async () => {
    const strictLightSite = await Effect.runPromise(
      buildSite({
        configSource: JSON.stringify({
          name: "Light Only",
          basePath: "/docs",
          appearance: { default: "light", strict: true },
          navbar: { links: [{ label: "Privacy", href: "/privacy.html" }] },
          navigation: [{ group: "Start", pages: ["index"] }]
        }),
        files: { "index.md": "# Docs Home" }
      })
    )
    const { html } = await Effect.runPromise(renderHolocronHtml(strictLightSite, "/docs"))
    assert.equal(html.includes('classList.add("dark")'), false)
    assert.ok(html.includes('href="/privacy.html" rel="external"'))
    assert.ok(html.includes('href="/docs/llms.txt" rel="external"'))
  })

  it("preserves URL ports in redirects, blocks unsafe redirect destinations, handles HEAD/405, percent-encoded paths, q-values, and Unicode search", async () => {
    const rules = [
      { source: "/legacy", destination: "https://example.com:8080/docs", permanent: true },
      { source: "/open/*", destination: ":splat", permanent: false }
    ]
    const withPort = resolveRedirect(rules, "/legacy")
    assert.equal(Option.getOrThrow(withPort).destination, "https://example.com:8080/docs")
    assert.equal(Option.isNone(resolveRedirect(rules, "/open/https:/evil.com")), true)

    const site = await Effect.runPromise(
      buildSite({
        configSource: JSON.stringify({
          name: "Intl Docs",
          navigation: [{ group: "Guide", pages: ["index", "guides/日本語"] }]
        }),
        files: {
          "index.md": "# Home\n\n## Home\n\nBody text.",
          "guides/日本語.md": "---\ntitle: 日本語ガイド\n---\n\n導入手順の説明です。"
        }
      })
    )

    // Stripped leading H1 should not shift duplicate H2 slug
    assert.equal(site.pagesBySlug["index"]?.meta.headings[0]?.slug, "home")
    const indexHtml = await Effect.runPromise(renderHolocronHtml(site, "/"))
    assert.ok(indexHtml.html.includes('id="home"'))

    // Percent-encoded UTF-8 pathname resolves to 200
    const intlRes = await Effect.runPromise(
      handleHolocronRequest(
        site,
        new Request("https://docs.example.com/guides/%E6%97%A5%E6%9C%AC%E8%AA%9E")
      )
    )
    assert.equal(intlRes.status, 200)
    assert.ok((await intlRes.text()).includes("日本語ガイド"))

    // HEAD returns empty body; POST returns 405
    const headRes = await Effect.runPromise(
      handleHolocronRequest(site, new Request("https://docs.example.com/", { method: "HEAD" }))
    )
    assert.equal(headRes.status, 200)
    assert.equal(await headRes.text(), "")

    const postRes = await Effect.runPromise(
      handleHolocronRequest(site, new Request("https://docs.example.com/", { method: "POST" }))
    )
    assert.equal(postRes.status, 405)

    // Accept q=0 for text/markdown returns HTML, not Markdown
    const htmlPrefRes = await Effect.runPromise(
      handleHolocronRequest(
        site,
        new Request("https://docs.example.com/", {
          headers: { Accept: "text/html, text/markdown;q=0" }
        })
      )
    )
    assert.ok((htmlPrefRes.headers.get("content-type") ?? "").includes("text/html"))

    // Unicode search finds Japanese page and caps huge code-meta line ranges
    const unicodeResults = searchDocs(site.searchIndex, "日本語ガイド")
    assert.equal(unicodeResults.length, 1)
    assert.equal(unicodeResults[0]?.href, "/guides/日本語")

    const hugeRange = parseCodeMeta('title="app\'s config" {1-1000000000}')
    assert.equal(hugeRange.title, "app's config")
    assert.equal(hugeRange.highlightLines.size, 0)
  })

  it("blocks scheme/backslash link & redirect tricks, guards prototype keys, deduplicates robots/keywords meta, and checks code meta boundaries", async () => {
    // Redirect safety: backslash prefix, ASCII control chars, whitespace-only
    assert.equal(isSafeRedirectDestination(String.raw`\\evil.com`), false)
    assert.equal(isSafeRedirectDestination("/\t/evil.com"), false)
    assert.equal(isSafeRedirectDestination("   "), false)
    assert.equal(
      Option.isNone(
        resolveRedirect([{ source: "/go/*", destination: ":splat" }], String.raw`/go/\evil.com`)
      ),
      true
    )

    // Code meta boundaries and malformed ranges
    assert.equal(parseCodeMeta('subtitle="ignored"').title, undefined)
    assert.deepEqual([...parseCodeMeta("{1-3-5,7}").highlightLines], [7])

    // Prototype-keyed missing slug in generateLlmsFullTxt and config socials/metatags
    const site = await Effect.runPromise(
      buildSite({
        configSource: JSON.stringify({
          name: "API Docs",
          navigation: [{ group: "Methods", pages: ["toString", "guides/links"] }],
          seo: {
            metatags: {
              robots: "index, follow",
              keywords: "default"
            }
          }
        }),
        files: {
          "guides/links.md": `---
title: Links
robots: noindex
keywords: custom, docs
---

:::Card{title="Bad" href="javascript:alert(1)"}
Unsafe scheme card.
:::

[proto](//evil.example/path)
`
        }
      })
    )

    const full = generateLlmsFullTxt(site.config, site.navigation, {
      "guides/links": site.pagesBySlug["guides/links"]?.raw ?? ""
    })
    assert.ok(full.includes("# ToString"))

    const { html } = await Effect.runPromise(renderHolocronHtml(site, "/guides/links"))
    // javascript: must be rejected to "#", not turned into relative "alert(1)"
    assert.equal(html.includes('href="alert(1)"'), false)
    assert.ok(html.includes('href="#"'))
    // Protocol-relative external link gets external target/rel
    assert.ok(html.includes('href="//evil.example/path"'))
    assert.ok(html.includes('rel="noopener noreferrer"'))
    // robots & keywords meta tags should not duplicate config metatags
    assert.equal(html.match(/name="robots"/g)?.length, 1)
    assert.ok(html.includes('name="robots" content="noindex"'))
    assert.equal(html.match(/name="keywords"/g)?.length, 1)
    assert.ok(html.includes('name="keywords" content="custom, docs"'))

    // Manually parsed Island named "toString" must not crash callout dispatch
    const { document: toStringDoc } = MarkdownParser.parseMarkdownLenient(":::toString\nhi\n:::", {
      islands: { toString: Schema.Struct({}) }
    })
    const existingLinks = site.pagesBySlug["guides/links"]
    assert.ok(existingLinks !== undefined)
    const siteWithToStringIsland = {
      ...site,
      pagesBySlug: {
        ...site.pagesBySlug,
        "guides/links": { ...existingLinks, document: toStringDoc }
      }
    }
    const rendered = await Effect.runPromise(
      renderHolocronHtml(siteWithToStringIsland, "/guides/links")
    )
    assert.ok(rendered.html.includes("hc-island"))
  })
})
