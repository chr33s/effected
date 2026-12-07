import type { ESTree, Rule } from "@oxlint/plugins"

const DEFAULT_PATTERN = "^make[A-Z]"
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u

interface Options {
  /** Names matching this regular expression are service constructors. */
  readonly pattern?: string
  /** Names that match `pattern` but are allowed anyway, such as `makeId`. */
  readonly allow: ReadonlyArray<string>
}

/** The schema has validated the shape; this narrows it without a cast. */
const readOptions = (value: unknown): Options => {
  if (typeof value !== "object" || value === null) {
    return { allow: [] }
  }
  const pattern =
    "pattern" in value && typeof value.pattern === "string" ? value.pattern : undefined
  const allow =
    "allow" in value && Array.isArray(value.allow)
      ? value.allow.filter((name): name is string => typeof name === "string")
      : []
  return pattern === undefined ? { allow } : { pattern, allow }
}

const exportName = (node: ESTree.ModuleExportName): string =>
  node.type === "Literal" ? node.value : node.name

const isRelative = (source: string): boolean => source.startsWith("./") || source.startsWith("../")

/** Keep dependency-bearing Effect service constructors local to their owning capability modules. */
export const noServiceConstructorImportsRule: Rule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow project-local make<CapabilityName> imports and re-exports outside test and spec files."
    },
    messages: {
      serviceConstructorImport:
        'Do not import Effect service constructor "{{name}}" into runtime code. Import the owning Layer, yield the contextual service, and allow its requirements to propagate to the composition root.'
    },
    schema: [
      {
        type: "object",
        properties: {
          pattern: { type: "string" },
          allow: { type: "array", items: { type: "string" }, uniqueItems: true }
        },
        additionalProperties: false
      }
    ]
  },
  create(context) {
    if (TEST_FILE.test(context.filename.replaceAll("\\", "/"))) {
      return {}
    }
    const options = readOptions(context.options[0])
    const pattern = new RegExp(options.pattern ?? DEFAULT_PATTERN, "u")
    const allow = new Set(options.allow)
    const isConstructor = (name: string) => pattern.test(name) && !allow.has(name)

    const check = (node: ESTree.Node, name: string) => {
      if (isConstructor(name)) {
        context.report({ node, messageId: "serviceConstructorImport", data: { name } })
      }
    }

    return {
      ImportDeclaration(node) {
        if (node.importKind === "type" || !isRelative(node.source.value)) {
          return
        }
        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
            check(specifier, exportName(specifier.imported))
          }
        }
      },
      ExportNamedDeclaration(node) {
        if (node.source === null || node.exportKind === "type" || !isRelative(node.source.value)) {
          return
        }
        for (const specifier of node.specifiers) {
          if (specifier.exportKind !== "type") {
            check(specifier, exportName(specifier.local))
          }
        }
      }
    }
  }
}
