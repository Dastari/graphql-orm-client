import type { OperationArtifact } from "../artifact.js"
import type { Client } from "./client.js"
import type { GraphQLErrorLike } from "./types.js"

export type RefetchResult = { found: boolean; errors: readonly GraphQLErrorLike[] }

/** One `refetchFragment` call waiting for a batched request. */
export interface RefetchCall {
  readonly id: string
  signal?: AbortSignal
  settled: boolean
  resolve(result: RefetchResult): void
  reject(error: unknown): void
  /** Stop listening to the call's signal. */
  release(): void
}

export interface RefetchQueue {
  batch: OperationArtifact
  single: OperationArtifact
  calls: RefetchCall[]
}

export function settle(call: RefetchCall, outcome: { result: RefetchResult } | { error: unknown }): void {
  if (call.settled) return
  call.settled = true
  call.release()
  if ("result" in outcome) call.resolve(outcome.result)
  else call.reject(outcome.error)
}

/**
 * A signal that aborts once every call's signal has; none when a call has no signal. `release` stops listening to the calls'
 * signals, once the request has settled.
 */
export function sharedSignal(calls: readonly RefetchCall[]): { signal?: AbortSignal; release(): void } {
  if (calls.some((call) => !call.signal)) return { release() {} }
  const controller = new AbortController()
  let open = calls.length
  const abort = () => { if (--open === 0) controller.abort() }
  for (const call of calls) {
    if (call.signal!.aborted) open--
    else call.signal!.addEventListener("abort", abort, { once: true })
  }
  if (open === 0) controller.abort()
  return { signal: controller.signal, release: () => { for (const call of calls) call.signal!.removeEventListener("abort", abort) } }
}

export function cancelled(): DOMException {
  return new DOMException("The request was cancelled", "AbortError")
}

/** Queue one `refetchFragment` call for this tick's batched `nodes(NodeIds)` request. */
export function enqueueRefetch(
  client: Client,
  queues: Map<string, RefetchQueue>,
  batch: OperationArtifact,
  single: OperationArtifact,
  id: string,
  maxNodes: number,
  signal: AbortSignal | undefined
): Promise<RefetchResult> {
  if (client.store.isDisposed) return Promise.reject(new Error("This client was disposed with its identity"))
  if (signal?.aborted) return Promise.reject(cancelled())
  return new Promise((resolve, reject) => {
    let queue = queues.get(batch.hash)
    if (!queue) {
      queue = { batch, single, calls: [] }
      queues.set(batch.hash, queue)
      queueMicrotask(() => flushRefetches(client, queues, batch.hash, maxNodes))
    }
    const call: RefetchCall = { id, settled: false, resolve, reject, release: () => {} }
    if (signal) {
      const abort = () => settle(call, { error: cancelled() })
      signal.addEventListener("abort", abort, { once: true })
      call.signal = signal
      call.release = () => signal.removeEventListener("abort", abort)
    }
    queue.calls.push(call)
  })
}

export function flushRefetches(
  client: Client,
  queues: Map<string, RefetchQueue>,
  hash: string,
  maxNodes: number
): void {
  const queue = queues.get(hash)
  queues.delete(hash)
  if (!queue) return
  const calls = queue.calls.filter((call) => !call.settled)
  if (client.store.isDisposed) {
    for (const call of calls) settle(call, { error: cancelled() })
    return
  }
  const ids = [...new Set(calls.map((call) => call.id))]
  // One record needs no list: send the lookup a single call sends.
  if (ids.length === 1) {
    const shared = sharedSignal(calls)
    refetchNode(client, queue.single, ids[0]!, shared.signal)
      .then(
        (result) => calls.forEach((call) => settle(call, { result })),
        (error: unknown) => calls.forEach((call) => settle(call, { error }))
      )
      .finally(shared.release)
    return
  }
  for (let start = 0; start < ids.length; start += maxNodes) {
    const chunk = ids.slice(start, start + maxNodes)
    const members = new Set(chunk)
    void refetchNodes(client, queue.batch, chunk, calls.filter((call) => members.has(call.id)))
  }
}

/** Read one record through `node(NodeId)`. */
export async function refetchNode(
  client: Client,
  query: OperationArtifact,
  id: string,
  signal: AbortSignal | undefined
): Promise<RefetchResult> {
  const { snapshot, errors } = await client.execute(query as OperationArtifact<{ node: unknown }>, { NodeId: id }, signal ? { signal } : {})
  const found = snapshot.data.node !== null && snapshot.data.node !== undefined
  if (!found && errors.length === 0) {
    client.store.delete(id)
    client.store.publish()
  }
  return { found, errors }
}

/** Read several records through `nodes(NodeIds)`, which answers in the order asked, with null for each it can't give. */
export async function refetchNodes(
  client: Client,
  query: OperationArtifact,
  ids: readonly string[],
  calls: readonly RefetchCall[]
): Promise<void> {
  let results: Map<string, RefetchResult>
  const { signal, release } = sharedSignal(calls)
  try {
    const { snapshot, errors } = await client.execute(query as OperationArtifact<{ nodes: readonly unknown[] | null }>, { NodeIds: ids }, signal ? { signal } : {})
    const nodes = snapshot.data.nodes
    const at = (error: GraphQLErrorLike) => (error.path?.[0] === "nodes" && typeof error.path[1] === "number" ? error.path[1] : null)
    const general = errors.filter((error) => at(error) === null)
    results = new Map()
    let removed = false
    ids.forEach((id, index) => {
      const own = [...general, ...errors.filter((error) => at(error) === index)]
      const found = Array.isArray(nodes) && nodes[index] !== null && nodes[index] !== undefined
      if (!found && own.length === 0 && Array.isArray(nodes)) {
        client.store.delete(id)
        removed = true
      }
      results.set(id, { found, errors: own })
    })
    if (removed) client.store.publish()
  } catch (error) {
    for (const call of calls) settle(call, { error })
    return
  } finally {
    release()
  }
  for (const call of calls) settle(call, { result: results.get(call.id)! })
}

/** Reject and drop all queued batched refetches when the client is disposed. */
export function clearRefetchQueues(queues: Map<string, RefetchQueue>): void {
  for (const queue of queues.values()) for (const call of queue.calls) settle(call, { error: cancelled() })
  queues.clear()
}
