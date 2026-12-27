/**
 * Static limits on what one operation may select, checked before validation
 * and execution. Fragments are measured once and counted where they are
 * spread, so checking takes time linear in the document even when the
 * operation would not.
 */
import { GraphQLError, Kind } from "graphql"
import type { DocumentNode, FragmentDefinitionNode, SelectionSetNode } from "graphql"

/** The most each operation of a document may select. */
export interface OperationLimits {
  readonly maxDepth: number
  readonly maxFields: number
  readonly maxAliases: number
  readonly maxIntrospectionFields: number
}

interface Cost {
  /** Nested fields, not counting those under `__schema` and `__type`. */
  readonly depth: number
  readonly fields: number
  readonly aliases: number
  /** Fields under `__schema` and `__type`. */
  readonly introspectionFields: number
}

const none: Cost = { depth: 0, fields: 0, aliases: 0, introspectionFields: 0 }

/** The errors of the operations in `document` that select more than `limits` allows. */
export const checkLimits = (
  document: DocumentNode,
  limits: OperationLimits
): ReadonlyArray<GraphQLError> => {
  const fragments = new Map<string, FragmentDefinitionNode>()
  for (const definition of document.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(definition.name.value, definition)
    }
  }
  const measured = new Map<string, Cost>()
  const measureFragment = (name: string): Cost => {
    const known = measured.get(name)
    if (known !== undefined) {
      return known
    }
    // Ends the recursion of fragment cycles, which validation rejects.
    measured.set(name, none)
    const cost = measure(fragments.get(name)?.selectionSet)
    measured.set(name, cost)
    return cost
  }
  const measure = (set: SelectionSetNode | undefined): Cost => {
    let { aliases, depth, fields, introspectionFields } = none
    for (const selection of set?.selections ?? []) {
      const inner =
        selection.kind === Kind.FRAGMENT_SPREAD
          ? measureFragment(selection.name.value)
          : measure(selection.selectionSet)
      aliases += inner.aliases
      introspectionFields += inner.introspectionFields
      if (selection.kind !== Kind.FIELD) {
        depth = Math.max(depth, inner.depth)
        fields += inner.fields
        continue
      }
      const name = selection.name.value
      if (selection.alias !== undefined && selection.alias.value !== name) {
        aliases += 1
      }
      if (name === "__schema" || name === "__type") {
        depth = Math.max(depth, 1)
        introspectionFields += inner.fields + 1
      } else {
        depth = Math.max(depth, inner.depth + 1)
        fields += inner.fields + 1
      }
    }
    return { depth, fields, aliases, introspectionFields }
  }

  const errors: Array<GraphQLError> = []
  for (const definition of document.definitions) {
    if (definition.kind !== Kind.OPERATION_DEFINITION) {
      continue
    }
    const cost = measure(definition.selectionSet)
    const exceeded = [
      cost.depth > limits.maxDepth ? `nests fields deeper than ${limits.maxDepth} levels` : "",
      cost.fields > limits.maxFields ? `selects more than ${limits.maxFields} fields` : "",
      cost.aliases > limits.maxAliases ? `uses more than ${limits.maxAliases} aliases` : "",
      cost.introspectionFields > limits.maxIntrospectionFields
        ? `selects more than ${limits.maxIntrospectionFields} introspection fields`
        : ""
    ].filter((reason) => reason !== "")
    for (const reason of exceeded) {
      errors.push(new GraphQLError(`The operation ${reason}.`, { nodes: [definition] }))
    }
  }
  return errors
}

// Measured with Node: a comment token holds about 90 bytes, and any other
// token with the AST nodes made from it up to 420.
const commentBytes = 100
const tokenBytes = 450

/** Roughly how many bytes a parsed document and its text hold in memory. */
export const documentSize = (query: string, document: DocumentNode): number => {
  let size = query.length * 2
  for (
    let token = document.loc?.startToken;
    token !== undefined && token !== null;
    token = token.next ?? undefined
  ) {
    size += token.kind === "Comment" ? commentBytes : tokenBytes
  }
  return size
}
