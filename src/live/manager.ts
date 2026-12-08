import type { LiveArtifact } from "../artifact.js"
import type { LiveSocketState } from "../health.js"
import type { Store } from "../store/store.js"
import { processLiveEvent, type UnheldCache } from "./event.js"
import { createBurstTracker } from "./burst.js"
import {
  REPLAY_RESET,
  afterDelay,
  authenticationCode,
  cancelTimer,
  firstCode,
  graphQLErrorsOf,
  isSelectionRefusal,
  nowOf,
  reasonFor,
  refusalBackoffMs,
  refusalIdentity,
  restartDelayMs,
  restartMaxMs,
  type GraphQLErrors,
} from "./errors.js"
import { addHoldersOfType, checkKeyIdentity, collectHeld, coveredIds, listHoldersOf, planWantedStreams, streamCoverage } from "./planning.js"
import type { ActiveType, LiveEnd, LiveEndReason, LiveEventDetail, LiveOptions, LiveTypeStatus, RefusedEntry, RestartState, ResyncCallback, Targets } from "./types.js"

const cursorKeyOf = (typename: string, key: string) => `${typename}\0${key}`

/**
 * Keeps generated `<Type>Changed` subscriptions open for exactly the records that readers of
 * `@live` fragments currently hold, and writes each event's entity into the store.
 */
export class LiveManager {
  private readonly active = new Map<string, ActiveType>()
  private declare readonly artifacts: Readonly<Record<string, LiveArtifact>>
  private declare readonly options: LiveOptions
  /** `stale` means the event carried nothing the holders can use, so they always read again. */
  private declare readonly onEvent: (holders: ReadonlySet<string>, typename: string, stale: boolean, fragments: readonly string[], detail?: LiveEventDetail) => void

  /** Cumulative failed/refused subscribe attempts, including full projection refusals. */
  readonly refusedStreams: number = 0
  /** The socket's state, or `unknown` when the transport doesn't report it. */
  get socket(): LiveSocketState {
    return this.options.connection?.state() ?? "unknown"
  }
  /** Whether a type has a usable live subscription. */
  declare covers: (typename: string) => boolean
  /** Whether a stream of the type is waiting out a refusal window, or live delivery stopped for authentication, so nothing covers its records. */
  declare refusedNow: (typename: string) => boolean
  /**
   * Start live delivery again after it stopped for authentication: subscribe what's held, then read the queries holding it,
   * since nothing was delivered meanwhile. A refusal window still running applies as before. Does nothing when it hasn't
   * stopped.
   */
  declare reconnect: () => void
  /** Whether held records exceed the keyed cap or lack coverage after a router capacity error. */
  declare overflows: (typename: string) => boolean
  /** Replace the records one holder (a watched query) keeps live. Empty targets release it. */
  declare hold: (holder: string, targets: Targets) => void
  /** Register list interest before the first read, independently of held records. */
  declare holdLists: (holder: string, types: readonly string[]) => void
  /** Whether a list can receive events for rows it does not hold. */
  declare listReason: (typename: string) => "list-streams-disabled" | "list-key-required" | null
  declare status: () => Readonly<Record<string, LiveTypeStatus>>
  /** Apply pending changes now (tests and shutdown). */
  declare flush: () => void
  declare dispose: () => void

  /**
   * `resync` receives the holders that show records of a type whose events were lost, after the
   * type's subscriptions have been started again; the client refetches them.
   */
  constructor(
    store: Store,
    options: LiveOptions,
    resync: ResyncCallback = () => {},
    onChange: (timing?: boolean) => void = () => {},
    onRefusalChange: () => void = () => {},
    onEvent: (holders: ReadonlySet<string>, typename: string, stale: boolean, fragments: readonly string[], detail?: LiveEventDetail) => void = () => {}
  ) {
    const activeMap = this.active
    const artifacts = options.artifacts ?? {}
    const artifactList = Object.values(artifacts)
    this.options = options
    this.artifacts = artifacts
    this.onEvent = onEvent

    const thin = new Set<string>()
    const mismatched = new Set<string>()
    const keyOrder = new Map<string, readonly string[]>()
    const lists = new Map<string, readonly string[]>()
    const holders = new Map<string, Targets>()
    const restarts = new Map<string, RestartState>()
    const refused = new Map<string, RefusedEntry>()
    const cursors = new Map<string, string>()
    const unheldSeen: UnheldCache = new Map()
    const confirmations = new Set<string>()
    const burst = createBurstTracker(options, holders, lists, resync, onChange)

    let timer: unknown = null
    let confirmationTimer: unknown = null
    let disposed = false
    let lastEventNotice = -Infinity
    let authStop: LiveEnd | null = null
    let autoResume = true
    let autoResumedAt: number | null = null

    const now = () => nowOf(options)
    const clear = (handle: unknown) => {
      if (handle !== null) cancelTimer(options, handle)
    }
    const delay = (callback: () => void, ms: number) => afterDelay(options, callback, ms)
    const hasRefusal = (typename: string) => [...refused.values()].some((entry) => entry.typename === typename)
    const hasHolder = (holder: string) => holders.has(holder) || lists.has(holder)
    const clearTransition = (active: ActiveType) => {
      if (active.transition) {
        clear(active.transition.handle)
        active.transition = null
      }
    }
    const stopStream = (active: ActiveType, key: string, typename?: string) => {
      const stop = active.subscriptions.get(key)
      active.subscriptions.delete(key)
      active.coverage.delete(key)
      if (typename) {
        cursors.delete(cursorKeyOf(typename, key))
        if (key === "all" || key === "thin:all") unheldSeen.delete(typename)
      }
      stop?.()
    }
    const stopAll = (active: ActiveType) => {
      clearTransition(active)
      for (const k of [...active.subscriptions.keys()]) stopStream(active, k)
    }

    const restartState = (typename: string): RestartState => {
      let state = restarts.get(typename)
      if (!state) restarts.set(typename, (state = { handle: null, attempts: 0, startedAt: now(), lastEnd: null, lastRefusal: null, retryAt: null, lastEventAt: null }))
      return state
    }

    const noteEvent = (typename: string): void => {
      const state = restartState(typename)
      const at = now()
      const confirming = state.lastEventAt === null || state.lastEventAt < state.startedAt
      state.lastEventAt = at
      if (!confirming && at - lastEventNotice < 1000) return
      lastEventNotice = at
      onChange(true)
    }

    const listReason = (typename: string): "list-streams-disabled" | "list-key-required" | null => {
      if (options.listStreams === false) return "list-streams-disabled"
      const artifact = artifacts[typename]
      return artifact && artifact.mode !== "unkeyed" && !artifact.keyOptional ? "list-key-required" : null
    }

    const schedule = (): void => {
      if (timer !== null) return
      timer = (options.setTimeout ?? setTimeout)(() => {
        timer = null
        reconcile()
      }, options.debounceMs ?? 50)
    }

    const stopForAuthentication = (code: string): void => {
      if (disposed || authStop) return
      const at = now()
      authStop = { reason: "unauthenticated", code, at }
      autoResume = autoResumedAt === null || at - autoResumedAt >= restartMaxMs(options)
      for (const restart of restarts.values()) {
        clear(restart.handle)
        restart.handle = restart.retryAt = null
      }
      for (const active of activeMap.values()) stopAll(active)
      cursors.clear()
      unheldSeen.clear()
      onRefusalChange()
      onChange()
    }

    const resume = (): void => {
      if (disposed || !authStop) return
      authStop = null
      for (const restart of restarts.values()) restart.attempts = 0
      burst.clear()
      onRefusalChange()
      reconcile()
      const allHolders = new Set([...holders.keys(), ...lists.keys()])
      if (allHolders.size) resync(allHolders, "reconnect")
    }

    const restartNow = (typename: string): void => {
      burst.drop(typename)
      if (reconcile(typename)) return
      const affected = addHoldersOfType(new Set(), holders, lists, typename)
      if (affected.size) resync(affected, "restart")
      else restarts.delete(typename)
    }

    const ended = (artifact: LiveArtifact, identity: string, reason: LiveEndReason, code: string | null): void => {
      if (disposed) return
      const { typename } = artifact
      unheldSeen.delete(typename)
      const state = restartState(typename)
      const at = now()
      state.lastEnd = { reason, code, at }
      if (reason === "refused") state.lastRefusal = state.lastEnd
      if (reason === "unauthenticated" && code !== null) return stopForAuthentication(code)
      const window = reason === "refused" ? refusalBackoffMs(options, typename) : 0
      if (window > 0) {
        if (refused.has(identity)) return
        const ms = window * (0.8 + Math.random() * 0.4)
        refused.set(identity, {
          typename,
          until: at + ms,
          handle: delay(() => {
            refused.delete(identity)
            if (disposed) return
            onRefusalChange()
            if (!authStop) restartNow(typename)
          }, ms),
        })
        return onRefusalChange()
      }
      if ((options.restart === false && reason !== "lost") || state.handle !== null) return
      if (at - state.startedAt >= restartMaxMs(options)) state.attempts = 0
      const ms = restartDelayMs(options, state.attempts++)
      state.retryAt = at + ms
      state.handle = delay(() => {
        state.handle = state.retryAt = null
        state.startedAt = now()
        if (!disposed) restartNow(typename)
      }, ms)
    }

    const start = (artifact: LiveArtifact, active: ActiveType, key: string, variables: Record<string, unknown>): boolean => {
      const isThin = key.startsWith("thin:")
      if (thin.has(artifact.typename) && !isThin) return false
      const operation = isThin ? artifact.thinOperation! : artifact.operation
      const identity = refusalIdentity(artifact, key)
      if (refused.has(identity) || authStop) return false
      const cursorKey = cursorKeyOf(artifact.typename, key)
      const resumeCursor = artifact.afterArg && artifact.startedField ? cursors.get(cursorKey) : undefined
      const sendVariables = resumeCursor !== undefined ? { ...variables, [artifact.afterArg!]: resumeCursor } : variables
      const state = restartState(artifact.typename)
      if (!activeMap.get(artifact.typename)?.subscriptions.size) state.startedAt = now()
      let isEnded = false
      let stopped = false
      let delivered = false
      let answered: GraphQLErrors | null = null
      let disposeSub: (() => void) | null = null
      const stop = () => {
        stopped = true
        disposeSub?.()
      }
      const end = (reason: LiveEndReason, code: string | null) => {
        if (isEnded || stopped || disposed) return
        isEnded = true
        if (code === REPLAY_RESET || reason === "refused") cursors.delete(cursorKey)
        if (reason !== "completed" && reason !== "lost" && reason !== "reload") (this as { refusedStreams: number }).refusedStreams++
        if (active.subscriptions.get(key) === stop) {
          active.subscriptions.delete(key)
          active.coverage.delete(key)
        }
        stop()
        if (reason === "refused" && isSelectionRefusal(code) && artifact.thinOperation && !isThin) {
          thin.add(artifact.typename)
          schedule()
        } else ended(artifact, identity, reason, code)
        onRefusalChange()
        onChange()
      }
      active.subscriptions.set(key, stop)
      try {
        disposeSub = options.subscribe(
          { kind: "subscription", name: operation.name, text: operation.text, hash: operation.hash, variables: sendVariables },
          {
            next: (response) => {
              if (stopped || disposed) return
              const errors = response.errors ?? []
              if (errors.length) {
                const reason = reasonFor(errors, delivered)
                if (reason === "lost" || reason === "reload") return end(reason, firstCode(errors))
              }
              if (response.data) delivered = true
              else if (errors.length) answered = errors
              if (store.isDisposed) return
              const order = keyOrder.get(artifact.typename)
              const keys = order ? { ...operation.keys, [artifact.typename]: order } : operation.keys
              processLiveEvent(
                store,
                artifact,
                response,
                sendVariables,
                keys,
                isThin,
                holders,
                lists,
                (typename, started) => {
                  noteEvent(typename)
                  if (!started) burst.note(typename)
                },
                (h, t, s, f, d) => this.onEvent(h, t, s, f, d),
                (cursor) => cursors.set(cursorKey, cursor),
                unheldSeen
              )
            },
            error: (failure) => {
              const errors = graphQLErrorsOf(failure)
              const auth = errors === null && options.unauthenticated !== "restart" ? authenticationCode(failure) : null
              end(auth !== null ? "unauthenticated" : reasonFor(errors, delivered), auth ?? firstCode(errors))
            },
            complete: () => end(answered ? reasonFor(answered, delivered) : "completed", firstCode(answered)),
          }
        )
        if (isEnded) disposeSub()
      } catch {
        end("transport", null)
      }
      return resumeCursor !== undefined && !isEnded
    }

    const reconcile = (suppressConfirmationFor?: string): boolean => {
      if (disposed) return false
      const held = collectHeld(holders)
      let resumed = false
      for (const artifact of artifactList) {
        const { typename } = artifact
        const confirm = typename !== suppressConfirmationFor
        const heldIds = [...(held.get(typename) ?? [])].sort()
        if (heldIds.length && checkKeyIdentity(store, artifact, heldIds[0]!, keyOrder, mismatched)) onRefusalChange()
        const ids = mismatched.has(typename) ? [] : heldIds
        const active: ActiveType = activeMap.get(typename) ?? { subscriptions: new Map(), overflow: 0, chunks: [], coverage: new Map(), transition: null }
        activeMap.set(typename, active)
        const list = listHoldersOf(lists, typename).length > 0 && listReason(typename) === null
        if (!list) unheldSeen.delete(typename)
        const wanted = planWantedStreams(store, artifact, active, ids, list, thin.has(typename), options)
        if (!ids.length && !list) {
          for (const ck of cursors.keys()) if (ck.startsWith(cursorKeyOf(typename, ""))) cursors.delete(ck)
        }
        for (const key of ["all", "thin:all"]) if (active.subscriptions.has(key)) active.coverage.set(key, new Set(ids))
        const covering = new Set(ids)
        for (const key of [...active.subscriptions.keys()]) {
          if (!(list && (key === "all" || key === "thin:all")) && ![...(active.coverage.get(key) ?? [])].some((id) => covering.has(id))) {
            stopStream(active, key, typename)
          }
        }
        if ((!ids.length && !list) || !active.subscriptions.size) clearTransition(active)
        if (active.transition || restarts.get(typename)?.handle != null || authStop) continue
        const baseline = new Set(active.subscriptions.keys())
        const alreadyCovered = coveredIds(active, baseline)
        const gained = new Set<string>()
        let started = false
        let resumeState = wanted.size > 0 ? 0 : -1
        for (const [key, variables] of wanted) {
          if (active.subscriptions.has(key)) continue
          const covered = streamCoverage(artifact, active, ids, key)
          active.coverage.set(key, covered)
          const withCursor = start(artifact, active, key, variables)
          if (!active.subscriptions.has(key)) {
            active.coverage.delete(key)
            resumeState = -1
            continue
          }
          resumeState = withCursor && resumeState >= 0 ? 1 : -1
          started = true
          for (const id of covered) if (!alreadyCovered.has(id)) gained.add(id)
        }
        if (!confirm) resumed = resumeState === 1
        if (started && (baseline.size > 0 || (confirm && options.settleMs !== false))) {
          const affected = new Set<string>(list ? listHoldersOf(lists, typename) : [])
          for (const [holder, targets] of holders) {
            if ([...(targets.get(typename) ?? [])].some((id) => gained.has(id))) affected.add(holder)
          }
          active.transition = {
            handle: delay(() => {
              active.transition = null
              const covered = coveredIds(active, wanted.keys())
              const heldNow = collectHeld(holders).get(typename)
              for (const key of [...active.subscriptions.keys()]) {
                if (wanted.has(key)) continue
                if ([...(active.coverage.get(key) ?? [])].some((id) => heldNow?.has(id) && !covered.has(id))) continue
                stopStream(active, key, typename)
              }
              if (confirm && options.settleMs !== false && !disposed) {
                for (const holder of affected) if (hasHolder(holder)) confirmations.add(holder)
                if (confirmationTimer === null && confirmations.size) {
                  confirmationTimer = delay(() => {
                    confirmationTimer = null
                    const current = new Set([...confirmations].filter(hasHolder))
                    confirmations.clear()
                    if (!disposed && current.size) resync(current, "confirm")
                  }, 0)
                }
              }
              reconcile()
              onRefusalChange()
            }, options.settleMs === false ? 250 : (options.settleMs ?? 250)),
          }
        }
      }
      onChange()
      return resumed
    }

    const disconnect =
      options.connection?.subscribe(({ reconnected, closeCode }) => {
        onChange()
        if (disposed) return
        const auth = closeCode !== undefined && options.unauthenticated !== "restart" ? authenticationCode({ code: closeCode }) : null
        if (auth) return stopForAuthentication(auth)
        if (authStop && autoResume && options.connection?.state() === "connected") {
          autoResumedAt = now()
          return resume()
        }
        if (reconnected) {
          burst.clear()
          const replayed = new Set<string>()
          for (const { typename, afterArg, startedField } of artifactList) {
            const active = afterArg && startedField ? activeMap.get(typename) : undefined
            const keys = active ? [...active.subscriptions.keys()] : []
            if (!keys.length || !keys.every((k) => cursors.has(cursorKeyOf(typename, k)))) continue
            stopAll(active!)
            if (reconcile(typename)) replayed.add(typename)
          }
          for (const { typename } of artifactList) if (!replayed.has(typename)) unheldSeen.delete(typename)
          const affected = new Set([...holders.keys(), ...lists.keys()].filter((h) =>
            [...(holders.get(h)?.keys() ?? []), ...(lists.get(h) ?? [])].some((t) => !replayed.has(t))
          ))
          if (affected.size) resync(affected, "reconnect")
        }
      }) ?? null

    const flush = () => {
      clear(timer)
      timer = null
      reconcile()
    }
    Object.assign(this, {
      covers: (typename: string) => typename in artifacts,
      refusedNow: (typename: string) => authStop !== null || hasRefusal(typename),
      reconnect: () => {
        autoResumedAt = null
        resume()
      },
      overflows: (typename: string) => {
        if (mismatched.has(typename)) return true
        const artifact = artifacts[typename]
        const held = collectHeld(holders).get(typename)
        if (restarts.get(typename)?.lastEnd?.code === "SUBSCRIPTION_LIMIT_EXCEEDED") {
          const covered = coveredIds(activeMap.get(typename))
          if ([...(held ?? [])].some((id) => !covered.has(id))) return true
        }
        if (artifact?.mode !== "key" || artifact.keyOptional) return false
        return (held?.size ?? 0) > (options.maxKeyedSubscriptions ?? 50)
      },
      hold: (holder: string, targets: Targets) => {
        if (disposed) return
        if (targets.size === 0) holders.delete(holder)
        else holders.set(holder, targets)
        schedule()
        onChange()
      },
      holdLists: (holder: string, types: readonly string[]) => {
        if (disposed) return
        if (types.length) {
          lists.set(holder, types)
          flush()
        } else {
          lists.delete(holder)
          schedule()
        }
      },
      listReason,
      status: () => {
        const held = collectHeld(holders)
        const maxRestartMs = restartMaxMs(options)
        return Object.fromEntries(
          artifactList.map(({ typename, mode, keyOptional }) => {
            const active = activeMap.get(typename)
            const restart = restarts.get(typename)
            const burstTotal = burst.totals.get(typename)
            const retryTimes = [...refused.values()].filter((e) => e.typename === typename).map((e) => e.until)
            if (restart?.retryAt != null) retryTimes.push(restart.retryAt)
            return [
              typename,
              {
                keyRequired: options.maxKeyedSubscriptions === 0 && mode === "keys" && !keyOptional,
                burstReads: burstTotal?.count ?? 0,
                lastBurstReadAt: burstTotal?.at ?? null,
                selectionRefused: thin.has(typename),
                identityMismatch: mismatched.has(typename),
                mode,
                held: held.get(typename)?.size ?? 0,
                subscriptions: active?.subscriptions.size ?? 0,
                overflow: active?.overflow ?? 0,
                backedOff: hasRefusal(typename),
                restarting: restart?.handle != null,
                restartAttempts: restart && (restart.handle !== null || now() - restart.startedAt < maxRestartMs) ? restart.attempts : 0,
                lastEnd: restart?.lastEnd ?? null,
                lastRefusal: restart?.lastRefusal ?? null,
                lastEventAt: restart?.lastEventAt ?? null,
                retryAt: authStop || !retryTimes.length ? null : Math.min(...retryTimes),
                confirmed: restart?.lastEventAt != null && restart.lastEventAt >= restart.startedAt,
                unauthenticated: authStop,
              },
            ]
          })
        )
      },
      flush,
      dispose: () => {
        disposed = true
        burst.clear()
        disconnect?.()
        clear(confirmationTimer)
        confirmations.clear()
        clear(timer)
        for (const restart of restarts.values()) clear(restart.handle)
        restarts.clear()
        for (const entry of refused.values()) clear(entry.handle)
        refused.clear()
        for (const active of activeMap.values()) stopAll(active)
        activeMap.clear()
        cursors.clear()
        unheldSeen.clear()
        holders.clear()
        lists.clear()
      },
    })
  }
}
