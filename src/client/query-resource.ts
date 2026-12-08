import type { ConnectionSpec, LinkSelection, ListDependency, OperationArtifact } from "../artifact.js"
import type { LiveHolding, ReadCause } from "../health.js"
import type { ListRereadPolicy, LiveEventDetail } from "../live.js"
import { hadNoResponse, markNoResponse } from "../outcome.js"
import { included, resolveArgument, type Variables } from "../store/arguments.js"
import { readSelections } from "../store/read.js"
import { ROOT_ID, intersects, type Snapshot, type Store } from "../store/store.js"
import type { Client } from "./client.js"
import { connectionsOf, findConnections, type ConnectionInfo, type ConnectionRefresh } from "./connections.js"
import { selectorOf } from "./fragments.js"
import {
  OperationError,
  type ConnectionOptions,
  type ConnectionState,
  type ExecuteOptions,
  type FetchPolicy,
  type GraphQLErrorLike,
  type GraphQLResponse,
  type QueryState,
  type WatchedQuery,
} from "./types.js"

/** How often a query with a re-read waiting checks whether polling has become active again. */
const INACTIVE_REREAD_CHECK_MS = 1000

const defaultActive = () => typeof document === "undefined" || document.visibilityState !== "hidden"

/** A failure as an `Error`. One that isn't (a `DOMException` from another realm, say) is wrapped, keeping its name and whether a response arrived. */
function asError(error: unknown): Error {
  if (error instanceof Error) return error
  const message = (error as { message?: unknown } | null)?.message
  const wrapped = new Error(typeof message === "string" ? message : String(error))
  const name = (error as { name?: unknown } | null)?.name
  if (typeof name === "string") wrapped.name = name
  return hadNoResponse(error) ? markNoResponse(wrapped) : wrapped
}

function mergeDefaults(variables: Variables, defaults: Readonly<Record<string, unknown>>): Variables {
  const merged: Record<string, unknown> = { ...variables }
  for (const [name, value] of Object.entries(defaults)) {
    if (merged[name] === undefined) merged[name] = value
  }
  return merged
}

function fieldClean(
  field: string,
  unchangedFields: ReadonlySet<string>,
  store: Store,
  typename: string,
  lastReadPublish: number
): boolean {
  return unchangedFields.has(field) && !store.fieldChangedSince(typename, field, lastReadPublish)
}

function whereUnaffected(
  value: unknown,
  combinators: readonly string[] | undefined,
  unchangedFields: ReadonlySet<string>,
  store: Store,
  typename: string,
  lastReadPublish: number
): boolean {
  if (value === null || value === undefined) return true
  if (typeof value !== "object" || Array.isArray(value)) return false
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === null || entry === undefined) continue
    if (combinators?.includes(key)) {
      if (Array.isArray(entry)) {
        for (const item of entry) {
          if (!whereUnaffected(item, combinators, unchangedFields, store, typename, lastReadPublish)) return false
        }
      } else if (!whereUnaffected(entry, combinators, unchangedFields, store, typename, lastReadPublish)) {
        return false
      }
      continue
    }
    if (!fieldClean(key, unchangedFields, store, typename, lastReadPublish)) return false
  }
  return true
}

function orderByUnaffected(
  value: unknown,
  unchangedFields: ReadonlySet<string>,
  store: Store,
  typename: string,
  lastReadPublish: number
): boolean {
  if (value === null || value === undefined) return true
  const entries = Array.isArray(value) ? value : [value]
  for (const entry of entries) {
    if (entry === null || entry === undefined) continue
    if (typeof entry !== "object" || Array.isArray(entry)) return false
    for (const [key, direction] of Object.entries(entry as Record<string, unknown>)) {
      if (direction === null || direction === undefined) continue
      if (!fieldClean(key, unchangedFields, store, typename, lastReadPublish)) return false
    }
  }
  return true
}

function keyMatches(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if ((typeof a === "string" || typeof a === "number") && (typeof b === "string" || typeof b === "number")) {
    return String(a) === String(b)
  }
  return false
}

function keyFilterExcludes(filter: unknown, eventVal: unknown): boolean {
  if (!filter || typeof filter !== "object" || Array.isArray(filter)) return false
  for (const [op, val] of Object.entries(filter as Record<string, unknown>)) {
    if (val === null || val === undefined) continue
    const lower = op.toLowerCase()
    if (lower === "eq" && !keyMatches(val, eventVal)) return true
    if ((lower === "inlist" || lower === "in") && Array.isArray(val) && !val.some((item) => keyMatches(item, eventVal))) return true
  }
  return false
}

/**
 * True only when `whereValue` is guaranteed to reject a record with primary-key `keyValues`.
 * Relies on graphql-orm's `Eq`/`eq` and `InList`/`inList`/`In`/`in` filter inputs plus `And`/`Or`.
 */
function whereExcludesRecord(
  whereValue: unknown,
  combinators: readonly string[] | undefined,
  keyValues: Readonly<Record<string, unknown>>
): boolean {
  if (!whereValue || typeof whereValue !== "object" || Array.isArray(whereValue)) return false
  for (const [key, entry] of Object.entries(whereValue as Record<string, unknown>)) {
    if (entry === null || entry === undefined) continue
    if (combinators?.includes(key)) {
      const lower = key.toLowerCase()
      if (lower === "and") {
        const items = Array.isArray(entry) ? entry : [entry]
        if (items.some((item) => whereExcludesRecord(item, combinators, keyValues))) return true
      } else if (lower === "or" && Array.isArray(entry) && entry.length > 0) {
        if (entry.every((item) => whereExcludesRecord(item, combinators, keyValues))) return true
      }
      continue
    }
    if (key in keyValues && keyFilterExcludes(entry, keyValues[key])) return true
  }
  return false
}

function groupByUnaffected(
  value: unknown,
  unchangedFields: ReadonlySet<string>,
  store: Store,
  typename: string,
  lastReadPublish: number
): boolean {
  if (value === null || value === undefined) return true
  const entries = Array.isArray(value) ? value : [value]
  for (const entry of entries) {
    if (entry === null || entry === undefined) continue
    if (typeof entry !== "string" || !fieldClean(entry, unchangedFields, store, typename, lastReadPublish)) return false
  }
  return true
}

function metricsUnaffected(
  value: unknown,
  unchangedFields: ReadonlySet<string>,
  store: Store,
  typename: string,
  lastReadPublish: number
): boolean {
  if (!Array.isArray(value)) return false
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false
    let hasOperator = false
    for (const [key, val] of Object.entries(entry as Record<string, unknown>)) {
      const lower = key.toLowerCase()
      if (lower === "operator") {
        if (typeof val !== "string") return false
        hasOperator = true
      } else if (lower === "field") {
        if (val === null || val === undefined) continue
        if (typeof val !== "string" || !fieldClean(val, unchangedFields, store, typename, lastReadPublish)) return false
      } else if (val !== null && val !== undefined) {
        return false
      }
    }
    if (!hasOperator) return false
  }
  return true
}

function listDepsUnaffected(
  deps: readonly ListDependency[],
  variables: Variables,
  detail: LiveEventDetail | undefined,
  store: Store,
  typename: string,
  lastReadPublish: number | null
): boolean {
  const keyValues = detail?.keyValues
  const unchangedFields = detail?.unchangedFields
  for (const dep of deps) {
    if (!included(dep.conditions, variables)) continue
    const effective = dep.defaults ? mergeDefaults(variables, dep.defaults) : variables
    const whereVal = dep.where ? resolveArgument(dep.where, effective) : undefined
    if (keyValues && whereVal !== undefined && whereExcludesRecord(whereVal, dep.combinators, keyValues)) {
      continue
    }
    if (!unchangedFields || lastReadPublish === null) return false
    if (whereVal !== undefined && !whereUnaffected(whereVal, dep.combinators, unchangedFields, store, typename, lastReadPublish)) return false
    if (dep.orderBy) {
      const value = resolveArgument(dep.orderBy, effective)
      if (!orderByUnaffected(value, unchangedFields, store, typename, lastReadPublish)) return false
    }
    if (dep.groupBy) {
      const value = resolveArgument(dep.groupBy, effective)
      if (!groupByUnaffected(value, unchangedFields, store, typename, lastReadPublish)) return false
    }
    if (dep.metrics) {
      const value = resolveArgument(dep.metrics, effective)
      if (!metricsUnaffected(value, unchangedFields, store, typename, lastReadPublish)) return false
    }
  }
  return true
}

export class QueryResource<T> implements WatchedQuery<T> {
  private state: QueryState<T>
  private readonly listeners = new Set<() => void>()
  private unsubscribeStore: (() => void) | null = null
  private release: (() => void) | null = null
  private inflight: Promise<void> | null = null
  private controller: AbortController | null = null
  users = 0

  constructor(
    private readonly client: Client,
    readonly artifact: OperationArtifact<T, any>,
    readonly variables: Variables,
    readonly key: string,
    private readonly policy: FetchPolicy
  ) {
    client.store.configureLifetimes(artifact.lifetimes)
    const snapshot = client.store.lookup<T>(selectorOf(artifact, variables))
    const complete = !snapshot.missing && policy !== "network-only"
    this.state = this.withConnections({
      stale: snapshot.stale,
      lifetime: snapshot.lifetime,
      status: complete ? "ready" : "loading",
      data: complete ? snapshot.data : undefined,
      error: null,
      errors: [],
      hasMore: complete ? this.connection()?.hasMore ?? false : false,
      loadingMore: false,
    })
  }

  getState = (): QueryState<T> => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Start using the resource: retain its records and fetch per the policy. */
  open(): void {
    this.users += 1
    if (this.users > 1) return
    if (this.state.status === "ready") this.watch(this.client.store.lookup<T>(selectorOf(this.artifact, this.variables)))
    this.release = this.client.store.retain(this.key, selectorOf(this.artifact, this.variables))
    if (this.artifact.lists) this.client.live?.holdLists(this.key, this.artifact.lists)
    if (this.state.stale || this.state.status !== "ready" || this.policy !== "store-or-network" || this.client.store.freshness?.fresh(selectorOf(this.artifact, this.variables)) === false) void this.fetch("first")
    this.holdLive()
    this.schedulePoll()
  }

  /** Poll intervals asked for by each open handle; the shortest wins. */
  private readonly pollRequests = new Map<object, number>()
  /** Per-handle `minRereadMs` overrides; the shortest wins. */
  private readonly minRereadRequests = new Map<object, number>()
  /** Per-handle `listReread` overrides; `"always"` wins over `"affected"`. */
  private readonly listRereadRequests = new Map<object, ListRereadPolicy>()
  private fallbackPoll = false
  private pollTimer: unknown = null
  private pollMs: number | null = null

  /** Poll at this interval for `token` (one open handle) until `removePoll(token)`. */
  addPoll(token: object, ms: number): void {
    this.pollRequests.set(token, ms)
    this.schedulePoll()
  }

  removePoll(token: object): void {
    if (this.pollRequests.delete(token)) this.schedulePoll()
  }

  /** Set per-handle `minRereadMs` until `removeMinRereadMs(token)`. */
  addMinRereadMs(token: object, ms: number): void {
    this.minRereadRequests.set(token, Math.max(1, ms))
    this.rescheduleReread()
  }

  removeMinRereadMs(token: object): void {
    if (this.minRereadRequests.delete(token)) this.rescheduleReread()
  }

  /** Set per-handle `listReread` until `removeListReread(token)`. */
  addListReread(token: object, policy: ListRereadPolicy): void {
    this.listRereadRequests.set(token, policy)
  }

  removeListReread(token: object): void {
    this.listRereadRequests.delete(token)
  }

  private effectiveMinRereadMs(): number {
    if (this.minRereadRequests.size === 0) return this.client.minRereadMs
    return Math.min(...this.minRereadRequests.values())
  }

  private effectiveListReread(): ListRereadPolicy {
    for (const policy of this.listRereadRequests.values()) {
      if (policy === "always") return "always"
    }
    if (this.listRereadRequests.size > 0) return "affected"
    return this.client.listReread
  }

  private rescheduleReread(): void {
    if (this.rereadTimer === null || !this.rereadPending) return
    this.client.cancelReread(this.rereadTimer)
    this.rereadTimer = null
    this.drainReread()
  }

  private schedulePoll(): void {
    const fallback = this.client.polling.liveFallbackMs === undefined ? 30_000 : this.client.polling.liveFallbackMs
    const candidates = [...this.pollRequests.values(), this.fallbackPoll ? fallback : null].filter(
      (value): value is number => typeof value === "number" && value > 0
    )
    const next = this.users > 0 && candidates.length ? Math.min(...candidates) : null
    if (next === this.pollMs) return
    const clear = this.client.polling.clearInterval ?? ((handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>))
    if (this.pollTimer !== null) clear(this.pollTimer)
    this.pollTimer = null
    this.pollMs = next
    if (next === null) return
    const set =
      this.client.polling.setInterval ??
      ((callback: () => void, ms: number) => {
        const handle = setInterval(callback, ms)
        // Don't keep a Node process (SSR, tests) alive for a poll.
        ;(handle as { unref?: () => void }).unref?.()
        return handle
      })
    this.pollTimer = set(() => {
      const active = this.client.polling.isActive ?? defaultActive
      if (this.users > 0 && active() && !this.inflight) {
        this.client.store.refreshRelations?.(selectorOf(this.artifact, this.variables))
        void this.fetch("poll")
      }
    }, next)
  }

  /** Whether the query polls, and how often; for diagnostics and tests. */
  get polling(): number | null {
    return this.pollMs
  }

  close(): void {
    this.users -= 1
    if (this.users > 0) return
    this.users = 0
    this.cancelRereads()
    this.schedulePoll()
    // Forget the request as well: a reopen in the same tick (React's StrictMode replays effects)
    // must start a new one, not wait on this one, whose result is dropped.
    this.controller?.abort()
    this.controller = null
    this.inflight = null
    this.unsubscribeStore?.()
    this.unsubscribeStore = null
    if (this.artifact.lists) this.client.live?.holdLists(this.key, [])
    this.client.live?.hold(this.key, new Map())
    this.client.healthChanged()
    this.release?.()
    this.release = null
  }

  refetch = (): Promise<void> => {
    this.client.store.refreshRelations?.(selectorOf(this.artifact, this.variables))
    return this.fetch()
  }

  private loadingMore: Promise<void> | null = null
  /** The connection `loadingMore` is reading, by key. */
  private loadingKey: string | null = null
  /** Rows each connection has asked for, by key, so a refresh also reads a page that is still arriving. */
  private readonly loadedRanges = new Map<string, number>()
  private readonly truncated = new Map<string, boolean>()
  private readonly restarts = new Map<string, number>()
  /** The cursor each connection last started again from: a second refusal of it fails instead. */
  private readonly restartedFrom = new Map<string, string>()

  /**
   * The key `options` selects, or an error for one the query doesn't have. Without a key, the first stored list, as `hasMore`
   * reports; undefined when none is stored.
   */
  private connectionKey(options: ConnectionOptions): string | Error | undefined {
    const declared = connectionsOf(this.artifact)
    if (options.connection === undefined) return this.connection()?.spec.key
    const matching = declared.filter((entry) => entry.key === options.connection)
    if (matching.length === 0) return new Error(`${this.artifact.name} has no @connection with key "${options.connection}"`)
    if (matching.length > 1) return new Error(`${this.artifact.name} has ${matching.length} @connection fields with key "${options.connection}"; give each its own key`)
    return options.connection
  }

  loadMore = (options: ConnectionOptions = {}): Promise<void> => {
    if (this.inflight) return this.inflight.then(() => (this.users > 0 ? this.loadMore(options) : undefined))
    const key = this.connectionKey(options)
    if (key instanceof Error) return Promise.reject(key)
    if (key === undefined) return Promise.resolve()
    if (this.loadingMore) return this.loadingKey === key ? this.loadingMore : this.loadingMore.then(() => (this.users > 0 ? this.loadMore(options) : undefined))
    const connection = this.connection(key)
    if (!connection?.hasMore || (connection.endCursor === null && !connection.spec.offset)) return Promise.resolve()
    const { spec, variable } = connection
    if (variable === null)
      return Promise.reject(new Error(`Pass ${this.artifact.name}'s ${spec.paging[0]} argument as a variable to load more`))
    // A cursor in a shared variable would reach the other list too, which would refuse it or append the wrong rows. An offset
    // reaches both as well, and lists of one page size advance together, as they always have.
    const sharing = spec.offset ? [] : connectionsOf(this.artifact).filter((entry) => entry.variable === variable && entry.key !== key)
    if (sharing.length)
      return Promise.reject(new Error(`${this.artifact.name}: @connection "${key}" shares its paging variable $${variable} with ${sharing.map((entry) => `"${entry.key}"`).join(", ")}; give each list its own paging variable to load more of it`))
    const pageValue = (this.variables[variable] as Record<string, unknown> | null | undefined) ?? {}
    const next = {
      ...this.variables,
      [variable]: spec.offset
        ? { ...pageValue, [spec.offset]: connection.loaded }
        : { ...pageValue, [spec.after]: connection.endCursor },
    }
    const size = spec.limit ? pageValue[spec.limit] : undefined
    if (typeof size === "number") this.loadedRanges.set(key, Math.max(this.loadedRanges.get(key) ?? 0, connection.loaded + size))
    this.loadingKey = key
    this.set({ ...this.state, loadingMore: true })
    const cursor = spec.offset ? null : connection.endCursor
    let errors: readonly GraphQLErrorLike[] = []
    this.loadingMore = this.client
      .execute<T>(this.artifact, next, { readCause: "pagination", ...(cursor === null ? {} : { observeResponse: this.refusal }) })
      .then((result) => { errors = result.errors }, (error: unknown) => this.restartAfterRefusal(key, cursor, error))
      .then(
        () => {
          this.loadingKey = null
          this.set({ ...this.state, loadingMore: false, hasMore: this.connection()?.hasMore ?? false, ...(errors.length ? { errors } : {}) })
        },
        (error: unknown) => {
          this.loadingKey = null
          this.set({ ...this.state, loadingMore: false, error: asError(error) })
        }
      )
      .finally(() => {
        this.loadingMore = null
      })
    return this.loadingMore
  }

  restart = (options: ConnectionOptions = {}): Promise<void> => {
    const key = this.connectionKey(options) ?? connectionsOf(this.artifact)[0]?.key
    if (key instanceof Error) return Promise.reject(key)
    if (key === undefined) return Promise.resolve()
    // Wait for every read in flight, and any started when it ends: `fetch` would join one and drop the restart.
    const busy = this.inflight ?? this.loadingMore
    if (busy) return busy.then(() => (this.users > 0 ? this.restart(options) : undefined))
    this.restartedFrom.delete(key)
    this.client.store.refreshRelations?.(selectorOf(this.artifact, this.variables))
    return this.fetch("manual", undefined, key)
  }

  /**
   * A response whose errors refuse a cursor (`connections.restartOn`), as one under a nullable parent arrives with data: fail it
   * before it is written, so the list isn't replaced by the parent's null and the refusal can restart it.
   */
  private readonly refusal = (response: GraphQLResponse): void => {
    if (!response.data || !response.errors?.length) return
    const error = new OperationError(this.artifact.name, response.errors)
    if (this.client.cursorRefused(error) !== null) throw error
  }

  /**
   * `loadMore` failed. When the server refused the cursor it sent, and hasn't refused this cursor before, read the list again
   * from its first page; otherwise, or when that read is refused too, fail with `error`.
   */
  private async restartAfterRefusal(key: string, cursor: string | null, error: unknown): Promise<void> {
    const code = cursor === null ? null : this.client.cursorRefused(error)
    if (code === null || cursor === null || this.users === 0 || this.client.store.isDisposed || this.restartedFrom.get(key) === cursor) throw error
    this.restartedFrom.set(key, cursor)
    try {
      await this.client.execute<T>(this.artifact, this.variables, { readCause: "pagination", cursorRestart: false, observeResponse: this.refusal, ...this.refreshOptions(key) })
    } catch (again) {
      throw this.client.cursorRefused(again) === null ? again : error
    }
    this.restarted(key, code)
  }

  private restarted(key: string, code: string): void {
    this.restarts.set(key, (this.restarts.get(key) ?? 0) + 1)
    this.client.cursorRestarted(this.artifact, key, code)
  }

  /**
   * What a refresh reads again of each connection: its loaded range, for regenerated artifacts. `restart` also starts that
   * connection again from its first page, dropping what isn't read.
   */
  private refreshOptions(restart?: string): Pick<ExecuteOptions, "refreshConnections"> {
    if (!this.artifact.lists && restart === undefined) return {}
    const declared = connectionsOf(this.artifact)
    const refreshes: Record<string, ConnectionRefresh> = {}
    const entry = (key: string, loaded: number, shared: boolean): ConnectionRefresh => ({
      loaded,
      ...this.client.connectionRereadLimits,
      ...(shared ? { shared } : {}),
      ...(key === restart ? { restart: true } : {}),
      onTruncated: (value: boolean) => {
        // A restart's list is what it read: a later refresh asks for that, not the range before it.
        if (key === restart) this.loadedRanges.delete(key)
        this.truncated.set(key, value)
        this.set({ ...this.state, listRefreshTruncated: [...this.truncated.values()].some(Boolean) })
      },
      onRestart: (code: string) => this.restarted(key, code),
    })
    for (const connection of this.connections()) {
      const { spec, variable } = connection
      if (spec.key in refreshes || variable === null || (spec.key !== restart && (!this.artifact.lists || !spec.limit))) continue
      const shared = declared.some((other) => other.variable === variable && other.key !== spec.key)
      refreshes[spec.key] = entry(spec.key, Math.max(connection.loaded, this.loadedRanges.get(spec.key) ?? 0), shared)
    }
    if (restart !== undefined && !(restart in refreshes)) refreshes[restart] = entry(restart, 0, false)
    return Object.keys(refreshes).length ? { refreshConnections: refreshes } : {}
  }

  /** The query's first `@connection` list, or the first with `key`, with its stored page info. */
  private connection(key?: string): ConnectionInfo | null {
    for (const found of findConnections(this.client.store, this.artifact.selections, this.variables, ROOT_ID)) {
      if (key === undefined || found.spec.key === key) return this.describe(found)
    }
    return null
  }

  /** Every `@connection` list the query reads that is stored, in order. */
  private connections(): ConnectionInfo[] {
    return findConnections(this.client.store, this.artifact.selections, this.variables, ROOT_ID).map((found) => this.describe(found))
  }

  private describe({ spec, selection, id }: { spec: ConnectionSpec; selection: LinkSelection; id: string }): ConnectionInfo {
    const record = this.client.store.get(id)
    const pageInfoRef = record
      ? ([...record.fields].find(([key]) => key === spec.pageInfo || key.startsWith(`${spec.pageInfo}(`))?.[1] as { __ref?: string } | undefined)?.__ref
      : undefined
    const pageInfo = pageInfoRef ? this.client.store.get(pageInfoRef) : undefined
    const pagingArg = selection.args.find((arg) => arg.name === spec.paging[0])
    const endCursor = pageInfo?.fields.get(spec.endCursor)
    const edges = record
      ? ([...record.fields].find(([key]) => key === spec.edges || key.startsWith(`${spec.edges}(`))?.[1] as { __refs?: unknown[] } | undefined)
      : undefined
    return {
      loaded: edges?.__refs?.length ?? 0,
      spec,
      variable: pagingArg?.kind === "variable" ? pagingArg.variable : null,
      endCursor: typeof endCursor === "string" ? endCursor : null,
      hasMore: pageInfo?.fields.get(spec.hasNextPage) === true,
    }
  }

  /** `state` with each connection's state, when the query has any. */
  private withConnections(state: QueryState<T>): QueryState<T> {
    const declared = connectionsOf(this.artifact)
    if (declared.length === 0) return state
    const stored = new Map<string, ConnectionInfo>()
    if (state.data !== undefined) for (const connection of this.connections()) if (!stored.has(connection.spec.key)) stored.set(connection.spec.key, connection)
    const connections: Record<string, ConnectionState> = {}
    for (const { key } of declared) {
      connections[key] ??= {
        hasMore: stored.get(key)?.hasMore ?? false,
        loadingMore: this.loadingKey === key,
        listRefreshTruncated: this.truncated.get(key) ?? false,
        restarts: this.restarts.get(key) ?? 0,
      }
    }
    return { ...state, connections }
  }

  /** Read the query again; `restart` also starts that `@connection` again from its first page. */
  fetch(cause: ReadCause = "manual", beforeSend?: () => void, restart?: string): Promise<void> {
    // A newer read replaces a retry that is waiting: it is sent now, with its own attempts.
    if (this.retryWait) {
      this.retryWait(cause)
      return this.inflight!
    }
    if (this.inflight) return this.inflight
    if (this.loadingMore) return this.loadingMore.then(() => (this.users > 0 ? this.fetch(cause, beforeSend, restart) : undefined))
    if (this.state.data !== undefined) this.set({ ...this.state, status: "refreshing" })
    const controller = new AbortController()
    this.controller = controller
    this.inflight = this.read(controller, cause, beforeSend, restart).finally(() => {
      if (this.controller !== controller) return
      this.controller = null
      this.inflight = null
    })
    return this.inflight
  }

  /** Our own response is being written: the store watch leaves the state to `afterPublish`, which sets data and errors together. */
  private writing = false
  private retryWait: ((cause: ReadCause) => void) | null = null

  private async read(controller: AbortController, cause: ReadCause, beforeSend?: () => void, restart?: string): Promise<void> {
    // Once per read, however many attempts it takes: burst repair counts reads, not requests.
    let sent = false
    const once = beforeSend && (() => {
      if (sent) return
      sent = true
      beforeSend()
    })
    for (let attempt = 0; ; attempt++) {
      let applied = false
      const sentPublish = this.client.store.publishes
      let beforeWritePublish = sentPublish
      const apply = (snapshot: Snapshot<T>, errors: readonly GraphQLErrorLike[]) => {
        this.writing = false
        if (controller.signal.aborted || this.client.store.isDisposed) return
        applied = true
        this.lastReadAt = this.client.now()
        this.lastReadPublish = beforeWritePublish === sentPublish ? this.client.store.publishes : sentPublish
        this.watch(snapshot)
        this.set({
          ...this.state,
          status: "ready",
          data: snapshot.data,
          stale: snapshot.stale,
          lifetime: snapshot.lifetime,
          error: null,
          errors,
          hasMore: this.connection()?.hasMore ?? false,
        })
      }
      try {
        const { snapshot, errors } = await this.client.execute<T>(this.artifact, this.variables, {
          readCause: attempt > 0 ? "retry" : cause,
          beforeSend: once,
          signal: controller.signal,
          beforeWrite: () => {
            beforeWritePublish = this.client.store.publishes
            this.writing = true
          },
          afterPublish: apply,
          ...this.refreshOptions(restart),
        })
        if (!applied) apply(snapshot, errors)
        return
      } catch (error) {
        this.writing = false
        if (controller.signal.aborted) return
        // Only a query is read again: `watchQuery` also takes a mutation's artifact, and a write is never sent twice.
        const delay = this.artifact.kind === "query" && this.users > 0 && !this.client.store.isDisposed && hadNoResponse(error) ? this.client.retryDelay(attempt) : null
        if (delay === null) {
          this.set({ ...this.state, status: "error", error: asError(error) })
          return
        }
        const woken = await this.waitRetry(delay, controller.signal)
        if (controller.signal.aborted || this.client.store.isDisposed) return
        if (woken) {
          // The newer read starts its own count, under its own cause.
          attempt = -1
          cause = woken
        }
      }
    }
  }

  /** Wait `ms` before a retry. Resolves early with a newer read's cause, or with null when the time is up or the read is cancelled. */
  private waitRetry(ms: number, signal: AbortSignal): Promise<ReadCause | null> {
    return new Promise((resolve) => {
      const wake = (cause: ReadCause | null) => {
        if (this.retryWait !== wake) return
        this.retryWait = null
        cancel()
        signal.removeEventListener("abort", aborted)
        resolve(cause)
      }
      const aborted = () => wake(null)
      this.retryWait = wake
      const cancel = this.client.afterRetry(aborted, ms)
      signal.addEventListener("abort", aborted, { once: true })
    })
  }

  /** Whether a read failed and nothing is retrying it, or a retry is waiting: what the browser's `online` event reads again. */
  get awaitingNetwork(): boolean {
    return this.artifact.kind === "query" && this.users > 0 && (this.retryWait !== null || (this.state.status === "error" && !this.inflight))
  }

  /** End a waiting retry, with no state change; the client is being disposed. A request in flight is cancelled by the client. */
  stop(): void {
    if (this.retryWait) this.controller?.abort()
  }

  private rereadCause: ReadCause = "stale"
  private readonly rereadSent = new Set<(request: object) => void>()
  private rereadWaiting = false
  private rereadPending = false
  private rereadTimer: unknown = null
  private rereadAt = -Infinity

  /** Drop a re-read that hasn't started. */
  cancelRereads(): void {
    if (this.rereadTimer !== null) this.client.cancelReread(this.rereadTimer)
    this.rereadTimer = null
    this.rereadPending = false
    this.rereadSent.clear()
  }

  /** Mark stale, coalescing bursts and following an in-flight read with one more. */
  readAgain(cause: ReadCause = "stale", sent?: (request: object) => void, since?: number): void {
    // A pending automatic read still coalesces. One already sent after the last burst event
    // absorbs this mark, including timers due together; a read predating that event follows up.
    if (cause === "burst" && since !== undefined && !this.rereadPending && this.rereadAt > since) return
    if (!this.rereadPending) this.rereadCause = cause
    if (sent) this.rereadSent.add(sent)
    this.rereadPending = true
    this.drainReread()
  }

  private drainReread(): void {
    if (this.rereadWaiting || !this.rereadPending || this.rereadTimer !== null || this.users === 0 || this.client.store.isDisposed) return
    const delay = Math.max(0, this.rereadAt + this.effectiveMinRereadMs() - this.client.now())
    const active = (this.client.polling.isActive ?? defaultActive)()
    if (delay > 0 || !active) {
      this.rereadTimer = this.client.afterReread(() => {
        this.rereadTimer = null
        this.drainReread()
      }, Math.max(delay, active ? 0 : INACTIVE_REREAD_CHECK_MS))
      return
    }
    if (this.inflight || this.loadingMore) {
      this.rereadWaiting = true
      const finish = () => {
        this.rereadWaiting = false
        this.drainReread()
      }
      void (this.inflight ?? this.loadingMore)!.then(finish, finish)
      return
    }
    this.rereadPending = false
    this.rereadAt = this.client.now()
    const callbacks = [...this.rereadSent]
    this.rereadSent.clear()
    void this.fetch(this.rereadCause, () => { const request = {}; for (const sent of callbacks) sent(request) })
  }

  /** Whether an event requires this query to read again. */
  needsEventReread(typename: string, stale: boolean, fragments: readonly string[], detail?: LiveEventDetail): boolean {
    const holding = this.liveHoldings.get(typename)
    const recordNeedsReread =
      !!holding &&
      (detail?.recordId === undefined || holding.ids.has(detail.recordId)) &&
      (stale || this.artifact.liveReread?.includes(typename) === true || fragments.some((name) => this.artifact.fragments[name] !== undefined))
    if (recordNeedsReread) return true
    if (this.artifact.lists?.includes(typename) !== true) return false
    if (this.effectiveListReread() === "always") return true
    const deps = this.artifact.listDeps?.[typename]
    if (!deps) return true
    return !listDepsUnaffected(deps, this.variables, detail, this.client.store, typename, this.lastReadPublish)
  }

  private watch(snapshot: Snapshot<T>): void {
    this.unsubscribeStore?.()
    this.holdLive()
    this.unsubscribeStore = this.client.store.subscribe(snapshot, (next, { structural }) => {
      // This query's own response: `afterPublish` sets its data with its errors, in one change, once the write is done.
      if (this.writing) return
      this.set({ ...this.state, data: next.data as T, stale: next.stale, lifetime: next.lifetime, hasMore: this.connection()?.hasMore ?? false })
      // Which records the query reaches through `@live` fragments changes only with a link, a new record or a removed one among the
      // records it reaches. A changed scalar leaves what it holds as it was, and reading the whole query again for each one costs as
      // much as the query is long.
      if (!this.reach || intersects(this.reach, structural)) this.holdLive()
      // A record this query shows was deleted or collected: read it again from the server.
      if (next.missing && this.users > 0) {
        if (this.artifact.lists) this.readAgain()
        else void this.fetch("stale")
      }
    })
  }

  private lastReadAt: number | null = null
  private lastReadPublish: number | null = null
  /** What this query holds through `@live` fragments, per type. */
  private liveHoldings = new Map<string, { ids: Set<string>; fragments: Set<string> }>()

  /** What this query holds, per type, for `client.liveHealth()`. Nothing when it isn't open. */
  holdings(): ReadonlyMap<string, LiveHolding> {
    const result = new Map<string, LiveHolding>()
    if (this.users === 0) return result
    for (const [typename, { ids, fragments }] of this.liveHoldings) {
      result.set(typename, { held: [...ids], fragments: [...fragments], pollMs: this.pollMs, lastReadAt: this.lastReadAt })
    }
    for (const typename of this.artifact.lists ?? []) {
      const existing = result.get(typename)
      result.set(typename, { held: existing?.held ?? [], fragments: [...(existing?.fragments ?? []), this.artifact.name], pollMs: this.pollMs, lastReadAt: this.lastReadAt, list: true, listReason: this.state.listRefreshTruncated ? "list-refresh-truncated" : this.client.live?.listReason(typename) ?? null })
    }
    return result
  }

  /** Tell the live layer which records this query shows through `@live` fragments. */
  private holdLive(): void {
    if (this.users === 0) return
    const live = this.client.live
    const targets = new Map<string, Set<string>>()
    this.uncovered = false
    this.liveHoldings = new Map()
    this.reach = readSelections(this.client.store, selectorOf(this.artifact, this.variables), {
      inlineSpreads: true,
      onSpread: (fragment, id, typename) => {
        if (!this.artifact.fragments[fragment]?.live) return
        const holding = this.liveHoldings.get(typename) ?? { ids: new Set<string>(), fragments: new Set<string>() }
        holding.ids.add(id)
        holding.fragments.add(fragment)
        this.liveHoldings.set(typename, holding)
        if (!live?.covers(typename)) {
          this.uncovered = true
          return
        }
        const ids = targets.get(typename) ?? new Set<string>()
        ids.add(id)
        targets.set(typename, ids)
      },
    }).seen
    live?.hold(this.key, targets)
    this.refreshFallbackPoll()
    this.client.healthChanged()
  }

  private uncovered = false
  /** Every record the last `holdLive` read, through fragments too. */
  private reach: ReadonlySet<string> | null = null

  /** Poll when this query holds `@live` records that nothing else keeps fresh. */
  refreshFallbackPoll(): void {
    if (this.users === 0) return
    const live = this.client.live
    const types = [...this.liveHoldings.keys()]
    const exposed = live ? types.some((typename) => live.covers(typename) && (live.overflows(typename) || live.refusedNow(typename))) : false
    this.fallbackPoll = this.uncovered || exposed || (this.artifact.lists ?? []).some(type => !live?.covers(type) || live.listReason(type) !== null || live.refusedNow(type))
    this.schedulePoll()
  }

  private set(state: QueryState<T>): void {
    this.state = this.withConnections(state)
    for (const listener of [...this.listeners]) listener()
  }
}
