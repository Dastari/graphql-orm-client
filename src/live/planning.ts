import type { LiveArtifact } from "../artifact.js"
import { encodeNodeId, type KeyPart } from "../node-id.js"
import type { Store } from "../store/store.js"
import type { ActiveType, LiveOptions, Targets } from "./types.js"

/** Every order of a composite key's fields. Keys have few fields; past six it's left to `identity-mismatch`. */
function orderings(fields: readonly string[]): readonly (readonly string[])[] {
  if (fields.length > 6) return []
  if (fields.length < 2) return [fields]
  return fields.flatMap((field, index) => orderings([...fields.slice(0, index), ...fields.slice(index + 1)]).map((rest) => [field, ...rest]))
}

/**
 * The `Key` value for a record: its single key, or an object of its composite key fields. Undefined when the
 * store no longer has the record, as after a `DELETED` event and before the query holding it reads again.
 */
function keyValue(store: Store, artifact: LiveArtifact, id: string): unknown {
  const record = store.get(id)
  const values = artifact.keyFields.map((field) => record?.fields.get(field))
  if (values.some((value) => value === undefined)) return undefined
  return values.length === 1 ? values[0] : Object.fromEntries(artifact.keyFields.map((field, i) => [field, values[i]]))
}

/**
 * A stream event has only key fields to identify its record, so they must encode to the id the record has.
 * The served schema doesn't give the key order: introspection through the router lists a composite key's
 * fields in another order than the server builds `NodeId` from. A record with a server `NodeId` shows which
 * order is right, so this finds it by exact match, without decoding the `NodeId`. If no order matches, events
 * could never reach the records, and they'd be dropped as being for a record nobody holds: the type stops
 * streaming and its holders poll. Returns true when a new mismatch was recorded.
 */
export function checkKeyIdentity(
  store: Store,
  artifact: LiveArtifact,
  id: string,
  keyOrder: Map<string, readonly string[]>,
  mismatched: Set<string>
): boolean {
  const { typename, keyFields } = artifact
  if (!artifact.thinOperation || mismatched.has(typename)) return false
  const record = store.get(id)
  if (!record) return false
  const parts = (fields: readonly string[]) => fields.map((field) => record.fields.get(field)) as KeyPart[]
  if (parts(keyFields).some((part) => typeof part !== "string" && typeof part !== "number" && typeof part !== "boolean")) return false
  if (encodeNodeId(typename, parts(keyOrder.get(typename) ?? keyFields)) === id) return false
  const order = orderings(keyFields).find((fields) => encodeNodeId(typename, parts(fields)) === id)
  if (order) {
    keyOrder.set(typename, order)
    return false
  }
  mismatched.add(typename)
  return true
}

/** Whether any holder keeps this record live. Asked for every event, so it doesn't build the union `collectHeld()` does. */
export function hasHeldRecord(holders: ReadonlyMap<string, Targets>, typename: string, id: string): boolean {
  for (const targets of holders.values()) if (targets.get(typename)?.has(id)) return true
  return false
}

/** Union of all held record ids per GraphQL type across every holder. */
export function collectHeld(holders: ReadonlyMap<string, Targets>): Map<string, Set<string>> {
  const union = new Map<string, Set<string>>()
  for (const targets of holders.values()) {
    for (const [typename, ids] of targets) {
      const set = union.get(typename) ?? new Set<string>()
      for (const id of ids) set.add(id)
      union.set(typename, set)
    }
  }
  return union
}

export function listHoldersOf(lists: ReadonlyMap<string, readonly string[]>, typename: string): string[] {
  return [...lists].filter(([, types]) => types.includes(typename)).map(([holder]) => holder)
}

/** Collect every holder (list or record) currently interested in `typename`. */
export function addHoldersOfType(
  into: Set<string>,
  holders: ReadonlyMap<string, Targets>,
  lists: ReadonlyMap<string, readonly string[]>,
  typename: string
): Set<string> {
  for (const holder of listHoldersOf(lists, typename)) into.add(holder)
  for (const [holder, targets] of holders) if (targets.get(typename)?.size) into.add(holder)
  return into
}

/**
 * Compute the desired subscription keys and variables for one type, keeping keys in stable chunks
 * in `keys` mode and recording any keyed overflow on `active`.
 */
export function planWantedStreams(
  store: Store,
  artifact: LiveArtifact,
  active: ActiveType,
  ids: readonly string[],
  list: boolean,
  thin: boolean,
  options: LiveOptions
): Map<string, Record<string, unknown>> {
  const wanted = new Map<string, Record<string, unknown>>()
  active.overflow = 0
  if (list) wanted.set("all", {})
  else if (ids.length > 0) {
    if (artifact.mode === "unkeyed" || (artifact.mode === "keys" && options.maxKeyedSubscriptions === 0 && artifact.keyOptional)) {
      wanted.set("all", {})
    } else if (artifact.mode === "key") {
      const max = options.maxKeyedSubscriptions ?? 50
      if (ids.length > max && artifact.keyOptional) {
        wanted.set("all", {})
      } else {
        for (const id of ids.slice(0, max)) {
          const value = keyValue(store, artifact, id)
          if (value !== undefined) wanted.set(id, { [artifact.keyArgument!]: value })
        }
        active.overflow = Math.max(0, ids.length - max)
      }
    } else {
      const max = Math.max(1, options.maxKeys ?? 500)
      const remaining = new Set(ids)
      for (const chunk of active.chunks) {
        for (const id of chunk) {
          if (!remaining.delete(id)) chunk.delete(id)
        }
      }
      for (const id of remaining) {
        let chunk = active.chunks.find((entry) => entry.size < max)
        if (!chunk) active.chunks.push((chunk = new Set()))
        chunk.add(id)
      }
      for (const chunk of active.chunks) {
        if (!chunk.size) continue
        const keys = [...chunk].sort()
        const values = keys.map((id) => keyValue(store, artifact, id)).filter((value) => value !== undefined)
        if (values.length) wanted.set(`keys:${keys.join(",")}`, { [artifact.keyArgument!]: values })
      }
    }
  }
  if (thin) {
    for (const [key, variables] of [...wanted]) {
      wanted.delete(key)
      wanted.set(`thin:${key}`, variables)
    }
  }
  return wanted
}

/** The record ids covered by one planned stream key. */
export function streamCoverage(artifact: LiveArtifact, active: ActiveType, ids: readonly string[], key: string): Set<string> {
  const rawKey = key.replace(/^thin:/, "")
  if (rawKey === "all") return new Set(ids)
  if (artifact.mode === "keys") return new Set(active.chunks.find((chunk) => rawKey === `keys:${[...chunk].sort().join(",")}`))
  return new Set([rawKey])
}

/** Record ids currently covered by open subscriptions in `keys` (defaults to all open subscriptions of `active`). */
export function coveredIds(active: ActiveType | undefined, keys: Iterable<string> = active?.subscriptions.keys() ?? []): Set<string> {
  const covered = new Set<string>()
  if (!active) return covered
  for (const key of keys) {
    if (active.subscriptions.has(key)) {
      for (const id of active.coverage.get(key) ?? []) covered.add(id)
    }
  }
  return covered
}
