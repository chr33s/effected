# @chr33s/effected-anti-slop

Effect rules from [dmmulroy/anti-slop](https://github.com/dmmulroy/anti-slop), packaged as an Oxlint addon for [`@cloudflare/oxlint-config`](https://github.com/cloudflare/oxlint-config).

[`@cloudflare/oxlint-config`](https://github.com/cloudflare/oxlint-config) (via [`@nkzw/oxlint-config`](https://github.com/nkzw-tech/oxlint-config)) already adopted anti-slop's generic rules as `quality/*`. It does not include the Effect architecture rules. Extend this addon after the Cloudflare preset in repositories that use [Effect](https://effect.website).

The rules are adapted from [`src/effect`](https://github.com/dmmulroy/anti-slop/tree/63dbb09f73438e550a6991dc6d778f979ffbf183/src/effect) at `63dbb09f73438e550a6991dc6d778f979ffbf183` and remain under the MIT license. Rule ids stay `anti-slop-effect/*`, so existing disable comments keep working.

## Install

Use Node.js 24 or later.

The plugin is a plain Oxlint JS plugin, same shape as `@nkzw/oxlint-config`'s `quality` plugin. It has no runtime dependency. The published `.d.ts` files import types from `@oxlint/plugins`, an optional peer dependency: install it if you import `@chr33s/effected-anti-slop/plugin` from TypeScript without `skipLibCheck`.

```sh
npm install -D @chr33s/effected-anti-slop @cloudflare/oxlint-config oxlint@^1.94.0 tsrs@^7.1.0-beta.tsrs2
```

## Usage

### With `@cloudflare/oxlint-config`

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

Put `effect` after `cloudflare`. Oxlint merges `rules` and `jsPlugins` from extended configs, and a later config wins on a rule both of them set.

### Vite+

```ts
import cloudflare from "@cloudflare/oxlint-config/vite-plus"
import effect from "@chr33s/effected-anti-slop"
import { defineConfig } from "vite-plus"

export default defineConfig({
  lint: {
    extends: [cloudflare, effect],
    env: cloudflare.env,
    ignorePatterns: cloudflare.ignorePatterns
  }
})
```

### Without the Cloudflare preset

```ts
import effect from "@chr33s/effected-anti-slop"
import { defineConfig } from "oxlint"

export default defineConfig({
  extends: [effect]
})
```

`.oxlintrc.json` cannot import a config object. Register the plugin by package name instead:

```json
{
  "jsPlugins": [
    {
      "name": "anti-slop-effect",
      "specifier": "@chr33s/effected-anti-slop/plugin"
    }
  ],
  "rules": {
    "anti-slop-effect/no-manual-effect-error-tag": "error",
    "anti-slop-effect/no-manual-tag-comparison": "error",
    "anti-slop-effect/no-manual-tagged-construction": "error",
    "anti-slop-effect/no-service-constructor-imports": "error",
    "anti-slop-effect/prefer-effect-match": "error"
  }
}
```

`no-service-constructor-imports` takes options. `pattern` replaces the default `^make[A-Z]` name pattern, and `allow` lists names to skip:

```ts
rules: {
  "anti-slop-effect/no-service-constructor-imports": [
    "error",
    { pattern: "^make[A-Z]\\w*(?:Service|Layer)$", allow: ["makeTestLayer"] }
  ]
}
```

Turn a rule off the same way you would any other extended rule:

```ts
export default defineConfig({
  extends: [cloudflare, effect],
  env: cloudflare.env,
  ignorePatterns: cloudflare.ignorePatterns,
  rules: {
    "anti-slop-effect/prefer-effect-match": "off"
  }
})
```

## Rules

- `no-manual-effect-error-tag` — rejects manual `_tag` comparisons and switches on the error of a broad `Effect.catch`, `Effect.catchAll`, or `Effect.catchIf` handler, including inside functions nested in the handler. The error is the handler's first parameter, or a property destructured from it. Use `Effect.catchTag` / `Effect.catchTags`, or `Effect.catchReason` / `Effect.catchReasons` for a tagged `error.reason`.
- `no-manual-tag-comparison` — rejects every other direct `_tag` comparison and `_tag` switch, including ones on unrelated values inside a catch handler. Use `Match`, `Predicate.isTagged`, or tagged-enum matching.
- `no-manual-tagged-construction` — rejects literal `_tag` object construction. Use Schema, a tagged class or error, or `Data.taggedEnum`. Object patterns passed to `Match.when`, `Match.not`, `Match.whenOr`, and `Match.whenAnd`, including objects nested inside those patterns, stay allowed.
- `no-service-constructor-imports` — rejects named `make<CapabilityName>` imports and re-exports (`export { makeX } from`) from relative project modules outside `*.test.*` and `*.spec.*` files. Import the owning Layer and yield the service. Type-only imports and exports, package imports, path aliases, default imports, `export *`, and static constructors such as `WorkspaceName.make` are outside the rule.
- `prefer-effect-match` — rejects two or more chained literal ternaries that test the same value, wherever the chain sits in a larger ternary. Use Effect's `Match` API.

### Examples

`no-manual-tag-comparison`:

```ts
if (result._tag === "Ready") useReady(result)
```

```ts
if (Predicate.isTagged("Ready")(result)) useReady(result)
```

`no-manual-tagged-construction`:

```ts
const result = { _tag: "Ready", value }
```

```ts
const result = Ready.make({ value })
```

`no-manual-effect-error-tag`:

```ts
program.pipe(Effect.catch((error) => (error._tag === "NotFound" ? recover : Effect.fail(error))))
```

```ts
program.pipe(Effect.catchTag("NotFound", () => recover))
```

`no-service-constructor-imports`:

```ts
import { makeIssueService } from "./issue-service.ts"
```

Import the owning Layer and yield `IssueService` instead. `*.test.*` and `*.spec.*` files may import the constructor.

`prefer-effect-match`:

```ts
const label = kind === "a" ? "A" : kind === "b" ? "B" : "Other"
```

```ts
const label = Match.value(kind).pipe(
  Match.when("a", () => "A"),
  Match.when("b", () => "B"),
  Match.orElse(() => "Other")
)
```

## Analysis boundaries

The rules use Oxlint's ESTree and lexical APIs. They do not use the type checker. They recognize direct `Effect.catch*` and `Match.when` / `Match.not` / `Match.whenOr` / `Match.whenAnd` calls under those exact identifiers, and they do not resolve import aliases or prove that a value came from Effect. `_tag` values may be string literals or template literals without expressions. A catch handler's error binding is not tracked through shadowing or reassignment. `prefer-effect-match` compares the source text of the repeatedly tested expression. `no-service-constructor-imports` only sees relative `./` and `../` specifiers.

## Development

Develop inside the monorepo: run `npm install` at the repository root, then `npm test` here.

`npm test` builds `dist/`, typechecks, runs each rule's `RuleTester` suite, and lints two fixtures. One extends a small base config. The other extends `@cloudflare/oxlint-config` and checks that Cloudflare's `quality/*` rules still run beside `anti-slop-effect/*`.
