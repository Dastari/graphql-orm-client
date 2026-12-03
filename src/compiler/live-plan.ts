import {
  Kind,
  getNamedType,
  isNonNullType,
  isObjectType,
  parse,
  visit,
  type ASTNode,
  type DocumentNode,
  type FragmentDefinitionNode,
  type GraphQLCompositeType,
  type GraphQLObjectType,
  type GraphQLSchema,
  type OperationDefinitionNode,
  type SelectionSetNode,
} from "graphql"
import type { FragmentArtifact, LiveArtifact, OperationArtifact, Selection } from "../artifact.js"
import { batchForeignKey } from "./batch.js"
import { declaredArguments } from "./fragment-arguments.js"
import { changedStreamOf, clientMetadataIndex, keyFieldsOf, keylessCause, pollReason, versionFieldOf } from "./schema-info.js"
import { conditionOf, localsOf, never } from "./selections.js"
import {
  CompileError,
  NODE_ID,
  matchesPath,
  type CompileOptions,
  type LiveAreaReport,
  type NestedCompiler,
  type PolicyReporter,
  type ProjectionOptions,
} from "./types.js"

export function isFragmentLive(
  schema: GraphQLSchema,
  node: FragmentDefinitionNode,
  parent: GraphQLCompositeType,
  paths: ReadonlyMap<FragmentDefinitionNode | OperationDefinitionNode, readonly string[]>,
  options: CompileOptions
): boolean {
  const directive = node.directives?.find((d) => d.name.value === "live")
  const enabled = directive?.arguments?.find((a) => a.name.value === "enabled")?.value
  if (enabled?.kind === Kind.BOOLEAN && !enabled.value) return false
  if (directive) return true
  // A keyless value type has no identity and no stream, and its data comes with its parent.
  if (!isObjectType(parent) || !keyFieldsOf(schema, parent.name, options)) return false
  const setting = options.live
  return setting === "default" || typeof setting === "object" &&
    (paths.get(node) ?? []).some((file) => !file.startsWith("<document ") && setting.default.some((glob) => matchesPath(file, glob)))
}

export function compileLive(
  schema: GraphQLSchema,
  fragments: Readonly<Record<string, FragmentArtifact>>,
  fragmentNodes: ReadonlyMap<string, FragmentDefinitionNode>,
  options: CompileOptions,
  compileNested: NestedCompiler,
  followedTypes: ReadonlySet<string> = new Set()
): { live: Record<string, LiveArtifact>; liveUnavailable: string[] } {
  if (options.liveSelection === "as-written" && options.onWarning) {
    compileLive(schema, fragments, fragmentNodes, { ...options, liveSelection: "full" }, compileNested, followedTypes)
  }
  const byType = new Map<string, string[]>()
  const liveUnavailable: string[] = []
  for (const fragment of Object.values(fragments)) {
    if (!fragment.live) continue
    const type = schema.getType(fragment.typeCondition)
    if (!type || !isObjectType(type)) {
      if (!liveUnavailable.includes(fragment.typeCondition)) liveUnavailable.push(fragment.typeCondition)
      continue
    }
    byType.set(type.name, [...(byType.get(type.name) ?? []), fragment.name])
  }
  for (const typename of followedTypes) {
    if (!byType.has(typename)) byType.set(typename, [])
  }
  const meta = clientMetadataIndex(options.clientMetadata)
  const live: Record<string, LiveArtifact> = {}
  for (const [typename, names] of [...byType].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const stream = changedStreamOf(schema, typename, options)
    const keyFields = keyFieldsOf(schema, typename, options)
    const signalOnly = names.length === 0
    if (!stream || (!keyFields && !signalOnly)) {
      liveUnavailable.push(typename)
      continue
    }
    const effectiveKeys = keyFields ?? []
    const { fieldName, entity, action, changeKind, idField, keyField, started, replay, arg, mode } = stream
    if (options.liveSelection === "as-written") {
      const withArguments = names.filter((name) => declaredArguments(fragmentNodes.get(name)!))
      if (withArguments.length) throw new CompileError(withArguments.map((name) =>
        `Fragment ${name} is live and declares arguments. With liveSelection: "as-written" the ${typename} stream spreads ${name}, and one stream is shared by every query that holds a ${typename}, so it can't carry one spread's arguments. ` +
        `Remove liveSelection: "as-written" (the default stream projection leaves fields with arguments out, and the queries holding the record read them again), or mark ${name} @live(enabled: false)`))
      const problems = names.flatMap((name) => variableUses(schema, fragmentNodes, name).map(({ site, verb, fragment, variable }) =>
        `Fragment ${name} is live, but ${site}${fragment === name ? "" : ` (in fragment ${fragment})`} ${verb} the operation variable $${variable}. ` +
        `With liveSelection: "as-written" the ${typename} stream spreads ${name}, and one stream is shared by every query that holds a ${typename}, so it can't carry one query's variables. ` +
        `Pass a literal value, move the selection to a fragment that isn't live, mark ${name} @live(enabled: false), or remove liveSelection: "as-written": ` +
        `the default stream projection leaves the field out and the queries holding the record read it again with their own variables.`))
      if (problems.length) throw new CompileError(problems)
    }
    const operationName = `Live${typename}`
    const varDecls: string[] = []
    const argUses: string[] = []
    if (arg) {
      varDecls.push(`$${arg.name}: ${String(arg.type)}`)
      argUses.push(`${arg.name}: $${arg.name}`)
    }
    if (started) argUses.push(`${started.arg.name}: true`)
    if (replay) {
      varDecls.push(`$${replay.arg.name}: ${String(replay.arg.type)}`)
      argUses.push(`${replay.arg.name}: $${replay.arg.name}`)
    }
    const variables = varDecls.length ? `(${varDecls.join(", ")})` : ""
    const argumentUse = argUses.length ? `(${argUses.join(", ")})` : ""
    const selectedIdField = effectiveKeys.length === 1 && idField ? idField.name : undefined
    const selectedKeyField = !selectedIdField && effectiveKeys.length > 0 && keyField && effectiveKeys.every((k) => k in (getNamedType(keyField.type) as GraphQLObjectType).getFields())
      ? keyField.name
      : undefined
    const eventFieldParts = [action.name]
    if (changeKind) eventFieldParts.push(changeKind.name)
    if (selectedIdField) eventFieldParts.push(selectedIdField)
    else if (selectedKeyField) eventFieldParts.push(`${selectedKeyField} { ${effectiveKeys.join(" ")} }`)
    if (started) eventFieldParts.push(started.field.name)
    if (replay) eventFieldParts.push(replay.field.name)
    const eventFields = eventFieldParts.join(" ")
    const spreads = [...names].sort().map((name) => `...${name}`).join(" ")
    let operation: OperationArtifact
    let thinOperation: OperationArtifact | undefined
    const rereadFragments: string[] = []
    const build = (fields: readonly string[]) => {
      const source = `subscription ${operationName}${variables} { ${fieldName}${argumentUse} { ${eventFields} ${entity.name} { ${fields.join(" ")} } } }`
      return compileNested(schema, [source], { ...options, streamProjection: true } as ProjectionOptions).operations[operationName]!
    }
    if (signalOnly) {
      const allowedList = meta.get(typename)?.changed_stream?.carried_fields
      const allowed = allowedList ? new Set(allowedList) : undefined
      const signalFields = allowed ? effectiveKeys.filter((k) => allowed.has(k)) : effectiveKeys
      operation = build(signalFields.length ? signalFields : ["__typename"])
    } else if (options.liveSelection === "as-written") {
      const text = `subscription ${operationName}${variables} { ${fieldName}${argumentUse} { ${eventFields} ${entity.name} { ${spreads} } } }`
      const document: DocumentNode = {
        kind: Kind.DOCUMENT,
        definitions: [...parse(text).definitions, ...fragmentNodes.values()],
      }
      operation = compileNested(schema, [document], options).operations[operationName]!
    } else {
      const allowedList = meta.get(typename)?.changed_stream?.carried_fields
      const allowed = allowedList ? new Set(allowedList) : undefined
      const carried = new Set(allowed ? effectiveKeys.filter((k) => allowed.has(k)) : effectiveKeys)
      const type = schema.getType(typename) as GraphQLObjectType
      const version = versionFieldOf(type, options)
      if (version && (!allowed || allowed.has(version))) carried.add(version)
      // A field a live fragment selects only under `@skip`/`@include` stays out of the stream: the stream has no variables to
      // evaluate the condition with. Its holders read it again with their own.
      const inspect = (set: SelectionSetNode, fragment: string, stack = new Set<string>(), conditional = false) => {
        for (const selection of set.selections) {
          const condition = conditionOf(selection.directives, options)
          if (condition === "never") continue
          const under = conditional || condition === "variable"
          if (selection.kind === Kind.FRAGMENT_SPREAD) {
            if (!stack.has(selection.name.value)) {
              const next = new Set(stack).add(selection.name.value)
              inspect(fragmentNodes.get(selection.name.value)!.selectionSet, fragment, next, under)
            }
          } else if (selection.kind === Kind.INLINE_FRAGMENT) inspect(selection.selectionSet, fragment, stack, under)
          else if (under) {
            if (selection.name.value !== "__typename") conditionalOnly.push([fragment, selection.name.value])
          } else {
            const name = selection.name.value
            const def = type.getFields()[name]
            const batch = selection.directives?.find(d => d.name.value === "batch")
            if (batch) {
              const fk = batchForeignKey(typename, selection, options)
              if (fk) {
                if (!allowed || allowed.has(fk)) carried.add(fk)
                else {
                  rereadFragments.push(fragment)
                  options.onWarning?.(`Fragment ${fragment}: stream excludes ${typename}.${fk}`)
                }
              }
              continue
            }
            const excluded = name === NODE_ID || !!selection.selectionSet || !!selection.arguments?.length || !!def?.args.length || (allowed !== undefined && !allowed.has(name))
            if (excluded) {
              if (name !== NODE_ID) rereadFragments.push(fragment)
              options.onWarning?.(`Fragment ${fragment}: stream excludes ${typename}.${name}`)
            } else if (name !== "__typename") carried.add(name)
          }
        }
      }
      const conditionalOnly: [fragment: string, field: string][] = []
      for (const name of names) inspect(fragmentNodes.get(name)!.selectionSet, name)
      // One the stream carries for another fragment, which selects it unconditionally, needs no re-read.
      for (const [fragment, fieldName] of conditionalOnly) {
        if (carried.has(fieldName)) continue
        rereadFragments.push(fragment)
        options.onWarning?.(`Fragment ${fragment}: stream excludes ${typename}.${fieldName}, selected under @skip or @include`)
      }
      // Other fragments on a held record may ask for fields absent from the live union.
      const compare = (set: SelectionSetNode, fragment: string, seen = new Set<string>()) => {
        for (const selection of set.selections) {
          if (conditionOf(selection.directives, options) === "never") continue
          if (selection.kind === Kind.FRAGMENT_SPREAD) {
            if (!seen.has(selection.name.value)) compare(fragmentNodes.get(selection.name.value)!.selectionSet, fragment, new Set(seen).add(selection.name.value))
          } else if (selection.kind === Kind.INLINE_FRAGMENT) compare(selection.selectionSet, fragment, seen)
          else if (!selection.directives?.some(d => d.name.value === "batch") && selection.name.value !== NODE_ID && selection.name.value !== "__typename" &&
            (selection.selectionSet || selection.arguments?.length || !carried.has(selection.name.value))) rereadFragments.push(fragment)
        }
      }
      for (const fragment of Object.values(fragments)) {
        if (fragment.typeCondition === typename) compare(fragmentNodes.get(fragment.name)!.selectionSet, fragment.name)
      }
      operation = build(carried.size ? [...carried] : effectiveKeys)
      thinOperation = build(effectiveKeys)
    }
    live[typename] = {
      typename,
      mode,
      field: fieldName,
      entityField: entity.name,
      actionField: action.name,
      ...(changeKind ? { changeKindField: changeKind.name } : {}),
      ...(selectedIdField ? { idField: selectedIdField } : {}),
      ...(selectedKeyField ? { keyField: selectedKeyField } : {}),
      ...(started ? { startedField: started.field.name } : {}),
      ...(replay ? { afterArg: replay.arg.name, cursorField: replay.field.name } : {}),
      keyArgument: arg?.name ?? null,
      keyFields: effectiveKeys,
      keyOptional: arg !== undefined && !isNonNullType(arg.type),
      operation,
      ...(thinOperation ? { thinOperation, rereadFragments: [...new Set(rereadFragments)] } : {}),
    }
  }
  return { live, liveUnavailable: liveUnavailable.sort() }
}

/**
 * Where a fragment, or a fragment it spreads, uses an operation variable: in a field's arguments or
 * directives, or in a directive on a fragment spread or inline fragment.
 */
function variableUses(
  schema: GraphQLSchema,
  fragmentNodes: ReadonlyMap<string, FragmentDefinitionNode>,
  name: string
): { site: string; verb: "takes" | "uses"; fragment: string; variable: string }[] {
  const uses: { site: string; verb: "takes" | "uses"; fragment: string; variable: string }[] = []
  const note = (node: ASTNode, site: string, verb: "takes" | "uses", fragment: string) => {
    const variables = new Set<string>()
    // A fragment's own argument isn't an operation variable: a spread passes it.
    const locals = localsOf(fragmentNodes.get(fragment)!)
    visit(node, { Variable(variable) { if (!locals?.names.has(variable.name.value)) variables.add(variable.name.value) } })
    for (const variable of variables) uses.push({ site, verb, fragment, variable })
  }
  const seen = new Set<string>()
  const walk = (set: SelectionSetNode, parent: GraphQLCompositeType | undefined, fragment: string) => {
    for (const selection of set.selections) {
      if (selection.kind === Kind.FRAGMENT_SPREAD) {
        for (const directive of selection.directives ?? []) note(directive, `the spread ...${selection.name.value}`, "uses", fragment)
        const spread = fragmentNodes.get(selection.name.value)
        if (spread && !seen.has(spread.name.value)) {
          seen.add(spread.name.value)
          walk(spread.selectionSet, schema.getType(spread.typeCondition.name.value) as GraphQLCompositeType, spread.name.value)
        }
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        const target = selection.typeCondition ? schema.getType(selection.typeCondition.name.value) as GraphQLCompositeType : parent
        for (const directive of selection.directives ?? []) note(directive, `an inline fragment on ${target?.name ?? "?"}`, "uses", fragment)
        walk(selection.selectionSet, target, fragment)
      } else {
        const def = parent && "getFields" in parent ? parent.getFields()[selection.name.value] : undefined
        note({ ...selection, selectionSet: undefined }, `${parent?.name ?? "?"}.${selection.name.value}`, "takes", fragment)
        if (selection.selectionSet) walk(selection.selectionSet, def ? getNamedType(def.type) as GraphQLCompositeType : undefined, fragment)
      }
    }
  }
  const node = fragmentNodes.get(name)!
  seen.add(name)
  walk(node.selectionSet, schema.getType(node.typeCondition.name.value) as GraphQLCompositeType, name)
  return uses
}

export function checkLivePolicies(
  schema: GraphQLSchema,
  fragments: Readonly<Record<string, FragmentArtifact>>,
  fragmentNodes: ReadonlyMap<string, FragmentDefinitionNode>,
  liveUnavailable: readonly string[],
  options: CompileOptions,
  report: PolicyReporter,
  policyProblems: string[],
  operationNodes: readonly OperationDefinitionNode[] = [],
  operations: Readonly<Record<string, OperationArtifact>> = {}
): void {
  // A type with a usable stream and no key can't be live. Its fragments are named for that cause, not for a missing stream.
  const keyless = (typename: string): boolean => {
    const type = schema.getType(typename)
    return !!type && isObjectType(type) && !keyFieldsOf(schema, typename, options) && !!changedStreamOf(schema, typename, options)
  }
  for (const [name, node] of fragmentNodes) {
    const typename = fragments[name]!.typeCondition
    if (fragments[name]?.live && node.directives?.some((d) => d.name.value === "live") && liveUnavailable.includes(typename) && !pollReason(node)) {
      const { cause, fix } = keylessCause(typename, options)
      report("liveWithoutStream", node, keyless(typename)
        ? `${typename} has a Changed stream, but ${cause}, so it can't be live. ${fix}, use @live(enabled: false), or add @poll(reason: "why polling is needed")`
        : `${typename} has no usable Changed stream; use @live(enabled: false) or add @poll(reason: "why polling is needed")`)
    }
  }
  for (const node of operationNodes) {
    const followed = operations[node.name!.value]?.follows
    if (!followed || pollReason(node)) continue
    for (const typename of followed) {
      if (liveUnavailable.includes(typename)) {
        report("liveWithoutStream", node, `${typename} has no usable Changed stream; remove it from @follows or add @poll(reason: "why polling is needed")`)
      }
    }
  }
  // Under any live setting, an unmarked fragment on a keyless type with a stream stays as it is and won't update on screen.
  const byType = new Map<string, string[]>()
  for (const [name, node] of fragmentNodes) {
    const typename = fragments[name]!.typeCondition
    if (!fragments[name]!.live && !node.directives?.some((directive) => directive.name.value === "live") && keyless(typename))
      byType.set(typename, [...(byType.get(typename) ?? []), name])
  }
  const level = options.strict?.fragmentNotLive ?? "warn"
  if (level !== "off") for (const [typename, names] of [...byType].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const { cause, fix } = keylessCause(typename, options)
    const one = names.length === 1
    const message = `${typename} has a Changed stream, but ${cause}, so it can't be live and ${one ? "fragment" : "fragments"} ${names.sort().join(", ")} won't update on screen. ${fix}, or mark ${one ? "it" : "them"} @live(enabled: false) if that's meant. [strict.fragmentNotLive]`
    if (level === "error") policyProblems.push(message)
    else (options.onWarning ?? console.warn)(message)
  }
  const meta = clientMetadataIndex(options.clientMetadata)
  const notLive = [...fragmentNodes].filter(([name, node]) => {
    const fragment = fragments[name]
    if (!fragment || fragment.live || node.directives?.some((directive) => directive.name.value === "live")) return false
    const type = schema.getType(fragment.typeCondition)
    if (!type || !isObjectType(type) || !keyFieldsOf(schema, type.name, options)) return false
    const rootField = options.liveField?.(type.name) ?? meta.get(type.name)?.changed_stream?.root_field ?? `${type.name}Changed`
    return !!schema.getSubscriptionType()?.getFields()[rootField]
  }).map(([name]) => name)
  if (notLive.length && level !== "off") {
    const message = `${notLive.length === 1 ? "Fragment" : "Fragments"} ${notLive.sort().join(", ")} won't update on screen: the type has a Changed stream, but the fragment isn't live. Mark it @live, or @live(enabled: false) if that's meant. [strict.fragmentNotLive]`
    if (level === "error") policyProblems.push(message)
    else (options.onWarning ?? console.warn)(message)
  }
}

export function buildLiveAreas(
  schema: GraphQLSchema,
  fragments: Readonly<Record<string, FragmentArtifact>>,
  fragmentNodes: ReadonlyMap<string, FragmentDefinitionNode>,
  liveUnavailable: readonly string[],
  paths: ReadonlyMap<FragmentDefinitionNode | OperationDefinitionNode, readonly string[]>,
  options: CompileOptions
): LiveAreaReport[] {
  const patterns = (options.live as { readonly default: readonly string[] }).default
  const fragmentFiles = [...fragmentNodes.values()].flatMap((node) => paths.get(node) ?? []).filter((file) => !file.startsWith("<document "))
  for (const glob of patterns) if (!fragmentFiles.some((file) => matchesPath(file, glob)))
    (options.onWarning ?? console.warn)(`live.default pattern "${glob}" matches no file that defines a fragment, so it makes nothing live. A pattern matches the file a fragment is written in, not the files that spread it.${fragmentFiles.length ? "" : " No fragment here has a source path to match."}`)
  // What each pattern did, so a trial reports itself instead of needing a diff of the generated module.
  const outcome = (name: string, node: FragmentDefinitionNode): Exclude<keyof LiveAreaReport, "pattern" | "files" | "fragments"> => {
    const directive = node.directives?.find((d) => d.name.value === "live")
    const enabled = directive?.arguments?.find((a) => a.name.value === "enabled")?.value
    if (enabled?.kind === Kind.BOOLEAN && !enabled.value) return "optedOut"
    if (directive) return "alreadyLive"
    const typename = fragments[name]!.typeCondition
    const type = schema.getType(typename)
    if (!type || !isObjectType(type)) return "abstract"
    if (!keyFieldsOf(schema, typename, options)) return "keyless"
    return liveUnavailable.includes(typename) ? "withoutStream" : "newlyLive"
  }
  return patterns.map((pattern) => {
    const report = { pattern, files: [] as string[], fragments: [] as string[], newlyLive: [] as string[], alreadyLive: [] as string[], optedOut: [] as string[], keyless: [] as string[], withoutStream: [] as string[], abstract: [] as string[] }
    for (const [name, node] of fragmentNodes) {
      const files = (paths.get(node) ?? []).filter((file) => !file.startsWith("<document ") && matchesPath(file, pattern))
      if (!files.length) continue
      report.files.push(...files)
      report.fragments.push(name)
      report[outcome(name, node)].push(name)
    }
    for (const list of Object.values(report)) if (Array.isArray(list)) list.sort()
    return { ...report, files: [...new Set(report.files)] }
  })
}

export function warnImplicitLiveUnavailable(
  fragments: Readonly<Record<string, FragmentArtifact>>,
  fragmentNodes: ReadonlyMap<string, FragmentDefinitionNode>,
  liveUnavailable: readonly string[],
  paths: ReadonlyMap<FragmentDefinitionNode | OperationDefinitionNode, readonly string[]>,
  options: CompileOptions
): void {
  for (const typename of liveUnavailable) {
    const implicit = [...fragmentNodes].filter(([name, node]) => fragments[name]?.live && fragments[name]?.typeCondition === typename && !node.directives?.some((d) => d.name.value === "live"))
    for (const [name, node] of implicit) (options.onWarning ?? console.warn)(`Fragment ${name} (${paths.get(node)?.join(", ")}): ${typename} has no usable Changed stream; automatic live fallback polls and health reports no-stream. Use @live(enabled: false) to opt out.`)
  }
}

export function applyLiveRereads(
  operations: Record<string, OperationArtifact>,
  live: Readonly<Record<string, LiveArtifact>>,
  options: CompileOptions
): void {
  if (options.liveSelection === "as-written") return
  const scalars = (selections: readonly Selection[]): string[] => selections.flatMap((selection) =>
    selection.kind === "scalar" ? [selection.fieldName] : selection.kind === "inline" ? scalars(selection.selections) : [])
  const entitySelection = (selections: readonly Selection[], typename: string): readonly Selection[] => {
    for (const selection of selections) {
      if (selection.kind === "link") {
        if (selection.types.includes(typename)) return selection.selections
        const nested = entitySelection(selection.selections, typename)
        if (nested.length) return nested
      }
    }
    return []
  }
  const carries = new Map(Object.values(live).map((artifact) => [artifact.typename, new Set(scalars(entitySelection(artifact.operation.normalization, artifact.typename)))]))
  for (const [name, operation] of Object.entries(operations)) {
    const stale = new Set<string>()
    const compare = (selections: readonly Selection[], typename: string) => {
      const carried = carries.get(typename)
      for (const selection of selections) {
        if (never(selection.conditions)) continue
        if (selection.kind === "inline") compare(selection.selections, typename)
        if (selection.kind === "scalar" && carried && selection.fieldName !== NODE_ID &&
          (selection.args.length || !carried.has(selection.fieldName))) stale.add(typename)
        if (selection.kind === "link") {
          if (carried && !selection.batch) stale.add(typename)
          for (const type of selection.types) compare(selection.selections, type)
        }
      }
    }
    compare(operation.normalization, operation.rootType)
    operations[name] = { ...operation, liveReread: [...stale].sort() }
  }
}

export function implicitLiveFragments(
  fragments: Readonly<Record<string, FragmentArtifact>>,
  fragmentNodes: ReadonlyMap<string, FragmentDefinitionNode>
): string[] {
  return [...fragmentNodes]
    .filter(([name, node]) => fragments[name]?.live && !node.directives?.some((d) => d.name.value === "live"))
    .map(([name]) => name)
    .sort()
}
