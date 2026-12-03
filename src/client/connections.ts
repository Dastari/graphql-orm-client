import type { ConnectionSpec, LinkSelection, OperationArtifact, Selection } from "../artifact.js"
import { fieldStorageKey, included, type Variables } from "../store/arguments.js"
import type { Store } from "../store/store.js"
import { OperationError, type GraphQLErrorLike } from "./types.js"

/** Internal: one connection's part in a loaded-range refresh. */
export interface ConnectionRefresh {
  /** Rows to read again from its first page. */
  readonly loaded: number
  readonly pages: number
  readonly rows: number
  /** Another connection in the query shares its paging variable, so the refresh can't follow its cursor by itself. */
  readonly shared?: boolean
  /** Replace the whole stored list with what is read: rows past it, and the stored end cursor, are dropped. */
  readonly restart?: boolean
  onTruncated(value: boolean): void
  /** The server refused a cursor the refresh followed, and the refresh started again from the first page and succeeded. */
  onRestart?(code: string): void
}

/** A `@connection` list of a query, with its stored page info. */
export interface ConnectionInfo {
  spec: ConnectionSpec
  /** The operation variable holding its paging argument; null when the argument is written inline. */
  variable: string | null
  endCursor: string | null
  hasMore: boolean
  /** Rows in the stored list. */
  loaded: number
}

const declaredConnections = new WeakMap<OperationArtifact<any, any>, readonly { key: string; variable: string | null }[]>()

/** The `@connection` fields a query's own selections reach through single links, in order, with their paging variables. */
export function connectionsOf(artifact: OperationArtifact<any, any>): readonly { key: string; variable: string | null }[] {
  let found = declaredConnections.get(artifact)
  if (found) return found
  const list: { key: string; variable: string | null }[] = []
  const walk = (selections: readonly Selection[]): void => {
    for (const selection of selections) {
      if (selection.kind === "inline") walk(selection.selections)
      if (selection.kind !== "link" || selection.plural) continue
      if (!selection.connection) {
        walk(selection.selections)
        continue
      }
      const arg = selection.args.find((entry) => entry.name === selection.connection!.paging[0])
      list.push({ key: selection.connection.key, variable: arg?.kind === "variable" ? arg.variable : null })
    }
  }
  walk(artifact.selections)
  found = list
  declaredConnections.set(artifact, found)
  return found
}

/** Follow stored links from a record to each `@connection` field the selections read, in order. */
export function findConnections(
  store: Store,
  selections: readonly Selection[],
  variables: Variables,
  id: string,
  found: { spec: ConnectionSpec; selection: LinkSelection; id: string }[] = []
): { spec: ConnectionSpec; selection: LinkSelection; id: string }[] {
  const record = store.get(id)
  if (!record) return found
  for (const selection of selections) {
    if (!included(selection.conditions, variables)) continue
    if (selection.kind === "inline") {
      findConnections(store, selection.selections, variables, id, found)
      continue
    }
    if (selection.kind !== "link" || selection.plural) continue
    const ref = (record.fields.get(fieldStorageKey(selection, variables)) as { __ref?: string } | null | undefined)?.__ref
    if (!ref) continue
    if (selection.connection) found.push({ spec: selection.connection, selection, id: ref })
    else findConnections(store, selection.selections, variables, ref, found)
  }
  return found
}

/** Codes that say a request was refused for access, which a restart from the first page can't cure. */
export const ACCESS_CODES: ReadonlySet<string> = new Set(["UNAUTHENTICATED", "FORBIDDEN", "ACCESS_DENIED", "STEP_UP_REQUIRED"])

/** A refresh's request for a page after its first failed. */
export class ContinuationError extends OperationError {
  constructor(
    operation: string,
    errors: readonly GraphQLErrorLike[],
    /** The `@connection` key the request continued. */
    readonly connection: string
  ) {
    super(operation, errors)
  }
}

/** The response data of connection `key`, through single links from `data`. */
export function locateConnection(
  selections: readonly Selection[],
  data: Record<string, unknown>,
  key: string
): { selection: LinkSelection; data: Record<string, unknown> } | null {
  for (const selection of selections) {
    if (selection.kind === "inline") {
      const found = locateConnection(selection.selections, data, key)
      if (found) return found
    }
    if (selection.kind !== "link") continue
    const child = data[selection.responseKey]
    if (!child || typeof child !== "object" || Array.isArray(child)) continue
    if (selection.connection) {
      if (selection.connection.key === key) return { selection, data: child as Record<string, unknown> }
      continue
    }
    const found = locateConnection(selection.selections, child as Record<string, unknown>, key)
    if (found) return found
  }
  return null
}

/** The type of connection `key`'s nodes, or of the connection when that can't be found. */
export function connectionNodeType(selections: readonly Selection[], key: string): string {
  for (const selection of selections) {
    if (selection.kind !== "link" && selection.kind !== "inline") continue
    if (selection.kind === "link" && selection.connection?.key === key) {
      const spec = selection.connection
      const edges = selection.selections.find((entry): entry is LinkSelection => entry.kind === "link" && entry.fieldName === spec.edges)
      const node = edges?.selections.find((entry): entry is LinkSelection => entry.kind === "link" && entry.fieldName === spec.node)
      return node?.types[0] ?? selection.types[0] ?? spec.key
    }
    if (selection.kind === "link" && selection.connection) continue
    const found = connectionNodeType(selection.selections, key)
    if (found) return found
  }
  return ""
}

/**
 * The variables a loaded-range refresh sends: each refreshed connection's paging variable asks for its loaded rows, within the
 * bound, and at least the page the query asks for, since asking only for what's loaded would let a new row push one out of a
 * page with room. Connections sharing a variable get the largest.
 */
export function refreshVariables(artifact: OperationArtifact<any, any>, variables: Variables, refreshes: Readonly<Record<string, ConnectionRefresh>>): Variables {
  const limits = new Map<string, { spec: ConnectionSpec; limit: number }>()
  const visit = (selections: readonly Selection[]): void => {
    for (const selection of selections) {
      if (selection.kind === "inline") visit(selection.selections)
      if (selection.kind !== "link") continue
      const spec = selection.connection
      if (!spec) {
        visit(selection.selections)
        continue
      }
      const refresh = refreshes[spec.key]
      const arg = selection.args.find((entry) => entry.name === spec.paging[0])
      if (!refresh || !spec.limit || arg?.kind !== "variable" || refresh.loaded <= 0) continue
      const page = (variables[arg.variable] as Record<string, unknown> | undefined) ?? {}
      const limit = Math.max(Math.min(refresh.loaded, refresh.rows), Number(page[spec.limit]) || 0)
      if ((limits.get(arg.variable)?.limit ?? -1) < limit) limits.set(arg.variable, { spec, limit })
    }
  }
  visit(artifact.normalization)
  let result = variables
  for (const [variable, { spec, limit }] of limits) {
    const page = (variables[variable] as Record<string, unknown> | undefined) ?? {}
    result = { ...result, [variable]: { ...page, ...(spec.offset ? { [spec.offset]: page[spec.offset] ?? 0 } : {}), [spec.limit!]: limit } }
  }
  return result
}
