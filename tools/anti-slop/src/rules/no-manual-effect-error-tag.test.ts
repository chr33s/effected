import { RuleTester } from "oxlint/plugins-dev"

import { noManualEffectErrorTagRule } from "./no-manual-effect-error-tag.ts"

new RuleTester().run("no-manual-effect-error-tag", noManualEffectErrorTagRule, {
  valid: [
    'error._tag === "NotFound";',
    'Effect.catchTag("NotFound", recover);',
    'Effect.catchTag("Wrapper", (error) => error.reason._tag === "Timeout" ? retry : fail);',
    'Effect.catch((error) => config._tag === "Live" ? recover : fail);',
    'Effect.catch((error) => { const isReady = (error) => error._tag === "Ready"; return isReady(other) ? recover : fail; });',
    'Effect.catch((error) => { const local = other; const isReady = ({ error }) => error._tag === "Ready"; return isReady({ error: local }) ? recover : fail; });'
  ],
  invalid: [
    {
      code: 'Effect.catch((error) => Effect.gen(function* () { if (error._tag === "NotFound") yield* recover; }));',
      errors: [{ messageId: "tag" }]
    },
    {
      code: 'Effect.catch(({ reason }) => reason._tag === "Timeout" ? retry : fail);',
      errors: [{ messageId: "reason" }]
    },
    {
      code: "Effect.catch((error) => error._tag === `NotFound` ? recover : fail);",
      errors: [{ messageId: "tag" }]
    },
    {
      code: 'Effect.catch((error) => error._tag === "NotFound" ? recover : fail);',
      errors: [{ messageId: "tag" }]
    },
    {
      code: 'Effect.catchAll(function (error) { return error.reason._tag === "Timeout" ? retry : fail; });',
      errors: [{ messageId: "reason" }]
    },
    {
      code: 'Effect.catchIf(predicate, (error) => { switch (error._tag) { case "NotFound": return recover; } });',
      errors: [{ messageId: "tag" }]
    },
    {
      code: 'Effect.catch((error) => error?._tag === "NotFound" ? recover : fail);',
      errors: [{ messageId: "tag" }]
    },
    {
      code: 'Effect.catch((error) => error?.reason?._tag === "Timeout" ? retry : fail);',
      errors: [{ messageId: "reason" }]
    },
    {
      code: 'Effect.catch((error) => { switch (error?._tag) { case "NotFound": return recover; } });',
      errors: [{ messageId: "tag" }]
    }
  ]
})
