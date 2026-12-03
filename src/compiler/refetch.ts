import {
  Kind,
  getNullableType,
  isAbstractType,
  isInterfaceType,
  isListType,
  isObjectType,
  parse,
  type DocumentNode,
  type FragmentDefinitionNode,
  type GraphQLSchema,
} from "graphql"
import type { FragmentArtifact } from "../artifact.js"
import { declaredArguments } from "./fragment-arguments.js"
import { CompileError, type CompileOptions, type CompileResult, type NestedCompiler } from "./types.js"

/**
 * A fragment marked `@refetchable` gets a query that reads it again through the router's
 * `node(NodeId)` lookup: `query <Fragment>Refetch($NodeId: ID!) { node(NodeId: $NodeId) { ...F } }`.
 * Where the schema also has `nodes(NodeIds)`, it gets `<Fragment>RefetchNodes`, which reads several
 * records in one request. The fragment's type must implement `Node`, and the fragment can't use
 * operation variables.
 */
export function compileRefetch(
  schema: GraphQLSchema,
  fragments: Readonly<Record<string, FragmentArtifact>>,
  fragmentNodes: ReadonlyMap<string, FragmentDefinitionNode>,
  operationNames: ReadonlySet<string>,
  options: CompileOptions,
  compileNested: NestedCompiler
): Record<string, FragmentArtifact> {
  const result: Record<string, FragmentArtifact> = {}
  const problems: string[] = []
  const queryNames = new Set<string>()
  for (const [name, node] of fragmentNodes) {
    const directive = (node.directives ?? []).find((entry) => entry.name.value === "refetchable")
    if (!directive) continue
    if (declaredArguments(node)) {
      problems.push(`Fragment ${name} is @refetchable and declares arguments, but its refetch query can't know the values each spread passed. ` +
        `Make a fragment without arguments @refetchable, or read the route query again (refetchQueries)`)
      continue
    }
    const nameArg = directive.arguments?.find((arg) => arg.name.value === "queryName")
    const queryName = nameArg?.value.kind === Kind.STRING ? nameArg.value.value : `${name}Refetch`
    const nodeField = schema.getQueryType()?.getFields()["node"]
    const nodeInterface = schema.getType("Node")
    const type = schema.getType(fragments[name]!.typeCondition)
    if (!nodeField || !nodeField.args.some((arg) => arg.name === "NodeId") || !nodeInterface || !isInterfaceType(nodeInterface)) {
      problems.push(`Fragment ${name} is @refetchable, but the schema has no node(NodeId) lookup`)
      continue
    }
    const implementsNode =
      type === nodeInterface ||
      (type && isObjectType(type) && type.getInterfaces().includes(nodeInterface)) ||
      (type && isAbstractType(type) && schema.getPossibleTypes(type).every((entry) => entry.getInterfaces().includes(nodeInterface)))
    if (!implementsNode) {
      problems.push(`Fragment ${name} is @refetchable, but ${type?.name ?? "its type"} does not implement Node`)
      continue
    }
    if (operationNames.has(queryName) || queryNames.has(queryName)) {
      problems.push(`Fragment ${name}'s refetch query ${queryName} has the name of another operation`)
      continue
    }
    queryNames.add(queryName)
    const text = `query ${queryName}($NodeId: ID!) { node(NodeId: $NodeId) { ...${name} } }`
    // `nodes(NodeIds: [ID!]!): [Node]!`, hosted by graphql-orm-router from 0.8.0, reads several records in one request.
    const nodesField = schema.getQueryType()?.getFields()["nodes"]
    const nodeIdsArg = nodesField?.args.find((arg) => arg.name === "NodeIds")
    const nodesName = `${queryName}Nodes`
    const batched = nodesField && nodeIdsArg && isListType(getNullableType(nodeIdsArg.type)) && isListType(getNullableType(nodesField.type))
    if (batched && (operationNames.has(nodesName) || queryNames.has(nodesName))) {
      problems.push(`Fragment ${name}'s batched refetch query ${nodesName} has the name of another operation; rename it with @refetchable(queryName: "...")`)
      continue
    }
    if (batched) queryNames.add(nodesName)
    const nodesText = batched ? `query ${nodesName}($NodeIds: ${String(nodeIdsArg.type)}) { nodes(NodeIds: $NodeIds) { ...${name} } }` : ""
    const document: DocumentNode = {
      kind: Kind.DOCUMENT,
      definitions: [...parse(text).definitions, ...(batched ? parse(nodesText).definitions : []), ...fragmentNodes.values()],
    }
    let compiled: CompileResult
    try {
      compiled = compileNested(schema, [document], options)
    } catch (error) {
      const detail = error instanceof CompileError ? error.problems.join("; ") : String(error)
      problems.push(`Fragment ${name} can't be @refetchable (a refetchable fragment can't use operation variables): ${detail}`)
      continue
    }
    result[name] = { ...fragments[name]!, refetch: compiled.operations[queryName]!, ...(batched ? { refetchNodes: compiled.operations[nodesName]! } : {}) }
  }
  if (problems.length) throw new CompileError(problems)
  return result
}
