import type { FragmentArtifact, FragmentRefFor, LinkSelection, OperationArtifact } from "../artifact.js"
import { classifyErrors } from "../errors.js"
import {
  IDLE_TYPE_HEALTH,
  diagnosticMessage,
  typeHealth,
  worstOf,
  type LiveDiagnostic,
  type LiveHealth,
  type LiveHolding,
  type LiveTypeHealth,
  type ReadCause,
} from "../health.js"
import { LiveManager, type ListRereadPolicy, type LiveOptions, type SubscriptionSink } from "../live.js"
import { RESPONSE_FIELD_MISSING, missingFieldMessage, missingFields } from "../missing.js"
import { rootKeys, wasNotSent, writeStatus, type WriteOutcome } from "../outcome.js"
import { withoutErrorNulls } from "../partial.js"
import { stableStringify, type Variables } from "../store/arguments.js"
import { contextOf, identify, normalize } from "../store/normalize.js"
import { ROOT_ID, Store, recycle, type OptimisticLayer, type Snapshot } from "../store/store.js"
import {
  ACCESS_CODES,
  ContinuationError,
  connectionNodeType,
  locateConnection,
  refreshVariables,
  type ConnectionRefresh,
} from "./connections.js"
import { fragmentSelector, queryKey, selectorOf } from "./fragments.js"
import { PagedQueryResource, pageSizeOf } from "./paged.js"
import { QueryResource } from "./query-resource.js"
import { clearRefetchQueues, enqueueRefetch, refetchNode, type RefetchQueue } from "./refetch-batch.js"
import {
  OperationError,
  type ClientOptions,
  type ExecuteOptions,
  type FetchPolicy,
  type GraphQLErrorLike,
  type GraphQLResponse,
  type LoadedQuery,
  type MutateOptions,
  type Network,
  type PagedQuery,
  type PollingOptions,
  type ReadRetryOptions,
  type RefetchQuery,
  type SubscriptionObserver,
  type WatchOptions,
  type WatchedQuery,
} from "./types.js"

/**
 * One client per signed-in identity. Dispose it when the identity changes: the store is cleared
 * synchronously and no request completes into it afterwards.
 */
export class Client {
  readonly store: Store
  /** Null when the client was created without live options. */
  readonly live: LiveManager | null
  private readonly network: Network
  /** Queries someone has open. */
  private readonly resources = new Map<string, QueryResource<unknown>>()
  /**
   * Queries nobody has open, held only by their handles. React calls `watchQuery` during render and can throw that render away
   * without running its effects, so a handle may never be opened or closed; a strong map would keep each such query for good.
   * Handles for one key still share one query while any of them is reachable.
   */
  private readonly unopened = new Map<string, WeakRef<QueryResource<unknown>>>()
  private readonly forget = new FinalizationRegistry<{ key: string; ref: WeakRef<QueryResource<unknown>> }>(({ key, ref }) => {
    if (this.unopened.get(key) === ref) this.unopened.delete(key)
  })

  private keepUnopened(key: string, resource: QueryResource<unknown>): void {
    const ref = new WeakRef(resource)
    this.unopened.set(key, ref)
    this.forget.register(resource, { key, ref }, ref)
  }
  private readonly controllers = new Set<AbortController>()
  private readonly subscriptions = new Set<() => void>()
  private readonly subscribeTransport: LiveOptions["subscribe"] | null
  private mutationCount = 0
  private readCounts: Readonly<Record<ReadCause, number>> = { first: 0, manual: 0, poll: 0, stale: 0, confirm: 0, restart: 0, reconnect: 0, burst: 0, pagination: 0, relation: 0, retry: 0, online: 0 }

  private countRead(cause: ReadCause): void {
    if (this.live) this.readCounts = { ...this.readCounts, [cause]: this.readCounts[cause] + 1 }
  }

  readonly polling: PollingOptions

  /** How error-associated null writes affect previously cached values. */
  readonly partialResults: "legacy" | "preserve-errors"

  private readonly writeWithoutData: "by-code" | "refused"

  constructor(options: ClientOptions) {
    this.partialResults = options.partialResults ?? "legacy"
    this.writeWithoutData = options.writeWithoutData === "refused" ? "refused" : "by-code"
    this.network = options.network
    this.polling = options.polling ?? {}
    this.subscribeTransport = options.live?.subscribe ?? null
    this.store = new Store(options.store)
    this.live = options.live
      ? new LiveManager(
          this.store,
          options.live,
          (holders, cause, sent, since) => {
            for (const resource of this.resources.values()) {
              if (resource.users > 0 && holders.has(resource.key)) {
                this.store.refreshRelations?.(selectorOf(resource.artifact, resource.variables))
                void resource.readAgain(cause, sent ? request => sent(resource.key, request) : undefined, since)
              }
            }
          },
          (timing) => this.healthChanged(timing),
          () => {
            for (const resource of this.resources.values()) resource.refreshFallbackPoll()
          },
          (holders, typename, stale, fragments, detail) => {
            for (const resource of this.resources.values()) {
              if (holders.has(resource.key) && resource.needsEventReread(typename, stale, fragments, detail)) resource.readAgain()
            }
          }
        )
      : null
    this.rereadOptions = options.live
    this.minRereadMs = Math.max(1, options.live?.minRereadMs ?? 2000)
    this.listReread = options.live?.listReread ?? "affected"
    this.clock = options.live?.now ?? Date.now
    const fallback = options.live?.onDiagnostic === undefined ? defaultDiagnostic : options.live.onDiagnostic
    this.onDiagnostic = fallback
    this.restartOn = new Set(options.connections?.restartOn ?? ["CURSOR_INVALID"])
    this.maxNodes = options.refetchBatch === false ? 1 : Math.max(1, Math.floor(options.refetchBatch?.maxNodes ?? 100))
    this.missingFields = options.missingFields ?? (isProduction() ? "off" : "warn")
    const retry = options.reads?.retry
    this.retry = retry ? { retries: 3, baseMs: 1000, maxMs: 30_000, random: Math.random, ...(retry === true ? {} : retry) } : null
    this.retryTimers = options.live?.setTimeout ? options.live : options.store?.setTimeout ? options.store : null
    if (options.reads?.refetchOnOnline !== false && typeof window !== "undefined" && typeof window.addEventListener === "function") {
      const online = () => {
        if (this.store.isDisposed) return
        for (const resource of [...this.resources.values()]) {
          if (!resource.awaitingNetwork) continue
          this.store.refreshRelations?.(selectorOf(resource.artifact, resource.variables))
          void resource.fetch("online")
        }
      }
      window.addEventListener("online", online)
      this.subscriptions.add(() => window.removeEventListener("online", online))
    }
  }

  private readonly restartOn: ReadonlySet<string>
  /** Most `NodeIds` in one `nodes` request; 1 turns batching off. */
  private readonly maxNodes: number

  /**
   * The code a restart from the first page answers, when `error` is a refused cursor (`connections.restartOn`) with no error
   * about access; otherwise null.
   */
  cursorRefused(error: unknown): string | null {
    if (this.restartOn.size === 0 || !(error instanceof OperationError)) return null
    const classified = classifyErrors(error)
    if (classified.some((entry) => entry.kind === "unauthenticated" || entry.kind === "forbidden" || ACCESS_CODES.has(entry.code ?? ""))) return null
    return classified.find((entry) => entry.code !== null && this.restartOn.has(entry.code))?.code ?? null
  }

  /** Report, once per list, that `artifact`'s connection `key` started again from its first page. */
  cursorRestarted(artifact: OperationArtifact<any, any>, key: string, code: string): void {
    const diagnosed = `${artifact.name}\u0000${key}\u0000cursor-restarted`
    if (!this.onDiagnostic || this.diagnosed.has(diagnosed)) return
    this.diagnosed.add(diagnosed)
    const typename = connectionNodeType(artifact.normalization, key)
    this.onDiagnostic({
      fragment: artifact.name,
      typename,
      state: this.liveTypeHealth(typename).state,
      reason: "cursor-restarted",
      code,
      message: `graphql-orm-client: ${artifact.name}'s @connection "${key}" started again from its first page: the server refused its cursor (${code}). Its loaded rows were read again.`,
    })
  }

  /** What a response that leaves out a selected field does. */
  private readonly missingFields: "warn" | "error" | "off"
  /** Operation and path of each left-out field already warned about. */
  private readonly warnedMissing = new Set<string>()
  private readonly retry: Required<ReadRetryOptions> | null
  private readonly retryTimers: { setTimeout?: (callback: () => void, ms: number) => unknown; clearTimeout?: (handle: unknown) => void } | null

  /** How long a watched query waits before retry `attempt` (from 0) of a read that got no response, or null for no retry. */
  retryDelay(attempt: number): number | null {
    const retry = this.retry
    if (!retry || attempt >= retry.retries) return null
    const cap = Math.min(retry.maxMs, retry.baseMs * 2 ** attempt)
    return cap / 2 + (cap / 2) * Math.min(1, Math.max(0, retry.random()))
  }
  /** Schedule a retry on the live or store timer seam, else the global timer; returns its cancel. */
  afterRetry(callback: () => void, ms: number): () => void {
    const timers = this.retryTimers
    if (timers?.setTimeout) {
      const handle = timers.setTimeout(callback, ms)
      return () => (timers.clearTimeout ?? clearTimeout)(handle as ReturnType<typeof setTimeout>)
    }
    const timer = setTimeout(callback, ms)
    timer.unref?.()
    return () => clearTimeout(timer)
  }

  /** Interval for automatic stale and confirming reads. */
  readonly minRereadMs: number
  /** Client default list re-read policy for in-place `UPDATED` events. */
  readonly listReread: ListRereadPolicy
  /** Bound automatic loaded-connection refresh work. */
  get connectionRereadLimits(): { pages: number; rows: number } { return { pages: Math.max(1, this.rereadOptions?.maxRereadPages ?? 10), rows: Math.max(1, this.rereadOptions?.maxRereadRows ?? 100) } }
  private readonly rereadOptions: LiveOptions | undefined
  /** Schedule a stale-read check on the live clock. */
  afterReread(callback: () => void, ms: number): unknown {
    if (this.rereadOptions?.setTimeout) return this.rereadOptions.setTimeout(callback, ms)
    const timer = setTimeout(callback, ms)
    timer.unref?.()
    return timer
  }
  /** Cancel a pending stale-read check. */
  cancelReread(handle: unknown): void {
    (this.rereadOptions?.clearTimeout ?? clearTimeout)(handle as ReturnType<typeof setTimeout>)
  }

  private readonly clock: () => number
  private readonly onDiagnostic: ((diagnostic: LiveDiagnostic) => void) | null
  private readonly healthListeners = new Set<() => void>()
  private readonly diagnosed = new Set<string>()
  private healthSnapshot: LiveHealth | null = null
  private healthQueued = false
  private healthForced = false
  private healthKey: string | null = null

  /** The current time on the client's clock. */
  now(): number {
    return this.clock()
  }

  /**
   * What keeps `@live` data fresh right now, per type and for the socket. It works with no live layer.
   * Unknown is never reported as healthy: a stream with no event yet is `unconfirmed`, and the socket is
   * `unknown` unless the transport reports it (`graphqlWsTransport`). The result keeps its identity
   * while nothing has changed, so it can be used as a snapshot.
   */
  liveHealth(): LiveHealth {
    const holdings = new Map<string, LiveHolding[]>()
    for (const resource of this.resources.values()) {
      for (const [typename, holding] of resource.holdings()) {
        const list = holdings.get(typename) ?? []
        list.push(holding)
        holdings.set(typename, list)
      }
    }
    const statuses = this.live?.status() ?? {}
    const socket = this.live?.socket ?? "unknown"
    const types: Record<string, LiveTypeHealth> = {}
    for (const typename of new Set([...Object.keys(statuses), ...holdings.keys()])) {
      types[typename] = typeHealth(statuses[typename], holdings.get(typename) ?? [], { socket, hasLiveLayer: this.live !== null })
    }
    const next: LiveHealth = { hasLiveLayer: this.live !== null, ...(this.live ? { reads: this.readCounts, streams: Object.values(statuses).reduce((sum, type) => sum + type.subscriptions, 0), refusedStreams: this.live.refusedStreams } : {}), socket, worst: worstOf(Object.values(types).map((entry) => entry.state)), types }
    const snapshot = this.healthSnapshot ? recycle(this.healthSnapshot, next) : next
    this.healthSnapshot = snapshot
    return snapshot
  }

  /** The health of one type; a type nothing holds is `idle`. */
  liveTypeHealth(typename: string): LiveTypeHealth {
    return this.liveHealth().types[typename] ?? IDLE_TYPE_HEALTH
  }

  /** Call `listener` when `liveHealth()` may have changed. Events tell it at most once a second. */
  subscribeLiveHealth = (listener: () => void): (() => void) => {
    this.healthListeners.add(listener)
    return () => {
      this.healthListeners.delete(listener)
    }
  }

  /**
   * Something health depends on may have changed: if so, tell listeners and report diagnostics, once
   * per tick. A new `lastEventAt` alone tells them only with `timing`, which the live layer limits.
   */
  healthChanged(timing = false): void {
    if (timing) this.healthForced = true
    if (this.healthQueued || this.store.isDisposed) return
    this.healthQueued = true
    queueMicrotask(() => {
      this.healthQueued = false
      if (this.store.isDisposed) return
      const health = this.liveHealth()
      const key = JSON.stringify(health, (name, value) => (["lastEventAt", "lastReadAt", "burstReads", "lastBurstReadAt", "reads", "refusedStreams"].includes(name) ? undefined : value))
      const forced = this.healthForced
      this.healthForced = false
      if (key === this.healthKey && !forced) return
      this.healthKey = key
      this.diagnose(health)
      for (const listener of [...this.healthListeners]) listener()
    })
  }

  private diagnose(health: LiveHealth): void {
    if (!this.onDiagnostic) return
    for (const [typename, entry] of Object.entries(health.types)) {
      const lasting = entry.state === "refused" || entry.state === "unavailable" || entry.state === "polling"
      if (!lasting) continue
      for (const fragment of entry.fragments) {
        const key = `${fragment}\u0000${entry.reason}`
        if (this.diagnosed.has(key)) continue
        this.diagnosed.add(key)
        this.onDiagnostic({ fragment, typename, state: entry.state, reason: entry.reason, code: entry.code, message: diagnosticMessage(fragment, typename, entry) })
      }
    }
  }

  /**
   * Start live delivery again after the server closed the socket for authentication (`liveHealth()` reason
   * `unauthenticated`). Call it once the transport has new credentials in place, for graphql-ws once `connectionParams`
   * returns them: the held types subscribe again, and the queries holding them read, since nothing was delivered
   * meanwhile. If the credentials still aren't accepted, it stops again with no retry on a timer. Does nothing when live
   * delivery hasn't stopped for authentication, or without a live layer.
   */
  reconnectLive(): void {
    this.live?.reconnect()
  }

  /** Refetch every open query; call after a subscription reconnect may have missed events. */
  async refetchActive(): Promise<void> {
    await this.refetchQueries("active")
  }

  /**
   * Refetch the open queries of these operations, or every open query for `"active"`. An entry is an
   * artifact or an operation name, which selects every open instance of it, or
   * `{ query, variables }`, which selects only the instances whose variables match: a predicate, or
   * an object whose every field equals the instance's variable of that name. Resolves when they
   * have been read again; failures go to each query's state, not here. Queries nobody has open are
   * not fetched.
   */
  async refetchQueries(include: "active" | readonly RefetchQuery[]): Promise<void> {
    const same = (artifact: OperationArtifact<any, any>, query: OperationArtifact<any, any> | string) =>
      typeof query === "string" ? artifact.name === query : artifact === query || artifact.hash === query.hash
    const matches = (resource: QueryResource<unknown>) =>
      include === "active" ||
      include.some((entry) => {
        if (typeof entry === "string" || !("query" in entry)) return same(resource.artifact, entry)
        if (!same(resource.artifact, entry.query)) return false
        const { variables } = entry
        if (variables === undefined) return true
        if (typeof variables === "function") return variables(resource.variables) === true
        return Object.entries(variables).every(([name, value]) => stableStringify(resource.variables[name]) === stableStringify(value))
      })
    await Promise.all(
      [...this.resources.values()].filter((resource) => resource.users > 0 && matches(resource)).map((resource) => resource.refetch())
    )
  }

  /**
   * Read a query outside React. `store-or-network` (the default) answers from complete stored
   * data without a request, unless it was restored from persistence or is past its type's `installFreshness` setting; the other
   * policies always fetch. The records stay for the retention
   * period, like a preload. Rejects with `OperationError` when the server returns no data;
   * errors that arrive with data are in `errors`.
   */
  async query<T = unknown, V extends Variables = Variables>(
    artifact: OperationArtifact<T, V>,
    variables: V,
    options: { policy?: FetchPolicy; signal?: AbortSignal } = {}
  ): Promise<{ data: T; errors: readonly GraphQLErrorLike[] }> {
    if (artifact.kind !== "query") throw new Error(`${artifact.name} is not a query`)
    if (artifact.sensitive) {
      const { snapshot, errors } = await this.execute(artifact, variables, options)
      return { data: snapshot.data, errors }
    }
    const selector = selectorOf(artifact, variables)
    if ((options.policy ?? "store-or-network") === "store-or-network") {
      this.store.configureLifetimes(artifact.lifetimes)
      const stored = this.store.lookup<T>(selector)
      if (!stored.missing && !stored.stale && this.store.freshness?.fresh(selector) !== false) return { data: stored.data, errors: [] }
    }
    const release = this.store.retain(`query:${queryKey(artifact, variables)}`, selector)
    try {
      const { snapshot, errors } = await this.execute<T>(artifact, variables, options.signal ? { signal: options.signal } : {})
      return { data: snapshot.data, errors }
    } finally {
      if (!this.store.isDisposed) release()
    }
  }

  /**
   * Run a subscription document that isn't a `@live` fragment's (an operation's own
   * `subscription`), through `live.subscribe`. Each event is written into the store, so keyed
   * records it carries update every view, then passed to `observer.next` with masked fragment
   * references. Objects without a key from one event are kept until the next. Events lost by
   * the server are not replayed: on `SUBSCRIPTION_CONTINUITY_LOST` (reported to `error`),
   * subscribe again and refetch. Returns the function that stops it.
   */
  subscribe<T = unknown, V extends Variables = Variables>(
    artifact: OperationArtifact<T, V>,
    variables: V,
    observer: SubscriptionObserver<T>
  ): () => void {
    if (artifact.kind !== "subscription") throw new Error(`${artifact.name} is not a subscription`)
    if (this.store.isDisposed) throw new Error("This client was disposed with its identity")
    const transport = this.subscribeTransport
    if (!transport) throw new Error(`Pass live.subscribe to createClient to run ${artifact.name}`)
    let closed = false
    let previous: string[] = []
    const dropPrevious = () => {
      for (const id of previous) this.store.delete(id)
      previous = []
    }
    const sink: SubscriptionSink = {
      next: (response) => {
        if (closed || this.store.isDisposed) return
        const errors = response.errors ?? []
        if (!response.data) {
          observer.error?.(new OperationError(artifact.name, errors))
          return
        }
        const rootId = `client:subscription:${++this.mutationCount}`
        const embedded = new Set<string>()
        normalize(this.store, artifact.normalization, response.data, { ...contextOf(artifact, variables), embedded }, rootId, artifact.rootType)
        const snapshot = this.store.lookup<T>(selectorOf(artifact, variables, rootId))
        this.store.delete(rootId)
        dropPrevious()
        previous = [...embedded].filter((id) => id.startsWith(`${rootId}.`))
        this.store.publish()
        observer.next?.({ data: snapshot.data, errors })
      },
      error: (error) => {
        if (!closed) observer.error?.(error instanceof Error ? error : new Error(String(error)))
      },
      complete: () => {
        if (!closed) observer.complete?.()
      },
    }
    const dispose = transport({ kind: artifact.kind, name: artifact.name, text: artifact.text, hash: artifact.hash, variables }, sink)
    const stop = () => {
      if (closed) return
      closed = true
      this.subscriptions.delete(stop)
      dispose()
      if (!this.store.isDisposed) {
        dropPrevious()
        this.store.publish()
      }
    }
    this.subscriptions.add(stop)
    return stop
  }

  /**
   * For optional entry points built on the client: its live options, and a place to register something to end with its identity.
   * Returns a function to remove that registration.
   */
  liveExtension(end: () => void): { readonly live: LiveOptions; remove(): void } {
    if (this.store.isDisposed) throw new Error("This client was disposed with its identity")
    if (!this.rereadOptions) throw new Error("This needs live.subscribe")
    this.subscriptions.add(end)
    return { live: this.rereadOptions, remove: () => void this.subscriptions.delete(end) }
  }

  /**
   * Read the rest of connection `key`'s loaded keyset range after its first page, up to the limits, and merge it into `data`.
   * Returns where the store's kept tail starts: `Infinity` when the whole range was read again, or for a restart.
   */
  private async readLoadedRange(
    artifact: OperationArtifact<any, any>,
    variables: Variables,
    data: Record<string, unknown>,
    key: string,
    refresh: ConnectionRefresh,
    signal: AbortSignal,
    cause: ReadCause
  ): Promise<number | undefined> {
    let found = locateConnection(artifact.normalization, data, key)
    if (!found) return undefined
    const spec = found.selection.connection!
    const arg = found.selection.args.find(arg => arg.name === spec.paging[0])
    if (arg?.kind !== "variable" || !spec.limit) return refresh.restart ? Infinity : undefined
    const page = (variables[arg.variable] ?? {}) as Record<string, unknown>
    const target = refresh.loaded
    const edgesKey = found.selection.selections.find((s): s is LinkSelection => s.kind === "link" && s.fieldName === spec.edges)?.responseKey ?? spec.edges
    const infoKey = found.selection.selections.find((s): s is LinkSelection => s.kind === "link" && s.fieldName === spec.pageInfo)?.responseKey ?? spec.pageInfo
    // A cursor in a shared paging variable would reach the other list too, so a shared list is read in its one request.
    if (!spec.offset && !refresh.shared) {
      let count = 1
      while (found && (found.data[edgesKey] as unknown[]).length < target && count < refresh.pages) {
        const info = found.data[infoKey] as Record<string, unknown>
        if (info[spec.hasNextPage] !== true || typeof info[spec.endCursor] !== "string") break
        // Only the rows still missing, so the last request doesn't read a whole page past what's loaded.
        const size = Math.min(target - (found.data[edgesKey] as unknown[]).length, Math.max(refresh.rows, Number(page[spec.limit]) || 0))
        const next = { ...variables, [arg.variable]: { ...page, [spec.after]: info[spec.endCursor], [spec.limit]: size } }
        this.countRead(cause)
        const extra = await this.network.execute({ kind: artifact.kind, name: artifact.name, text: artifact.text, hash: artifact.hash, variables: next }, { signal })
        if (extra.errors?.length || !extra.data) throw new ContinuationError(artifact.name, extra.errors ?? [], key)
        const part = locateConnection(artifact.normalization, extra.data, key)
        if (!part || !(part.data[edgesKey] as unknown[]).length) break
        // A row that moved between reads comes back on the next page too. Count it once, so the range still fills.
        const nodeId = (edge: unknown) => {
          const node = (edge as Record<string, unknown> | null)?.[spec.node] as Record<string, unknown> | null | undefined
          return node ? identify(node, artifact.keys) : null
        }
        const seen = new Set((found.data[edgesKey] as unknown[]).map(nodeId))
        const fresh = (part.data[edgesKey] as unknown[]).filter((edge) => !seen.has(nodeId(edge)))
        found.data[edgesKey] = [...(found.data[edgesKey] as unknown[]), ...fresh]
        found.data[infoKey] = part.data[infoKey]
        count++
      }
    }
    const length = (found.data[edgesKey] as unknown[]).length
    const more = (found.data[infoKey] as Record<string, unknown> | null | undefined)?.[spec.hasNextPage] === true
    // A restart keeps nothing past what it read: the rest would continue from the refused cursor.
    const truncated = length < target && more && !refresh.restart
    refresh.onTruncated(truncated)
    return truncated ? length : Infinity
  }

  /** Report fields the response leaves out, per `missingFields`; returns the errors to resolve with. */
  private checkFields(artifact: OperationArtifact<any, any>, data: Record<string, unknown>, errors: readonly GraphQLErrorLike[], variables: Variables): readonly GraphQLErrorLike[] {
    const missing = missingFields(artifact, data, errors, variables)
    if (!missing.length) return errors
    if (this.missingFields === "error")
      return [...errors, ...missing.map((field) => ({ message: missingFieldMessage(artifact.name, field), path: field.path, extensions: { code: RESPONSE_FIELD_MISSING } }))]
    for (const field of missing) {
      const key = `${artifact.name}\u0000${field.path.map((part) => (typeof part === "number" ? "[]" : part)).join(".")}`
      if (this.warnedMissing.has(key)) continue
      this.warnedMissing.add(key)
      console.warn(missingFieldMessage(artifact.name, field))
    }
    return errors
  }

  /** Send an operation and write its response into the store. */
  async execute<T = unknown, V extends Variables = Variables>(
    artifact: OperationArtifact<T, V>,
    variables: V,
    options: ExecuteOptions = {}
  ): Promise<{ snapshot: Snapshot<T>; errors: readonly GraphQLErrorLike[] }> {
    const { snapshot, errors } = await this.executeResponse(artifact, variables, options)
    return { snapshot, errors }
  }

  /** `execute`, also returning the response's data as the server sent it. For optional entry points built on the client. */
  async executeResponse<T = unknown, V extends Variables = Variables>(
    artifact: OperationArtifact<T, V>,
    variables: V,
    options: ExecuteOptions = {}
  ): Promise<{ snapshot: Snapshot<T>; errors: readonly GraphQLErrorLike[]; response: Record<string, unknown>; alsoRead?: unknown }> {
    if (this.store.isDisposed) throw new Error("This client was disposed with its identity")
    if (options.isolated && artifact.kind !== "mutation")
      throw new Error(`${artifact.name} is not a mutation; only mutations can skip the store`)
    const controller = new AbortController()
    const abort = () => controller.abort(options.signal?.reason)
    if (options.signal?.aborted) abort()
    else options.signal?.addEventListener("abort", abort, { once: true })
    this.controllers.add(controller)
    try {
      // A request cancelled before it starts is never sent.
      if (controller.signal.aborted) throw new DOMException("The request was cancelled", "AbortError")
      const refreshes = options.refreshConnections
      const networkVariables = refreshes ? refreshVariables(artifact, variables, refreshes) : variables as Variables
      options.beforeSend?.()
      const cause = options.readCause ?? "manual"
      const send = async () => {
        if (artifact.kind === "query") this.countRead(cause)
        const response = await this.network.execute(
          { kind: artifact.kind, name: artifact.name, text: artifact.text, hash: artifact.hash, variables: networkVariables },
          { signal: controller.signal }
        )
        if (this.store.isDisposed || controller.signal.aborted)
          throw new DOMException("The request was cancelled", "AbortError")
        options.observeResponse?.(response)
        const tails: Record<string, number> = {}
        for (const [key, refresh] of refreshes && response.data ? Object.entries(refreshes) : []) {
          const tail = await this.readLoadedRange(artifact, variables as Variables, response.data!, key, refresh, controller.signal, cause)
          if (tail !== undefined) tails[key] = tail
        }
        if (this.store.isDisposed || controller.signal.aborted) throw new DOMException("The request was cancelled", "AbortError")
        return { response, tails }
      }
      let sent: Awaited<ReturnType<typeof send>>
      try {
        sent = await send()
      } catch (error) {
        // A cursor the refresh followed was refused: read the range again from its first page, once.
        const code = error instanceof ContinuationError && options.cursorRestart !== false ? this.cursorRefused(error) : null
        if (code === null) throw error
        try {
          sent = await send()
        } catch (again) {
          throw again instanceof ContinuationError && this.cursorRefused(again) !== null ? error : again
        }
        refreshes![(error as ContinuationError).connection]?.onRestart?.(code)
      }
      const { response, tails } = sent
      const connectionTails = Object.keys(tails).length ? tails : undefined
      let errors = response.errors ?? []
      options.beforeWrite?.()
      if (!response.data) throw new OperationError(artifact.name, errors)
      if (this.missingFields !== "off") errors = this.checkFields(artifact, response.data, errors, variables as Variables)
      if (artifact.sensitive) return {
        snapshot: { data: response.data as T, missing: false, seen: new Set(), selector: selectorOf(artifact, variables) },
        errors,
        response: response.data,
      }
      const rootId = artifact.kind === "query" ? ROOT_ID : `client:${artifact.kind}:${++this.mutationCount}`
      const target = options.isolated ? new Store() : this.store
      normalize(target, artifact.normalization, this.partialResults === "preserve-errors" ? withoutErrorNulls(response.data, errors) : response.data, { ...contextOf(artifact, variables), ...(connectionTails ? { connectionTails } : {}) }, rootId, artifact.rootType)
      target.publish()
      const snapshot = target.lookup<T>(selectorOf(artifact, variables, rootId))
      const alsoRead = options.alsoRead ? target.lookup({ ...snapshot.selector, selections: options.alsoRead }).data : undefined
      if (rootId !== ROOT_ID) target.delete(rootId)
      options.afterPublish?.(snapshot, errors)
      return { snapshot, errors, response: response.data, ...(options.alsoRead ? { alsoRead } : {}) }
    } finally {
      options.signal?.removeEventListener("abort", abort)
      this.controllers.delete(controller)
    }
  }

  /**
   * A shared view of a query. Call `open()` from `watch` users; the resource retains its records
   * while anyone uses it and is dropped when the last user closes it.
   */
  watchQuery<T = unknown, V extends Variables = Variables>(
    artifact: OperationArtifact<T, V>,
    variables: V,
    options: FetchPolicy | WatchOptions = "store-and-network"
  ): WatchedQuery<T> & { open(): void; close(): void } {
    if (artifact.sensitive) throw new Error(`${artifact.name}: @sensitive queries use client.query; watched results retain values`)
    const { policy = "store-and-network", pollMs, minRereadMs, listReread } = typeof options === "string" ? { policy: options } : options
    if (pollMs !== undefined && !artifact.pollReason?.trim()) {
      const message = `Operation ${artifact.name}: pollMs needs @poll(reason: "why polling is needed") on the query. Add it and regenerate, or set polling.undeclared.`
      const setting = this.polling.undeclared
      // A build can't see a runtime option, so this is what finds it. Left unset, it throws only where the environment says it's
      // development or tests. Never on a module generated before the rule existed (no `lists`): a working page mustn't crash on upgrade.
      if ((setting === "error" || (setting === undefined && isDevelopment())) && artifact.lists !== undefined) throw new Error(message)
      if (setting !== "off") console.warn(message)
    }
    const key = `${queryKey(artifact, variables)}:${policy}`
    let resource = (this.resources.get(key) ?? this.unopened.get(key)?.deref()) as QueryResource<T> | undefined
    if (!resource) {
      resource = new QueryResource<T>(this, artifact, variables, queryKey(artifact, variables), policy)
      if (!this.store.isDisposed) this.keepUnopened(key, resource as QueryResource<unknown>)
    }
    const shared = resource
    // Each handle opens and closes once at a time, and polls only while it is open.
    const token = {}
    let opened = false
    return {
      getState: shared.getState,
      subscribe: shared.subscribe,
      refetch: shared.refetch,
      loadMore: shared.loadMore,
      restart: shared.restart,
      open: () => {
        if (opened || this.store.isDisposed) return
        opened = true
        if (!this.resources.has(key)) {
          this.resources.set(key, shared as QueryResource<unknown>)
          if (this.unopened.get(key)?.deref() === shared) {
            const ref = this.unopened.get(key)!
            this.unopened.delete(key)
            this.forget.unregister(ref)
          }
        }
        if (pollMs !== undefined) shared.addPoll(token, pollMs)
        if (minRereadMs !== undefined) shared.addMinRereadMs(token, minRereadMs)
        if (listReread !== undefined) shared.addListReread(token, listReread)
        shared.open()
      },
      close: () => {
        if (!opened) return
        opened = false
        shared.removePoll(token)
        shared.removeMinRereadMs(token)
        shared.removeListReread(token)
        shared.close()
        if (shared.users === 0 && this.resources.get(key) === shared) {
          this.resources.delete(key)
          // Handles still held, as by a mounted loader, keep sharing it.
          if (!this.store.isDisposed && !this.unopened.get(key)?.deref()) this.keepUnopened(key, shared as QueryResource<unknown>)
        }
      },
    }
  }

  /**
   * A `@paged` query shown one page at a time, from `pageIndex` (default 0) with `pageSize`
   * (default: the page variable's limit, else 50). Each page is its own watched query, stored
   * under its own variables, so a page seen before shows at once. While another page loads, the
   * current one stays (`placeholder`, status `refreshing`). Call `open()` to start it.
   */
  watchPagedQuery<T = unknown, V extends Variables = Variables>(
    artifact: OperationArtifact<T, V>,
    variables: V,
    options: WatchOptions & { pageIndex?: number; pageSize?: number } = {}
  ): PagedQuery<T, V> {
    const { pageIndex = 0, pageSize = pageSizeOf(artifact, variables), ...watch } = options
    return new PagedQueryResource<T, V>(this, artifact, variables, pageIndex, pageSize, watch)
  }

  /**
   * Start a route read before mount. Shares a store-or-network read for equal artifacts/variables.
   * Lists open their stream before this read (R3), even before mount; an unused loader closes after timeoutMs (default 30 seconds)
   * and reopens if it's mounted later. Pass the router's abort signal and dispose on abandonment; a disposed loader can't be mounted.
   * Mount through useLoadedQuery; do not pass this result to useQuery.
   */
  loadQuery<T, V extends Variables>(
    artifact: OperationArtifact<T, V>, variables: V,
    options: { signal?: AbortSignal; timeoutMs?: number; minRereadMs?: number; listReread?: ListRereadPolicy } = {}
  ): LoadedQuery<T> {
    const timeoutMs = options.timeoutMs ?? 30_000
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError("loadQuery timeoutMs must be positive and finite")
    const watched = this.watchQuery(artifact, variables, {
      policy: "store-or-network",
      ...(options.minRereadMs !== undefined ? { minRereadMs: options.minRereadMs } : {}),
      ...(options.listReread !== undefined ? { listReread: options.listReread } : {}),
    })
    let disposed = false
    let open = false
    let finishCancellation!: () => void
    const cancelled = new Promise<void>(resolve => { finishCancellation = resolve })
    let mounts = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    // Nobody is using it for now: an expired load, or the last unmount. A later mount opens it again, because a handle can
    // outlive this, as when a slow route chunk takes longer than timeoutMs or a parent remounts.
    // The wait of a render suspended on this load (`suspend`), while it is pending.
    let wake: (() => void) | null = null
    const idle = () => {
      if (!open) return
      open = false
      clearTimeout(timer)
      this.subscriptions.delete(dispose)
      watched.close()
      // After the caller's turn: a client being disposed has disposed its store by then, and that wait never resolves.
      const pending = wake
      if (pending) queueMicrotask(pending)
    }
    const dispose = () => {
      if (disposed) return
      disposed = true
      finishCancellation()
      options.signal?.removeEventListener("abort", dispose)
      idle()
    }
    const start = () => {
      open = true
      this.subscriptions.add(dispose)
      watched.open()
    }
    const live = () => {
      if (disposed || this.store.isDisposed) throw new Error(`${artifact.name}: route load was disposed; start a new loadQuery`)
      clearTimeout(timer)
      if (!open) start()
    }
    const unused = (ms = timeoutMs) => {
      clearTimeout(timer)
      timer = setTimeout(idle, ms)
      timer.unref?.()
    }
    let waiting: (Promise<void> & { status?: "fulfilled"; value?: undefined }) | null = null
    const loaded: LoadedQuery<T> = {
      ...watched, client: this,
      ready: Promise.resolve(),
      dispose,
      get waiting() { return waiting },
      suspend: () => {
        if (wake) return waiting!
        live()
        // A waiting render holds the load for up to two deadlines; then it closes, and a render still waiting opens it again.
        unused(2 * timeoutMs)
        let off = () => {}, resolve!: () => void
        const promise: NonNullable<typeof waiting> = new Promise<void>(done => { resolve = done })
        const settle = wake = () => {
          if (wake !== settle) return
          wake = null
          off()
          if (open && mounts === 0) unused()
          if (this.store.isDisposed) return
          // As React's `use` reads it, so a render after this one doesn't suspend on a settled wait.
          promise.status = "fulfilled"
          resolve()
        }
        off = watched.subscribe(() => { if (watched.getState().status !== "loading") settle() })
        if (watched.getState().status !== "loading") queueMicrotask(settle)
        return waiting = promise
      },
      mount: () => {
        live()
        mounts += 1
        let released = false
        return () => {
          if (released) return
          released = true
          mounts -= 1
          // React replays effects synchronously. Keep the read and stream across that replay.
          queueMicrotask(() => { if (mounts === 0) idle() })
        }
      },
    }
    if (options.signal?.aborted || this.store.isDisposed) { dispose(); return loaded }
    options.signal?.addEventListener("abort", dispose, { once: true })
    unused()
    start()
    // open starts the request; refetch joins it, except for an already complete cached read.
    if (!disposed) Object.assign(loaded, { ready: watched.getState().status === "ready" ? Promise.resolve() : Promise.race([watched.refetch(), cancelled]) })
    return loaded
  }

  /** Start a query before rendering (from a route loader). Resolves when the data is stored. */
  async preload<T, V extends Variables>(artifact: OperationArtifact<T, V>, variables: V): Promise<void> {
    const watched = this.watchQuery(artifact, variables)
    watched.open()
    try {
      await watched.refetch()
    } finally {
      // Keep the records for the retention period; the route's useQuery picks them up.
      watched.close()
    }
  }

  /**
   * Run a mutation; its response updates every stored record it contains.
   *
   * `policy: "no-store"` returns the response to the caller and writes none of it into the store.
   * Use it for one-time secrets (a credential, a ticket, a download link). The result is complete
   * and typed, and its fragment references still open with `readFragment` and `useFragment`; they
   * read from a private store that the result alone keeps alive, so it is collected with the
   * result. Nothing is normalised into the client's store, retained, or shown by anything that
   * prints it. The rule for keyed records is the same: records in the response are not merged
   * either, so other views of them do not update, and a record the store never held is not
   * created. Refetch the affected queries (`refetchQueries`) when views must change. An
   * `optimisticResponse` cannot be combined with it, and the call rejects before sending. The
   * option governs this call's response only: the variables are sent as usual, and a query that
   * later reads the same data from the server stores it as any query does.
   */
  async mutate<T = unknown, V extends Variables = Variables>(
    artifact: OperationArtifact<T, V>,
    variables: V,
    options: MutateOptions<T> = {}
  ): Promise<{ data: T; errors: readonly GraphQLErrorLike[] }> {
    if (artifact.kind !== "mutation") throw new Error(`${artifact.name} is not a mutation`)
    // A misspelt policy must not quietly store a secret.
    if (options.policy !== undefined && options.policy !== "store" && options.policy !== "no-store")
      throw new Error(`${artifact.name}: unknown mutation policy ${JSON.stringify(options.policy)}`)
    const isolated = artifact.sensitive || options.policy === "no-store"
    if (isolated && options.optimisticResponse)
      throw new Error(`${artifact.name}: optimisticResponse can't be combined with policy "no-store"`)
    let layer: OptimisticLayer | null = null
    if (options.optimisticResponse) {
      const response = options.optimisticResponse
      const root = `client:optimistic:${++this.mutationCount}`
      layer = this.store.optimistic(() =>
        normalize(this.store, artifact.normalization, response, contextOf(artifact, variables), root, artifact.rootType)
      )
    }
    const rollback = () => {
      if (layer) this.store.rollback(layer)
      layer = null
    }
    let result: { data: T; errors: readonly GraphQLErrorLike[] }
    let sent = false
    let response: GraphQLResponse | undefined
    let failure: unknown
    try {
      const { snapshot, errors } = await this.execute<T>(artifact, variables, {
        observeResponse: value => { response = value },
        beforeSend: () => { sent = true },
        beforeWrite: rollback,
        ...(isolated ? { isolated } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      })
      result = { data: snapshot.data, errors }
    } catch (error) {
      failure = error
      throw error
    } finally {
      rollback()
      const status = response ? writeStatus(response, {
        withoutData: this.writeWithoutData,
        refusedCodes: options.refusedCodes,
        roots: options.refusedCodes && rootKeys(artifact.normalization),
        confirm: options.confirm as ((data: Record<string, unknown>) => boolean) | undefined,
      }) : wasNotSent(failure) || !sent ? "failed" : "unconfirmed"
      let reconciliation: WriteOutcome["reconciliation"] = status === "unconfirmed" ? "unavailable" : "not-needed"
      if (status === "unconfirmed" && options.reconcile && !this.store.isDisposed) {
        try { await options.reconcile(); reconciliation = "reread" }
        catch { reconciliation = "failed" }
      }
      options.onOutcome?.({ status, reconciliation })
    }
    if (options.refetchQueries?.length) await this.refetchQueries(options.refetchQueries)
    return result
  }

  /**
   * Opt into explicit write certainty. Never retries; call again with fresh variables after
   * authentication. Supply a reconciliation read for known records, such as refetchFragment.
   */
  async mutateOutcome<T, V extends Variables>(
    artifact: OperationArtifact<T, V>, variables: V,
    options: MutateOptions<T> = {}
  ): Promise<{ data?: T; errors: readonly GraphQLErrorLike[]; error?: unknown; outcome: WriteOutcome }> {
    let outcome: WriteOutcome = { status: "failed", reconciliation: "not-needed" }
    try {
      const result = await this.mutate(artifact, variables, { ...options, onOutcome: value => {
        outcome = value
        options.onOutcome?.(value)
      } })
      return { ...result, outcome }
    } catch (error) {
      return { error, errors: error instanceof OperationError ? error.errors : [], outcome }
    }
  }

  /**
   * Read a `@refetchable` fragment's record again through the router's `node(NodeId)` lookup and
   * write it into the store; every view of the record updates. A null result without errors
   * means the record is now missing or denied, so it is removed, as on a DELETED event. A
   * failure (errors, a network error) leaves the stored record as it was.
   *
   * Calls for the same fragment made in one tick share one `nodes(NodeIds)` request, in chunks of
   * `refetchBatch.maxNodes`, when the module was generated against a schema with `nodes`. Each call
   * still gets its own result: `found`, and the errors at its entry or with no entry. A missing
   * entry removes only its record; a failed request rejects every call in it and changes nothing.
   * A call whose signal aborts rejects at once; the request is cancelled when every call in it has.
   */
  async refetchFragment<N extends string>(
    fragment: FragmentArtifact<any, N>,
    ref: FragmentRefFor<N>,
    options: { signal?: AbortSignal } = {}
  ): Promise<{ found: boolean; errors: readonly GraphQLErrorLike[] }> {
    if (!fragment.refetch) throw new Error(`${fragment.name} is not @refetchable`)
    const { selector } = fragmentSelector(fragment, ref)
    const batch = fragment.refetchNodes
    if (!batch || this.maxNodes <= 1) return refetchNode(this, fragment.refetch, selector.id, options.signal)
    return enqueueRefetch(this, this.refetchQueues, batch, fragment.refetch, selector.id, this.maxNodes, options.signal)
  }

  /** `refetchFragment` calls waiting for this tick's request, by batched query. */
  private readonly refetchQueues = new Map<string, RefetchQueue>()

  dispose(): void {
    clearRefetchQueues(this.refetchQueues)
    for (const stop of [...this.subscriptions]) stop()
    for (const resource of this.resources.values()) {
      resource.cancelRereads()
      resource.stop()
    }
    this.live?.dispose()
    for (const controller of this.controllers) controller.abort()
    this.controllers.clear()
    this.resources.clear()
    this.unopened.clear()
    this.healthListeners.clear()
    this.store.dispose()
  }
}

/**
 * The bundle's `process.env.NODE_ENV`, or undefined where nothing defines it, as in a browser bundle that doesn't replace it.
 * Written out in full, with no guard or optional chaining, because bundlers replace only that exact expression.
 */
function nodeEnv(): string | undefined {
  try {
    const value = process.env.NODE_ENV
    return typeof value === "string" ? value : undefined
  } catch {
    return undefined
  }
}

function isProduction(): boolean {
  return nodeEnv() === "production"
}

/** Development or tests, said so by the bundle or runtime. An unknown environment isn't, so it never throws in a built page. */
function isDevelopment(): boolean {
  const value = nodeEnv()
  return value !== undefined && value !== "production"
}

function defaultDiagnostic(diagnostic: LiveDiagnostic): void {
  if (isProduction()) return
  console.warn(diagnostic.message)
}

export function createClient(options: ClientOptions): Client {
  return new Client(options)
}
