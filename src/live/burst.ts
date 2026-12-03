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
  const config = options.burstRead
  const disabled = config === false
  const threshold = Math.max(1, (config ? config.events : undefined) ?? 32)
  const settleMs = Math.max(1, (config ? config.settleMs : undefined) ?? 500)
  const maxWaitMs = Math.max(1, (config ? config.maxWaitMs : undefined) ?? 10000)

  const maxLast = () => Math.max(...[...entries.values()].map((e) => e.last))
  const stop = () => {
    if (timer !== null) cancelTimer(options, timer)
    timer = null
  }
  const clear = () => {
    stop()
    entries.clear()
  }

  const schedule = () => {
    stop()
    if (!entries.size || disabled) return
    const due = Math.min(maxLast() + settleMs, started + maxWaitMs)
    timer = afterDelay(
      options,
      () => {
        timer = null
        const since = maxLast()
        const types = [...entries].filter(([, entry]) => entry.count >= threshold).map(([type]) => type)
        entries.clear()
        const affected = new Set<string>()
        for (const type of types) addHoldersOfType(affected, holders, lists, type)
        if (affected.size) {
          resync(
            affected,
            "burst",
            (holder, request) => {
              for (const type of types) {
                if (!lists.get(holder)?.includes(type) && !holders.get(holder)?.get(type)?.size) continue
                if (requests.get(type) === request) continue
                requests.set(type, request)
                totals.set(type, { count: (totals.get(type)?.count ?? 0) + 1, at: nowOf(options) })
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
    if (disabled) return
    const at = nowOf(options)
    if (!entries.size) started = at
    const previous = entries.get(typename)
    const count = previous && at - previous.last < settleMs ? previous.count + 1 : 1
    entries.set(typename, { count: previous && previous.count >= threshold ? Math.max(threshold, count) : count, last: at })
    schedule()
  }

  return { clear, drop, note, totals }
}
