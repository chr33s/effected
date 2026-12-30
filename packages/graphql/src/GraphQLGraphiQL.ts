/**
 * Serves GraphiQL, like `HttpApiScalar` serves API docs.
 *
 * @since 0.1.0
 */
import { HttpRouter, HttpServerResponse } from "effect/http"
import type { Layer } from "effect"

/**
 * Options of {@link layer}.
 *
 * @category models
 * @since 0.1.0
 */
export interface Options {
  /** The route path. Defaults to `/graphiql`. */
  readonly path?: HttpRouter.PathInput | undefined
  /** The GraphQL endpoint GraphiQL calls. Defaults to `/graphql`. */
  readonly endpoint?: string | undefined
  /** The page title. Defaults to `GraphiQL`. */
  readonly title?: string | undefined
}

const htmlEntities = new Map([
  ["&", "&amp;"],
  ["<", "&lt;"],
  [">", "&gt;"],
  ['"', "&quot;"],
  ["'", "&#39;"]
])

const escapeHtml = (text: string) => text.replaceAll(/[&<>"']/g, (c) => htmlEntities.get(c) ?? c)

// The `integrity` hashes are of the files in the published npm packages:
// recompute them with `openssl dgst -sha384 -binary <file> | openssl base64 -A`
// when changing a version.

/**
 * Renders the GraphiQL page. Every request asks for an event stream, so
 * queries, `@defer`, `@stream` and subscriptions share one path.
 *
 * @category rendering
 * @since 0.1.0
 */
export const render = (options?: Omit<Options, "path">): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(options?.title ?? "GraphiQL")}</title>
<style>body{margin:0;height:100vh;overflow:hidden}#graphiql{height:100vh}</style>
<link rel="stylesheet" crossorigin="anonymous" integrity="sha384-QMux00XgRtwRLSYIY3kw2rj1ovk5AuuliAchk+HSQbqdbGFnz9GYuqIlOqxhwCE2" href="https://unpkg.com/graphiql@3.9.0/graphiql.min.css">
</head>
<body>
<div id="graphiql">Loading…</div>
<script crossorigin="anonymous" integrity="sha384-DGyLxAyjq0f9SPpVevD6IgztCFlnMF6oW/XQGmfe+IsZ8TqEiDrcHkMLKI6fiB/Z" src="https://unpkg.com/react@18.3.1/umd/react.production.min.js"></script>
<script crossorigin="anonymous" integrity="sha384-gTGxhz21lVGYNMcdJOyq01Edg0jhn/c22nsx0kyqP0TxaV5WVdsSH1fSDUf5YJj1" src="https://unpkg.com/react-dom@18.3.1/umd/react-dom.production.min.js"></script>
<script crossorigin="anonymous" integrity="sha384-8NGfVj4CVlqHajlZj+bPJT4thxPMHMJYn7DWK2CvtopLd02E7qsPHazniBYvVjOO" src="https://unpkg.com/graphiql@3.9.0/graphiql.min.js"></script>
<script>
const endpoint = ${JSON.stringify(options?.endpoint ?? "/graphql").replaceAll("<", String.raw`\u003c`)}
async function* fetcher(params, opts) {
  const headers = new Headers(opts && opts.headers)
  headers.set("content-type", "application/json")
  headers.set("accept", "text/event-stream")
  const response = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(params)
  })
  if (!(response.headers.get("content-type") || "").includes("text/event-stream")) {
    yield await response.json()
    return
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      buffer = (buffer + value).replaceAll("\\r\\n", "\\n")
      let index
      while ((index = buffer.indexOf("\\n\\n")) !== -1) {
        const frame = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        let event = "message"
        const lines = []
        for (const line of frame.split("\\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim()
          else if (line.startsWith("data:")) lines.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5))
        }
        if (event === "complete") return
        if (event === "next") yield JSON.parse(lines.join("\\n"))
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}
ReactDOM.createRoot(document.getElementById("graphiql")).render(
  React.createElement(GraphiQL, { fetcher, defaultEditorToolsVisibility: true })
)
</script>
</body>
</html>`

/**
 * Adds a GraphiQL route to the `HttpRouter`.
 *
 * @category layers
 * @since 0.1.0
 */
export const layer = (options?: Options): Layer.Layer<never, never, HttpRouter.HttpRouter> =>
  HttpRouter.add("GET", options?.path ?? "/graphiql", HttpServerResponse.html(render(options)))
