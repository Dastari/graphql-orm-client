import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  use,
  type ReactNode,
} from "react"
import type { FragmentArtifact, FragmentRefFor, OperationArtifact } from "../artifact.js"
import {
  OperationError,
  fragmentSelector,
  refData,
  pageSizeOf,
  pageVariables,
  pagedState,
  type Client,
  type ConnectionOptions,
  type LoadedQuery,
  type FetchPolicy,
  type GraphQLErrorLike,
  type MutateOptions,
  type PagedState,
  type QueryState,
} from "../client.js"
import type { LiveHealth, LiveTypeHealth } from "../health.js"
import type { ListRereadPolicy } from "../live.js"
import { stableStringify, type Variables } from "../store/arguments.js"
import { recycle, type Selector, type Snapshot, type Store } from "../store/store.js"

const ClientContext = createContext<Client | null>(null)

/** Provide one client per signed-in identity; pass a new client when the identity changes. */
export function ClientProvider({ client, children }: { client: Client; children: ReactNode }) {
  return <ClientContext.Provider value={client}>{children}</ClientContext.Provider>
}

export function useClient(): Client {
  const client = useContext(ClientContext)
  if (!client) throw new Error("useClient needs a ClientProvider")
  return client
}

/**
 * What keeps `@live` data fresh right now, for drawing "live updates unavailable". With a type name, that
 * type's health; a type nothing holds is `idle`. A stream with no event yet is `unconfirmed`, not `live`.
 */
export function useLiveHealth(): LiveHealth
export function useLiveHealth(typename: string): LiveTypeHealth
export function useLiveHealth(typename?: string): LiveHealth | LiveTypeHealth {
  const client = useClient()
  const getSnapshot = useCallback(
    (): LiveHealth | LiveTypeHealth => (typename === undefined ? client.liveHealth() : client.liveTypeHealth(typename)),
    [client, typename]
  )
  return useSyncExternalStore(client.subscribeLiveHealth, getSnapshot, getSnapshot)
}

const IDLE: QueryState<never> = {
  status: "idle",
  data: undefined,
  error: null,
  errors: [],
  hasMore: false,
  loadingMore: false,
}

export interface QueryOptions {
  /** Server shells render idle by default; legacy preserves the previous server snapshot during migration. */
  readonly serverSnapshot?: "idle" | "legacy"

  readonly policy?: FetchPolicy
  /** Refetch on this interval while mounted; another value (or none) replaces it. */
  readonly pollMs?: number
  /** Minimum interval in milliseconds between automatic event-triggered re-reads of this query. */
  readonly minRereadMs?: number
  /** Override `live.listReread` (`"affected"` or `"always"`) while mounted. */
  readonly listReread?: ListRereadPolicy
  /** Send nothing and report `idle`, as `variables: null` does. */
  readonly skip?: boolean
}

/**
 * Read a route's root query. Returns the root's own fields; child fragments arrive as masked
 * references to pass to the components that declared them. `variables: null` or `skip` skips
 * the query (status `idle`).
 *
 * `refetch(variables)` merges `variables` into the current ones, switches the query to them and
 * fetches; a later change to the `variables` argument replaces them again.
 *
 * `loadMore()` appends the next page of the query's first `@connection` list, `loadMore({ connection: key })` of the one with
 * that key; `connections` in the state has each list's `hasMore` and `loadingMore`. `restart()` reads a list again from its
 * first page.
 */
export function useQuery<T = unknown, V extends Variables = Variables>(
  artifact: OperationArtifact<T, V>,
  variables: V | null,
  options: QueryOptions = {}
): QueryState<T> & {
  refetch: (variables?: Partial<V>) => Promise<void>
  loadMore: (options?: ConnectionOptions) => Promise<void>
  restart: (options?: ConnectionOptions) => Promise<void>
} {
  const client = useClient()
  const baseKey = variables === null || options.skip ? null : stableStringify(variables)
  const [override, setOverride] = useState<{ base: string; variables: V } | null>(null)
  const effective = baseKey === null ? null : override?.base === baseKey ? override.variables : variables
  const variablesKey = effective === null ? null : stableStringify(effective)
  const watchOptions = useMemo(
    () => ({
      ...(options.policy ? { policy: options.policy } : {}),
      ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
      ...(options.minRereadMs !== undefined ? { minRereadMs: options.minRereadMs } : {}),
      ...(options.listReread !== undefined ? { listReread: options.listReread } : {}),
    }),
    [options.policy, options.pollMs, options.minRereadMs, options.listReread]
  )
  const watched = useMemo(
    () => (effective === null || (typeof window === "undefined" && options.serverSnapshot !== "legacy") ? null : client.watchQuery<T, V>(artifact, effective, watchOptions)),
    // variablesKey stands in for variables: equal variables share one query.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, artifact, variablesKey, watchOptions, options.serverSnapshot]
  )
  useEffect(() => {
    if (!watched) return
    watched.open()
    return () => watched.close()
  }, [watched])
  const state = useSyncExternalStore(
    watched?.subscribe ?? noopSubscribe,
    watched?.getState ?? idleState,
    options.serverSnapshot === "legacy" ? watched?.getState ?? idleState : idleState
  ) as QueryState<T>
  const refetch = useCallback(
    async (next?: Partial<V>) => {
      if (!watched || effective === null || baseKey === null) return
      if (!next) return watched.refetch()
      const merged = { ...effective, ...next } as V
      // Hold the merged query open while it fetches, so the switch below finds it in flight.
      const pending = client.watchQuery<T, V>(artifact, merged, watchOptions)
      pending.open()
      setOverride({ base: baseKey, variables: merged })
      try {
        await pending.refetch()
      } finally {
        pending.close()
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, artifact, watched, variablesKey, baseKey, watchOptions]
  )
  return { ...state, refetch, loadMore: watched?.loadMore ?? resolved, restart: watched?.restart ?? resolved }
}

/** Read a loader handle without another request. Non-Suspense; server shells render idle. */
export function useLoadedQuery<T>(loaded: LoadedQuery<T>): QueryState<T> {
  ownClient(useClient(), loaded, "useLoadedQuery")
  useEffect(() => loaded.mount(), [loaded])
  return useSyncExternalStore(loaded.subscribe, loaded.getState, idleState) as QueryState<T>
}

/** What `useSuspenseLoadedQuery` returns: a query state that always has data. */
export type SuspenseQueryState<T> = QueryState<T> & { readonly data: T }

function ownClient(client: Client, loaded: LoadedQuery<unknown>, hook: string): void {
  if (client !== loaded.client) throw new Error(`${hook}: loader belongs to a different identity client`)
}

const SUSPENSE = "useSuspenseLoadedQuery"
/** The snapshot once the handle's client is disposed. */
const ENDED = {} as QueryState<never>

/**
 * Read a loader handle, suspending until it has data. The loader started the request, so suspending only waits on it: no second
 * request and no waterfall, StrictMode included. A first read that fails throws its error to the nearest error boundary; to retry,
 * `await handle.refetch()` before resetting the boundary, or start a new `loadQuery`.
 *
 * Once there is data it never suspends again for the same handle: a refetch shows `refreshing` with the data, a live update
 * re-renders, and a failed refetch keeps the data with `error` set. A new handle (other variables, another navigation) suspends
 * again; set it inside `startTransition` (as routers navigate) to keep the previous screen until the new data arrives.
 *
 * While suspended nothing is retained per render: the handle is already open, and `handle.suspend()` holds it for at most twice
 * its `timeoutMs`. An expired handle is opened again, which sends its request from render. When the handle's client is disposed
 * (the identity changed), a reader showing data re-renders at once, outside any transition, and throws to the error boundary, so
 * none of that identity's data stays in the page. A read still suspended then suspends for good: it never resolves, shows data or
 * throws, so the next identity's loader has to supply a new handle. Any other render of a disposed client's handle throws. A
 * handle disposed or aborted with its client alive throws, as `useLoadedQuery` does. A handle from another live client throws.
 *
 * Browser only. Server rendering is not supported: on the server it throws, so React renders the nearest `<Suspense>` fallback
 * there (logging the error on the server) and renders this subtree in the browser, reporting a recoverable "switched to client
 * rendering" error at hydration.
 */
export function useSuspenseLoadedQuery<T>(loaded: LoadedQuery<T>): SuspenseQueryState<T> {
  if (typeof window === "undefined") throw new Error(`${SUSPENSE} is browser only`)
  const client = useClient()
  const owner = loaded.client
  useEffect(() => loaded.mount(), [loaded])
  const subscribe = useCallback(
    (notify: () => void) => {
      const off = loaded.subscribe(notify)
      // Disposing the store notifies nobody else: re-render now, so a reader showing data throws before anything else renders.
      const end = owner.store.isDisposed ? off : owner.store.observeWrites(() => {}, notify)
      return () => { off(); end() }
    },
    [loaded, owner]
  )
  const getSnapshot = useCallback(() => (owner.store.isDisposed ? ENDED : loaded.getState()), [loaded, owner])
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot) as QueryState<T>
  if (state === ENDED) {
    const wait = loaded.waiting
    // A wait still pending never resolves after disposal: that read stays suspended, showing nothing.
    if (loaded.getState().data === undefined && wait && (wait as { status?: string }).status !== "fulfilled") use(wait)
    throw new Error(`${SUSPENSE}: the load's client was disposed`)
  }
  ownClient(client, loaded, SUSPENSE)
  if (state.data === undefined) {
    if (state.status === "error" && state.error) throw state.error
    use(loaded.suspend())
  } else if (loaded.waiting) {
    // The same promise this reader may have suspended on, now settled: React reads it at once, and expects the call again.
    use(loaded.waiting)
  }
  return state as SuspenseQueryState<T>
}

export interface PagedQueryOptions extends QueryOptions {
  /** The page to show, from 0 (a zero-based page index, as tables use). Default 0. */
  readonly pageIndex?: number
  /** Rows per page. Default: the page variable's limit, else 50 (graphql-orm's default). */
  readonly pageSize?: number
  /**
   * Keep the previous page on screen while new `variables` load, as long as this value is
   * unchanged (for example the vendor shown). Without it, only a change of page or page
   * size keeps the previous page; `null` never keeps it.
   */
  readonly scope?: string | null
}

/**
 * Show a `@paged` query one page at a time. Pass the page as `pageIndex` and `pageSize`; the hook
 * sets the page variable's limit and offset. Each page is stored under its own variables, so a
 * page seen before shows at once, and records stay normalised across pages. While another page
 * loads, the previous one stays in `data` with `placeholder: true` and status `refreshing`.
 */
export function usePagedQuery<T = unknown, V extends Variables = Variables>(
  artifact: OperationArtifact<T, V>,
  variables: V | null,
  options: PagedQueryOptions = {}
): PagedState<T> & { refetch: () => Promise<void> } {
  const { pageIndex = 0, pageSize = pageSizeOf(artifact, variables), scope, ...queryOptions } = options
  const skipped = variables === null || options.skip === true
  const query = useQuery(artifact, skipped ? null : pageVariables(artifact, variables, pageIndex, pageSize), queryOptions)
  const scopeKey = skipped || scope === null ? null : scope !== undefined ? `scope:${scope}` : `variables:${stableStringify(variables)}`
  // The last page that arrived, for its scope; shown while another page of that scope loads.
  const held = useRef<{ scope: string; state: QueryState<T> } | null>(null)
  if (scopeKey !== null && query.data !== undefined && (query.status === "ready" || query.status === "refreshing"))
    held.current = { scope: scopeKey, state: query }
  const placeholder = query.status === "loading" && scopeKey !== null && held.current?.scope === scopeKey
  const base: QueryState<T> = placeholder ? held.current!.state : query
  const state = pagedState(artifact, base, pageIndex, pageSize, placeholder)
  const { refetch } = query
  const refetchPage = useCallback(() => refetch(), [refetch])
  return { ...state, refetch: refetchPage }
}

export interface SubscriptionState<T> {
  /** The latest event, with masked fragment references; undefined before the first. */
  readonly data: T | undefined
  /** Errors that arrived with the latest event's data. */
  readonly errors: readonly GraphQLErrorLike[]
  /** Why the stream ended, if it failed. */
  readonly error: Error | null
}

/**
 * Run a plain subscription (not a `@live` fragment's) while mounted, as `client.subscribe` does.
 * `variables: null` or `skip` stops it. `onData` is called for each event.
 */
export function useSubscription<T = unknown, V extends Variables = Variables>(
  artifact: OperationArtifact<T, V>,
  variables: V | null,
  options: {
    readonly skip?: boolean
    readonly onData?: (result: { data: T; errors: readonly GraphQLErrorLike[] }) => void
    readonly onError?: (error: Error) => void
  } = {}
): SubscriptionState<T> {
  const client = useClient()
  const [state, setState] = useState<SubscriptionState<T>>({ data: undefined, errors: [], error: null })
  const callbacks = useRef(options)
  useEffect(() => {
    callbacks.current = options
  })
  const variablesKey = variables === null || options.skip ? null : stableStringify(variables)
  useEffect(() => {
    if (variablesKey === null) return
    return client.subscribe<T, V>(artifact, JSON.parse(variablesKey) as V, {
      next: (result) => {
        setState({ data: result.data, errors: result.errors, error: null })
        callbacks.current.onData?.(result)
      },
      error: (error) => {
        setState((previous) => ({ ...previous, error }))
        callbacks.current.onError?.(error)
      },
    })
  }, [client, artifact, variablesKey])
  return state
}

const noopSubscribe = () => () => {}
const idleState = () => IDLE
const resolved = () => Promise.resolve()

function useFragmentSnapshot(fragment: FragmentArtifact<any, any>, ref: unknown): Snapshot | null {
  const cache = useRef<{ ref: unknown; fragment: FragmentArtifact<any, any>; snapshot: Snapshot | null; disposed: boolean } | null>(null)
  const getSnapshot = useCallback((): Snapshot | null => {
    if (ref === null || ref === undefined) return null
    const current = cache.current
    const { store, selector } = fragmentSelector(fragment, ref)
    // A snapshot read before its store was disposed with the identity is never shown after: it is read again, once.
    if (current && current.ref === ref && current.fragment === fragment && (current.disposed || !store.isDisposed)) return current.snapshot
    const snapshot = store.lookup(selector)
    const data = current?.snapshot ? recycle(current.snapshot.data, snapshot.data) : snapshot.data
    const next = { ...snapshot, data }
    cache.current = { ref, fragment, snapshot: next, disposed: store.isDisposed }
    return next
  }, [fragment, ref])
  const subscribe = useCallback(
    (notify: () => void) => {
      const snapshot = getSnapshot()
      if (!snapshot || ref === null || ref === undefined) return () => {}
      const { store } = fragmentSelector(fragment, ref)
      if (store.isDisposed) return () => {}
      return store.subscribe(snapshot, (next) => {
        cache.current = { ref, fragment, snapshot: next, disposed: false }
        notify()
      })
    },
    [fragment, ref, getSnapshot]
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * A component's own fragment fields, re-rendered only when they change. `{ deleted: "null" }` types a deleted or missing
 * record as null; a live record's data is unchanged.
 */
export function useFragment<D = Record<string, unknown>, N extends string = string>(
  fragment: FragmentArtifact<D, N>, ref: FragmentRefFor<N> | null | undefined,
  options: { deleted: "null" }
): D | null
export function useFragment<D = Record<string, unknown>, N extends string = string>(
  fragment: FragmentArtifact<D, N>,
  ref: FragmentRefFor<N>
): D
export function useFragment<D = Record<string, unknown>, N extends string = string>(
  fragment: FragmentArtifact<D, N>,
  ref: FragmentRefFor<N> | null | undefined
): D | null
export function useFragment(fragment: FragmentArtifact<any, any>, ref: unknown, _options?: { deleted: "null" }): unknown {
  const snapshot = useFragmentSnapshot(fragment, ref)
  return snapshot?.data ?? null
}

export interface RefetchState {
  /** True while a refetch is in flight. */
  readonly refetching: boolean
  /** The last refetch's failure: a thrown error, or the GraphQL errors it returned. */
  readonly error: Error | null
  /** False once a refetch found the record missing or denied (it is then removed). */
  readonly found: boolean
}

/**
 * `useFragment` for a `@refetchable` fragment, plus `refetch()`, which reads this record again
 * through `node(NodeId)` without refetching the query that produced it.
 */
export function useRefetchableFragment<D = Record<string, unknown>, N extends string = string>(
  fragment: FragmentArtifact<D, N>,
  ref: FragmentRefFor<N>
): RefetchState & { data: D; refetch: () => Promise<void> }
export function useRefetchableFragment<D = Record<string, unknown>, N extends string = string>(
  fragment: FragmentArtifact<D, N>,
  ref: FragmentRefFor<N> | null | undefined
): RefetchState & { data: D | null; refetch: () => Promise<void> }
export function useRefetchableFragment(
  fragment: FragmentArtifact<any, string>,
  ref: unknown
): RefetchState & { data: unknown; refetch: () => Promise<void> } {
  const client = useClient()
  const snapshot = useFragmentSnapshot(fragment, ref)
  const [state, setState] = useState<RefetchState>({ refetching: false, error: null, found: true })
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const refetch = useCallback(async () => {
    if (ref === null || ref === undefined) return
    setState((previous) => ({ ...previous, refetching: true }))
    let next: RefetchState
    try {
      const { found, errors } = await client.refetchFragment(fragment, ref)
      next = { refetching: false, error: errors.length ? graphQLError(fragment.name, errors) : null, found }
    } catch (error) {
      next = { refetching: false, error: error instanceof Error ? error : new Error(String(error)), found: true }
    }
    if (mounted.current) setState(next)
  }, [client, fragment, ref])
  return { ...state, data: snapshot?.data ?? null, refetch }
}

/** The options of `client.mutate`, with `confirm` typed for the mutation's result. */
export type MutationOptions<T = unknown> = MutateOptions<T>

export interface MutationState {
  /** True while any commit from this hook is in flight. */
  readonly inFlight: boolean
  /** The last commit's failure: a thrown error, or the GraphQL errors returned with its data. */
  readonly error: Error | null
}

/**
 * Commit a mutation from a component. `commit` resolves with the result, as `client.mutate`
 * does, and rejects when the mutation fails, so await or catch it. The response is written into
 * the store, so every view of the changed records updates, unless `options.policy` is `no-store`
 * (for one-time secrets: nothing from the response is stored).
 */
export function useMutation<T = unknown, V extends Variables = Variables>(
  mutation: OperationArtifact<T, V>
): MutationState & {
  /** Explicit retry surface: call again after authentication with fresh variables; nothing is queued. */
  commitOutcome: (variables: V, options?: MutationOptions<T>) => ReturnType<Client["mutateOutcome"]>
  commit: (variables: V, options?: MutationOptions<T>) => Promise<{ data: T; errors: readonly GraphQLErrorLike[] }>
} {
  const client = useClient()
  const [state, setState] = useState<MutationState>({ inFlight: false, error: null })
  const pending = useRef(0)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const commit = useCallback(
    async (variables: V, options: MutationOptions<T> = {}) => {
      pending.current += 1
      setState((previous) => ({ ...previous, inFlight: true }))
      let error: Error | null = null
      try {
        const result = await client.mutate(mutation, variables, options)
        if (result.errors.length) error = graphQLError(mutation.name, result.errors)
        return result
      } catch (thrown) {
        error = thrown instanceof Error ? thrown : new Error(String(thrown))
        throw thrown
      } finally {
        pending.current -= 1
        if (mounted.current) setState({ inFlight: pending.current > 0, error })
      }
    },
    [client, mutation]
  )
  const commitOutcome = useCallback(async (variables: V, options: MutationOptions<T> = {}) => {
    pending.current += 1
    setState(previous => ({ ...previous, inFlight: true }))
    const result = await client.mutateOutcome(mutation, variables, options)
    pending.current -= 1
    if (mounted.current) setState({ inFlight: pending.current > 0,
      error: result.error instanceof Error ? result.error : result.errors.length ? graphQLError(mutation.name, result.errors) : null })
    return result
  }, [client, mutation])
  return { ...state, commit, commitOutcome }
}

/** Errors returned with data, as an `OperationError` that keeps each error's `extensions.code`. */
function graphQLError(name: string, errors: readonly GraphQLErrorLike[]): Error {
  return new OperationError(name, errors)
}

/**
 * View models for a list of references, for tables and adapters that need whole rows. The array
 * keeps its identity until a row changes; unchanged rows keep theirs.
 *
 * References are compared by what they point at (record, fragments, variables and store), not by
 * the array's identity, so `Edges.map(...)` can be passed on every render: a render with the same
 * rows reads nothing and keeps every row's subscription. Each row has its own subscription, kept
 * while the row stays in the list, and a change to one row reads that row only.
 */
export function useFragmentList<D = Record<string, unknown>, N extends string = string>(
  fragment: FragmentArtifact<D, N>,
  refs: readonly FragmentRefFor<N>[] | null | undefined
): readonly D[]
export function useFragmentList<T>(
  fragment: FragmentArtifact<any, any>,
  refs: readonly unknown[] | null | undefined
): readonly T[] {
  const [reader] = useState(() => new FragmentListReader())
  const rows = reader.rowsFor(fragment, refs ?? [])
  const getSnapshot = useCallback(() => reader.list(rows) as readonly T[], [reader, rows])
  const subscribe = useCallback((notify: () => void) => reader.attach(rows, notify), [reader, rows])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** One row of a fragment list: a record read through a fragment, and its subscription while the list is mounted. */
interface ListRow {
  readonly ref: unknown
  readonly store: Store
  readonly selector: Selector
  snapshot: Snapshot
  /** `store.publishes` when `snapshot` was last known to be current. */
  readAt: number
  dispose: (() => void) | null
}

/**
 * Whether two fragment references read the same thing: same record, fragments, variables and store. A reference into a store
 * disposed with its identity is never the same as anything, so what was read from it before is not kept.
 */
function sameReference(a: unknown, b: unknown): boolean {
  const left = refData(a)
  const right = refData(b)
  if (!left || !right || left.store.isDisposed) return false
  if (a === b) return true
  if (left.id !== right.id || left.store !== right.store || left.fragments.size !== right.fragments.size) return false
  for (const name of left.fragments) if (!right.fragments.has(name)) return false
  return left.variables === right.variables || stableStringify(left.variables) === stableStringify(right.variables)
}

/**
 * The rows `useFragmentList` shows, kept across renders. Rows are matched to the previous render's by reference content, so a
 * row that stays keeps its snapshot and subscription; only an added row is read.
 */
class FragmentListReader {
  private fragment: FragmentArtifact<any, any> | null = null
  private refs: readonly unknown[] = []
  private rows: readonly ListRow[] = []
  private readonly subscribed = new Set<ListRow>()
  private listed: readonly ListRow[] | null = null
  private data: readonly unknown[] = []
  private dirty = false
  private notify: (() => void) | null = null

  /** The rows for these references: the previous array when they read the same records, else one that reuses every row it can. */
  rowsFor(fragment: FragmentArtifact<any, any>, refs: readonly unknown[]): readonly ListRow[] {
    if (fragment === this.fragment && refs.length === this.refs.length && refs.every((ref, index) => sameReference(ref, this.refs[index]))) {
      this.refs = refs
      return this.rows
    }
    const previous = new Map<string, ListRow[]>()
    if (fragment === this.fragment) for (const row of [...this.rows, ...this.subscribed]) {
      const id = row.selector.id
      const same = previous.get(id)
      if (!same) previous.set(id, [row])
      else if (!same.includes(row)) same.push(row)
    }
    const rows = refs.map((ref): ListRow => {
      const reused = previous.get(refData(ref)?.id ?? "")?.find((row) => sameReference(row.ref, ref))
      if (reused) return this.fresh(reused)
      const { store, selector } = fragmentSelector(fragment, ref)
      return { ref, store, selector, snapshot: store.lookup(selector), readAt: store.publishes, dispose: null }
    })
    this.fragment = fragment
    this.refs = refs
    this.rows = rows
    return rows
  }

  /**
   * The row with a current snapshot: subscribed to a live store, or read since the store's last publish and not before its
   * disposal; otherwise it is read again.
   */
  private fresh(row: ListRow): ListRow {
    if (row.dispose && row.store.isDisposed) {
      // Its subscription went with the store.
      row.dispose = null
      this.subscribed.delete(row)
    }
    if (row.dispose || row.readAt === row.store.publishes) return row
    const next = row.store.lookup(row.selector)
    row.snapshot = { ...next, data: recycle(row.snapshot.data, next.data) }
    row.readAt = row.store.publishes
    this.dirty = true
    return row
  }

  /** The rows' data, as the same array until a row's data changes. */
  list(rows: readonly ListRow[]): readonly unknown[] {
    if (rows === this.listed && !this.dirty) return this.data
    this.listed = rows
    this.dirty = false
    this.data = recycle(this.data, rows.map((row) => row.snapshot.data))
    return this.data
  }

  /**
   * Subscribe the rows not yet subscribed and drop those that left the list. Detaching keeps the subscriptions until a
   * microtask, so the resubscribe React makes in the same commit (new rows, or StrictMode) changes nothing for rows that stay.
   */
  attach(rows: readonly ListRow[], notify: () => void): () => void {
    this.notify = notify
    const keep = new Set(rows)
    for (const row of this.subscribed) {
      if (keep.has(row)) continue
      row.dispose?.()
      row.dispose = null
      this.subscribed.delete(row)
    }
    for (const row of keep) {
      if (this.subscribed.has(row)) continue
      // A publish between render and commit could have changed the row; only then is it read again.
      this.fresh(row)
      // A disposed store's records are gone and it notifies nobody: never subscribe to one.
      if (row.store.isDisposed) continue
      row.dispose = row.store.subscribe(row.snapshot, (next) => {
        row.snapshot = next
        row.readAt = row.store.publishes
        this.dirty = true
        this.notify?.()
      })
      this.subscribed.add(row)
    }
    return () => {
      if (this.notify === notify) this.notify = null
      queueMicrotask(() => {
        if (this.notify !== null) return
        for (const row of this.subscribed) {
          row.dispose?.()
          row.dispose = null
        }
        this.subscribed.clear()
      })
    }
  }
}

export { useEphemeralStream } from "./ephemeral.js"
