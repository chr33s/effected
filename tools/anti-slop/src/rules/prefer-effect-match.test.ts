import { RuleTester } from "oxlint/plugins-dev"

import { preferEffectMatchRule } from "./prefer-effect-match.ts"

new RuleTester().run("prefer-effect-match", preferEffectMatchRule, {
  valid: [
    'kind === "a" ? first : fallback;',
    'kind === "a" ? first : other === "b" ? second : fallback;',
    "condition ? first : otherCondition ? second : fallback;"
  ],
  invalid: [
    {
      code: 'c ? (kind === "a" ? 1 : kind === "b" ? 2 : 3) : 0;',
      errors: [{ messageId: "preferMatch" }]
    },
    {
      code: 'c ? 0 : kind === "a" ? 1 : kind === "b" ? 2 : 3;',
      errors: [{ messageId: "preferMatch" }]
    },
    {
      code: 'kind === "a" ? 1 : kind === "b" ? 2 : other === "c" ? 3 : 4;',
      errors: [{ messageId: "preferMatch" }]
    },
    {
      code: 'other === "x" ? 0 : kind === "a" ? 1 : kind === "b" ? 2 : 3;',
      errors: [{ messageId: "preferMatch" }]
    },
    {
      code: 'kind === "a" ? first : kind === "b" ? second : fallback;',
      errors: [{ messageId: "preferMatch" }]
    },
    {
      code: "`a` !== kind ? first : `b` === kind ? second : fallback;",
      errors: [{ messageId: "preferMatch" }]
    }
  ]
})
