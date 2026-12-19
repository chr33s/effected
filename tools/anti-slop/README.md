# @chr33s/effected-anti-slop

Effect architecture rules from [dmmulroy/anti-slop](https://github.com/dmmulroy/anti-slop), packaged as an Oxlint addon for [`@cloudflare/oxlint-config`](https://github.com/cloudflare/oxlint-config).

`@cloudflare/oxlint-config` already includes anti-slop's generic `quality/*` rules; this addon adds the `anti-slop-effect/*` rules. Adapted from [`src/effect`](https://github.com/dmmulroy/anti-slop/tree/63dbb09f73438e550a6991dc6d778f979ffbf183/src/effect) (MIT license).

## Install

Requires Node.js 24+. No runtime dependency (optional peer `@oxlint/plugins` for TS types without `skipLibCheck`).

```sh
npm install -D @chr33s/effected-anti-slop @cloudflare/oxlint-config oxlint@^1.94.0 tsrs@^7.1.0-beta.tsrs2
```

## Usage

Put `effect` after `cloudflare` in `oxlint.config.ts`:

```ts
import cloudflare from "@cloudflare/oxlint-config"
import effect from "@chr33s/effected-anti-slop"
import { defineConfig } from "oxlint"

export default defineConfig({
  extends: [cloudflare, effect],
  env: cloudflare.env,
  ignorePatterns: cloudflare.ignorePatterns
})
```

For Vite+, pass the same `extends` under `lint`. Without Cloudflare, use `extends: [effect]`. For `.oxlintrc.json`, register `@chr33s/effected-anti-slop/plugin` under `jsPlugins` as `"anti-slop-effect"` and enable the rules below.

## Rules

| Rule                                              | Description                                                                                                                                          |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `anti-slop-effect/no-manual-effect-error-tag`     | Disallows manual `_tag` checks/switches on the error param of `Effect.catch*`. Use `Effect.catchTag(s)` / `Effect.catchReason(s)`.                   |
| `anti-slop-effect/no-manual-tag-comparison`       | Disallows other direct `_tag` comparisons/switches. Use `Match`, `Predicate.isTagged`, or tagged-enum matching.                                      |
| `anti-slop-effect/no-manual-tagged-construction`  | Disallows `{ _tag: ... }` literals (allows `Match.when`/`not`/`whenOr`/`whenAnd` patterns). Use Schema, tagged classes/errors, or `Data.taggedEnum`. |
| `anti-slop-effect/no-service-constructor-imports` | Disallows importing/re-exporting `make<Name>` from relative modules outside tests. Options: `{ pattern, allow }`.                                    |
| `anti-slop-effect/prefer-effect-match`            | Disallows 2+ chained literal ternaries on the same value. Use Effect `Match`.                                                                        |

Rules use ESTree/lexical checks only (no type checker).

## Development

From the repo root, run `npm install`, then `npm test` in this workspace to build, typecheck, run `RuleTester` suites, and lint test fixtures.
