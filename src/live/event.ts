import type { LinkSelection, LiveArtifact, OperationArtifact, Selection } from "../artifact.js"
import type { GraphQLResponse } from "../client.js"
import { included } from "../store/arguments.js"
import { contextOf, identify, normalize, versionAccepted } from "../store/normalize.js"
import { sameValue, type Store } from "../store/store.js"
import { hasHeldRecord, listHoldersOf } from "./planning.js"
import type { LiveEventDetail, Targets } from "./types.js"

let subscriptionCount = 0

/** Maximum unheld record scalar snapshots kept per active list type (LRU). */
export const MAX_UNHELD_PER_TYPE = 2000

/** Per-type bounded LRU cache of last-seen carried scalars for unheld records on active list streams. */
export type UnheldCache = Map<string, Map<string, Readonly<Record<string, unknown>>>>

function findFieldLink(selections: readonly Selection[], fieldName: string, variables: Record<string, unknown>): LinkSelection | undefined {
  for (const selection of selections) {
    if (!included(selection.conditions, variables)) continue
    if (selection.kind === "link" && selection.fieldName === fieldName) return selection
    if (selection.kind === "inline") {
      const found = findFieldLink(selection.selections, fieldName, variables)
      if (found) return found
    }
  }
  return undefined
}

/**
 * Extract zero-arg scalar fields carried by `entity` according to `operation.normalization`.
 * A field selected under multiple aliases with disagreeing values is excluded.
 */
function extractCarriedScalars(
  operation: OperationArtifact,
  field: string,
  entityField: string,
  typename: string,
  variables: Record<string, unknown>,
  entity: Record<string, unknown>
): Record<string, unknown> {
  const payloadLink = findFieldLink(operation.normalization, field, variables)
  const entityLink = payloadLink ? findFieldLink(payloadLink.selections, entityField, variables) : undefined
  const values: Record<string, unknown> = {}
  const disqualified = new Set<string>()
  if (!entityLink) return values
  const walk = (selections: readonly Selection[]) => {
    for (const selection of selections) {
      if (!included(selection.conditions, variables)) continue
      if (selection.kind === "inline") {
        if (selection.possibleTypes === null || selection.possibleTypes.includes(typename)) walk(selection.selections)
        continue
      }
      if (selection.kind !== "scalar" || selection.args.length > 0) continue
      const { fieldName, responseKey } = selection
      if (fieldName === "__typename" || fieldName === "NodeId") continue
      if (!(responseKey in entity)) {
        disqualified.add(fieldName)
        continue
      }
      const next = entity[responseKey]
      if (fieldName in values && !sameValue(values[fieldName], next)) {
        disqualified.add(fieldName)
      } else {
        values[fieldName] = next
      }
    }
  }
  walk(entityLink.selections)
  for (const name of disqualified) delete values[name]
  return values
}

function keyValuesOf(target: Record<string, unknown> | null, keyFields: readonly string[] | undefined): Record<string, unknown> | undefined {
  if (!target || !keyFields?.length) return undefined
  const map: Record<string, unknown> = {}
  for (const k of keyFields) {
    if (!(k in target) || target[k] === undefined || target[k] === null) return undefined
    map[k] = target[k]
  }
  return map
}

function setLru(
  cache: UnheldCache,
  typename: string,
  id: string,
  snapshot: Readonly<Record<string, unknown>>,
  limit = MAX_UNHELD_PER_TYPE
): void {
  let typeMap = cache.get(typename)
  if (!typeMap) cache.set(typename, (typeMap = new Map()))
  if (typeMap.has(id)) typeMap.delete(id)
  else if (typeMap.size >= limit) {
    const oldest = typeMap.keys().next().value
    if (oldest !== undefined) typeMap.delete(oldest)
  }
  typeMap.set(id, snapshot)
}

/**
 * Process an inbound `Changed` event response: identify the entity, write or delete it in the store
 * when held, update freshness, and notify affected holders through `onEvent`.
 */
export function processLiveEvent(
  store: Store,
  artifact: LiveArtifact,
  response: GraphQLResponse,
  variables: Record<string, unknown>,
  keys: Readonly<Record<string, readonly string[]>>,
  thin: boolean,
  holders: ReadonlyMap<string, Targets>,
  lists: ReadonlyMap<string, readonly string[]>,
  onReceived: (typename: string, started?: boolean) => void,
  onEvent: (holders: ReadonlySet<string>, typename: string, stale: boolean, fragments: readonly string[], detail?: LiveEventDetail) => void,
  onCursor?: (cursor: string) => void,
  unheldSeen?: UnheldCache
): void {
  const { typename, field, entityField, actionField, changeKindField, idField, keyField, startedField, cursorField, rereadFragments = [] } = artifact
  const operation = thin ? artifact.thinOperation! : artifact.operation
  const payload = response.data?.[field] as Record<string, unknown> | null | undefined
  if (!payload) return
  if (cursorField && typeof payload[cursorField] === "string") onCursor?.(payload[cursorField] as string)
  if (startedField && payload[startedField] === true) return onReceived(typename, true)
  const entity = payload[entityField] as Record<string, unknown> | null | undefined
  const action = payload[actionField]
  const deleted = action === "DELETED"
  const propagated = changeKindField !== undefined && payload[changeKindField] === "PROPAGATED"
  const kf = keys[typename]
  const rawKey = keyField ? payload[keyField] : null
  const target = entity ?? (deleted
    ? rawKey && typeof rawKey === "object"
      ? { ...(rawKey as Record<string, unknown>), __typename: typename }
      : idField && kf?.length === 1
        ? { __typename: typename, [kf[0]!]: payload[idField] }
        : null
    : null)
  const id = target ? identify(target, keys) : null
  if (id === null) {
    if (action != null) {
      const listHolders = new Set(listHoldersOf(lists, typename))
      if (listHolders.size) {
        onReceived(typename)
        onEvent(listHolders, typename, thin, rereadFragments)
      }
    }
    return
  }
  const keyValues = keyValuesOf(target, kf)
  // A stream without keys carries every record of the type; only held records are written.
  onReceived(typename)
  const listHolders = new Set(listHoldersOf(lists, typename))
  if (!hasHeldRecord(holders, typename, id)) {
    // Not written, so a stored copy is behind the server (`installFreshness`).
    store.freshness?.outdate(id)
    let unchangedFields: Set<string> | undefined
    if (unheldSeen && listHolders.size) {
      if (deleted || propagated || thin || !entity) {
        unheldSeen.get(typename)?.delete(id)
      } else if (action === "CREATED") {
        setLru(unheldSeen, typename, id, extractCarriedScalars(operation, field, entityField, typename, variables, entity))
      } else if (action === "UPDATED") {
        const incoming = extractCarriedScalars(operation, field, entityField, typename, variables, entity)
        const prev = unheldSeen.get(typename)?.get(id)
        const versionField = operation.versions[typename]
        const accepted = !prev || !versionField || versionAccepted(prev[versionField], incoming[versionField], operation.versionCompare?.[typename])
        if (prev && !store.hasOptimisticLayers) {
          unchangedFields = new Set<string>()
          for (const [name, value] of Object.entries(incoming)) {
            if (name in prev && sameValue(prev[name], value)) unchangedFields.add(name)
          }
        }
        if (!prev || accepted) setLru(unheldSeen, typename, id, prev ? { ...prev, ...incoming } : incoming)
      }
    }
    onEvent(listHolders, typename, thin, rereadFragments, {
      recordId: id,
      ...(keyValues ? { keyValues } : {}),
      ...(unchangedFields ? { unchangedFields } : {}),
    })
    return
  }
  // Held records live in the store; drop any prior unheld shadow snapshot for this id.
  unheldSeen?.get(typename)?.delete(id)
  // A child was deleted under this record, which still exists (graphql-orm 0.93.0, #290). The event says only that
  // something below it changed, so the queries holding it read again.
  const childDeleted = deleted && propagated
  const existing = store.get(id)
  const canDiff =
    action === "UPDATED" &&
    !propagated &&
    !thin &&
    entity != null &&
    existing !== undefined &&
    existing.__typename === typename &&
    !store.isRestored(id) &&
    !store.hasOptimisticLayers
  const beforeFields = canDiff ? new Map(existing.fields) : null
  if (childDeleted) {
    // Nothing to write.
  } else if (deleted) {
    store.delete(id)
  } else {
    const root = `client:subscription:${++subscriptionCount}`
    // The event payload has no key and nothing reads it afterwards, so it isn't kept. Objects
    // embedded in the changed entity stay with it.
    const embedded = new Set<string>()
    normalize(store, operation.normalization, response.data!, { ...contextOf(operation, variables), keys, embedded }, root, "Subscription")
    store.delete(root)
    for (const embeddedId of embedded) if (embeddedId.startsWith(`${root}.`)) store.delete(embeddedId)
  }
  const afterRecord = beforeFields ? store.get(id) : undefined
  let unchangedFields: Set<string> | undefined
  if (beforeFields && afterRecord && entity) {
    const incoming = extractCarriedScalars(operation, field, entityField, typename, variables, entity)
    unchangedFields = new Set<string>()
    for (const [name, value] of Object.entries(incoming)) {
      if (beforeFields.has(name) && afterRecord.fields.has(name)) {
        const prev = beforeFields.get(name)
        if (sameValue(prev, afterRecord.fields.get(name)) && sameValue(prev, value)) unchangedFields.add(name)
      }
    }
  }
  // The event said the record changed without carrying everything its holders read, so it isn't fresh (`installFreshness`).
  if (thin || childDeleted || rereadFragments.length) store.freshness?.outdate(id)
  store.publish()
  for (const [holder, targets] of holders) {
    if (targets.get(typename)?.has(id)) listHolders.add(holder)
  }
  onEvent(listHolders, typename, thin || childDeleted, rereadFragments, {
    recordId: id,
    ...(keyValues ? { keyValues } : {}),
    ...(unchangedFields ? { unchangedFields } : {}),
  })
}
