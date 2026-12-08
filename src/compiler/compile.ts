import { createHash } from "node:crypto"
import {
  Kind,
  isObjectType,
  parse,
  print,
  specifiedRules,
  validate,
  visit,
  type DocumentNode,
  type FragmentDefinitionNode,
  type GraphQLCompositeType,
  type GraphQLSchema,
  type OperationDefinitionNode,
  type SelectionSetNode,
} from "graphql"
import type { FragmentArtifact, OperationArtifact } from "../artifact.js"
import type { LifetimePolicy } from "../store/lifetime.js"
import { shareBatches } from "./batch.js"
import { applyFragmentArguments, usesFragmentArguments } from "./fragment-arguments.js"
import {
  applyLiveRereads,
  buildLiveAreas,
  checkLivePolicies,
  compileLive,
  implicitLiveFragments,
  isFragmentLive,
  warnImplicitLiveUnavailable,
} from "./live-plan.js"
import { printStable } from "./print.js"
import { compileRefetch } from "./refetch.js"
import {
  LIFETIME_ENCODINGS,
  clientMetadataIndex,
  clientSchemaOf,
  followsTypes,
  hasDirective,
  listDependencies,
  listTypes,
  pick,
  pollReason,
  reachableTypes,
  stripClientDirectives,
  typeMetadata,
  usedFragments,
} from "./schema-info.js"
import { augmentSelectionSet, booleanDefaults, convert, localsOf, pagedSpecOf } from "./selections.js"
import {
  CompileError,
  matchesPath,
  type CompileOptions,
  type CompileResult,
  type ConditionDefault,
  type ConvertOptions,
  type NestedCompiler,
  type PolicyReporter,
  type ProjectionOptions,
} from "./types.js"

export { CompileError, matchesPath } from "./types.js"
export type {
  ClientMetadataChangedStream,
  ClientMetadataEntity,
  ClientMetadataKeyMapping,
  ClientMetadataLifetime,
  ClientMetadataLifetimeEncoding,
  ClientMetadataRelationship,
  CompileOptions,
  CompileResult,
  GraphqlClientMetadata,
  LiveAreaReport,
  StrictLevel,
  VersionPolicy,
} from "./types.js"
export { keyFieldsOf } from "./schema-info.js"
export { mayLeaveOut } from "./selections.js"

const compileNested: NestedCompiler = (schema, sources, options) => compileDocuments(schema, sources, options, true)

/**
 * Compile GraphQL documents into runtime artifacts. Every document is validated against the
 * schema. `__typename` and key fields are added to each selection on a composite type, so the
 * store can always identify records.
 */
export function compile(
  schema: GraphQLSchema,
  sources: readonly (string | DocumentNode)[],
  options: CompileOptions = {}
): CompileResult {
  return compileDocuments(schema, sources, options, false)
}

/** `nested`: compiling a generated live or refetch operation, which gets no live or refetch artifacts of its own. */
function compileDocuments(
  schema: GraphQLSchema,
  sources: readonly (string | DocumentNode)[],
  rawOptions: CompileOptions,
  nested: boolean
): CompileResult {
  const metaIndex = !nested && rawOptions.clientMetadata !== undefined ? clientMetadataIndex(rawOptions.clientMetadata) : null
  const options: CompileOptions = (() => {
    if (!metaIndex) return rawOptions
    const mergedLifetimes: Record<string, LifetimePolicy> = {}
    for (const entity of metaIndex.values()) {
      if (entity.lifetime) {
        mergedLifetimes[entity.entity_name] = {
          field: entity.lifetime.field,
          format: LIFETIME_ENCODINGS[entity.lifetime.encoding],
        }
      }
    }
    if (rawOptions.lifetimes) Object.assign(mergedLifetimes, rawOptions.lifetimes)
    return Object.keys(mergedLifetimes).length ? { ...rawOptions, lifetimes: mergedLifetimes } : rawOptions
  })()
  const clientSchema = clientSchemaOf(schema)
  const documents = sources.map((source) => (typeof source === "string" ? parse(source) : source))
  const paths = new Map<FragmentDefinitionNode | OperationDefinitionNode, readonly string[]>()
  documents.forEach((document, index) => {
    const source = sources[index]!
    const text = typeof source === "string" ? source : source.loc?.source.body ?? print(source)
    const sourceName = document.loc?.source.name
    const files = options.documentPaths?.[text] ?? [sourceName && sourceName !== "GraphQL request" ? sourceName : `<document ${index + 1}>`]
    for (const node of document.definitions) {
      if (node.kind === Kind.FRAGMENT_DEFINITION || node.kind === Kind.OPERATION_DEFINITION) paths.set(node, files)
    }
  })
  const fragmentNodes = new Map<string, FragmentDefinitionNode>()
  const operationNodes: OperationDefinitionNode[] = []
  const problems: string[] = []

  for (const document of documents) {
    for (const definition of document.definitions) {
      if (definition.kind === Kind.FRAGMENT_DEFINITION) {
        if (fragmentNodes.has(definition.name.value))
          problems.push(`Fragment ${definition.name.value} is defined more than once`)
        fragmentNodes.set(definition.name.value, definition)
      } else if (definition.kind === Kind.OPERATION_DEFINITION) {
        if (!definition.name) problems.push("Every operation needs a name")
        else operationNodes.push(definition)
      }
    }
  }
  const operationNames = new Set<string>()
  for (const operation of operationNodes) {
    const name = operation.name!.value
    if (operationNames.has(name)) problems.push(`Operation ${name} is defined more than once`)
    operationNames.add(name)
  }

  // A fragment with arguments is sent as a copy per argument set, with the values written in: those copies are what's validated
  // and sent. Readers read the fragments as written, and resolve their arguments from each spread.
  let wireOperations: ReadonlyMap<OperationDefinitionNode, OperationDefinitionNode> = new Map()
  let wireFragmentNodes: ReadonlyMap<string, FragmentDefinitionNode> = fragmentNodes
  if (usesFragmentArguments([...operationNodes, ...fragmentNodes.values()])) {
    const applied = applyFragmentArguments(schema, operationNodes, fragmentNodes)
    if (applied.problems.length) throw new CompileError([...problems, ...applied.problems])
    wireOperations = applied.operations
    wireFragmentNodes = applied.fragments
  }
  const wireOf = (operation: OperationDefinitionNode): OperationDefinitionNode => wireOperations.get(operation) ?? operation

  // Validate the whole set as one document so cross-file fragment spreads resolve.
  const combined: DocumentNode = {
    kind: Kind.DOCUMENT,
    definitions: [...operationNodes.map(wireOf), ...wireFragmentNodes.values()],
  }
  const conditionMode = options.conditionalDirectives ?? "evaluate"
  if (conditionMode !== "evaluate" && conditionMode !== "reject" && conditionMode !== "legacy")
    throw new CompileError([`conditionalDirectives must be "evaluate", "reject" or "legacy"`])
  if (conditionMode === "legacy" && !nested)
    (options.onWarning ?? console.warn)(`conditionalDirectives: "legacy" is deprecated and will be removed: @skip and @include are now evaluated with the operation's variables. Remove the setting, regenerate, and treat each conditional field as optional (a conditional spread with hasFragment).`)
  visit(combined, {
    Directive(node) {
      const name = node.name.value
      if ((name === "skip" || name === "include") && conditionMode === "reject")
        problems.push(`@${name} is rejected by conditionalDirectives: "reject". Remove that setting to evaluate it with the operation's variables, or split the route query.`)
    },
  })
  // Fragments may be compiled without an operation that uses them.
  const rules = specifiedRules.filter((rule) => rule.name !== "NoUnusedFragmentsRule")
  for (const error of validate(clientSchema, combined, rules)) problems.push(error.message)
  for (const [name, node] of fragmentNodes) {
    if (hasDirective(node.selectionSet, "paged"))
      problems.push(`Fragment ${name} uses @paged; mark the list field in the operation that shows the pages`)
  }
  if (problems.length) throw new CompileError(problems)

  const policyProblems: string[] = []
  const report: PolicyReporter = (rule, node, message) => {
    const level = options.strict?.[rule] ?? "error"
    const detail = `${node.kind === Kind.FRAGMENT_DEFINITION ? "Fragment" : "Operation"} ${node.name?.value ?? "<anonymous>"} (${paths.get(node)?.join(", ")}): ${message} [strict.${rule}]`
    if (level === "error") policyProblems.push(detail)
    if (level === "warn") (options.onWarning ?? console.warn)(detail)
  }
  if (!nested) for (const node of [...fragmentNodes.values(), ...operationNodes]) {
    const poll = node.directives?.find((d) => d.name.value === "poll")
    if (poll && !pollReason(node)) report("pollWithoutReason", node, '@poll needs a non-empty reason; use @poll(reason: "why polling is needed")')
    if (node.kind === Kind.OPERATION_DEFINITION) {
      const allowed = node.operation === "query" ? options.queryOwners : node.operation === "subscription" ? options.subscriptionPaths : undefined
      if (allowed && paths.get(node)?.some((file) => file.startsWith("<document ") || !allowed.some((glob) => matchesPath(file, glob)))) {
        report(node.operation === "query" ? "queryOwnership" : "rawSubscriptions", node,
          node.operation === "query" ? "query is outside queryOwners; add its file path to queryOwners" : "raw subscription is outside subscriptionPaths; add its path, or use createStream from graphql-orm-client/streams")
      }
    }
  }

  if (options.identityFields !== undefined && options.identityFields !== "selected" && options.identityFields !== "always")
    throw new CompileError([`identityFields must be "selected" or "always"`])
  // What's sent and stored has every identity field added; what data is read through has only those the document selects.
  const readOptions: ProjectionOptions = options.identityFields === "always" ? options : { ...options, readSelection: true }
  const augment = (selectionSet: SelectionSetNode, parent: GraphQLCompositeType): SelectionSetNode =>
    augmentSelectionSet(schema, selectionSet, parent, options)

  // The Boolean defaults each operation declares, and those of every operation that spreads a fragment, for its conditions.
  const operationDefaults = new Map(operationNodes.map((node) => [node, booleanDefaults(node)]))
  const fragmentDefaults = new Map<string, Map<string, ConditionDefault>>()
  for (const node of operationNodes) {
    for (const fragment of usedFragments(node.selectionSet, fragmentNodes)) {
      const merged = fragmentDefaults.get(fragment) ?? new Map<string, ConditionDefault>()
      for (const [variable, value] of operationDefaults.get(node)!) {
        const known = merged.get(variable)
        merged.set(variable, known === undefined || known.value === value.value ? { value: value.value, operations: [...(known?.operations ?? []), ...value.operations] } : { value: "conflict", operations: [...known.operations, ...value.operations] })
      }
      fragmentDefaults.set(fragment, merged)
    }
  }

  const fragments: Record<string, FragmentArtifact> = {}
  // As sent, by name: with fragment arguments, a copy per argument set.
  const augmentedFragments = new Map<string, FragmentDefinitionNode>()
  const readFragments = new Map<string, FragmentDefinitionNode>()
  for (const [name, node] of wireFragmentNodes) {
    const parent = schema.getType(node.typeCondition.name.value) as GraphQLCompositeType
    const augmented: FragmentDefinitionNode = {
      ...node,
      directives: [],
      selectionSet: augment(node.selectionSet, parent),
    }
    augmentedFragments.set(name, augmented)
    readFragments.set(name, readOptions === options ? augmented : { ...augmented, selectionSet: augmentSelectionSet(schema, node.selectionSet, parent, readOptions) })
  }
  for (const [name, node] of fragmentNodes) {
    const parent = schema.getType(node.typeCondition.name.value) as GraphQLCompositeType
    const read = wireFragmentNodes === fragmentNodes ? readFragments.get(name)!.selectionSet : augmentSelectionSet(schema, node.selectionSet, parent, readOptions)
    fragments[name] = {
      kind: "fragment",
      ...(pollReason(node) ? { pollReason: pollReason(node) } : {}),
      name,
      typeCondition: parent.name,
      selections: convert(
        schema,
        read,
        parent,
        fragmentNodes,
        false,
        { ...options, conditionScope: `Fragment ${name}`, conditionDefaults: fragmentDefaults.get(name) ?? new Map(), locals: localsOf(node) } as ConvertOptions,
        compileNested
      ),
      live: isFragmentLive(schema, node, parent, paths, options),
    }
  }

  const metadata = typeMetadata(schema, options)
  // Not an error, so a project whose schema dropped a type keeps building; but an entry that does nothing shouldn't look like one that does.
  if (!nested) for (const name of Object.keys(options.versions ?? {})) {
    const type = schema.getType(name)
    if (!type || !isObjectType(type))
      (options.onWarning ?? console.warn)(`versions.${name}: the schema has no object type ${name}, so this entry orders nothing. Check the name, or remove the entry.`)
  }
  const operations: Record<string, OperationArtifact> = {}
  for (const node of operationNodes) {
    const name = node.name!.value
    const rootType = schema.getRootType(node.operation)
    if (!rootType) throw new CompileError([`The schema has no ${node.operation} root`])
    const wireNode = wireOf(node)
    const augmented: OperationDefinitionNode = {
      ...wireNode,
      selectionSet: augmentSelectionSet(schema, wireNode.selectionSet, rootType, options, false),
    }
    const sensitive = node.directives?.some(d => d.name.value === "sensitive") === true
    // A @sensitive result is read with its fragments inlined, so through the copies sent; any other through the fragments as written.
    const readNode = sensitive ? wireNode : node
    const readSelectionSet = readOptions === options && readNode === wireNode ? augmented.selectionSet : augmentSelectionSet(schema, readNode.selectionSet, rootType, readOptions, false)
    const used = usedFragments(node.selectionSet, fragmentNodes)
    if (sensitive && (hasDirective(node.selectionSet, "batch") || [...used].some(fragmentName => hasDirective(fragmentNodes.get(fragmentName)!.selectionSet, "batch"))))
      throw new CompileError([`${name}: @sensitive cannot use @batch relations`])
    if (sensitive && [...used].some(fragmentName => fragments[fragmentName]?.live))
      throw new CompileError([`${name}: @sensitive cannot spread a live fragment; mark it @live(enabled: false) or use a fragment of its own`])
    if (sensitive && node.directives?.some(d => d.name.value === "follows"))
      throw new CompileError([`${name}: @sensitive cannot use @follows; a sensitive query is not watched or kept live`])
    const wireOperation = stripClientDirectives(augmented)
    const wireFragments = new Map([...augmentedFragments].map(([fragmentName, fragmentNode]) => [fragmentName, stripClientDirectives(fragmentNode)]))
    const wireUsed = usedFragments(wireOperation.selectionSet, wireFragments)
    const text = [wireOperation, ...[...wireUsed].sort().map(fragment => wireFragments.get(fragment)!)]
      .map(definition => printStable(definition)).join("\n\n")
    const convertOptions = { ...options, conditionScope: `Operation ${name}`, conditionDefaults: operationDefaults.get(node)! } as ConvertOptions
    const normalization = convert(schema, augmented.selectionSet, rootType, augmentedFragments, true, convertOptions, compileNested)
    const followed = !nested ? followsTypes(schema, node, normalization, rootType, options) : { problems: [] }
    if (followed.problems.length) throw new CompileError(followed.problems)
    const reachable = reachableTypes(normalization)
    const paged = pagedSpecOf(schema, node, rootType, options)
    const rawListDeps = !nested ? listDependencies(schema, normalization, rootType, node, options) : {}
    operations[name] = {
      kind: node.operation,
      ...(pollReason(node) ? { pollReason: pollReason(node) } : {}),
      lists: listTypes(schema, normalization, rootType, options),
      ...(Object.keys(rawListDeps).length ? { listDeps: rawListDeps } : {}),
      ...(followed.types ? { follows: followed.types } : {}),
      ...(sensitive ? { sensitive: true } : {}),
      keys: pick(metadata.keys, reachable),
      versions: pick(metadata.versions, reachable),
      ...(Object.keys(pick(metadata.versionCompare, reachable)).length ? { versionCompare: pick(metadata.versionCompare, reachable) } : {}),
      ...(options.lifetimes && (rawOptions.lifetimes || Object.keys(pick(options.lifetimes, reachable)).length) ? { lifetimes: pick(options.lifetimes, reachable) } : {}),
      name,
      text,
      hash: createHash("sha256").update(text).digest("hex"),
      rootType: rootType.name,
      selections: convert(schema, readSelectionSet, rootType, sensitive ? readFragments : fragmentNodes, sensitive, convertOptions, compileNested),
      normalization,
      fragments: Object.fromEntries([...used].sort().map((fragment) => [fragment, fragments[fragment]!])),
      ...(paged ? { paged } : {}),
    }
  }
  if (nested) return { operations, fragments, live: {}, liveUnavailable: [] }
  // Lists stay current for types the project made live. Live by default (R1) widens this; a list alone doesn't open a stream.
  // Queries marked `@follows` add their followed types directly so key-less/derived views refresh through the same streams.
  const liveTypes = new Set(Object.values(fragments).filter((fragment) => fragment.live).map((fragment) => fragment.typeCondition))
  const followedTypes = new Set<string>()
  for (const [name, operation] of Object.entries(operations)) {
    const follows = operation.follows ?? []
    for (const typename of follows) followedTypes.add(typename)
    const filteredLists = (operation.lists ?? []).filter((typename) => liveTypes.has(typename))
    const merged = follows.length ? [...new Set([...filteredLists, ...follows])].sort() : filteredLists
    const followSet = new Set(follows)
    const listDeps = operation.listDeps
      ? Object.fromEntries(
          Object.entries(operation.listDeps).filter(([typename]) => filteredLists.includes(typename) && !followSet.has(typename))
        )
      : undefined
    const { listDeps: _dropped, ...rest } = operation
    operations[name] = { ...rest, lists: merged, ...(listDeps && Object.keys(listDeps).length ? { listDeps } : {}) }
  }
  const { live, liveUnavailable } = compileLive(schema, fragments, fragmentNodes, options, compileNested, followedTypes)
  checkLivePolicies(schema, fragments, fragmentNodes, liveUnavailable, options, report, policyProblems, operationNodes, operations)
  // An area that matches nothing makes nothing live and says nothing, which is easy to take for a trial that's running.
  const liveAreas = typeof options.live === "object"
    ? buildLiveAreas(schema, fragments, fragmentNodes, liveUnavailable, paths, options)
    : undefined
  warnImplicitLiveUnavailable(fragments, fragmentNodes, liveUnavailable, paths, options)
  if (policyProblems.length) throw new CompileError(policyProblems)
  applyLiveRereads(operations, live, options)
  shareBatches(schema, operations, fragments, options, compileNested)
  const refetchable = compileRefetch(schema, fragments, fragmentNodes, operationNames, options, compileNested)
  const implicitLive = implicitLiveFragments(fragments, fragmentNodes)
  return { operations, fragments: { ...fragments, ...refetchable }, live, liveUnavailable, implicitLive, ...(liveAreas ? { liveAreas } : {}) }
}
