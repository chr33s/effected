# `@chr33s/effected-holocron`

A Mintlify-compatible documentation site engine, Markdown island component library, editorial UI shell, SSR HTTP handler, and Vite plugin ported from [remorses/holocron](https://github.com/remorses/holocron) to **Effect**, `effect/ui`, `effect/ui/html`, and `effect/ui/kit`.

## Features

- **Mintlify-compatible config (`docs.json` / `docs.jsonc` / `holocron.jsonc`)** parsed via `@chr33s/effected-jsonc` and normalized with Effect Schema (tabs, nested groups, anchors, versions, dropdowns, banner, navbar, footer, colors, redirects).
- **Pure `effect/ui/html` Markdown & Islands** — zero React/MDX runtime. Pages compile with `MarkdownParser` using typed island schemas (`:::Note`, `:::Warning`, `:::Tabs` / `:::Tab`, `:::CodeGroup`, `:::AccordionGroup` / `:::Accordion`, `:::CardGroup` / `:::Card`, `:::Steps` / `:::Step`, `:::Expandable`, `:::ParamField`, `:::ResponseField`, `:::Frame`, `:::Tree`, `:::Update`, `:Badge`, `:Tooltip`, `:Kbd`).
- **Accessible `effect/ui/kit` primitives** — `Tabs`, `Accordion`, `Collapsible`, `Dialog` (search modal), `Drawer` (mobile navigation), `Select` (theme switcher), and `Tooltip`.
- **Local full-text search** (`searchDocs`) with weighted title/heading/body scoring and snippets, bound to `⌘K` / `Ctrl+K`.
- **AI-readable exports** out of the box: per-page `.md` routes, `Accept: text/markdown` content negotiation, `/llms.txt`, `/llms-full.txt`, and `/.well-known/agent-skills/index.json`.
- **SSR & Vite plugin** — Web-standard `handleHolocronRequest` (`HtmlServer.renderToHtml`) and `holocron()` Vite plugin with `virtual:holocron/site`, `virtual:holocron/client`, and HMR.

## Quickstart

### Vite plugin

```ts
import { defineConfig } from "vite"
import { holocron } from "@chr33s/effected-holocron/vite"

export default defineConfig({
  plugins: [holocron()]
})
```

### Programmatic SSR

```ts
import { Effect } from "effect"
import { handleHolocronRequest, loadSiteFromDir } from "@chr33s/effected-holocron/server"

const program = Effect.gen(function* () {
  const site = yield* loadSiteFromDir("./docs")
  return yield* handleHolocronRequest(site, new Request("https://docs.example.com/"))
})
```

### Authoring pages with `effect/ui/html` islands

```markdown
---
title: Quickstart
description: Get started in 2 minutes.
---

:::Note{title="Effect Native"}
Written in pure Markdown with :Badge[effect/ui/kit]{color="blue"} islands.
:::

:::CodeGroup
\`\`\`bash title="npm"
npm install @chr33s/effected-holocron
\`\`\`
\`\`\`bash title="pnpm"
pnpm add @chr33s/effected-holocron
\`\`\`
:::
```
