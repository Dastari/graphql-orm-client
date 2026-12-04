import type { LiveArtifact } from "../artifact.js"
import type { GraphQLResponse } from "../client.js"
import { contextOf, identify, normalize } from "../store/normalize.js"
import type { Store } from "../store/store.js"
import { hasHeldRecord, listHoldersOf } from "./planning.js"
import type { Targets } from "./types.js"

let subscriptionCount = 0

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
  onEvent: (holders: ReadonlySet<string>, typename: string, stale: boolean, fragments: readonly string[]) => void,
  onCursor?: (cursor: string) => void
): void {
  const { typename, field, entityField, actionField, changeKindField, idField, keyField, startedField, cursorField, rereadFragments = [] } = artifact
  const operation = thin ? artifact.thinOperation! : artifact.operation
  const payload = response.data?.[field] as Record<string, unknown> | null | undefined
  if (!payload) return
  if (cursorField && typeof payload[cursorField] === "string") onCursor?.(payload[cursorField] as string)
  if (startedField && payload[startedField] === true) return onReceived(typename, true)
  const entity = payload[entityField] as Record<string, unknown> | null | undefined
  const deleted = payload[actionField] === "DELETED"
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
    if (payload[actionField] != null) {
      const listHolders = new Set(listHoldersOf(lists, typename))
      if (listHolders.size) {
        onReceived(typename)
        onEvent(listHolders, typename, thin, rereadFragments)
      }
    }
    return
  }
  // A stream without keys carries every record of the type; only held records are written.
  onReceived(typename)
  const listHolders = new Set(listHoldersOf(lists, typename))
  if (!hasHeldRecord(holders, typename, id)) {
    // Not written, so a stored copy is behind the server (`installFreshness`).
    store.freshness?.outdate(id)
    onEvent(listHolders, typename, thin, rereadFragments)
    return
  }
  // A child was deleted under this record, which still exists (graphql-orm 0.93.0, #290). The event says only that
  // something below it changed, so the queries holding it read again.
  const childDeleted = deleted && changeKindField !== undefined && payload[changeKindField] === "PROPAGATED"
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
  // The event said the record changed without carrying everything its holders read, so it isn't fresh (`installFreshness`).
  if (thin || childDeleted || rereadFragments.length) store.freshness?.outdate(id)
  store.publish()
  for (const [holder, targets] of holders) {
    if (targets.get(typename)?.has(id)) listHolders.add(holder)
  }
  onEvent(listHolders, typename, thin || childDeleted, rereadFragments)
}
