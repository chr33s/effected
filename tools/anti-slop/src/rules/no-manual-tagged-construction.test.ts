import { RuleTester } from "oxlint/plugins-dev"

import { noManualTaggedConstructionRule } from "./no-manual-tagged-construction.ts"

new RuleTester().run("no-manual-tagged-construction", noManualTaggedConstructionRule, {
  valid: [
    'Match.when({ _tag: "Ready" }, handleReady);',
    'Match.not({ "_tag": "Pending" });',
    'Match.whenOr({ _tag: "A" }, { _tag: "B" }, handle);',
    'Match.whenAnd({ _tag: "A" }, { kind: "x" }, handle);',
    'Match.when({ _tag: "A", inner: { _tag: "B" } }, handle);',
    { filename: "test.ts", code: 'Match.when({ _tag: "A" } as const, handle);' },
    'Match.when([{ _tag: "A" }], handle);',
    "Ready.make({ value });",
    "new NotFound({ id });",
    "({ _tag: tag, value });"
  ],
  invalid: [
    {
      code: "const value = { _tag: `Ready` };",
      errors: [{ messageId: "manualConstruction" }]
    },
    {
      code: 'Match.when(build({ _tag: "Ready" }), handle);',
      errors: [{ messageId: "manualConstruction" }]
    },
    {
      code: 'const value = { _tag: "Ready", payload };',
      errors: [{ messageId: "manualConstruction" }]
    },
    {
      code: 'const value = { ["_tag"]: "Ready" };',
      errors: [{ messageId: "manualConstruction" }]
    }
  ]
})
