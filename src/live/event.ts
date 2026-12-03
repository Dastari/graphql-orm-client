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
  onReceived: (typename: string) => void,
  onEvent: (holders: ReadonlySet<string>, typename: string, stale: boolean, fragments: readonly string[]) => void
): void {
  const payload = response.data?.[artifact.field] as Record<string, unknown> | null | undefined
  const entity = payload?.[artifact.entityField] as Record<string, unknown> | null | undefined
  if (!payload || !entity) return
  const id = identify(entity, keys)
  if (id === null) return
  // A stream without keys carries every record of the type; only held records are written.
  onReceived(artifact.typename)
  const listHolders = new Set(listHoldersOf(lists, artifact.typename))
  if (!hasHeldRecord(holders, artifact.typename, id)) {
    // Not written, so a stored copy is behind the server (`installFreshness`).
    store.freshness?.outdate(id)
    onEvent(listHolders, artifact.typename, thin, artifact.rereadFragments ?? [])
    return
  }
  const deleted = payload[artifact.actionField] === "DELETED"
  // A child was deleted under this record, which still exists (graphql-orm 0.93.0, #290). The event says only that
  // something below it changed, so the queries holding it read again.
  const childDeleted = deleted && artifact.changeKindField !== undefined && payload[artifact.changeKindField] === "PROPAGATED"
  if (childDeleted) {
    // Nothing to write.
  } else if (deleted) {
    store.delete(id)
  } else {
    const root = `client:subscription:${++subscriptionCount}`
    // The event payload has no key and nothing reads it afterwards, so it isn't kept. Objects
    // embedded in the changed entity stay with it.
    const embedded = new Set<string>()
    normalize(store, artifact.operation.normalization, response.data!, { ...contextOf(artifact.operation, variables), keys, embedded }, root, "Subscription")
    store.delete(root)
    for (const embeddedId of embedded) if (embeddedId.startsWith(`${root}.`)) store.delete(embeddedId)
  }
  // The event said the record changed without carrying everything its holders read, so it isn't fresh (`installFreshness`).
  if (thin || childDeleted || artifact.rereadFragments?.length) store.freshness?.outdate(id)
  store.publish()
  for (const [holder, targets] of holders) {
    if (targets.get(artifact.typename)?.has(id)) listHolders.add(holder)
  }
  onEvent(listHolders, artifact.typename, thin || childDeleted, artifact.rereadFragments ?? [])
}
