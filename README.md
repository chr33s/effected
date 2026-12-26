# effected

A collection of [Effect](https://effect.website) packages and tools.

## Packages

| Package                                                              | Description                                                               |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| [`@chr33s/effected-ai-gemini`](packages/ai-gemini/README.md)         | Google Gemini provider for Effect AI, over `HttpClient`                   |
| [`@chr33s/effected-aws`](packages/aws/README.md)                     | AWS Signature Version 4 signing, presigning, and signed `HttpClient`      |
| [`@chr33s/effected-cf`](packages/cf/README.md)                       | Effect declarations and deployer for Cloudflare Worker-platform resources |
| [`@chr33s/effected-dnd`](packages/dnd/README.md)                     | Headless drag-and-drop and sortable components for `effect/ui`            |
| [`@chr33s/effected-editor`](packages/editor/README.md)               | Rich text editor for `effect/ui` with Schema-validated documents          |
| [`@chr33s/effected-graphql`](packages/graphql/README.md)             | Schema-first GraphQL server for Effect over HTTP, SSE, and WebSockets     |
| [`@chr33s/effected-holocron`](packages/holocron/README.md)           | Mintlify-compatible docs engine and UI ported to `effect/ui` & `ui/kit`   |
| [`@chr33s/effected-i18n`](packages/i18n/README.md)                   | Native fbtee-compatible i18n for Effect and `effect/ui`                   |
| [`@chr33s/effected-jsonc`](packages/jsonc/README.md)                 | JSONC scanner, parser, AST, formatter, editor, and Effect Schema codecs   |
| [`@chr33s/effected-query-input`](packages/query-input/README.md)     | Structured search input and typed query parser/SQL compiler               |
| [`@chr33s/effected-reylo`](packages/reylo/README.md)                 | Import `.sql` files as typed Effect queries (SQLite, Postgres, MySQL)     |
| [`@chr33s/effected-reylo-tooling`](packages/reylo/tooling/README.md) | Compiler host and bundler plugins for `@chr33s/effected-reylo`            |
| [`@chr33s/effected-toml`](packages/toml/README.md)                   | TOML 1.0 parser and printer backed by Effect Schema                       |

## Tools

| Package                                                   | Description                                                      |
| --------------------------------------------------------- | ---------------------------------------------------------------- |
| [`@chr33s/effected-anti-slop`](tools/anti-slop/README.md) | Effect architecture Oxlint addon for `@cloudflare/oxlint-config` |

## Development

```sh
npm install
npm run check
```

Individual scripts: `build`, `typecheck`, `test`, `lint`, `format`, `format:check`.
