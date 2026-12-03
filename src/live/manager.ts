import type { LiveArtifact } from "../artifact.js"
import type { LiveSocketState } from "../health.js"
import type { Store } from "../store/store.js"
import { processLiveEvent } from "./event.js"
import { createBurstTracker, type BurstTracker } from "./burst.js"
import {
  AUTH_CLOSE_CODES,
  CONTINUITY_CODES,
  RELOAD_CODES,
  afterDelay,
  authenticationCode,
  cancelTimer,
  firstCode,
  graphQLErrorsOf,
  hasCode,
  nowOf,
  reasonFor,
  refusalBackoffMs,
  refusalIdentity,
  restartDelayMs,
  restartMaxMs,
  type GraphQLErrors,
} from "./errors.js"
import { addHoldersOfType, checkKeyIdentity, collectHeld, coveredIds, listHoldersOf, planWantedStreams, streamCoverage } from "./planning.js"
import type { ActiveType, LiveEnd, LiveEndReason, LiveOptions, LiveTypeStatus, RefusedEntry, RestartState, ResyncCallback, Targets } from "./types.js"

/**
 * Keeps generated `<Type>Changed` subscriptions open for exactly the records that readers of
 * `@live` fragments currently hold, and writes each event's entity into the store.
 */
export class LiveManager {
  private readonly burst: BurstTracker

  private readonly thin = new Set<string>()
  private readonly mismatched = new Set<string>()
  private readonly keyOrder = new Map<string, readonly string[]>()
  private readonly lists = new Map<string, readonly string[]>()
  private readonly holders = new Map<string, Targets>()
  private readonly active = new Map<string, ActiveType>()
  private timer: unknown = null
  private disposed = false
  private failedSubscriptions = 0

  /** Cumulative failed/refused subscribe attempts, including full projection refusals. */
  get refusedStreams(): number {
    return this.failedSubscriptions
  }

  private readonly restarts = new Map<string, RestartState>()
  /** Streams waiting out a refusal window, by identity, with the timer that ends the wait. */
  private readonly refused = new Map<string, RefusedEntry>()
  private lastEventNotice = -Infinity
  private readonly artifacts: Readonly<Record<string, LiveArtifact>>
  private readonly disconnect: (() => void) | null

  /** Why live delivery stopped for authentication, or null. */
  private authStop: LiveEnd | null = null
  /** Whether a connected socket may end this stop by itself. Not when the stop came soon after the last time it did. */
  private autoResume = true
  private autoResumedAt: number | null = null

  private readonly confirmations = new Set<string>()
  private confirmationTimer: unknown = null

  /**
   * `resync` receives the holders that show records of a type whose events were lost, after the
   * type's subscriptions have been started again; the client refetches them.
   */
  constructor(
    private readonly store: Store,
    private readonly options: LiveOptions,
    private readonly resync: ResyncCallback = () => {},
    private readonly onChange: (timing?: boolean) => void = () => {},
    private readonly onRefusalChange: () => void = () => {},
    /** `stale` means the event carried nothing the holders can use, so they always read again. */
    private readonly onEvent: (holders: ReadonlySet<string>, typename: string, stale: boolean, fragments: readonly string[]) => void = () => {}
  ) {
    this.artifacts = options.artifacts ?? {}
    this.burst = createBurstTracker(options, this.holders, this.lists, this.resync, this.onChange)
    this.disconnect =
      options.connection?.subscribe(({ reconnected, closeCode }) => {
        this.onChange()
        if (this.disposed) return
        // graphql-ws retries a 4403 by itself, with the operations still open; stopping them now ends those retries.
        if (closeCode !== undefined && AUTH_CLOSE_CODES.has(closeCode) && this.options.unauthenticated !== "restart") {
          return this.stopForAuthentication(String(closeCode))
        }
        // A connection the server accepted means the credentials work again; once per stop, so a server that accepts and then
        // closes again can't make a loop of it.
        if (this.authStop && this.autoResume && options.connection?.state() === "connected") {
          this.autoResumedAt = nowOf(this.options)
          return this.resume()
        }
        if (reconnected) {
          this.burst.clear()
          this.resync(new Set([...this.holders.keys(), ...this.lists.keys()]), "reconnect")
        }
      }) ?? null
  }

  /** The socket's state, or `unknown` when the transport doesn't report it. */
  get socket(): LiveSocketState {
    return this.options.connection?.state() ?? "unknown"
  }

  /** Whether a type has a usable live subscription. */
  covers(typename: string): boolean {
    return typename in this.artifacts
  }

  /** Whether a stream of the type is waiting out a refusal window, or live delivery stopped for authentication, so nothing covers its records. */
  refusedNow(typename: string): boolean {
    return this.authStop !== null || [...this.refused.values()].some((entry) => entry.typename === typename)
  }

  /**
   * The server doesn't accept this connection's credentials. Stop every stream, so the transport has nothing to reconnect
   * for, and cancel every restart: nothing subscribes again until `reconnect()`.
   */
  private stopForAuthentication(code: string): void {
    if (this.disposed || this.authStop) return
    const now = nowOf(this.options)
    this.authStop = { reason: "unauthenticated", code, at: now }
    // Stopped again within the longest restart delay of resuming by itself: that connection didn't really work, so only
    // `reconnect()` ends this stop.
    this.autoResume = this.autoResumedAt === null || now - this.autoResumedAt >= restartMaxMs(this.options)
    for (const restart of this.restarts.values()) {
      if (restart.handle !== null) cancelTimer(this.options, restart.handle)
      restart.handle = null
      restart.retryAt = null
    }
    for (const active of this.active.values()) {
      if (active.transition) cancelTimer(this.options, active.transition.handle)
      active.transition = null
      const stops = [...active.subscriptions.values()]
      active.subscriptions.clear()
      active.coverage.clear()
      for (const stop of stops) stop()
    }
    this.onRefusalChange()
    this.onChange()
  }

  /**
   * Start live delivery again after it stopped for authentication: subscribe what's held, then read the queries holding it,
   * since nothing was delivered meanwhile. A refusal window still running applies as before. Does nothing when it hasn't
   * stopped.
   */
  reconnect(): void {
    this.autoResumedAt = null
    this.resume()
  }

  private resume(): void {
    if (this.disposed || !this.authStop) return
    this.authStop = null
    for (const restart of this.restarts.values()) restart.attempts = 0
    this.burst.clear()
    this.onRefusalChange()
    this.reconcile()
    const holders = new Set([...this.holders.keys(), ...this.lists.keys()])
    if (holders.size) this.resync(holders, "reconnect")
  }

  /** Whether held records exceed the keyed cap or lack coverage after a router capacity error. */
  overflows(typename: string): boolean {
    if (this.mismatched.has(typename)) return true
    const artifact = this.artifacts[typename]
    const held = collectHeld(this.holders).get(typename)
    if (this.restarts.get(typename)?.lastEnd?.code === "SUBSCRIPTION_LIMIT_EXCEEDED") {
      const covered = coveredIds(this.active.get(typename))
      if ([...(held ?? [])].some((id) => !covered.has(id))) return true
    }
    if (artifact?.mode !== "key" || artifact.keyOptional) return false
    return (held?.size ?? 0) > (this.options.maxKeyedSubscriptions ?? 50)
  }

  /** Replace the records one holder (a watched query) keeps live. Empty targets release it. */
  hold(holder: string, targets: Targets): void {
    if (this.disposed) return
    if (targets.size === 0) this.holders.delete(holder)
    else this.holders.set(holder, targets)
    this.schedule()
    this.onChange()
  }

  /** Register list interest before the first read, independently of held records. */
  holdLists(holder: string, types: readonly string[]): void {
    if (this.disposed) return
    if (types.length) {
      this.lists.set(holder, types)
      this.flush()
    } else {
      // Not at once: a query reopening in the same tick, as React's StrictMode does, keeps its stream.
      this.lists.delete(holder)
      this.schedule()
    }
  }

  /** Whether a list can receive events for rows it does not hold. */
  listReason(typename: string): "list-streams-disabled" | "list-key-required" | null {
    if (this.options.listStreams === false) return "list-streams-disabled"
    const artifact = this.artifacts[typename]
    return artifact && artifact.mode !== "unkeyed" && !artifact.keyOptional ? "list-key-required" : null
  }

  status(): Readonly<Record<string, LiveTypeStatus>> {
    const held = collectHeld(this.holders)
    const maxRestartMs = restartMaxMs(this.options)
    return Object.fromEntries(
      Object.values(this.artifacts).map((artifact) => {
        const active = this.active.get(artifact.typename)
        const restart = this.restarts.get(artifact.typename)
        const burstTotal = this.burst.totals.get(artifact.typename)
        return [
          artifact.typename,
          {
            keyRequired: this.options.maxKeyedSubscriptions === 0 && artifact.mode === "keys" && !artifact.keyOptional,
            burstReads: burstTotal?.count ?? 0,
            lastBurstReadAt: burstTotal?.at ?? null,
            selectionRefused: this.thin.has(artifact.typename),
            identityMismatch: this.mismatched.has(artifact.typename),
            mode: artifact.mode,
            held: held.get(artifact.typename)?.size ?? 0,
            subscriptions: active?.subscriptions.size ?? 0,
            overflow: active?.overflow ?? 0,
            backedOff: [...this.refused.values()].some((entry) => entry.typename === artifact.typename),
            restarting: (restart?.handle ?? null) !== null,
            restartAttempts: restart && (restart.handle !== null || nowOf(this.options) - restart.startedAt < maxRestartMs) ? restart.attempts : 0,
            lastEnd: restart?.lastEnd ?? null,
            lastRefusal: restart?.lastRefusal ?? null,
            lastEventAt: restart?.lastEventAt ?? null,
            // Nothing is retried while stopped for authentication.
            retryAt: this.authStop ? null : this.retryAt(artifact.typename),
            confirmed: restart !== undefined && restart.lastEventAt !== null && restart.lastEventAt >= restart.startedAt,
            unauthenticated: this.authStop,
          },
        ]
      })
    )
  }

  /** Apply pending changes now (tests and shutdown). */
  flush(): void {
    if (this.timer !== null) cancelTimer(this.options, this.timer)
    this.timer = null
    this.reconcile()
  }

  dispose(): void {
    this.disposed = true
    this.burst.clear()
    this.disconnect?.()
    if (this.confirmationTimer !== null) cancelTimer(this.options, this.confirmationTimer)
    this.confirmations.clear()
    if (this.timer !== null) cancelTimer(this.options, this.timer)
    for (const restart of this.restarts.values()) {
      if (restart.handle !== null) cancelTimer(this.options, restart.handle)
    }
    this.restarts.clear()
    for (const entry of this.refused.values()) cancelTimer(this.options, entry.handle)
    this.refused.clear()
    for (const active of this.active.values()) {
      if (active.transition) cancelTimer(this.options, active.transition.handle)
      for (const stop of active.subscriptions.values()) stop()
    }
    this.active.clear()
    this.holders.clear()
    this.lists.clear()
  }

  private schedule(): void {
    if (this.timer !== null) return
    const set = this.options.setTimeout ?? ((callback: () => void, ms: number) => setTimeout(callback, ms))
    this.timer = set(() => {
      this.timer = null
      this.reconcile()
    }, this.options.debounceMs ?? 50)
  }

  private reconcile(suppressConfirmationFor?: string): void {
    if (this.disposed) return
    const held = collectHeld(this.holders)
    for (const artifact of Object.values(this.artifacts)) {
      const confirm = artifact.typename !== suppressConfirmationFor
      const heldIds = [...(held.get(artifact.typename) ?? [])].sort()
      if (heldIds.length && checkKeyIdentity(this.store, artifact, heldIds[0]!, this.keyOrder, this.mismatched)) this.onRefusalChange()
      const ids = this.mismatched.has(artifact.typename) ? [] : heldIds
      const active: ActiveType = this.active.get(artifact.typename) ?? { subscriptions: new Map(), overflow: 0, chunks: [], coverage: new Map(), transition: null }
      this.active.set(artifact.typename, active)
      const list = listHoldersOf(this.lists, artifact.typename).length > 0 && this.listReason(artifact.typename) === null
      const wanted = planWantedStreams(this.store, artifact, active, ids, list, this.thin.has(artifact.typename), this.options)
      for (const key of ["all", "thin:all"]) if (active.subscriptions.has(key)) active.coverage.set(key, new Set(ids))
      const covering = new Set(ids)
      for (const [key, stop] of [...active.subscriptions]) {
        if (!(list && key.replace(/^thin:/, "") === "all") && ![...(active.coverage.get(key) ?? [])].some((id) => covering.has(id))) {
          stop()
          active.subscriptions.delete(key)
          active.coverage.delete(key)
        }
      }
      if (((!ids.length && !list) || !active.subscriptions.size) && active.transition) {
        cancelTimer(this.options, active.transition.handle)
        active.transition = null
      }
      // One candidate generation at a time. A burst is reconciled at the end of the overlap.
      if (active.transition) continue
      // A restart is waiting out its delay: no change to the held records may shorten it.
      if ((this.restarts.get(artifact.typename)?.handle ?? null) !== null) continue
      // Stopped for authentication: only `reconnect()` subscribes again.
      if (this.authStop) continue
      const baseline = new Set(active.subscriptions.keys())
      const alreadyCovered = coveredIds(active, baseline)
      const gained = new Set<string>()
      let started = false
      for (const [key, variables] of wanted) {
        if (active.subscriptions.has(key)) continue
        const covered = streamCoverage(artifact, active, ids, key)
        active.coverage.set(key, covered)
        this.start(artifact, active, key, variables)
        if (!active.subscriptions.has(key)) {
          active.coverage.delete(key)
          continue
        }
        started = true
        for (const id of covered) if (!alreadyCovered.has(id)) gained.add(id)
      }
      if (started && (baseline.size > 0 || this.options.settleMs !== false)) {
        const holders = new Set<string>(list ? listHoldersOf(this.lists, artifact.typename) : [])
        for (const [holder, targets] of this.holders) {
          if ([...(targets.get(artifact.typename) ?? [])].some((id) => gained.has(id))) holders.add(holder)
        }
        const handle = afterDelay(
          this.options,
          () => {
            active.transition = null
            // An open candidate stays even if another failed. A stream being replaced goes only once a
            // wanted stream covers every held record it covers, so a failed candidate costs no coverage.
            const covered = coveredIds(active, wanted.keys())
            const heldNow = collectHeld(this.holders).get(artifact.typename)
            for (const [key, stop] of [...active.subscriptions]) {
              if (wanted.has(key)) continue
              if ([...(active.coverage.get(key) ?? [])].some((id) => heldNow?.has(id) && !covered.has(id))) continue
              stop()
              active.subscriptions.delete(key)
              active.coverage.delete(key)
            }
            if (confirm && this.options.settleMs !== false && !this.disposed) {
              this.queueConfirmation(holders)
            }
            this.reconcile()
            this.onRefusalChange()
          },
          this.options.settleMs === false ? 250 : (this.options.settleMs ?? 250)
        )
        active.transition = { handle }
      }
    }
    this.onChange()
  }

  private queueConfirmation(holders: ReadonlySet<string>): void {
    for (const holder of holders) if (this.holders.has(holder) || this.lists.has(holder)) this.confirmations.add(holder)
    if (this.confirmationTimer !== null || !this.confirmations.size) return
    this.confirmationTimer = afterDelay(
      this.options,
      () => {
        this.confirmationTimer = null
        const current = new Set([...this.confirmations].filter((holder) => this.holders.has(holder) || this.lists.has(holder)))
        this.confirmations.clear()
        if (!this.disposed && current.size) this.resync(current, "confirm")
      },
      0
    )
  }

  private start(artifact: LiveArtifact, active: ActiveType, key: string, variables: Record<string, unknown>): void {
    const isThin = key.startsWith("thin:")
    if (this.thin.has(artifact.typename) && !isThin) return
    const operation = isThin ? artifact.thinOperation! : artifact.operation
    const selected = { ...artifact, operation }
    const identity = refusalIdentity(artifact, key)
    // A refused stream is not asked for again until its window ends; the end of the window
    // reconciles, so it starts again by itself if the records are still held.
    if (this.refused.has(identity) || this.authStop) return
    this.markStarted(artifact.typename)
    let ended = false
    let stopped = false
    let delivered = false
    let answered: GraphQLErrors | null = null
    let dispose: (() => void) | null = null
    const stop = () => {
      stopped = true
      dispose?.()
    }
    const end = (reason: LiveEndReason, code: string | null) => {
      if (ended || stopped || this.disposed) return
      ended = true
      if (reason !== "completed" && reason !== "lost" && reason !== "reload") this.failedSubscriptions++
      if (active.subscriptions.get(key) === stop) {
        active.subscriptions.delete(key)
        active.coverage.delete(key)
      }
      stop()
      if (reason === "refused" && code === "INVALID_INPUT" && artifact.thinOperation && !isThin) {
        this.thin.add(artifact.typename)
        this.schedule()
      } else this.ended(artifact, identity, reason, code)
      this.onRefusalChange()
      this.onChange()
    }
    active.subscriptions.set(key, stop)
    try {
      dispose = this.options.subscribe(
        { kind: "subscription", name: operation.name, text: operation.text, hash: operation.hash, variables },
        {
          next: (response) => {
            if (stopped || this.disposed) return
            const errors = response.errors ?? []
            if (hasCode(errors, CONTINUITY_CODES) || hasCode(errors, RELOAD_CODES)) return end(reasonFor(errors, delivered), firstCode(errors))
            if (response.data) delivered = true
            else if (errors.length) answered = errors
            if (this.store.isDisposed) return
            const order = this.keyOrder.get(selected.typename)
            const keys = order ? { ...selected.operation.keys, [selected.typename]: order } : selected.operation.keys
            processLiveEvent(
              this.store,
              selected,
              response,
              variables,
              keys,
              isThin,
              this.holders,
              this.lists,
              (typename) => {
                this.noteEvent(typename)
                this.burst.note(typename)
              },
              this.onEvent
            )
          },
          error: (failure) => {
            const errors = graphQLErrorsOf(failure)
            const auth = errors === null && this.options.unauthenticated !== "restart" ? authenticationCode(failure) : null
            end(auth !== null ? "unauthenticated" : reasonFor(errors, delivered), auth ?? firstCode(errors))
          },
          complete: () => end(answered ? reasonFor(answered, delivered) : "completed", firstCode(answered)),
        }
      )
      if (ended) dispose()
    } catch {
      end("transport", null)
    }
  }

  /** A stream ended and nothing asked it to: remember a refusal, or restart the type. */
  private ended(artifact: LiveArtifact, identity: string, reason: LiveEndReason, code: string | null): void {
    if (this.disposed) return
    const state = this.restartState(artifact.typename)
    state.lastEnd = { reason, code, at: nowOf(this.options) }
    if (reason === "refused") state.lastRefusal = state.lastEnd
    if (reason === "unauthenticated" && code !== null) return this.stopForAuthentication(code)
    if (reason === "refused" && refusalBackoffMs(this.options, artifact.typename) > 0) return this.remember(artifact, identity)
    // With `restart: false` only lost events restart a stream, as in 0.1.0-alpha.6.
    if (this.options.restart === false && reason !== "lost") return
    this.scheduleRestart(artifact.typename)
  }

  private retryAt(typename: string): number | null {
    const windows = [...this.refused.values()].filter((entry) => entry.typename === typename).map((entry) => entry.until)
    const restart = this.restarts.get(typename)?.retryAt
    const all = restart === undefined || restart === null ? windows : [...windows, restart]
    return all.length ? Math.min(...all) : null
  }

  private restartState(typename: string): RestartState {
    const existing = this.restarts.get(typename)
    if (existing) return existing
    const state: RestartState = { handle: null, attempts: 0, startedAt: nowOf(this.options), lastEnd: null, lastRefusal: null, retryAt: null, lastEventAt: null }
    this.restarts.set(typename, state)
    return state
  }

  private markStarted(typename: string): void {
    const state = this.restartState(typename)
    // A stream already open keeps the clock running; only a start after a quiet spell moves it.
    const active = this.active.get(typename)
    if (!active || active.subscriptions.size === 0) state.startedAt = nowOf(this.options)
  }

  /** Remember that a stream was refused: no request for it until the window ends. */
  private remember(artifact: LiveArtifact, identity: string): void {
    const window = refusalBackoffMs(this.options, artifact.typename)
    if (this.disposed || window === 0 || this.refused.has(identity)) return
    // Jitter, so clients refused together don't come back together.
    const ms = window * (0.8 + Math.random() * 0.4)
    const handle = afterDelay(
      this.options,
      () => {
        this.refused.delete(identity)
        if (this.disposed) return
        this.onRefusalChange()
        // Stopped for authentication: nothing starts or reads now; `reconnect()` subscribes it with the rest.
        if (this.authStop) return
        // Nothing was delivered during the window, so the records may have changed.
        this.restartNow(artifact.typename)
      },
      ms
    )
    this.refused.set(identity, { typename: artifact.typename, handle, until: nowOf(this.options) + ms })
    this.onRefusalChange()
  }

  /**
   * A type's stream ended. Subscribe again first, then read what shows the type. Without a
   * subscribe acknowledgement this narrows, but cannot eliminate, the gap. The first restart is
   * below `resyncJitterMs`, which spreads clients that lost their streams together; each further end in a row waits longer, up to `restart.maxMs`.
   */
  private scheduleRestart(typename: string): void {
    const state = this.restartState(typename)
    if (this.disposed || state.handle !== null) return
    const now = nowOf(this.options)
    // A stream that stayed open for the longest delay had recovered.
    if (now - state.startedAt >= restartMaxMs(this.options)) state.attempts = 0
    const attempts = state.attempts
    state.attempts += 1
    // `restart: false` keeps the fixed delay it always had for lost events.
    const delay = restartDelayMs(this.options, attempts)
    state.retryAt = now + delay
    state.handle = afterDelay(
      this.options,
      () => {
        state.handle = null
        state.retryAt = null
        state.startedAt = nowOf(this.options)
        if (!this.disposed) this.restartNow(typename)
      },
      delay
    )
  }

  /** Start the type's missing streams, then read what shows the type. */
  private restartNow(typename: string): void {
    this.burst.drop(typename)
    this.reconcile(typename)
    const holders = addHoldersOfType(new Set(), this.holders, this.lists, typename)
    if (holders.size) this.resync(holders, "restart")
    else this.restarts.delete(typename)
  }

  /** An event arrived. Say so at once if it confirms the stream, and at most once a second otherwise. */
  private noteEvent(typename: string): void {
    const state = this.restartState(typename)
    const now = nowOf(this.options)
    const confirming = state.lastEventAt === null || state.lastEventAt < state.startedAt
    state.lastEventAt = now
    if (!confirming && now - this.lastEventNotice < 1000) return
    this.lastEventNotice = now
    this.onChange(true)
  }
}
