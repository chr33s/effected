import { RuleTester } from "oxlint/plugins-dev"

import { noServiceConstructorImportsRule } from "./no-service-constructor-imports.ts"

new RuleTester().run("no-service-constructor-imports", noServiceConstructorImportsRule, {
  valid: [
    {
      filename: "src/issue-service.test.ts",
      code: 'import { makeIssueService } from "./issue-service.ts";'
    },
    {
      filename: "src/issue-service.spec.tsx",
      code: 'import { makeIssueService } from "../issue-service.ts";'
    },
    {
      filename: "src/runtime.ts",
      code: 'import { makeExecutionMemo } from "alchemy/Runtime/ExecutionMemo";'
    },
    {
      filename: "src/runtime.ts",
      code: 'import { issueServiceLayer } from "./issue-service.ts";\nWorkspaceName.make("name");'
    },
    {
      filename: "src/runtime.ts",
      code: 'import { makeissueService } from "./issue-service.ts";'
    },
    {
      filename: "src/runtime.ts",
      code: 'import type { makeIssueService } from "./issue-service.ts";'
    },
    {
      filename: "src/runtime.ts",
      code: 'import { type makeIssueService } from "./issue-service.ts";'
    },
    {
      filename: "src/index.ts",
      code: 'export type { makeIssueService } from "./issue-service.ts";'
    },
    {
      filename: "src/index.ts",
      code: 'export { makeExecutionMemo } from "alchemy/Runtime/ExecutionMemo";'
    },
    {
      filename: "src/runtime.ts",
      code: 'import { makeId } from "./ids.ts";',
      options: [{ allow: ["makeId"] }]
    },
    {
      filename: "src/runtime.ts",
      code: 'import { makeId } from "./ids.ts";',
      options: [{ pattern: String.raw`^make[A-Z]\w*(?:Service|Layer)$` }]
    }
  ],
  invalid: [
    {
      filename: "src/index.ts",
      code: 'export { makeIssueService } from "./issue-service.ts";',
      errors: [{ messageId: "serviceConstructorImport", data: { name: "makeIssueService" } }],
      output: null
    },
    {
      filename: "src/runtime.ts",
      code: 'import { makeIssueService } from "./issue-service.ts";',
      options: [{ pattern: String.raw`^make[A-Z]\w*(?:Service|Layer)$`, allow: ["makeId"] }],
      errors: [{ messageId: "serviceConstructorImport", data: { name: "makeIssueService" } }],
      output: null
    },
    {
      filename: "src/runtime.ts",
      code: 'import { makeIssueService } from "./issue-service.ts";',
      errors: [
        {
          messageId: "serviceConstructorImport",
          data: { name: "makeIssueService" }
        }
      ],
      output: null
    },
    {
      filename: "src/runtime.ts",
      code: 'import { makeIssueService as createIssueService } from "../issue-service.ts";',
      errors: [
        {
          messageId: "serviceConstructorImport",
          data: { name: "makeIssueService" }
        }
      ],
      output: null
    },
    {
      filename: "src/runtime.ts",
      code: 'import { makeIssueService } from ".";',
      errors: [{ messageId: "serviceConstructorImport", data: { name: "makeIssueService" } }],
      output: null
    },
    {
      filename: "src/runtime.ts",
      code: 'import { makeIssueService } from "..";',
      errors: [{ messageId: "serviceConstructorImport", data: { name: "makeIssueService" } }],
      output: null
    },
    {
      filename: "src/index.ts",
      code: 'export { makeIssueService } from ".";',
      errors: [{ messageId: "serviceConstructorImport", data: { name: "makeIssueService" } }],
      output: null
    }
  ]
})
