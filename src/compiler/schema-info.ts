import {
  Kind,
  extendSchema,
  getNamedType,
  isAbstractType,
  isCompositeType,
  isEnumType,
  isInputObjectType,
  isInterfaceType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  parse,
  valueFromASTUntyped,
  visit,
  type ASTNode,
  type FieldNode,
  type FragmentDefinitionNode,
  type GraphQLArgument,
  type GraphQLCompositeType,
  type GraphQLField,
  type GraphQLInputObjectType,
  type GraphQLNamedType,
  type GraphQLObjectType,
  type GraphQLOutputType,
  type GraphQLSchema,
  type OperationDefinitionNode,
  type SelectionSetNode,
} from "graphql"
import type { ArgumentSpec, ListDependency, LiveMode, Selection, SelectionCondition } from "../artifact.js"
import type { LifetimePolicy } from "../store/lifetime.js"
import { defaultValueOf, hasDefault } from "./print.js"
import {
  CLIENT_DIRECTIVE_NAMES,
  CompileError,
  DEFAULT_CONNECTION,
  DEFAULT_PAGED,
  NODE_ID,
  RECORD_VERSION,
  type ClientMetadataEntity,
  type ClientMetadataLifetimeEncoding,
  type CompileOptions,
  type GraphqlClientMetadata,
  type PagedNames,
  type VersionPolicy,
} from "./types.js"

const CLIENT_DIRECTIVES = parse(`
  directive @batch(foreignKey: String, root: String!, key: String, limit: Int = 100) on FIELD
  directive @live(enabled: Boolean = true) on FRAGMENT_DEFINITION
  directive @follows(types: [String!]) on QUERY
  directive @poll(reason: String!) on QUERY | FRAGMENT_DEFINITION
  directive @sensitive on QUERY | MUTATION
  directive @connection(key: String!, paging: [String!]) on FIELD
  directive @refetchable(queryName: String) on FRAGMENT_DEFINITION
  directive @paged(paging: String) on FIELD
`)

export const LIFETIME_ENCODINGS: Readonly<Record<ClientMetadataLifetimeEncoding, LifetimePolicy["format"]>> = {
  rfc3339_utc: "rfc3339",
  unix_seconds: "unix-seconds",
  unix_milliseconds: "unix-milliseconds",
  sqlite_utc_text: "sqlite-utc",
}

/** Validate and index one or more `GraphqlClientMetadata` v1 documents by `entity_name`. */
export function clientMetadataIndex(
  input: GraphqlClientMetadata | readonly GraphqlClientMetadata[] | undefined
): ReadonlyMap<string, ClientMetadataEntity> {
  const index = new Map<string, ClientMetadataEntity>()
  if (input === undefined) return index
  const list = Array.isArray(input) ? input : [input]
  const problems: string[] = []
  list.forEach((doc, docIndex) => {
    const label = list.length === 1 ? "clientMetadata" : `clientMetadata[${docIndex}]`
    if (!doc || typeof doc !== "object") {
      problems.push(`${label}: expected a GraphqlClientMetadata object`)
      return
    }
    const raw = doc as Record<string, unknown>
    if (raw.version !== 1) {
      problems.push(`${label}: unsupported version ${JSON.stringify(raw.version)}; expected 1`)
      return
    }
    if (!Array.isArray(raw.entities)) {
      problems.push(`${label}: entities must be an array`)
      return
    }
    for (const entry of raw.entities) {
      if (!entry || typeof entry !== "object" || typeof (entry as { entity_name?: unknown }).entity_name !== "string" || !(entry as { entity_name: string }).entity_name) {
        problems.push(`${label}: each entity requires a non-empty string entity_name`)
        continue
      }
      const entity = entry as ClientMetadataEntity
      if (entity.changed_stream !== undefined && entity.changed_stream !== null) {
        if (typeof entity.changed_stream !== "object" || !Array.isArray(entity.changed_stream.carried_fields) || !entity.changed_stream.carried_fields.every((f) => typeof f === "string")) {
          problems.push(`${label}.${entity.entity_name}.changed_stream: carried_fields must be an array of strings`)
          continue
        }
      }
      if (entity.lifetime !== undefined && entity.lifetime !== null) {
        if (typeof entity.lifetime !== "object" || typeof entity.lifetime.field !== "string" || !entity.lifetime.field || !(entity.lifetime.encoding in LIFETIME_ENCODINGS)) {
          problems.push(`${label}.${entity.entity_name}.lifetime: requires field and valid encoding (${Object.keys(LIFETIME_ENCODINGS).join(", ")})`)
          continue
        }
      }
      if (entity.relationships !== undefined) {
        if (!Array.isArray(entity.relationships)) {
          problems.push(`${label}.${entity.entity_name}.relationships: must be an array`)
          continue
        }
        for (const rel of entity.relationships) {
          const mapping = rel?.key_mapping as Record<string, unknown> | undefined
          const mode = mapping?.mode
          const validBatchable = mode === "batchable" &&
            Array.isArray(mapping?.source_fields) && mapping.source_fields.every((f) => typeof f === "string") &&
            Array.isArray(mapping?.target_fields) && mapping.target_fields.every((f) => typeof f === "string") &&
            typeof mapping?.target_filterable === "boolean"
          if (!rel || typeof rel.field_name !== "string" || !rel.field_name || typeof rel.target !== "string" || !rel.target ||
            !(validBatchable || mode === "not_batchable" || mode === "no_exposed_key")) {
            problems.push(`${label}.${entity.entity_name}.relationships: invalid relationship metadata entry`)
          }
        }
      }
      const existing = index.get(entity.entity_name)
      if (!existing) index.set(entity.entity_name, entity)
      else {
        const relationships = [...(existing.relationships ?? []), ...(entity.relationships ?? [])]
        index.set(entity.entity_name, {
          entity_name: entity.entity_name,
          changed_stream: entity.changed_stream ?? existing.changed_stream,
          lifetime: entity.lifetime ?? existing.lifetime,
          ...(relationships.length ? { relationships } : {}),
        })
      }
    }
  })
  if (problems.length) throw new CompileError(problems)
  return index
}

// Each live type compiles nested documents, so without this a large schema is extended hundreds of times.
const clientSchemas = new WeakMap<GraphQLSchema, GraphQLSchema>()

export function clientSchemaOf(schema: GraphQLSchema): GraphQLSchema {
  let extended = clientSchemas.get(schema)
  if (!extended) {
    extended = extendSchema(schema, CLIENT_DIRECTIVES)
    clientSchemas.set(schema, extended)
  }
  return extended
}

export function pagedNames(options: CompileOptions): PagedNames {
  const connection = { ...DEFAULT_CONNECTION, ...options.connection }
  return {
    edges: connection.edges,
    pageInfo: connection.pageInfo,
    hasNextPage: connection.hasNextPage,
    ...DEFAULT_PAGED,
    ...options.paged,
    hasPreviousPage: options.paged?.hasPreviousPage ?? DEFAULT_PAGED.hasPreviousPage,
  }
}

/** Remove client-only directives from what is sent to the server. */
export function stripClientDirectives<T extends ASTNode>(node: T): T {
  return visit(node, {
    Field(node) {
      if (node.directives?.some(d => d.name.value === "batch")) return null
    },
    Directive(directive) {
      return CLIENT_DIRECTIVE_NAMES.has(directive.name.value) ? null : undefined
    },
  }) as T
}

export function field(name: string): FieldNode {
  return { kind: Kind.FIELD, name: { kind: Kind.NAME, value: name } }
}

export function hasDirective(selectionSet: SelectionSetNode, name: string): boolean {
  let found = false
  visit(selectionSet, {
    Directive(directive) {
      if (directive.name.value === name) found = true
    },
  })
  return found
}

export function usedFragments(
  selectionSet: SelectionSetNode,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  found = new Set<string>()
): Set<string> {
  visit(selectionSet, {
    FragmentSpread(node) {
      const name = node.name.value
      if (found.has(name)) return
      found.add(name)
      const definition = fragments.get(name)
      if (definition) usedFragments(definition.selectionSet, fragments, found)
    },
  })
  return found
}

export function pollReason(node: FragmentDefinitionNode | OperationDefinitionNode): string | undefined {
  const value = node.directives?.find((d) => d.name.value === "poll")?.arguments?.find((a) => a.name.value === "reason")?.value
  return value?.kind === Kind.STRING && value.value.trim() ? value.value : undefined
}

/**
 * Whether a type carries graphql-orm's generated `NodeId: ID!`. The server's NodeId identifies the
 * record for any key shape, so the compiler selects it and the store prefers it to key fields.
 */
export function hasNodeId(type: GraphQLCompositeType): boolean {
  if (!isObjectType(type) && !isInterfaceType(type)) return false
  const nodeId = type.getFields()[NODE_ID]
  return nodeId !== undefined && getNamedType(nodeId.type).name === "ID"
}

/**
 * The record-version field of a type: explicit configuration, else graphql-orm's generated
 * `RecordVersion: Int!` for a managed version.
 */
export function versionFieldOf(type: GraphQLObjectType, options: CompileOptions): string | null {
  return versionPolicyOf(type, options)?.field ?? null
}

export function versionPolicyOf(type: GraphQLObjectType, options: CompileOptions): VersionPolicy | null {
  const configured = options.versions?.[type.name]
  if (configured === null) return null
  if (typeof configured === "string") return { field: configured, compare: "number" }
  if (configured !== undefined) return configured
  const recordVersion = type.getFields()[RECORD_VERSION]
  return recordVersion !== undefined && getNamedType(recordVersion.type).name === "Int" ? { field: RECORD_VERSION, compare: "number" } : null
}

/**
 * Why a configured version field can't order a type's records, or null when it can. The store compares versions as
 * numbers unless told otherwise, so a string version would never be compared and the last write would win unseen.
 */
export function versionProblem(type: GraphQLObjectType, configured: string | VersionPolicy): string | null {
  const at = `versions.${type.name}`
  const fieldName = typeof configured === "string" ? configured : configured.field
  if (typeof fieldName !== "string" || !fieldName) return `${at}: give a field name, { "field": "<name>", "compare": "number" | "decimal" }, or null`
  const compare = typeof configured === "string" ? undefined : configured.compare
  if (compare !== undefined && compare !== "number" && compare !== "decimal") return `${at}: compare must be "number" or "decimal"`
  const definition = type.getFields()[fieldName]
  if (!definition) return `${at}: ${type.name}.${fieldName} does not exist`
  const named = getNamedType(definition.type)
  const shown = `${type.name}.${fieldName} is ${String(definition.type)}`
  const fix = `Declare how it compares, as { "field": "${fieldName}", "compare": "decimal" } for a decimal integer, or set it to null for last-write-wins.`
  const list = isListType(isNonNullType(definition.type) ? definition.type.ofType : definition.type)
  if (list || definition.args.length || !isScalarType(named) || named.name === "Boolean")
    return `${at}: ${shown}, which can't order records. Name a number or decimal integer field, or set it to null for last-write-wins.`
  if (compare === undefined && named.name !== "Int" && named.name !== "Float")
    return `${at}: ${shown}, not Int or Float, so its values would never be compared and the last write would win. ${fix}`
  if (compare === "number" && (named.name === "String" || named.name === "ID"))
    return `${at}: ${shown}, which is sent as a string, not a number. ${fix}`
  return null
}

/** Key fields of a type: explicit configuration, else `Id` when the type has it. */
export function keyFieldsOf(
  schema: GraphQLSchema,
  typename: string,
  options: CompileOptions = {}
): readonly string[] | null {
  if (options.keys && typename in options.keys) return options.keys[typename] ?? null
  const type = schema.getType(typename)
  const input = schema.getType(`${typename}KeyInput`)
  if (input && isInputObjectType(input) && type && isObjectType(type)) {
    // An unrelated input can share the name, as `ApiKeyInput` for a type `Api`: its fields must be the type's.
    const fields = Object.keys(input.getFields())
    if (fields.length && fields.every((fieldName) => fieldName in type.getFields())) return fields
  }
  if (type && isObjectType(type) && "Id" in type.getFields()) return ["Id"]
  return null
}

/** Key and version fields of every object type, and the version fields compared other than as numbers. */
export function typeMetadata(
  schema: GraphQLSchema,
  options: CompileOptions
): { keys: Record<string, readonly string[]>; versions: Record<string, string>; versionCompare: Record<string, "decimal"> } {
  const keys: Record<string, readonly string[]> = {}
  const versions: Record<string, string> = {}
  const versionCompare: Record<string, "decimal"> = {}
  const problems: string[] = []
  for (const type of Object.values(schema.getTypeMap())) {
    if (!isObjectType(type) || type.name.startsWith("__")) continue
    const fields = keyFieldsOf(schema, type.name, options)
    if (fields) keys[type.name] = fields
    const configured = options.versions?.[type.name]
    const problem = configured === undefined || configured === null ? null : versionProblem(type, configured)
    if (problem) {
      problems.push(problem)
      continue
    }
    const version = versionPolicyOf(type, options)
    if (version) versions[type.name] = version.field
    if (version?.compare === "decimal") versionCompare[type.name] = "decimal"
  }
  if (problems.length) throw new CompileError(problems)
  return { keys, versions, versionCompare }
}

export function possibleTypes(schema: GraphQLSchema, type: GraphQLCompositeType): string[] {
  return isAbstractType(type) ? schema.getPossibleTypes(type).map((entry) => entry.name).sort() : [type.name]
}

export function isPlural(type: GraphQLOutputType): boolean {
  const inner = isNonNullType(type) ? type.ofType : type
  return isListType(inner)
}

export function pick<T>(source: Record<string, T>, names: ReadonlySet<string>): Record<string, T> {
  return Object.fromEntries(Object.entries(source).filter(([name]) => names.has(name)))
}

export function reachableTypes(selections: readonly Selection[], found = new Set<string>()): Set<string> {
  for (const selection of selections) {
    if (selection.kind === "link" || selection.kind === "inline") {
      if (selection.kind === "link") for (const type of selection.types) found.add(type)
      if (selection.kind === "inline") for (const type of selection.possibleTypes ?? []) found.add(type)
      reachableTypes(selection.selections, found)
    }
  }
  return found
}

/**
 * The subscription root field for a type's `Changed` stream: explicit `liveField`, else `clientMetadata`
 * `root_field`, else `${typename}Changed` when present on `Subscription`, else camelCase `${lcFirst(typename)}Changed`.
 */
export function changedFieldName(
  schema: GraphQLSchema,
  typename: string,
  options: CompileOptions,
  entityMeta?: ClientMetadataEntity
): string {
  if (options.liveField) return options.liveField(typename)
  if (entityMeta?.changed_stream?.root_field) return entityMeta.changed_stream.root_field
  const pascal = `${typename}Changed`
  const fields = schema.getSubscriptionType()?.getFields()
  if (!fields || pascal in fields) return pascal
  const camel = `${typename[0]!.toLowerCase()}${typename.slice(1)}Changed`
  return camel in fields ? camel : pascal
}

/**
 * A type's usable `Changed` subscription: an object payload with the entity and an action, and no
 * required argument besides the key. It says nothing about whether the type has a key.
 */
export function changedStreamOf(schema: GraphQLSchema, typename: string, options: CompileOptions) {
  const entityMeta = options.clientMetadata ? clientMetadataIndex(options.clientMetadata).get(typename) : undefined
  const fieldName = changedFieldName(schema, typename, options, entityMeta)
  const subField = schema.getSubscriptionType()?.getFields()[fieldName]
  const payload = subField ? getNamedType(subField.type) : undefined
  if (!subField || !payload || !isObjectType(payload)) return undefined
  const payloadFields = Object.values(payload.getFields())
  const entity = payloadFields.find((candidate) => getNamedType(candidate.type).name === typename)
  const action = payloadFields.find((candidate) => candidate.name.toLowerCase() === "action")
  const changeKind = payloadFields.find((candidate) => candidate.name.toLowerCase() === "changekind")
  const idField = payloadFields.find((candidate) =>
    candidate.name.toLowerCase() === "id" &&
    candidate !== entity &&
    candidate.args.length === 0 &&
    !isPlural(candidate.type) &&
    isScalarType(getNamedType(candidate.type))
  )
  const keyField = payloadFields.find((candidate) =>
    candidate.name.toLowerCase() === "key" &&
    candidate !== entity &&
    candidate.args.length === 0 &&
    !isPlural(candidate.type) &&
    isObjectType(getNamedType(candidate.type))
  )
  if (!entity || !action) return undefined
  const keysArg = subField.args.find((arg) => arg.name.toLowerCase() === "keys")
  const keyArg = subField.args.find((arg) => arg.name.toLowerCase() === "key")
  const mode: LiveMode = keysArg ? "keys" : keyArg ? "key" : "unkeyed"
  const arg = keysArg ?? keyArg
  // A stream needing another required argument cannot be generated from the ORM key contract.
  if (subField.args.some((candidate) => candidate !== arg && isNonNullType(candidate.type) && !hasDefault(candidate))) return undefined
  const startedArg = subField.args.find((candidate) =>
    candidate.name.toLowerCase() === "started" &&
    (!isNonNullType(candidate.type) || hasDefault(candidate)) &&
    !isListType(isNonNullType(candidate.type) ? candidate.type.ofType : candidate.type) &&
    getNamedType(candidate.type).name === "Boolean"
  )
  const startedField = payloadFields.find((candidate) =>
    candidate.name.toLowerCase() === "started" &&
    candidate.args.length === 0 &&
    !isPlural(candidate.type) &&
    getNamedType(candidate.type).name === "Boolean"
  )
  const started = startedArg && startedField ? { arg: startedArg, field: startedField } : undefined
  const afterArg = subField.args.find((candidate) =>
    candidate.name.toLowerCase() === "after" &&
    !isNonNullType(candidate.type) &&
    !isListType(candidate.type) &&
    getNamedType(candidate.type).name === "String"
  )
  const cursorField = payloadFields.find((candidate) =>
    candidate.name.toLowerCase() === "cursor" &&
    candidate.args.length === 0 &&
    !isPlural(candidate.type) &&
    getNamedType(candidate.type).name === "String"
  )
  const replay = afterArg && cursorField ? { arg: afterArg, field: cursorField } : undefined
  return { fieldName, entity, action, changeKind, idField, keyField, started, replay, arg, mode }
}

/** Why a type with a usable `Changed` stream still can't be live (it has no key), and how to give it one. */
export function keylessCause(typename: string, options: CompileOptions): { cause: string; fix: string } {
  return options.keys && typename in options.keys
    ? { cause: `its identity is configured off (keys: { ${typename}: null })`, fix: "Remove that keys entry or name its key fields" }
    : { cause: `the compiler finds no key fields for it (no Id field and no ${typename}KeyInput)`, fix: `Name them in keys: { ${typename}: [...] }` }
}

/** Resolve `@follows` on a query operation: explicit `types` validated against the schema, or selection-derived types with usable `Changed` streams. */
export function followsTypes(
  schema: GraphQLSchema,
  node: OperationDefinitionNode,
  normalization: readonly Selection[],
  rootType: GraphQLCompositeType,
  options: CompileOptions
): { readonly types?: readonly string[]; readonly problems: readonly string[] } {
  const directive = node.directives?.find((d) => d.name.value === "follows")
  if (!directive) return { problems: [] }
  const name = node.name?.value ?? "<anonymous>"
  const arg = directive.arguments?.find((a) => a.name.value === "types")
  if (arg) {
    const raw: string[] = []
    if (arg.value.kind === Kind.STRING) raw.push(arg.value.value)
    else if (arg.value.kind === Kind.LIST) {
      for (const item of arg.value.values) {
        if (item.kind === Kind.STRING) raw.push(item.value)
      }
    }
    if (raw.length === 0) return { problems: [`Operation ${name}: @follows(types: [...]) needs at least one type name`] }
    const problems: string[] = []
    const resolved = new Set<string>()
    for (const typename of raw) {
      const type = schema.getType(typename)
      if (!type) problems.push(`Operation ${name}: @follows names unknown type ${typename}`)
      else if (!isObjectType(type)) problems.push(`Operation ${name}: @follows type ${typename} is not an object type`)
      else resolved.add(type.name)
    }
    return { types: [...resolved].sort(), problems }
  }
  const candidates = new Set<string>([
    ...reachableTypes(normalization),
    ...listTypes(schema, normalization, rootType, options),
  ])
  const derived = [...candidates]
    .filter((typename) => {
      const type = schema.getType(typename)
      return !!type && isObjectType(type) && !!changedStreamOf(schema, typename, options)
    })
    .sort()
  if (derived.length === 0) {
    return {
      problems: [
        `Operation ${name}: @follows found no type with a usable Changed stream in its selection; list the types explicitly with @follows(types: ["..."])`,
      ],
    }
  }
  return { types: derived, problems: [] }
}

/** Read connection identity from schema structure, even when the document selects only totals. */
export function listTypes(schema: GraphQLSchema, selections: readonly Selection[], parent: GraphQLCompositeType, options: CompileOptions): string[] {
  const names = { ...DEFAULT_CONNECTION, ...options.connection }
  const result = new Set<string>()
  const add = (type: GraphQLNamedType) => {
    if (isObjectType(type)) result.add(type.name)
    else if (isAbstractType(type)) for (const possible of schema.getPossibleTypes(type)) result.add(possible.name)
  }
  for (const selection of selections) {
    if (selection.kind === "inline") for (const name of listTypes(schema, selection.selections, selection.typeCondition ? schema.getType(selection.typeCondition) as GraphQLCompositeType : parent, options)) result.add(name)
    if (selection.kind !== "link" || !("getFields" in parent)) continue
    const fieldDef = parent.getFields()[selection.fieldName]
    if (!fieldDef) continue
    const type = getNamedType(fieldDef.type)
    const unwrapped = isNonNullType(fieldDef.type) ? fieldDef.type.ofType : fieldDef.type
    // Generated aggregates with `aggregate_source = true` (#372) expose their source entity on
    // the row type (`SourceEntity`/`sourceEntity`); older shared `GraphqlAggregateResultRow` roots
    // fall back to a unique shared filter input with a connection root.
    if (isListType(unwrapped) && isObjectType(type)) {
      const fields = type.getFields()
      const hasBuckets = "Groups" in fields || "groups" in fields || "Metrics" in fields || "metrics" in fields
      const sourceField = hasBuckets ? (fields.SourceEntity ?? fields.sourceEntity) : undefined
      const sourceType = sourceField ? getNamedType(sourceField.type) : undefined
      if (sourceType && isObjectType(sourceType)) {
        add(sourceType)
      } else if (type.name === "GraphqlAggregateResultRow") {
        const candidates = new Set<string>()
        const inputs = new Set(fieldDef.args.map(arg => getNamedType(arg.type)).filter(isInputObjectType))
        for (const candidate of Object.values(parent.getFields())) {
          if (!candidate.args.some(arg => inputs.has(getNamedType(arg.type) as GraphQLInputObjectType))) continue
          const connection = getNamedType(candidate.type)
          if (!isObjectType(connection)) continue
          const edgeField = connection.getFields()[names.edges]
          const edgeType = edgeField && getNamedType(edgeField.type)
          const nodeField = edgeType && isObjectType(edgeType) ? edgeType.getFields()[names.node] : undefined
          if (nodeField) candidates.add(getNamedType(nodeField.type).name)
        }
        if (candidates.size === 1) add(schema.getType([...candidates][0]!)!)
      } else add(type)
    } else if (isListType(unwrapped)) add(type)
    if (isObjectType(type)) {
      const edges = type.getFields()[names.edges]
      const edge = edges && getNamedType(edges.type)
      const node = edge && isObjectType(edge) ? edge.getFields()[names.node] : undefined
      if (node) add(getNamedType(node.type))
    }
    if (isCompositeType(type)) for (const name of listTypes(schema, selection.selections, type, options)) result.add(name)
  }
  return [...result].sort()
}

const PAGING_SCALAR_ARGS = new Set(["first", "last", "after", "before", "limit", "offset"])
const PAGING_INPUT_FIELDS = new Set(["limit", "offset", "after", "before", "first", "last", "includetotalcount", "cursor"])

function isPagingArg(argDef: GraphQLArgument, pagingArgNames: ReadonlySet<string>): boolean {
  const lower = argDef.name.toLowerCase()
  const named = getNamedType(argDef.type)
  if (PAGING_SCALAR_ARGS.has(lower) && isScalarType(named)) return true
  if ((lower === "page" || pagingArgNames.has(argDef.name)) && isInputObjectType(named)) {
    const fields = Object.keys(named.getFields())
    return fields.length > 0 && fields.every((name) => PAGING_INPUT_FIELDS.has(name.toLowerCase()))
  }
  return false
}

function collectSpecVariables(spec: ArgumentSpec, out: Set<string>): void {
  switch (spec.kind) {
    case "variable":
      out.add(spec.variable)
      break
    case "object":
      for (const field of spec.fields) collectSpecVariables(field, out)
      break
    case "list":
      for (const item of spec.items) collectSpecVariables(item, out)
      break
  }
}

function buildListDependency(
  fieldDef: GraphQLField<unknown, unknown>,
  args: readonly ArgumentSpec[],
  pagingArgNames: ReadonlySet<string>,
  varDefaults: ReadonlyMap<string, unknown>,
  conditions: readonly SelectionCondition[],
  aggregate: boolean
): ListDependency | null {
  const argDefs = new Map(fieldDef.args.map((arg) => [arg.name, arg]))
  const passed = new Map(args.map((arg) => [arg.name, arg]))
  let where: ArgumentSpec | undefined
  let orderBy: ArgumentSpec | undefined
  let groupBy: ArgumentSpec | undefined
  let metrics: ArgumentSpec | undefined
  let combinators: readonly string[] | undefined

  const classify = (argDef: GraphQLArgument, spec: ArgumentSpec | undefined): boolean => {
    const lower = argDef.name.toLowerCase()
    const named = getNamedType(argDef.type)
    const schemaDefault = spec === undefined ? defaultValueOf(argDef) : undefined
    const effective = spec ?? (schemaDefault !== undefined && schemaDefault !== null
      ? { kind: "literal" as const, name: argDef.name, value: schemaDefault }
      : undefined)
    if (lower === "where" && isInputObjectType(named)) {
      if (effective) {
        where = effective
        const selfRefs = Object.values(named.getFields())
          .filter((f) => getNamedType(f.type) === named)
          .map((f) => f.name)
          .sort()
        if (selfRefs.length) combinators = selfRefs
      }
      return true
    }
    if (aggregate) {
      if (lower === "grouplimit" && isScalarType(named)) return true
      if (lower === "groupby" && (isEnumType(named) || isScalarType(named))) {
        if (effective) groupBy = effective
        return true
      }
      if (lower === "metrics" && isInputObjectType(named)) {
        if (effective) metrics = effective
        return true
      }
      return spec === undefined && (schemaDefault === undefined || schemaDefault === null)
    }
    if (isPagingArg(argDef, pagingArgNames)) return true
    if ((lower === "orderby" || lower === "order") && isInputObjectType(named)) {
      if (effective) orderBy = effective
      return true
    }
    return spec === undefined && (schemaDefault === undefined || schemaDefault === null)
  }

  for (const arg of args) {
    const def = argDefs.get(arg.name)
    if (!def || !classify(def, arg)) return null
  }
  for (const def of fieldDef.args) {
    if (passed.has(def.name)) continue
    if (!classify(def, undefined)) return null
  }
  // An aggregate without an explicit or defaulted Metrics argument may compute arbitrary server defaults.
  if (aggregate && !metrics) return null

  const referencedVars = new Set<string>()
  if (where) collectSpecVariables(where, referencedVars)
  if (orderBy) collectSpecVariables(orderBy, referencedVars)
  if (groupBy) collectSpecVariables(groupBy, referencedVars)
  if (metrics) collectSpecVariables(metrics, referencedVars)
  const defaults: Record<string, unknown> = {}
  for (const name of referencedVars) {
    if (varDefaults.has(name)) defaults[name] = varDefaults.get(name)
  }
  return {
    ...(where ? { where } : {}),
    ...(orderBy ? { orderBy } : {}),
    ...(groupBy ? { groupBy } : {}),
    ...(metrics ? { metrics } : {}),
    ...(combinators ? { combinators } : {}),
    ...(Object.keys(defaults).length ? { defaults } : {}),
    ...(conditions.length ? { conditions } : {}),
  }
}

/**
 * Derive per-type root list/connection filter and sort dependencies for an operation.
 * Any type that also appears as an aggregate, nested list, abstract list, or with unknown/custom
 * arguments is omitted so it always re-reads conservatively.
 */
export function listDependencies(
  schema: GraphQLSchema,
  selections: readonly Selection[],
  rootType: GraphQLCompositeType,
  node: OperationDefinitionNode,
  options: CompileOptions
): Record<string, readonly ListDependency[]> {
  if (node.operation !== "query") return {}
  const names = { ...DEFAULT_CONNECTION, ...options.connection }
  const varDefaults = new Map<string, unknown>()
  for (const def of node.variableDefinitions ?? []) {
    if (def.defaultValue) varDefaults.set(def.variable.name.value, valueFromASTUntyped(def.defaultValue))
  }
  const sites = new Map<string, ListDependency[]>()
  const unsafe = new Set<string>()
  const markUnsafe = (type: GraphQLNamedType) => {
    if (isObjectType(type)) unsafe.add(type.name)
    else if (isAbstractType(type)) for (const possible of schema.getPossibleTypes(type)) unsafe.add(possible.name)
  }

  const walk = (
    current: readonly Selection[],
    parent: GraphQLCompositeType,
    atRoot: boolean,
    inheritedConditions: readonly SelectionCondition[]
  ) => {
    for (const selection of current) {
      const nextConditions = selection.conditions ? [...inheritedConditions, ...selection.conditions] : inheritedConditions
      if (selection.kind === "inline") {
        const target = selection.typeCondition ? (schema.getType(selection.typeCondition) as GraphQLCompositeType | undefined) ?? parent : parent
        walk(selection.selections, target, atRoot, nextConditions)
        continue
      }
      if (selection.kind !== "link" || !("getFields" in parent)) continue
      const fieldDef = parent.getFields()[selection.fieldName]
      if (!fieldDef) continue
      const type = getNamedType(fieldDef.type)
      const unwrapped = isNonNullType(fieldDef.type) ? fieldDef.type.ofType : fieldDef.type
      const pagingArgNames = new Set<string>([
        ...(selection.connection?.paging ?? []),
        ...(options.connection?.paging ?? []),
      ])

      const recordSite = (itemType: GraphQLNamedType, aggregate = false) => {
        if (!atRoot || !isObjectType(itemType)) {
          markUnsafe(itemType)
          return
        }
        const dep = buildListDependency(fieldDef, selection.args, pagingArgNames, varDefaults, nextConditions, aggregate)
        if (!dep) {
          unsafe.add(itemType.name)
          return
        }
        const list = sites.get(itemType.name) ?? []
        list.push(dep)
        sites.set(itemType.name, list)
      }

      if (isListType(unwrapped) && isObjectType(type)) {
        const fields = type.getFields()
        const hasBuckets = "Groups" in fields || "groups" in fields || "Metrics" in fields || "metrics" in fields
        const sourceField = hasBuckets ? (fields.SourceEntity ?? fields.sourceEntity) : undefined
        const sourceType = sourceField ? getNamedType(sourceField.type) : undefined
        if (sourceType && isObjectType(sourceType)) {
          recordSite(sourceType, true)
        } else if (type.name === "GraphqlAggregateResultRow") {
          const candidates = new Set<string>()
          const inputs = new Set(fieldDef.args.map((arg) => getNamedType(arg.type)).filter(isInputObjectType))
          for (const candidate of Object.values(parent.getFields())) {
            if (!candidate.args.some((arg) => inputs.has(getNamedType(arg.type) as GraphQLInputObjectType))) continue
            const connection = getNamedType(candidate.type)
            if (!isObjectType(connection)) continue
            const edgeField = connection.getFields()[names.edges]
            const edgeType = edgeField && getNamedType(edgeField.type)
            const nodeField = edgeType && isObjectType(edgeType) ? edgeType.getFields()[names.node] : undefined
            if (nodeField) candidates.add(getNamedType(nodeField.type).name)
          }
          if (candidates.size === 1) recordSite(schema.getType([...candidates][0]!)!, true)
        } else {
          recordSite(type)
        }
      } else if (isListType(unwrapped)) {
        markUnsafe(type)
      }
      if (isObjectType(type)) {
        const edges = type.getFields()[names.edges]
        const edge = edges && getNamedType(edges.type)
        const nodeField = edge && isObjectType(edge) ? edge.getFields()[names.node] : undefined
        if (nodeField) recordSite(getNamedType(nodeField.type))
      }
      if (isCompositeType(type)) walk(selection.selections, type, false, nextConditions)
    }
  }

  walk(selections, rootType, true, [])
  const result: Record<string, readonly ListDependency[]> = {}
  for (const [typename, deps] of [...sites].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (!unsafe.has(typename)) result[typename] = deps
  }
  return result
}
