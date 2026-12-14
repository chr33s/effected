/**
 * Writes `preview.html`: each Polaris web component next to the same
 * component drawn with `@chr33s/effected-polaris` on `effect/ui/kit`.
 *
 *   node scripts/preview.ts
 *
 * The page loads polaris.js from Shopify's CDN for the right column, and
 * inlines `src/polaris.css` and the bundled `preview/client.ts` for the
 * left one, so it opens from disk.
 */
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { build } from "esbuild"
import { catalog, extras } from "../preview/catalog.ts"

const root = new URL("../", import.meta.url)

const escape = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")

const bundle = await build({
  entryPoints: [new URL("preview/client.ts", root).pathname],
  bundle: true,
  format: "esm",
  minify: true,
  write: false,
  target: "es2023",
  legalComments: "none"
})
const script = (bundle.outputFiles[0]?.text ?? "").replaceAll("</script", String.raw`<\/script`)
const css = readFileSync(new URL("src/polaris.css", root), "utf8")
const extrasCss = readFileSync(new URL("src/extras.css", root), "utf8")

const groups = [...new Set(catalog.map((entry) => entry.group))]
const nav = groups
  .map(
    (group) =>
      `<li><span>${escape(group)}</span><ul>${catalog
        .filter((entry) => entry.group === group)
        .map((entry) => `<li><a href="#${entry.id}">${escape(entry.title)}</a></li>`)
        .join("")}</ul></li>`
  )
  .join("")
  .concat(
    `<li><span>effect/ui/kit extras</span><ul>${extras
      .map((entry) => `<li><a href="#${entry.id}">${escape(entry.title)}</a></li>`)
      .join("")}</ul></li>`
  )
const rows = catalog
  .map(
    (entry) => `
    <article class="pv-row" id="${entry.id}">
      <header><h2>${escape(entry.title)}</h2><span>${escape(entry.group)}</span></header>
      <div class="pv-cell" data-side="kit"><div data-demo="${entry.id}"></div></div>
      <div class="pv-cell" data-side="polaris">${entry.polaris}</div>
    </article>`
  )
  .join("\n")

// Kit components with no Polaris web component: the kit column only.
const extraRows = extras
  .map(
    (entry) => `
    <article class="pv-row" id="${entry.id}">
      <header><h2>${escape(entry.title)}</h2><span>effect/ui/kit <code>${escape(entry.kit)}</code></span></header>
      <div class="pv-cell" data-side="kit"><div data-demo="${entry.id}"></div></div>
      <div class="pv-cell pv-none" data-side="polaris">No Polaris web component</div>
    </article>`
  )
  .join("\n")

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Polaris preview</title>
<link rel="stylesheet" href="https://cdn.shopify.com/static/fonts/inter/v4/styles.css">
<script src="https://cdn.shopify.com/shopifycloud/polaris-2.js"></script>
<style>
${css}
</style>
<style>
${extrasCss}
</style>
<style>
  :root { color-scheme: light; }
  body { margin: 0; background: #f1f1f1; color: #303030; font: 450 13px/20px Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  .pv-layout { display: grid; grid-template-columns: 220px minmax(0, 1fr); min-height: 100vh; }
  nav { position: sticky; top: 0; align-self: start; max-height: 100vh; overflow: auto; padding: 16px; box-sizing: border-box; }
  nav > ul, nav > ul ul { list-style: none; margin: 0; padding: 0; }
  nav > ul > li > span { display: block; margin: 12px 0 4px; font-size: 11px; font-weight: 650; color: #616161; text-transform: uppercase; letter-spacing: .02em; }
  nav > ul a { display: block; padding: 2px 8px; border-radius: 6px; color: inherit; text-decoration: none; }
  nav > ul a:hover { background: rgba(0, 0, 0, .05); }
  main { padding: 16px 24px 64px; }
  .pv-intro { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; position: sticky; top: 0; z-index: 1; padding: 12px 0; background: #f1f1f1; }
  .pv-intro > h1 { grid-column: 1 / -1; margin: 0; font-size: 20px; line-height: 28px; font-weight: 650; }
  .pv-intro > p { margin: 0; font-weight: 650; }
  .pv-intro > p > code { font-weight: 450; color: #616161; }
  .pv-row { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-block: 16px 24px; scroll-margin-top: 96px; }
  .pv-row > header { grid-column: 1 / -1; display: flex; align-items: baseline; gap: 8px; }
  .pv-row > header > h2 { margin: 0; font-size: 14px; line-height: 20px; font-weight: 650; }
  .pv-row > header > span { color: #616161; font-size: 12px; }
  .pv-extras { margin: 48px 0 0; font-size: 16px; line-height: 24px; font-weight: 650; }
  .pv-extras + p { margin: 4px 0 0; color: #616161; }
  .pv-none { display: grid; place-items: center; color: #8a8a8a; background: transparent; box-shadow: none; border: 1px dashed #d4d4d4; }
  .pv-cell { min-width: 0; padding: 16px; background: #fff; border-radius: 12px; box-shadow: 0 0 0 1px rgba(0, 0, 0, .06), 0 1px 2px rgba(0, 0, 0, .06); }
  @media (max-width: 900px) {
    .pv-layout { grid-template-columns: 1fr; }
    nav { display: none; }
    main { padding: 16px; }
    .pv-intro, .pv-row { grid-template-columns: minmax(0, 1fr); }
  }
</style>
</head>
<body>
<div class="pv-layout">
  <nav><ul>${nav}</ul></nav>
  <main>
    <div class="pv-intro">
      <h1>Polaris web components</h1>
      <p>effect/ui/kit <code>@chr33s/effected-polaris</code></p>
      <p>Polaris <code>polaris-2.js</code></p>
    </div>
${rows}
    <h2 class="pv-extras" id="extras">effect/ui/kit extras</h2>
    <p>Kit components with no Polaris web component, drawn with Polaris markup and tokens (<code>extras.css</code>).</p>
${extraRows}
  </main>
</div>
<script type="module">${script}</script>
</body>
</html>
`
const output = new URL("preview.html", root).pathname
writeFileSync(output, html)
execFileSync("npx", ["oxfmt", output], { stdio: "inherit" })
process.stdout.write(`Wrote preview.html (${Math.round(html.length / 1024)} KB)\n`)
