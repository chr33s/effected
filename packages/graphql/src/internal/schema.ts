/**
 * Builds a graphql-js `GraphQLSchema` from a `GraphQLApi`, mapping the
 * encoded side of each Effect Schema to GraphQL types.
 */
import { Predicate, Schema, SchemaAST } from "effect"
import type { Context } from "effect"
import {
  GraphQLBoolean,
  GraphQLDeferDirective,
  GraphQLEnumType,
  GraphQLFloat,
  GraphQLID,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLInterfaceType,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLStreamDirective,
  GraphQLString,
  GraphQLUnionType,
  isEnumType,
  isInterfaceType,
  isObjectType,
  isScalarType,
  isUnionType,
  specifiedDirectives,
  validateSchema,
  valueFromASTUntyped
} from "graphql"
import type {
  GraphQLFieldConfig,
  GraphQLFieldConfigArgumentMap,
  GraphQLFieldConfigMap,
  GraphQLFieldResolver,
  GraphQLInputType,
  GraphQLLeafType,
  GraphQLNamedType,
  GraphQLNullableInputType,
  GraphQLNullableOutputType,
  GraphQLOutputType
} from "graphql"
import type { Any as AnyApi } from "../GraphQLApi.ts"
import type { AnyService } from "../GraphQLApiMiddleware.ts"
import type { Any as AnyField } from "../GraphQLField.ts"
import type { Any as AnyObject } from "../GraphQLObject.ts"
import type { Annotation as ScalarAnnotation } from "../GraphQLScalar.ts"
import { annotationKey as scalarKey } from "../GraphQLScalar.ts"
import type { Request } from "../GraphQLServerRequest.ts"

/** The `contextValue` the server passes to graphql-js. */
export interface ExecutionContextValue {
  /** The fiber context of the operation, including middleware services. */
  readonly context: Context.Context<never>
  readonly request: Request
  readonly signal: AbortSignal
}

/** The resolver functions the server attaches to a handled field. */
export interface FieldResolvers {
  readonly resolve?: GraphQLFieldResolver<unknown, ExecutionContextValue> | undefined
  readonly subscribe?: GraphQLFieldResolver<unknown, ExecutionContextValue> | undefined
}

/**
 * Builds the resolvers of `field`, whose handler belongs to `owner`: the
 * object or root that declares it, or the interface it is inherited from.
 */
export type MakeResolvers = (owner: AnyObject, field: AnyField) => FieldResolvers

export interface BuildOptions {
  /** Add the `@defer` and `@stream` directives. */
  readonly incremental: boolean
}

interface Property {
  readonly name: string
  readonly type: SchemaAST.AST
}

interface Nullable {
  readonly members: ReadonlyArray<SchemaAST.AST>
  readonly nullable: boolean
  readonly acceptsNull: boolean
}

interface Candidate {
  readonly type: GraphQLObjectType
  readonly is: (u: unknown) => boolean
}

const enumName = /^[_A-Za-z][_0-9A-Za-z]*$/

const isNullish = (ast: SchemaAST.AST): boolean =>
  SchemaAST.isNull(ast) || SchemaAST.isUndefined(ast) || SchemaAST.isVoid(ast)

/** Follows transformations to the encoded node. */
const encodedNode = (ast: SchemaAST.AST): SchemaAST.AST => {
  let current = ast
  let link = current.encoding?.at(-1)
  while (link !== undefined) {
    current = link.to
    link = current.encoding?.at(-1)
  }
  return current
}

const scalarAnnotation = (ast: SchemaAST.AST): ScalarAnnotation | undefined =>
  SchemaAST.resolveAt<ScalarAnnotation>(scalarKey)(ast)

const isIntCheck = Schema.is(
  Schema.Struct({
    annotations: Schema.Struct({
      representation: Schema.Struct({ id: Schema.Literal("effect/schema/isInt") })
    })
  })
)
const isBetweenCheck = Schema.is(
  Schema.Struct({
    annotations: Schema.Struct({
      representation: Schema.Struct({
        id: Schema.Literal("effect/schema/isBetween"),
        payload: Schema.Struct({ minimum: Schema.Finite, maximum: Schema.Finite })
      })
    })
  })
)
const isCheckGroup = Schema.is(Schema.Struct({ checks: Schema.Array(Schema.Unknown) }))

const flattenChecks = (checks: ReadonlyArray<unknown> | undefined): ReadonlyArray<unknown> =>
  (checks ?? []).flatMap((check) => (isCheckGroup(check) ? flattenChecks(check.checks) : [check]))

const int32 = { minimum: -(2 ** 31), maximum: 2 ** 31 - 1 }

// GraphQL `Int` is 32-bit: only integers checked to that range map to it.
const isInt32 = (checks: ReadonlyArray<unknown>): boolean =>
  checks.some(isIntCheck) &&
  checks.some(
    (check) =>
      isBetweenCheck(check) &&
      check.annotations.representation.payload.minimum >= int32.minimum &&
      check.annotations.representation.payload.maximum <= int32.maximum
  )

/**
 * Splits `A | null | undefined` into its non-null members. A union without
 * nullish members stays one member, so its name and enum values are kept.
 */
const splitNullable = (ast: SchemaAST.AST): Nullable => {
  if (SchemaAST.isSuspend(ast)) {
    return splitNullable(ast.thunk())
  }
  if (SchemaAST.isUnknown(ast) || SchemaAST.isAny(ast)) {
    return { members: [ast], nullable: true, acceptsNull: true }
  }
  if (!SchemaAST.isUnion(ast)) {
    const encoded = encodedNode(ast)
    if (encoded !== ast) {
      const inner = splitNullable(encoded)
      if (inner.nullable) {
        return inner
      }
    }
    return { members: [ast], nullable: isNullish(ast), acceptsNull: SchemaAST.isNull(ast) }
  }
  const members: Array<SchemaAST.AST> = []
  let nullable = false
  let acceptsNull = false
  for (const member of ast.types) {
    if (isNullish(member)) {
      nullable = true
      acceptsNull ||= SchemaAST.isNull(member)
      continue
    }
    const inner = splitNullable(member)
    if (inner.nullable) {
      nullable = true
      acceptsNull ||= inner.acceptsNull
      members.push(...inner.members)
    } else {
      members.push(member)
    }
  }
  return nullable
    ? { members, nullable, acceptsNull }
    : { members: [ast], nullable: false, acceptsNull: false }
}

const nameOf = (
  ast: SchemaAST.AST,
  registered: ReadonlyMap<SchemaAST.AST, string>
): string | undefined => {
  let current: SchemaAST.AST | undefined = ast
  while (current !== undefined) {
    const name = registered.get(current) ?? SchemaAST.resolveIdentifier(current)
    if (name !== undefined) {
      return name
    }
    current = current.encoding?.at(-1)?.to
  }
  return undefined
}

const propertiesOf = (ast: SchemaAST.AST): ReadonlyArray<Property> => {
  const node = encodedNode(ast)
  if (!SchemaAST.isObjects(node)) {
    return []
  }
  const properties: Array<Property> = []
  for (const property of node.propertySignatures) {
    if (Predicate.isString(property.name)) {
      properties.push({ name: property.name, type: property.type })
    }
  }
  return properties
}

const isOptional = (ast: SchemaAST.AST): boolean => {
  let current: SchemaAST.AST | undefined = ast
  while (current !== undefined) {
    if (current.context?.isOptional === true) {
      return true
    }
    current = current.encoding?.at(-1)?.to
  }
  return false
}

const stringLiterals = (types: ReadonlyArray<SchemaAST.AST>): ReadonlyArray<string> | undefined => {
  const values: Array<string> = []
  for (const type of types) {
    if (!SchemaAST.isLiteral(type) || !Predicate.isString(type.literal)) {
      return undefined
    }
    values.push(type.literal)
  }
  return values.length > 0 ? values : undefined
}

const listElement = (ast: SchemaAST.Arrays, where: string): SchemaAST.AST => {
  const element = ast.rest[0] ?? ast.elements[0]
  if (element === undefined) {
    throw new Error(`GraphQLBuilder: ${where} is an empty tuple`)
  }
  return element
}

const builtinScalars = new Map<string, GraphQLScalarType>([
  ["ID", GraphQLID],
  ["String", GraphQLString],
  ["Int", GraphQLInt],
  ["Float", GraphQLFloat],
  ["Boolean", GraphQLBoolean]
])

const literalScalar = (literal: SchemaAST.LiteralValue): GraphQLScalarType | undefined => {
  if (Predicate.isString(literal)) {
    return GraphQLString
  }
  if (Predicate.isNumber(literal)) {
    return Number.isInteger(literal) && literal >= int32.minimum && literal <= int32.maximum
      ? GraphQLInt
      : GraphQLFloat
  }
  if (Predicate.isBoolean(literal)) {
    return GraphQLBoolean
  }
  return undefined
}

const isTypenamed = Schema.is(Schema.Struct({ __typename: Schema.String }))
const isTagged = Schema.is(Schema.Struct({ _tag: Schema.String }))

// Prefer an explicit `__typename` or `_tag`, then the first candidate whose
// encoded Schema matches.
const resolveTypeAmong =
  (candidates: () => ReadonlyArray<Candidate>) =>
  (value: unknown): string | undefined => {
    const all = candidates()
    for (const tag of [
      isTypenamed(value) ? value.__typename : undefined,
      isTagged(value) ? value._tag : undefined
    ]) {
      if (tag !== undefined && all.some((c) => c.type.name === tag)) {
        return tag
      }
    }
    return all.find((c) => c.is(value))?.type.name
  }

const groupByName = (objects: ReadonlyArray<AnyObject>): Map<string, Array<AnyObject>> => {
  const groups = new Map<string, Array<AnyObject>>()
  for (const object of objects) {
    const list = groups.get(object.name) ?? []
    list.push(object)
    groups.set(object.name, list)
  }
  return groups
}

/**
 * `add` and `middleware` return copies, so the interface added to an API and
 * the one an object implements can differ. Which copy's middleware should run
 * is then ambiguous, and picking one could drop an authorization check.
 */
const checkCopies = (copies: ReadonlyArray<AnyObject>): void => {
  const chains = new Map<string, ReadonlyArray<AnyService>>()
  for (const copy of copies) {
    for (const field of Object.values(copy.fields)) {
      const chain = [...copy.middlewares, ...field.middlewares]
      const other = chains.get(field.name) ?? chain
      if (other.length !== chain.length || other.some((tag, i) => tag !== chain[i])) {
        throw new Error(
          `GraphQLBuilder: "${copy.name}.${field.name}" has different middleware in two copies of the interface "${copy.name}". Use the same value in GraphQLApi.add and in \`implements\``
        )
      }
      chains.set(field.name, chain)
    }
  }
}

export const build = (
  api: AnyApi,
  makeResolvers: MakeResolvers,
  options: BuildOptions
): GraphQLSchema => {
  const all: Array<AnyObject> = [...api.objects]
  for (const object of api.objects) {
    all.push(...object.interfaces)
  }
  const roots = groupByName(all.filter((o) => o.kind !== "Object" && o.kind !== "Interface"))
  const objectTypes = groupByName(all.filter((o) => o.kind === "Object"))
  const interfaceTypes = groupByName(all.filter((o) => o.kind === "Interface"))
  for (const owners of interfaceTypes.values()) {
    checkCopies(owners)
  }
  const registered = new Map<SchemaAST.AST, string>()
  for (const object of all) {
    if (object.schema !== undefined) {
      registered.set(object.schema.ast, object.name)
    }
  }

  const named = new Map<string, GraphQLNamedType>()
  const inputs = new Map<
    string,
    { readonly type: GraphQLInputObjectType; readonly ast: SchemaAST.AST }
  >()

  const scalar = (annotation: ScalarAnnotation): GraphQLScalarType => {
    const builtin = builtinScalars.get(annotation.name)
    if (builtin !== undefined) {
      return builtin
    }
    const existing = named.get(annotation.name)
    if (isScalarType(existing)) {
      return existing
    }
    if (existing !== undefined) {
      throw new Error(
        `GraphQLBuilder: the name "${annotation.name}" is used by two different GraphQL types`
      )
    }
    const created = new GraphQLScalarType({
      name: annotation.name,
      description: annotation.description,
      specifiedByURL: annotation.specifiedByURL,
      // Values are already encoded by the field's Schema, and decoded by the
      // argument Schema after coercion.
      coerceOutputValue: (value) => value,
      coerceInputValue: (value) => value,
      coerceInputLiteral: (node) => valueFromASTUntyped(node)
    })
    named.set(annotation.name, created)
    return created
  }

  const json = () => scalar({ name: "JSON", description: "Any JSON value" })

  const enumType = (
    name: string,
    ast: SchemaAST.AST,
    values: ReadonlyArray<string>
  ): GraphQLEnumType => {
    const existing = named.get(name)
    if (isEnumType(existing)) {
      return existing
    }
    if (existing !== undefined) {
      throw new Error(`GraphQLBuilder: the name "${name}" is used by two different GraphQL types`)
    }
    const created = new GraphQLEnumType({
      name,
      description: SchemaAST.resolveDescription(ast),
      values: Object.fromEntries(values.map((value) => [value, { value }]))
    })
    named.set(name, created)
    return created
  }

  const literalsType = (
    ast: SchemaAST.AST,
    name: string | undefined,
    values: ReadonlyArray<string>
  ) =>
    name !== undefined && values.every((v) => enumName.test(v))
      ? enumType(name, ast, values)
      : GraphQLString

  // Leaf types shared by input and output positions, or undefined for
  // objects, unions and lists.
  const leaf = (
    ast: SchemaAST.AST,
    name: string | undefined,
    where: string
  ): GraphQLLeafType | undefined => {
    const annotation = scalarAnnotation(ast) ?? scalarAnnotation(encodedNode(ast))
    if (annotation !== undefined) {
      return scalar(annotation)
    }
    const node = encodedNode(ast)
    if (SchemaAST.isString(node) || SchemaAST.isTemplateLiteral(node)) {
      return GraphQLString
    }
    if (SchemaAST.isNumber(node)) {
      return isInt32([...flattenChecks(node.checks), ...flattenChecks(ast.checks)])
        ? GraphQLInt
        : GraphQLFloat
    }
    if (SchemaAST.isBoolean(node)) {
      return GraphQLBoolean
    }
    if (SchemaAST.isLiteral(node)) {
      return literalScalar(node.literal)
    }
    if (SchemaAST.isEnum(node)) {
      const values = node.enums.map(([, value]) => value)
      if (values.every(Predicate.isString)) {
        return literalsType(node, name, values)
      }
      return values.every(Predicate.isNumber) ? GraphQLFloat : json()
    }
    if (SchemaAST.isUnion(node)) {
      const values = stringLiterals(node.types.filter((t) => !isNullish(t)))
      return values === undefined ? undefined : literalsType(node, name, values)
    }
    if (
      SchemaAST.isUnknown(node) ||
      SchemaAST.isAny(node) ||
      SchemaAST.isObjectKeyword(node) ||
      SchemaAST.isDeclaration(node)
    ) {
      return json()
    }
    if (SchemaAST.isObjects(node)) {
      return node.propertySignatures.length === 0 && node.indexSignatures.length > 0
        ? json()
        : undefined
    }
    if (SchemaAST.isArrays(node) || SchemaAST.isSuspend(node)) {
      return undefined
    }
    throw new Error(`GraphQLBuilder: ${where} has a Schema (${node._tag}) with no GraphQL type`)
  }

  // Output types --------------------------------------------------------------

  const output = (ast: SchemaAST.AST, where: string, optional = false): GraphQLOutputType => {
    const { members, nullable } = splitNullable(ast)
    const annotation = scalarAnnotation(ast)
    const [only] = members
    const inner: GraphQLNullableOutputType =
      annotation !== undefined
        ? scalar(annotation)
        : members.length === 1 && only !== undefined
          ? outputNamed(only, where)
          : (leaf(ast, nameOf(ast, registered), where) ?? unionType(ast, members, where))
    return nullable || optional ? inner : new GraphQLNonNull(inner)
  }

  const outputNamed = (ast: SchemaAST.AST, where: string): GraphQLNullableOutputType => {
    if (SchemaAST.isSuspend(ast)) {
      return outputNamed(ast.thunk(), where)
    }
    const name = nameOf(ast, registered)
    const node = encodedNode(ast)
    // An interface's own Schema, or a union of its implementations.
    if (name !== undefined && (SchemaAST.isObjects(node) || SchemaAST.isUnion(node))) {
      const schema = interfaceTypes.get(name)?.find((i) => i.schema !== undefined)?.schema
      if (schema !== undefined) {
        return interfaceType(name, schema.ast)
      }
    }
    const leafType = leaf(ast, name, where)
    if (leafType !== undefined) {
      return leafType
    }
    if (SchemaAST.isSuspend(node)) {
      return outputNamed(node.thunk(), where)
    }
    if (SchemaAST.isArrays(node)) {
      return new GraphQLList(output(listElement(node, where), where))
    }
    if (SchemaAST.isObjects(node)) {
      return objectType(ast, name, where)
    }
    if (SchemaAST.isUnion(node)) {
      return unionType(ast, node.types, where)
    }
    throw new Error(`GraphQLBuilder: ${where} has a Schema (${node._tag}) with no GraphQL type`)
  }

  const schemaFields = (
    ast: SchemaAST.AST,
    name: string
  ): GraphQLFieldConfigMap<unknown, ExecutionContextValue> => {
    const fields: GraphQLFieldConfigMap<unknown, ExecutionContextValue> = {}
    for (const property of propertiesOf(ast)) {
      fields[property.name] = {
        type: output(property.type, `${name}.${property.name}`, isOptional(property.type)),
        description: SchemaAST.resolveDescription(property.type)
      }
    }
    return fields
  }

  const handledFields = (
    owners: ReadonlyArray<AnyObject>,
    fields: GraphQLFieldConfigMap<unknown, ExecutionContextValue>
  ) => {
    for (const owner of owners) {
      for (const field of Object.values(owner.fields)) {
        fields[field.name] = fieldConfig(owner, field)
      }
    }
    return fields
  }

  const implementers = new Map<string, ReadonlyArray<Candidate>>()
  const implementersOf = (name: string): ReadonlyArray<Candidate> => {
    const cached = implementers.get(name)
    if (cached !== undefined) {
      return cached
    }
    const candidates: Array<Candidate> = []
    for (const [objectName, objects] of objectTypes) {
      const schema = objects.find((o) => o.schema !== undefined)?.schema
      if (schema !== undefined && objects.some((o) => o.interfaces.some((i) => i.name === name))) {
        candidates.push({
          type: objectType(schema.ast, objectName, objectName),
          is: Schema.is(Schema.make(SchemaAST.toEncoded(schema.ast)))
        })
      }
    }
    implementers.set(name, candidates)
    return candidates
  }

  const interfaceType = (name: string, ast: SchemaAST.AST): GraphQLInterfaceType => {
    const existing = named.get(name)
    if (isInterfaceType(existing)) {
      return existing
    }
    if (existing !== undefined) {
      throw new Error(`GraphQLBuilder: the name "${name}" is used by two different GraphQL types`)
    }
    const owners = interfaceTypes.get(name) ?? []
    const created: GraphQLInterfaceType = new GraphQLInterfaceType({
      name,
      description:
        owners.find((o) => o.description !== undefined)?.description ??
        SchemaAST.resolveDescription(ast),
      fields: () => handledFields(owners, schemaFields(ast, name)),
      resolveType: resolveTypeAmong(() => implementersOf(name))
    })
    named.set(name, created)
    return created
  }

  const objectType = (
    ast: SchemaAST.AST,
    name: string | undefined,
    where: string
  ): GraphQLObjectType => {
    if (name === undefined) {
      throw new Error(
        `GraphQLBuilder: ${where} is an object without a name. Annotate it with an identifier, use Schema.Class, or add it with GraphQLObject.make`
      )
    }
    const existing = named.get(name)
    if (isObjectType(existing)) {
      return existing
    }
    if (existing !== undefined) {
      throw new Error(`GraphQLBuilder: the name "${name}" is used by two different GraphQL types`)
    }
    const owners = objectTypes.get(name) ?? []
    const implemented = [...new Set(owners.flatMap((o) => o.interfaces.map((i) => i.name)))]
    const created = new GraphQLObjectType<unknown, ExecutionContextValue>({
      name,
      description:
        owners.find((o) => o.description !== undefined)?.description ??
        SchemaAST.resolveDescription(ast),
      interfaces: () =>
        implemented.flatMap((interfaceName) => {
          const schema = interfaceTypes
            .get(interfaceName)
            ?.find((i) => i.schema !== undefined)?.schema
          return schema === undefined ? [] : [interfaceType(interfaceName, schema.ast)]
        }),
      fields: () => {
        const fields = schemaFields(ast, name)
        // Fields an interface resolves, unless the object resolves them itself.
        for (const interfaceName of implemented) {
          handledFields(interfaceTypes.get(interfaceName) ?? [], fields)
        }
        return handledFields(owners, fields)
      }
    })
    named.set(name, created)
    return created
  }

  const unionType = (
    ast: SchemaAST.AST,
    members: ReadonlyArray<SchemaAST.AST>,
    where: string
  ): GraphQLUnionType => {
    const name = nameOf(ast, registered)
    if (name === undefined) {
      throw new Error(
        `GraphQLBuilder: ${where} is a union without a name. Annotate it with an identifier`
      )
    }
    const existing = named.get(name)
    if (isUnionType(existing)) {
      return existing
    }
    if (existing !== undefined) {
      throw new Error(`GraphQLBuilder: the name "${name}" is used by two different GraphQL types`)
    }
    const candidates = members.map((member) => {
      const type = outputNamed(member, where)
      if (!isObjectType(type)) {
        throw new Error(`GraphQLBuilder: every member of the union ${name} must be an object type`)
      }
      return { type, is: Schema.is(Schema.make(SchemaAST.toEncoded(member))) }
    })
    const created = new GraphQLUnionType({
      name,
      description: SchemaAST.resolveDescription(ast),
      types: () => candidates.map((c) => c.type),
      resolveType: resolveTypeAmong(() => candidates)
    })
    named.set(name, created)
    return created
  }

  // Input types ---------------------------------------------------------------

  const input = (ast: SchemaAST.AST, where: string, optional = false): GraphQLInputType => {
    const { members, nullable } = splitNullable(ast)
    const annotation = scalarAnnotation(ast)
    const [only] = members
    let inner: GraphQLNullableInputType
    if (annotation !== undefined) {
      inner = scalar(annotation)
    } else if (members.length === 1 && only !== undefined) {
      inner = inputNamed(only, where)
    } else {
      const leafType = leaf(ast, nameOf(ast, registered), where)
      if (leafType === undefined) {
        throw new Error(
          `GraphQLBuilder: ${where} is an input union, which GraphQL does not support`
        )
      }
      inner = leafType
    }
    return nullable || optional ? inner : new GraphQLNonNull(inner)
  }

  const inputNamed = (ast: SchemaAST.AST, where: string): GraphQLNullableInputType => {
    if (SchemaAST.isSuspend(ast)) {
      return inputNamed(ast.thunk(), where)
    }
    const name = nameOf(ast, registered)
    const leafType = leaf(ast, name, where)
    if (leafType !== undefined) {
      return leafType
    }
    const node = encodedNode(ast)
    if (SchemaAST.isSuspend(node)) {
      return inputNamed(node.thunk(), where)
    }
    if (SchemaAST.isArrays(node)) {
      return new GraphQLList(input(listElement(node, where), where))
    }
    if (!SchemaAST.isObjects(node)) {
      throw new Error(
        `GraphQLBuilder: ${where} has a Schema (${node._tag}) with no GraphQL input type`
      )
    }
    if (name === undefined) {
      throw new Error(
        `GraphQLBuilder: ${where} is an input object without a name. Annotate it with an identifier`
      )
    }
    const inputName = name.endsWith("Input") ? name : `${name}Input`
    const existing = inputs.get(inputName)
    if (existing !== undefined) {
      if (existing.ast !== ast) {
        throw new Error(
          `GraphQLBuilder: the input name "${inputName}" is used by two different Schemas`
        )
      }
      return existing.type
    }
    const created = new GraphQLInputObjectType({
      name: inputName,
      description: SchemaAST.resolveDescription(ast),
      fields: () =>
        Object.fromEntries(
          propertiesOf(ast).map((property) => [
            property.name,
            {
              type: input(
                property.type,
                `${inputName}.${property.name}`,
                isOptional(property.type)
              ),
              description: SchemaAST.resolveDescription(property.type)
            }
          ])
        )
    })
    inputs.set(inputName, { type: created, ast })
    return created
  }

  // Fields --------------------------------------------------------------------

  const fieldConfig = (
    owner: AnyObject,
    field: AnyField
  ): GraphQLFieldConfig<unknown, ExecutionContextValue> => {
    const where = `${owner.name}.${field.name}`
    const args: GraphQLFieldConfigArgumentMap = {}
    for (const property of propertiesOf(field.args.ast)) {
      args[property.name] = {
        type: input(property.type, `${where}(${property.name})`, isOptional(property.type)),
        description: SchemaAST.resolveDescription(property.type)
      }
    }
    const success = output(field.success.ast, where)
    return {
      // A streaming field outside the Subscription root is a list of its elements.
      type:
        field.stream && owner.kind !== "Subscription"
          ? new GraphQLNonNull(new GraphQLList(success))
          : success,
      args,
      description: field.description,
      deprecationReason: field.deprecationReason,
      ...makeResolvers(owner, field)
    }
  }

  const rootType = (name: string): GraphQLObjectType | undefined => {
    const owners = roots.get(name)
    if (owners === undefined) {
      return undefined
    }
    return new GraphQLObjectType<unknown, ExecutionContextValue>({
      name,
      description: owners.find((t) => t.description !== undefined)?.description,
      fields: () => handledFields(owners, {})
    })
  }

  const query = rootType("Query")
  if (query === undefined) {
    throw new Error("GraphQLBuilder: an API needs fields on GraphQLObject.Query")
  }
  const extra: Array<GraphQLNamedType> = []
  for (const [name, owners] of interfaceTypes) {
    const schema = owners.find((t) => t.schema !== undefined)?.schema
    if (schema !== undefined) {
      extra.push(interfaceType(name, schema.ast))
    }
  }
  for (const [name, owners] of objectTypes) {
    const schema = owners.find((t) => t.schema !== undefined)?.schema
    if (schema !== undefined) {
      extra.push(objectType(schema.ast, name, name))
    }
  }
  const schema = new GraphQLSchema({
    query,
    mutation: rootType("Mutation"),
    subscription: rootType("Subscription"),
    types: extra,
    directives: options.incremental
      ? [...specifiedDirectives, GraphQLDeferDirective, GraphQLStreamDirective]
      : specifiedDirectives
  })
  const errors = validateSchema(schema)
  if (errors.length > 0) {
    throw new Error(`GraphQLBuilder: invalid schema: ${errors.map((e) => e.message).join("; ")}`)
  }
  return schema
}

const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown))

/**
 * Removes `null` values that a Schema does not accept, so a nullable GraphQL
 * argument that maps to `Schema.optional` decodes. Works on the encoded side.
 */
export const stripNulls = <A>(ast: SchemaAST.AST, value: A): A => {
  if (value === null || value === undefined) {
    return value
  }
  const node = encodedNode(ast)
  if (SchemaAST.isSuspend(node)) {
    return stripNulls(node.thunk(), value)
  }
  if (SchemaAST.isUnion(node)) {
    // A union without nullish members is its own only member.
    const [only, ...rest] = splitNullable(node).members
    return only !== undefined && only !== node && rest.length === 0
      ? stripNulls(only, value)
      : value
  }
  if (SchemaAST.isArrays(node) && Array.isArray(value)) {
    const element = node.rest[0] ?? node.elements[0]
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- an array maps to an array of the same element type
    return element === undefined ? value : (value.map((v: unknown) => stripNulls(element, v)) as A)
  }
  if (SchemaAST.isObjects(node) && isRecord(value)) {
    const properties = new Map(node.propertySignatures.map((p) => [p.name, p.type]))
    const rest = node.indexSignatures[0]?.type
    const out: Array<readonly [string, unknown]> = []
    // Keys of index signatures (records, struct rests) are kept as they are.
    for (const [key, v] of Object.entries(value)) {
      const type = properties.get(key) ?? rest
      if (type === undefined) {
        continue
      }
      if (v === null && properties.has(key) && !splitNullable(type).acceptsNull) {
        continue
      }
      out.push([key, stripNulls(type, v)])
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the same object, without some `null` properties
    return Object.fromEntries(out) as A
  }
  return value
}
