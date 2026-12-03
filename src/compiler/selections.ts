import {
  Kind,
  getNamedType,
  isAbstractType,
  isCompositeType,
  isInputObjectType,
  isObjectType,
  valueFromASTUntyped,
  type ArgumentNode,
  type DirectiveNode,
  type FieldNode,
  type FragmentDefinitionNode,
  type GraphQLCompositeType,
  type GraphQLInputType,
  type GraphQLObjectType,
  type GraphQLSchema,
  type OperationDefinitionNode,
  type SelectionSetNode,
  type ValueNode,
  type VariableNode,
} from "graphql"
import type {
  ArgumentSpec,
  ConnectionSpec,
  FragmentArgumentSpec,
  InlineFragmentSelection,
  LinkSelection,
  PagedSpec,
  Selection,
  SelectionCondition,
} from "../artifact.js"
import { batchSpec } from "./batch.js"
import { declaredArguments, scopedName, spreadArguments, type SpreadArgument } from "./fragment-arguments.js"
import { field, hasNodeId, isPlural, keyFieldsOf, pagedNames, possibleTypes, versionFieldOf } from "./schema-info.js"
import {
  CompileError,
  DEFAULT_CONNECTION,
  DEFAULT_PAGED,
  NODE_ID,
  RECORD_VERSION,
  type CompileOptions,
  type ConditionDefault,
  type ConvertOptions,
  type Locals,
  type NestedCompiler,
  type PagedNames,
  type ProjectionOptions,
} from "./types.js"

/** Whether a selection's literal `@skip(if: true)` or `@include(if: false)` always leaves it out. */
export function never(conditions: readonly SelectionCondition[] | undefined): boolean {
  return conditions?.some((condition) => "anyOf" in condition
    ? condition.anyOf.every(never)
    : typeof condition.if === "boolean" && condition.if !== (condition.directive === "include")) === true
}

/** Whether a selection's `@skip`/`@include` can leave it out: not when every condition is a literal that keeps it. */
export function mayLeaveOut(conditions: readonly SelectionCondition[] | undefined): boolean {
  return conditions?.some((condition) => "anyOf" in condition
    ? condition.anyOf.every(mayLeaveOut)
    : typeof condition.if !== "boolean" || condition.if !== (condition.directive === "include")) === true
}

/** An inline fragment that narrows nothing under a parent of these types: its selections apply to every record, under its conditions. */
function transparent(selection: Selection, parentTypes: readonly string[]): selection is InlineFragmentSelection {
  return selection.kind === "inline" && (selection.possibleTypes === null || parentTypes.every((type) => selection.possibleTypes!.includes(type)))
}

/** Whether a link response key is selected more than once, side by side or through inline fragments that narrow nothing. */
function repeatsLink(selections: readonly Selection[], parentTypes: readonly string[], seen = new Set<string>()): boolean {
  for (const selection of selections) {
    if (selection.kind === "link" && !selection.batch) {
      if (seen.has(selection.responseKey)) return true
      seen.add(selection.responseKey)
    } else if (transparent(selection, parentTypes) && repeatsLink(selection.selections, parentTypes, seen)) return true
  }
  return false
}

/** The selections of inline fragments that narrow nothing, lifted into their parent with the fragment's conditions added. */
function lift(selections: readonly Selection[], parentTypes: readonly string[], outer: readonly SelectionCondition[] = []): Selection[] {
  return selections.flatMap((selection): Selection[] => {
    const conditions = [...outer, ...(selection.conditions ?? [])]
    if (transparent(selection, parentTypes)) return lift(selection.selections, parentTypes, conditions)
    return [conditions.length ? { ...selection, conditions } : selection]
  })
}

/**
 * One link from every selection of a response key under one parent. GraphQL merges them into one field in the response; the
 * reader builds one object per key, so the compiler merges them too. A part its conditions can leave out keeps them on an
 * inline fragment inside the merged link, and the link is conditional only when every part is. Only read selections are
 * merged: the normaliser already writes each part into the same stored record. Selections that repeat no link are returned
 * as they are, so their artifacts don't change.
 */
export function mergeLinks(selections: Selection[], parentTypes: readonly string[], options: CompileOptions): Selection[] {
  if (!repeatsLink(selections, parentTypes)) return selections
  const flat = lift(selections, parentTypes)
  const groups = new Map<string, LinkSelection[]>()
  for (const selection of flat) {
    if (selection.kind !== "link" || selection.batch) continue
    groups.set(selection.responseKey, [...(groups.get(selection.responseKey) ?? []), selection])
  }
  const merged: Selection[] = []
  for (const selection of flat) {
    if (selection.kind !== "link" || selection.batch) {
      merged.push(selection)
      continue
    }
    const parts = groups.get(selection.responseKey)!
    if (parts[0] !== selection) continue
    if (parts.length === 1) {
      merged.push(selection)
      continue
    }
    const conditional = parts.filter((part) => mayLeaveOut(part.conditions))
    const same = conditional.length === parts.length && parts.every((part) => JSON.stringify(part.conditions) === JSON.stringify(parts[0]!.conditions))
    // A field every part selects without a condition of its own is there whenever the link is: it needn't be wrapped.
    const common = conditional.length === parts.length && !same
      ? parts[0]!.selections.filter((child) => child.kind === "scalar" && !child.conditions &&
        parts.every((part) => part.selections.some((other) => JSON.stringify(other) === JSON.stringify(child))))
      : []
    const shared = new Set(common.map((child) => JSON.stringify(child)))
    const children = [...common, ...parts.flatMap((part): Selection[] => same || !mayLeaveOut(part.conditions)
      ? [...part.selections]
      : [{ kind: "inline", typeCondition: null, possibleTypes: null, selections: part.selections.filter((child) => !shared.has(JSON.stringify(child))), conditions: part.conditions! }])]
    const { conditions: _conditions, conditional: _legacy, ...first } = parts[0]!
    const connection = parts.find((part) => part.connection)?.connection
    const listNode = parts.find((part) => part.listNode)?.listNode
    merged.push({
      ...first,
      ...(connection ? { connection } : {}),
      ...(listNode ? { listNode } : {}),
      selections: mergeLinks(children, first.types, options),
      // Under the deprecated legacy setting a link is marked conditional only when every part was.
      ...(options.conditionalDirectives === "legacy" && parts.every((part) => part.conditional) ? { conditional: true as const } : {}),
      ...(conditional.length < parts.length ? {} : same ? { conditions: parts[0]!.conditions! } : { conditions: [{ anyOf: parts.map((part) => part.conditions!) }] }),
    })
  }
  return merged
}

/** The Boolean literal defaults an operation declares for its variables. */
export function booleanDefaults(node: OperationDefinitionNode): Map<string, ConditionDefault> {
  const found = new Map<string, ConditionDefault>()
  for (const definition of node.variableDefinitions ?? []) {
    if (definition.defaultValue?.kind === Kind.BOOLEAN)
      found.set(definition.variable.name.value, { value: definition.defaultValue.value, operations: [node.name?.value ?? "<anonymous>"] })
  }
  return found
}

/** Whether `@skip`/`@include` directives always keep a selection ("always"), always leave it out ("never"), or depend on variables. */
export function conditionOf(directives: readonly DirectiveNode[] | undefined, options: CompileOptions): "always" | "never" | "variable" {
  // Under the deprecated legacy setting a stream selects conditional fields as if they were unconditional, as it did.
  if (options.conditionalDirectives === "legacy") return "always"
  let result: "always" | "variable" = "always"
  for (const directive of directives ?? []) {
    const name = directive.name.value
    if (name !== "skip" && name !== "include") continue
    const value = directive.arguments?.find((argument) => argument.name.value === "if")?.value
    if (value?.kind === Kind.BOOLEAN) {
      if (value.value !== (name === "include")) return "never"
    } else result = "variable"
  }
  return result
}

/** The artifact form of a selection's `@skip`/`@include`: evaluated conditions, or the legacy `conditional` mark. */
export function conditionsOf(directives: readonly DirectiveNode[] | undefined, options: ConvertOptions): { conditional?: true; conditions?: SelectionCondition[] } {
  const found = (directives ?? []).filter((directive) => directive.name.value === "skip" || directive.name.value === "include")
  if (!found.length) return {}
  // Only `conditionalDirectives: "legacy"` marks these this way, so a response that leaves one out isn't reported.
  if (options.conditionalDirectives === "legacy") return { conditional: true }
  const conditions = found.map((directive): SelectionCondition => {
    const kind = directive.name.value as "skip" | "include"
    const value = directive.arguments?.find((argument) => argument.name.value === "if")?.value
    if (value?.kind === Kind.BOOLEAN) return { directive: kind, if: value.value }
    if (value?.kind !== Kind.VARIABLE) throw new CompileError([`${options.conditionScope ?? "A document"}: @${kind} needs a Boolean literal or variable for if`])
    const variable = value.name.value
    // One of the fragment's own arguments: its value, with any default, comes from each spread's scope.
    if (options.locals?.names.has(variable)) return { directive: kind, if: { variable: scopedName(options.locals.fragment, variable) } }
    const fallback = options.conditionDefaults?.get(variable)
    if (fallback?.value === "conflict")
      throw new CompileError([`${options.conditionScope ?? "A fragment"}: @${kind} uses $${variable}, which operations ${[...new Set(fallback.operations)].sort().join(", ")} give different defaults. A fragment is compiled once, so give $${variable} the same default in each of them, or none.`])
    return { directive: kind, if: fallback === undefined ? { variable } : { variable, default: fallback.value } }
  })
  return { conditions }
}

/** A connection needs each edge's cursor and the page info to continue and merge. */
function ensureConnectionFields(
  selectionSet: SelectionSetNode,
  names: Omit<ConnectionSpec, "key">
): SelectionSetNode {
  const ensure = (set: SelectionSetNode, fieldName: string, children: readonly string[]): SelectionSetNode => {
    const index = set.selections.findIndex(
      (entry) => entry.kind === Kind.FIELD && entry.name.value === fieldName && !entry.alias
    )
    const existing = index >= 0 ? (set.selections[index] as FieldNode) : field(fieldName)
    const inner = existing.selectionSet ?? { kind: Kind.SELECTION_SET, selections: [] }
    const present = new Set(inner.selections.flatMap((entry) => (entry.kind === Kind.FIELD && !entry.alias ? [entry.name.value] : [])))
    const updated: FieldNode = {
      ...existing,
      selectionSet: { ...inner, selections: [...inner.selections, ...children.filter((child) => !present.has(child)).map(field)] },
    }
    const selections = [...set.selections]
    if (index >= 0) selections[index] = updated
    else selections.push(updated)
    return { ...set, selections }
  }
  return ensure(ensure(selectionSet, names.edges, [names.cursor]), names.pageInfo, [names.hasNextPage, names.endCursor])
}

function connectionSpec(
  node: FieldNode,
  options: CompileOptions,
  fieldDef?: { readonly args: readonly { readonly name: string; readonly type: GraphQLInputType }[] }
): ConnectionSpec | undefined {
  const directive = (node.directives ?? []).find((entry) => entry.name.value === "connection")
  if (!directive) return undefined
  const keyArg = directive.arguments?.find((arg) => arg.name.value === "key")
  const pagingArg = directive.arguments?.find((arg) => arg.name.value === "paging")
  const key = keyArg?.value.kind === Kind.STRING ? keyArg.value.value : node.name.value
  const paging =
    pagingArg?.value.kind === Kind.LIST
      ? pagingArg.value.values.flatMap((value) => (value.kind === Kind.STRING ? [value.value] : []))
      : undefined
  const spec: ConnectionSpec = { ...DEFAULT_CONNECTION, ...options.connection, key, ...(paging ? { paging } : {}) }
  // graphql-orm's offset PageInput (Limit, Offset) has no cursor: continue at the rows loaded.
  const pagingType = fieldDef?.args.find((arg) => arg.name === spec.paging[0])?.type
  const pagingInput = pagingType ? getNamedType(pagingType) : undefined
  const offset = options.connection?.offset ?? DEFAULT_PAGED.offset
  if (pagingInput && isInputObjectType(pagingInput)) {
    const fields = pagingInput.getFields()
    if (offset in fields && !(spec.after in fields)) return { ...spec, offset, limit: Object.keys(fields).find((name) => name.toLowerCase() === "limit") }
  }
  return { ...spec, ...(pagingInput && isInputObjectType(pagingInput) ? { limit: Object.keys(pagingInput.getFields()).find((name) => name.toLowerCase() === "limit") } : {}) }
}

/** A `@paged` list needs its page info: the total, and whether there are pages either side. */
function ensurePagedFields(
  selectionSet: SelectionSetNode,
  connection: GraphQLCompositeType,
  names: PagedNames
): SelectionSetNode {
  const pageInfoField = "getFields" in connection ? connection.getFields()[names.pageInfo] : undefined
  const pageInfoType = pageInfoField ? getNamedType(pageInfoField.type) : undefined
  if (!pageInfoType || !isObjectType(pageInfoType)) return selectionSet
  const available = pageInfoType.getFields()
  const wanted = [names.totalCount, names.hasNextPage, names.hasPreviousPage].filter((name) => name in available)
  const index = selectionSet.selections.findIndex(
    (entry) => entry.kind === Kind.FIELD && entry.name.value === names.pageInfo && !entry.alias
  )
  const existing = index >= 0 ? (selectionSet.selections[index] as FieldNode) : field(names.pageInfo)
  const inner = existing.selectionSet ?? { kind: Kind.SELECTION_SET, selections: [] }
  const present = new Set(inner.selections.flatMap((entry) => (entry.kind === Kind.FIELD && !entry.alias ? [entry.name.value] : [])))
  const updated: FieldNode = {
    ...existing,
    selectionSet: { ...inner, selections: [...inner.selections, ...wanted.filter((name) => !present.has(name)).map(field)] },
  }
  const selections = [...selectionSet.selections]
  if (index >= 0) selections[index] = updated
  else selections.push(updated)
  return { ...selectionSet, selections }
}

/**
 * The operation's `@paged` field: where it sits in the data, and the page variable it takes. The
 * field must be in the operation itself, under no list, and take graphql-orm's offset page input
 * (`Limit`, `Offset`) as a variable.
 */
export function pagedSpecOf(
  schema: GraphQLSchema,
  operation: OperationDefinitionNode,
  rootType: GraphQLObjectType,
  options: CompileOptions
): PagedSpec | undefined {
  const names = pagedNames(options)
  const name = operation.name?.value ?? "operation"
  const found: { node: FieldNode; path: string[]; parent: GraphQLCompositeType; underList: boolean }[] = []
  const walk = (set: SelectionSetNode, parent: GraphQLCompositeType, path: string[], underList: boolean) => {
    for (const selection of set.selections) {
      if (selection.kind === Kind.INLINE_FRAGMENT) {
        const target = selection.typeCondition
          ? (schema.getType(selection.typeCondition.name.value) as GraphQLCompositeType)
          : parent
        walk(selection.selectionSet, target, path, underList)
        continue
      }
      if (selection.kind !== Kind.FIELD || !selection.selectionSet) continue
      const fieldDef = "getFields" in parent ? parent.getFields()[selection.name.value] : undefined
      if (!fieldDef) continue
      const next = [...path, selection.alias?.value ?? selection.name.value]
      if ((selection.directives ?? []).some((directive) => directive.name.value === "paged"))
        found.push({ node: selection, path: next, parent, underList })
      walk(selection.selectionSet, getNamedType(fieldDef.type) as GraphQLCompositeType, next, underList || isPlural(fieldDef.type))
    }
  }
  walk(operation.selectionSet, rootType, [], false)
  if (found.length === 0) return undefined
  const problems: string[] = []
  if (found.length > 1) problems.push(`${name} marks more than one field @paged`)
  const [{ node, path, parent, underList }] = found as [(typeof found)[number]]
  const at = `${name}'s @paged field ${path.join(".")}`
  if (underList) problems.push(`${at} is inside a list`)
  if ((node.directives ?? []).some((directive) => directive.name.value === "connection"))
    problems.push(`${at} can't also be a @connection`)
  const directive = node.directives!.find((entry) => entry.name.value === "paged")!
  const pagingArg = directive.arguments?.find((arg) => arg.name.value === "paging")
  const paging = pagingArg?.value.kind === Kind.STRING ? pagingArg.value.value : "Page"
  const argument = node.arguments?.find((arg) => arg.name.value === paging)
  const fieldDef = (parent as GraphQLObjectType).getFields()[node.name.value]!
  const inputType = fieldDef.args.find((arg) => arg.name === paging)?.type
  const input = inputType ? getNamedType(inputType) : undefined
  if (!input || !isInputObjectType(input) || !(names.limit in input.getFields()) || !(names.offset in input.getFields()))
    problems.push(`${at} needs a ${paging} argument with ${names.limit} and ${names.offset} (graphql-orm's PageInput)`)
  if (argument?.value.kind !== Kind.VARIABLE)
    problems.push(`${at} must take its ${paging} argument as a variable, for example ${paging}: $${paging}`)
  const connection = getNamedType(fieldDef.type)
  const connectionFields = isObjectType(connection) ? connection.getFields() : {}
  const pageInfo = connectionFields[names.pageInfo] ? getNamedType(connectionFields[names.pageInfo]!.type) : undefined
  const pageInfoFields = pageInfo && isObjectType(pageInfo) ? pageInfo.getFields() : {}
  if (!(names.edges in connectionFields) || !(names.totalCount in pageInfoFields) || !(names.hasNextPage in pageInfoFields))
    problems.push(`${at} must return a connection with ${names.edges} and ${names.pageInfo} { ${names.totalCount} ${names.hasNextPage} }`)
  if (problems.length) throw new CompileError(problems)
  return {
    path,
    variable: (argument!.value as VariableNode).name.value,
    limit: names.limit,
    offset: names.offset,
    edges: names.edges,
    pageInfo: names.pageInfo,
    totalCount: names.totalCount,
    hasNextPage: names.hasNextPage,
    hasPreviousPage: names.hasPreviousPage in pageInfoFields ? names.hasPreviousPage : null,
  }
}

export function augmentSelectionSet(
  schema: GraphQLSchema,
  selectionSet: SelectionSetNode,
  parent: GraphQLCompositeType,
  options: CompileOptions,
  addIdentity = true
): SelectionSetNode {
  const selections = selectionSet.selections.map((selection) => {
    if (selection.kind === Kind.FIELD) {
      if (!selection.selectionSet) return selection
      const fieldDef = isAbstractType(parent) || isObjectType(parent)
        ? "getFields" in parent
          ? parent.getFields()[selection.name.value]
          : undefined
        : undefined
      const named = fieldDef ? getNamedType(fieldDef.type) : undefined
      if (!named || !isCompositeType(named)) return selection
      const isConnection = (selection.directives ?? []).some((directive) => directive.name.value === "connection")
      const isPaged = (selection.directives ?? []).some((directive) => directive.name.value === "paged")
      const nextSet = isConnection
        ? ensureConnectionFields(selection.selectionSet, { ...DEFAULT_CONNECTION, ...options.connection })
        : isPaged
          ? ensurePagedFields(selection.selectionSet, named, pagedNames(options))
          : selection.selectionSet
      return { ...selection, selectionSet: augmentSelectionSet(schema, nextSet, named, options) }
    }
    if (selection.kind === Kind.INLINE_FRAGMENT) {
      const target = selection.typeCondition
        ? (schema.getType(selection.typeCondition.name.value) as GraphQLCompositeType)
        : parent
      return {
        ...selection,
        selectionSet: augmentSelectionSet(schema, selection.selectionSet, target, options, isObjectType(target)),
      }
    }
    return selection
  })
  if (!addIdentity) return { ...selectionSet, selections }
  const present = new Set(
    selections.flatMap((selection) =>
      selection.kind === Kind.FIELD && !selection.alias ? [selection.name.value] : []
    )
  )
  const additions: FieldNode[] = []
  for (const node of selections) {
    if (node.kind !== Kind.FIELD) continue
    const batch = node.directives?.find(d => d.name.value === "batch")
    const fk = batch?.arguments?.find(a => a.name.value === "foreignKey")?.value
    if (fk?.kind === Kind.STRING && !present.has(fk.value)) additions.push(field(fk.value))
  }
  if (!present.has("__typename")) additions.push(field("__typename"))
  const { streamProjection, readSelection } = options as ProjectionOptions
  if (!streamProjection && !readSelection && hasNodeId(parent) && !present.has(NODE_ID)) additions.push(field(NODE_ID))
  if (isObjectType(parent)) {
    const lifetime = options.lifetimes?.[parent.name]
    if (lifetime) {
      const definition = parent.getFields()[lifetime.field]
      if (!definition || definition.args.length || !["String", "Int", "Float"].includes(getNamedType(definition.type).name))
        throw new CompileError([`Invalid lifetime field ${parent.name}.${lifetime.field}`])
      if (!["unix-seconds", "rfc3339", "sqlite-utc"].includes(lifetime.format))
        throw new CompileError([`Invalid lifetime format for ${parent.name}`])
      if (!present.has(lifetime.field)) additions.push(field(lifetime.field))
    }
    if (!readSelection) for (const key of keyFieldsOf(schema, parent.name, options) ?? []) {
      if (!present.has(key)) additions.push(field(key))
    }
    if (!streamProjection && !readSelection && versionFieldOf(parent, options) === RECORD_VERSION && !present.has(RECORD_VERSION)) {
      additions.push(field(RECORD_VERSION))
    }
  }
  return { ...selectionSet, selections: [...additions, ...selections] }
}

export function localsOf(node: FragmentDefinitionNode): Locals {
  const declared = declaredArguments(node)
  return declared ? { fragment: node.name.value, names: new Set(declared.map((argument) => argument.name)) } : undefined
}

function argumentSpec(name: string, value: ValueNode, locals?: Locals): ArgumentSpec {
  switch (value.kind) {
    case Kind.VARIABLE: {
      const variable = value.name.value
      return { kind: "variable", name, variable: locals?.names.has(variable) ? scopedName(locals.fragment, variable) : variable }
    }
    case Kind.OBJECT:
      return {
        kind: "object",
        name,
        fields: value.fields.map((entry) => argumentSpec(entry.name.value, entry.value, locals)),
      }
    case Kind.LIST:
      return { kind: "list", name, items: value.values.map((item, index) => argumentSpec(String(index), item, locals)) }
    case Kind.NULL:
      return { kind: "literal", name, value: null }
    case Kind.INT:
      return { kind: "literal", name, value: Number.parseInt(value.value, 10) }
    case Kind.FLOAT:
      return { kind: "literal", name, value: Number.parseFloat(value.value) }
    case Kind.BOOLEAN:
      return { kind: "literal", name, value: value.value }
    default:
      return { kind: "literal", name, value: value.value }
  }
}

function fragmentArgumentSpec(argument: SpreadArgument, locals: Locals): FragmentArgumentSpec {
  return {
    name: argument.name,
    ...(argument.passed ? { value: argumentSpec(argument.name, argument.passed, locals) } : {}),
    ...(argument.defaultValue ? { defaultValue: valueFromASTUntyped(argument.defaultValue) } : {}),
  }
}

function argumentsOf(nodes: readonly ArgumentNode[] | undefined, locals?: Locals): ArgumentSpec[] {
  return (nodes ?? []).map((node) => argumentSpec(node.name.value, node.value, locals))
}

/** `options.locals`: the fragment being read, when it declares arguments. Inlined spreads are always of copies with their values written in. */
export function convert(
  schema: GraphQLSchema,
  selectionSet: SelectionSetNode,
  parent: GraphQLCompositeType,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  inlineSpreads: boolean,
  options: ConvertOptions,
  compileNested: NestedCompiler
): Selection[] {
  const locals = options.locals
  const result: Selection[] = []
  for (const selection of selectionSet.selections) {
    const conditional = conditionsOf(selection.directives, options)
    if (selection.kind === Kind.FIELD) {
      const name = selection.name.value
      const responseKey = selection.alias?.value ?? name
      const args = argumentsOf(selection.arguments, locals)
      if (!selection.selectionSet && selection.directives?.some(d => d.name.value === "batch"))
        throw new CompileError([`${parent.name}.${name}: @batch requires a singular relation selection`])
      if (name === "__typename" || !selection.selectionSet) {
        result.push({ kind: "scalar", responseKey, fieldName: name, args, ...conditional })
        continue
      }
      const fieldDef = "getFields" in parent ? parent.getFields()[name] : undefined
      if (!fieldDef) throw new CompileError([`${parent.name}.${name} does not exist`])
      const named = getNamedType(fieldDef.type) as GraphQLCompositeType
      const batch = batchSpec(schema, parent, selection, named, fragments, options, compileNested)
      const connectionNames = { ...DEFAULT_CONNECTION, ...options.connection }
      const edgeNode = name === connectionNames.edges && isObjectType(named) && named.getFields()[connectionNames.node]
        ? selection.selectionSet.selections.find((s): s is FieldNode => s.kind === Kind.FIELD && s.name.value === connectionNames.node)
        : undefined
      result.push({
        kind: "link",
        ...(edgeNode ? { listNode: edgeNode.alias?.value ?? edgeNode.name.value } : {}),
        responseKey,
        fieldName: name,
        args,
        ...(batch ? { batch } : {}),
        plural: isPlural(fieldDef.type),
        types: possibleTypes(schema, named),
        selections: convert(schema, selection.selectionSet, named, fragments, inlineSpreads, options, compileNested),
        ...(connectionSpec(selection, options, fieldDef) ? { connection: connectionSpec(selection, options, fieldDef)! } : {}),
        ...conditional,
      })
    } else if (selection.kind === Kind.INLINE_FRAGMENT) {
      const typeCondition = selection.typeCondition?.name.value ?? null
      const target = typeCondition ? (schema.getType(typeCondition) as GraphQLCompositeType) : parent
      result.push({
        kind: "inline",
        typeCondition,
        possibleTypes: typeCondition ? possibleTypes(schema, target) : null,
        selections: convert(schema, selection.selectionSet, target, fragments, inlineSpreads, options, compileNested),
        ...conditional,
      })
    } else {
      const definition = fragments.get(selection.name.value)!
      const typeCondition = definition.typeCondition.name.value
      if (inlineSpreads) {
        const target = schema.getType(typeCondition) as GraphQLCompositeType
        result.push({
          kind: "inline",
          typeCondition,
          possibleTypes: possibleTypes(schema, target),
          selections: convert(schema, definition.selectionSet, target, fragments, true, { ...options, locals: undefined }, compileNested),
          ...conditional,
        })
      } else {
        const target = schema.getType(typeCondition) as GraphQLCompositeType
        const args = spreadArguments(definition, selection)
        result.push({
          kind: "spread",
          name: selection.name.value,
          typeCondition,
          possibleTypes: possibleTypes(schema, target),
          ...(args ? { arguments: args.map((argument) => fragmentArgumentSpec(argument, locals)) } : {}),
          ...conditional,
        })
      }
    }
  }
  // The reader builds one object per response key: a link selected more than once under one parent is read as one.
  return inlineSpreads ? result : mergeLinks(result, possibleTypes(schema, parent), options)
}
