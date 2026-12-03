import { afterDelay, cancelTimer, nowOf } from "./errors.js"
import { addHoldersOfType } from "./planning.js"
import type { LiveOptions, ResyncCallback, Targets } from "./types.js"

/** Coalesced burst-repair tracker shared across all live types. */
export interface BurstTracker {
  clear(): void
  drop(typename: string): void
  note(typename: string): void
  readonly totals: ReadonlyMap<string, { readonly count: number; readonly at: number }>
}

export function createBurstTracker(
  options: LiveOptions,
  holders: ReadonlyMap<string, Targets>,
  lists: ReadonlyMap<string, readonly string[]>,
  resync: ResyncCallback,
  onChange: () => void
): BurstTracker {
  const entries = new Map<string, { count: number; last: number }>()
  let timer: unknown = null
  let started = 0
  const requests = new Map<string, object>()
  const totals = new Map<string, { count: number; at: number }>()

  const clear = () => {
    if (timer !== null) cancelTimer(options, timer)
    timer = null
    entries.clear()
  }

  const schedule = () => {
    if (timer !== null) cancelTimer(options, timer)
    timer = null
    if (!entries.size || options.burstRead === false) return
    const config = options.burstRead
    const quietAt = Math.max(...[...entries.values()].map((entry) => entry.last)) + Math.max(1, config?.settleMs ?? 500)
    const due = Math.min(quietAt, started + Math.max(1, config?.maxWaitMs ?? 10000))
    timer = afterDelay(
      options,
      () => {
        timer = null
        const since = Math.max(...[...entries.values()].map((entry) => entry.last))
        const types = [...entries].filter(([, entry]) => entry.count >= Math.max(1, config?.events ?? 32)).map(([type]) => type)
        entries.clear()
        const affected = new Set<string>()
        for (const type of types) addHoldersOfType(affected, holders, lists, type)
        // One callback per request, even if several types share that request.
        if (affected.size) {
          resync(
            affected,
            "burst",
            (holder, request) => {
              for (const type of types) {
                if (!lists.get(holder)?.includes(type) && !holders.get(holder)?.get(type)?.size) continue
                if (requests.get(type) === request) continue
                requests.set(type, request)
                const previous = totals.get(type)
                totals.set(type, { count: (previous?.count ?? 0) + 1, at: nowOf(options) })
              }
              onChange()
            },
            since
          )
        }
      },
      Math.max(0, due - nowOf(options))
    )
  }

  const drop = (typename: string) => {
    entries.delete(typename)
    schedule()
  }

  const note = (typename: string) => {
    if (options.burstRead === false) return
    const config = options.burstRead
    const at = nowOf(options)
    if (!entries.size) started = at
    const previous = entries.get(typename)
    const count = previous && at - previous.last < (config?.settleMs ?? 500) ? previous.count + 1 : 1
    // Once qualified, keep the type until the shared window drains.
    const threshold = Math.max(1, config?.events ?? 32)
    entries.set(typename, { count: previous && previous.count >= threshold ? Math.max(threshold, count) : count, last: at })
    schedule()
  }

  return { clear, drop, note, totals }
}
