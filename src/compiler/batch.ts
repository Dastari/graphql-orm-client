import {
  Kind,
  getNamedType,
  isInputObjectType,
  isListType,
  isNonNullType,
  isObjectType,
  parse,
  print,
  visit,
  type FieldNode,
  type FragmentDefinitionNode,
  type GraphQLCompositeType,
  type GraphQLSchema,
} from "graphql"
import type { BatchSpec, FragmentArtifact, LinkSelection, OperationArtifact, Selection } from "../artifact.js"
import { clientMetadataIndex, hasDirective, isPlural, keyFieldsOf, usedFragments } from "./schema-info.js"
import { CompileError, type ClientMetadataRelationship, type CompileOptions, type NestedCompiler } from "./types.js"

function relationshipMeta(parentName: string, fieldName: string, options: CompileOptions): ClientMetadataRelationship | undefined {
  return options.clientMetadata
    ? clientMetadataIndex(options.clientMetadata).get(parentName)?.relationships?.find((rel) => rel.field_name === fieldName)
    : undefined
}

/** Resolve the foreign key of a `@batch` field, from its literal argument or `clientMetadata`. */
export function batchForeignKey(parentName: string, node: FieldNode, options: CompileOptions): string | undefined {
  const directive = node.directives?.find((d) => d.name.value === "batch")
  if (!directive) return undefined
  const explicit = directive.arguments?.find((a) => a.name.value === "foreignKey")?.value
  if (explicit?.kind === Kind.STRING) return explicit.value
  const mapping = relationshipMeta(parentName, node.name.value, options)?.key_mapping
  if (mapping?.mode === "batchable" && mapping.target_filterable && mapping.source_fields.length === 1 && mapping.target_fields.length === 1) {
    return mapping.source_fields[0]
  }
  return undefined
}

export function batchSpec(
  schema: GraphQLSchema,
  parent: GraphQLCompositeType,
  node: FieldNode,
  target: GraphQLCompositeType,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  options: CompileOptions,
  compileNested: NestedCompiler
): BatchSpec | undefined {
  const directive = node.directives?.find(d => d.name.value === "batch")
  if (!directive) return
  const fail = (why: string): never => { throw new CompileError([`${parent.name}.${node.name.value}: @batch ${why}`]) }
  const rel = relationshipMeta(parent.name, node.name.value, options)
  let derivedForeignKey: string | undefined
  let derivedKey: string | undefined
  if (rel) {
    const mapping = rel.key_mapping
    if (mapping.mode === "not_batchable") return fail(`is not batchable according to clientMetadata${mapping.reason ? `: ${mapping.reason}` : ""}`)
    if (mapping.mode === "no_exposed_key") return fail("has no exposed key according to clientMetadata (no_exposed_key)")
    if (!mapping.target_filterable) return fail("target key is not filterable according to clientMetadata (target_filterable: false)")
    if (mapping.source_fields.length === 1 && mapping.target_fields.length === 1) {
      derivedForeignKey = mapping.source_fields[0]
      derivedKey = mapping.target_fields[0]
    }
  }
  const arg = (name: string, fallback?: string): string => {
    const found = directive.arguments?.find(a => a.name.value === name)
    if (!found) return fallback ?? fail(`requires literal ${name}`)
    return found.value.kind === Kind.STRING ? found.value.value : fail(`requires literal ${name}`)
  }
  const foreignKey = arg("foreignKey", derivedForeignKey), root = arg("root"), key = arg("key", derivedKey)
  const limitNode = directive.arguments?.find(a => a.name.value === "limit")?.value
  const limit = limitNode?.kind === Kind.INT ? Number(limitNode.value) : 100
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail("limit must be 1–100")
  if (!isObjectType(parent) || !isObjectType(target)) return fail("requires concrete parent and target types")
  const relation = parent.getFields()[node.name.value]!
  if (isPlural(relation.type) || node.arguments?.length || node.directives?.some(d => d.name.value !== "batch")) fail("requires an unconditional singular relation without arguments")
  const keys = keyFieldsOf(schema, target.name, options)
  if (keys?.length !== 1 || keys[0] !== key) fail(`${target.name}.${key} must be its complete single-field key`)
  const fk = parent.getFields()[foreignKey], pk = target.getFields()[key]
  if (!fk || !pk || getNamedType(fk.type) !== getNamedType(pk.type) || isPlural(fk.type)) fail(`foreign key ${foreignKey} must have the target key's scalar type`)
  const rootField = schema.getQueryType()?.getFields()[root]
  if (!rootField) return fail(`list root ${root} does not exist`)
  const where = rootField.args.find(a => a.name === "Where"), page = rootField.args.find(a => a.name === "Page")
  const whereType = where && getNamedType(where.type)
  const filter = whereType && isInputObjectType(whereType) && whereType.getFields()[key]
  const filterType = filter && getNamedType(filter.type)
  const inList = filterType && isInputObjectType(filterType) && filterType.getFields().InList
  if (!inList || getNamedType(inList.type) !== getNamedType(pk!.type)) fail(`root ${root} needs Where.${key}.InList with the target key's type`)
  if (!where || !page) return fail(`root ${root} needs Where and Page inputs`)
  const pageType = getNamedType(page.type)
  if (!isInputObjectType(pageType) || !pageType.getFields().Limit || getNamedType(pageType.getFields().Limit!.type).name !== "Int") fail(`root ${root} needs Page.Limit: Int`)
  const listType = inList && (isNonNullType(inList.type) ? inList.type.ofType : inList.type)
  if (!listType || !isListType(listType)) fail(`root ${root} needs an InList list input`)
  const used = usedFragments(node.selectionSet!, fragments)
  if ([...used].some(n => hasDirective(fragments.get(n)!.selectionSet, "batch")) || hasDirective(node.selectionSet!, "batch")) fail("nested batches are not supported")
  const selection = print(node.selectionSet!)
  const sources = [`query Batch_${parent.name}_${node.name.value}($Where: ${where.type}, $Page: ${page.type}) { ${root}(Where: $Where, Page: $Page) { Edges { Node ${selection} } } }`, ...[...used].map(n => print(fragments.get(n)!))]
  let operation: OperationArtifact
  try { operation = compileNested(schema, sources, options).operations[`Batch_${parent.name}_${node.name.value}`]! }
  catch (error) { return fail(error instanceof Error ? error.message : String(error)) }
  // Validation above also checks Edges.Node and Page.Limit against the served schema.
  const rootType = getNamedType(rootField.type)
  const edges = isObjectType(rootType) && rootType.getFields().Edges
  const edge = edges && getNamedType(edges.type)
  const resultNode = edge && isObjectType(edge) && edge.getFields().Node
  if (!resultNode || getNamedType(resultNode.type) !== target) fail(`root ${root} does not return ${target.name}`)
  return { foreignKey, key, operation, limit }
}

/** All batch sites for the same declared root share one build-time projection and cache key. */
export function shareBatches(
  schema: GraphQLSchema,
  operations: Record<string, OperationArtifact>,
  fragments: Record<string, FragmentArtifact>,
  options: CompileOptions,
  compileNested: NestedCompiler
): void {
  const groups = new Map<string, BatchSpec[]>()
  const visited = new Set<Selection>()
  const walk = (selections: readonly Selection[]) => {
    for (const selection of selections) {
      if (visited.has(selection)) continue
      visited.add(selection)
      if (selection.kind === "link" && selection.batch) {
        const spec = selection.batch
        const root = spec.operation.normalization.find((s): s is LinkSelection => s.kind === "link")!
        const key = `${root.fieldName}:${spec.key}`
        const group = groups.get(key) ?? []
        group.push(spec); groups.set(key, group)
      }
      if (selection.kind === "inline" || selection.kind === "link") walk(selection.selections)
    }
  }
  for (const operation of Object.values(operations)) { walk(operation.selections); walk(operation.normalization) }
  for (const fragment of Object.values(fragments)) walk(fragment.selections)
  for (const group of groups.values()) {
    const definitions = group.flatMap(spec => parse(spec.operation.text).definitions)
    const roots = definitions.filter(d => d.kind === Kind.OPERATION_DEFINITION)
    const allNodeSelections = roots.flatMap(root => {
      const connection = root.selectionSet.selections[0] as FieldNode
      const edges = connection.selectionSet!.selections.find(s => s.kind === Kind.FIELD && s.name.value === "Edges") as FieldNode
      const node = edges.selectionSet!.selections.find(s => s.kind === Kind.FIELD && s.name.value === "Node") as FieldNode
      return node.selectionSet!.selections
    })
    const nodeSelections = [...new Map(allNodeSelections.map(node => [print(node), node])).values()]
    const root = roots[0]!
    const connection = root.selectionSet.selections[0] as FieldNode
    const edges = connection.selectionSet!.selections.find(s => s.kind === Kind.FIELD && s.name.value === "Edges") as FieldNode
    const targetNode = edges.selectionSet!.selections.find(s => s.kind === Kind.FIELD && s.name.value === "Node")
    const combined = visit(root, { Field(node) { if (node === targetNode) return { ...node, selectionSet: { kind: Kind.SELECTION_SET, selections: nodeSelections } } } })
    const uniqueFragments = new Map(definitions.filter(d => d.kind === Kind.FRAGMENT_DEFINITION).map(d => [d.name.value, d]))
    const operation = compileNested(schema, [{ kind: Kind.DOCUMENT, definitions: [combined, ...uniqueFragments.values()] }], options).operations[root.name!.value]!
    for (const spec of group) Object.assign(spec, { operation, limit: Math.min(...group.map(s => s.limit)) })
  }
}
