import type { OperationArtifact, Selection } from "../artifact.js"
import type { ReadCause } from "../health.js"
import type { ListRereadPolicy, LiveOptions } from "../live.js"
import type { WriteOutcome } from "../outcome.js"
import type { Variables } from "../store/arguments.js"
import type { Snapshot, StoreOptions } from "../store/store.js"
import type { Client } from "./client.js"
import type { ConnectionRefresh } from "./connections.js"

export interface GraphQLErrorLike {
  readonly message: string
  readonly path?: readonly (string | number)[]
  readonly extensions?: Readonly<Record<string, unknown>>
}

export interface GraphQLResponse {
  readonly data?: Record<string, unknown> | null
  readonly errors?: readonly GraphQLErrorLike[]
}

export interface OperationRequest {
  readonly kind: OperationArtifact["kind"]
  readonly name: string
  readonly text: string
  /** sha256 of `text`, for persisted operations. */
  readonly hash: string
  readonly variables: Variables
}

export interface Network {
  execute(request: OperationRequest, options: { signal?: AbortSignal }): Promise<GraphQLResponse>
}

/**
 * GraphQL errors from one operation, with their `extensions.code`. Thrown when the server returns
 * no data. The React hooks also report errors that arrived with data as one, in `error`.
 */
export class OperationError extends Error {
  constructor(
    readonly operation: string,
    readonly errors: readonly GraphQLErrorLike[]
  ) {
    super(errors[0]?.message ?? `${operation} returned no data`)
    this.name = "OperationError"
  }
}

/**
 * How a query uses stored data. Apollo's names: `cache-first` is `store-or-network`,
 * `cache-and-network` is `store-and-network`, and `network-only` is the same. Query results are normalised unless the document declares `@sensitive`.
 * There is no call-site `no-cache` policy for queries. A mutation can skip
 * the store with `MutationPolicy` `no-store`.
 */
export type FetchPolicy =
  /**
   * Serve complete stored data; fetch when something is missing, restored from persistence, or past its type's
   * `installFreshness` setting. A watched query decides when it opens, and shows stored data while that read is under way.
   */
  | "store-or-network"
  /** Serve stored data while fetching. */
  | "store-and-network"
  /** Always fetch; serve nothing from the store first. */
  | "network-only"

/**
 * What a mutation does with its response. `store` (the default) normalises it into the store, so
 * every view of the records it carries updates. `no-store` returns it to the caller and writes
 * none of it: see `Client.mutate`.
 */
export type MutationPolicy = "store" | "no-store"

/** `idle`: the query is skipped (React `skip`, or `variables: null`) and sends nothing. */
export type QueryStatus = "idle" | "loading" | "ready" | "refreshing" | "error"

export interface QueryState<T> {
  /** Restored data has not yet been confirmed by a network read. */
  readonly stale?: boolean
  /** Configured lifetime cannot be proved valid, or has expired. */
  readonly lifetime?: "expired" | "unknown"
  readonly status: QueryStatus
  /** The root's own fields, with child fragments as masked references. */
  readonly data: T | undefined
  readonly error: Error | null
  /** Errors returned alongside data (a denied field, for example). */
  readonly errors: readonly GraphQLErrorLike[]
  /** The query's first stored `@connection` list has another page. `connections` has each one. */
  readonly hasMore: boolean
  /** A next page of one of the query's `@connection` lists is being fetched; the loaded rows stay in `data`. */
  readonly loadingMore: boolean
  /**
   * Each `@connection` list the query reads, by its `key`. Absent when the query has none. Load more of one with
   * `loadMore({ connection: key })`.
   */
  readonly connections?: Readonly<Record<string, ConnectionState>>
  /**
   * The last refresh stopped at its bound (`live.maxRereadRows`, and `live.maxRereadPages` for keyset), so the rows past it are kept
   * as they were and may be stale or out of order. Show it, for example as a notice at the end of the list, and offer a way back to
   * fewer rows. Health reports `list-refresh-truncated` too.
   */
  readonly listRefreshTruncated?: boolean
}

/** One `@connection` list of a query, in `QueryState.connections`. */
export interface ConnectionState {
  /** The list has another page. */
  readonly hasMore: boolean
  /** Its next page is being fetched. */
  readonly loadingMore: boolean
  /** Its last refresh stopped at the bound: see `QueryState.listRefreshTruncated`. */
  readonly listRefreshTruncated: boolean
  /**
   * How often the server refused one of its cursors (`CURSOR_INVALID`) and the list started again from its first page, keeping
   * its records and reading the loaded rows again. See `ClientOptions.connections`.
   */
  readonly restarts: number
}

/** Selects one `@connection` list of a query by its `key`; left out, the query's first. */
export interface ConnectionOptions {
  readonly connection?: string
}

/** Options for `Client.execute`. */
export interface ExecuteOptions {
  /** Cause counted when a query request is sent. Defaults to manual. */
  readCause?: ReadCause
  signal?: AbortSignal
  beforeWrite?: () => void
  /** Internal loaded-range refresh, by `@connection` key; driven by the compiled connection and returned PageInfo. */
  refreshConnections?: Readonly<Record<string, ConnectionRefresh>>
  /** Internal: false keeps a refused cursor in a refresh from starting it again. */
  cursorRestart?: boolean
  /**
   * Read the response into a store of its own instead of the client's. Nothing reaches the
   * client's store, its subscribers or its retention. The returned snapshot, and the fragment
   * references in its data, read from that private store, which only the caller's result keeps
   * alive. Mutations only (see `mutate`'s `policy: "no-store"`).
   */
  isolated?: boolean
  observeResponse?: (response: GraphQLResponse) => void
  beforeSend?: () => void
  /**
   * Internal: called as soon as the response is in the store, before `execute` resolves, with the errors it will resolve with. A
   * watched query sets its data and errors here in one state change.
   */
  afterPublish?: (snapshot: Snapshot<any>, errors: readonly GraphQLErrorLike[]) => void
  /**
   * @internal Also read these selections from the operation's root, at the same moment as the snapshot, so nothing written
   * after the response (another read of the same query, a live event) comes between the two. Returned as `alsoRead`.
   */
  alsoRead?: readonly Selection[]
}

/** Options for `Client.mutate` and `Client.mutateOutcome`, and React `useMutation`'s `commit` and `commitOutcome`. */
export interface MutateOptions<T = unknown> {
  /**
   * The response you expect, shaped like the mutation's result (with __typename and keys).
   * It shows at once and is rolled back when the real response or an error arrives. Fields
   * changed since (by a live event, say) are not rolled back.
   */
  optimisticResponse?: Record<string, unknown>
  /** Cancels the request; the optimistic layer is rolled back. */
  signal?: AbortSignal
  /**
   * Open queries to read again once the mutation succeeds: artifacts, operation names or
   * `{ query, variables }` entries, as for `client.refetchQueries`. The mutation resolves after
   * they have been read.
   */
  refetchQueries?: readonly RefetchQuery[]
  /** `store` (default) or `no-store`: return the response without writing any of it into the store. */
  policy?: MutationPolicy
  /** Observe certainty without changing this method's returned/thrown behaviour. */
  onOutcome?: (outcome: WriteOutcome) => void
  /** Explicit read for known affected records after an unconfirmed write; never a write replay. */
  reconcile?: () => Promise<unknown>
  /**
   * What confirms this write when its result has no `Success` field, in place of the rule that every selected root has
   * `Success: true`. Called only for a response with data and no errors; a response with any error stays unconfirmed.
   * It receives the response's data as the server sent it, before the store reads it, so fields of spread fragments are
   * there although `T` doesn't name them. Return `true` only for evidence your schema gives, such as a non-null root of a
   * result with no `Success` or `Error` field (one with them is non-null when the write failed too); `false` or a throw
   * leaves the write `unconfirmed`. Affects only the outcome, never what `mutate` returns or throws.
   */
  confirm?: (data: T) => boolean
  /**
   * Error codes this server sends only for a write that didn't happen, such as `NOT_FOUND` or `CONFLICT` from a command
   * that sets no `extensions.outcome`. With data (or `data: null`), the write is `refused`, and `reconcile` isn't called,
   * only when no error has an `extensions.outcome`, every error has one of these codes and a path of exactly one root
   * field, and every root field the operation selects is null with its own such error. Anything else stays `unconfirmed`:
   * null propagation can erase a root that committed before a nested field failed, and roots run in order, so an earlier
   * root may have committed before a later one was refused. On a response with no `data` key the codes add to the known
   * pre-execution codes.
   */
  refusedCodes?: readonly string[]
}

export interface ClientOptions {
  readonly network: Network
  /** Opt-in: error-associated nulls do not erase previous good fields. Default is legacy overwrite. */
  readonly partialResults?: "legacy" | "preserve-errors"
  /**
   * How `mutateOutcome` and `commitOutcome` classify a write response with no `data` key. `by-code` (default): `refused`
   * only when every error's `extensions.code` is a known pre-execution failure (parse, validation, variables, authentication,
   * authorization, persisted document, request limits) or one of the call's `refusedCodes`; otherwise `unconfirmed`, because a
   * router can answer an execution failure that followed a commit without `data`. A body with no `data` and no errors (`{}`)
   * is `unconfirmed` too. `refused`: every such response, `{}` included, is
   * `refused`, as 0.1.0-alpha.12 and earlier did. Neither changes what `mutate` or `commit` return or throw.
   */
  readonly writeWithoutData?: "by-code" | "refused"
  readonly store?: StoreOptions
  /** Keep records read through `@live` fragments current with generated Changed subscriptions. */
  readonly live?: LiveOptions
  readonly polling?: PollingOptions
  readonly connections?: ConnectionClientOptions
  /**
   * `refetchFragment` calls for one fragment made in the same tick go out as one `nodes(NodeIds)` request, in chunks of
   * `maxNodes` ids. The default, 100, is graphql-orm-router's bound; set it to the router's `NodeLookupConfig::with_max_nodes`.
   * It needs a module generated against a schema with `nodes`; otherwise each call reads its record through `node(NodeId)`.
   * `false` sends one `node(NodeId)` request per call, as earlier versions did.
   */
  readonly refetchBatch?: false | { readonly maxNodes?: number }
  /**
   * What to do when a response leaves out a field the operation selects (a non-conformant server, a gateway that drops a field, a
   * schema that changed under the client). The data is incomplete either way. `warn` logs once per operation and path, naming the
   * operation, type, record and response key. `error` adds an error at that path to the result's `errors`, with
   * `extensions.code` `RESPONSE_FIELD_MISSING`, as a GraphQL error there would be. `off` says nothing. Left unset, it warns unless
   * `process.env.NODE_ENV` is `production`. A null is a value, so a null at a nullable field is never reported, nor is a field under
   * a legacy `@skip` or `@include`, or one at or below a path an error names.
   */
  readonly missingFields?: "warn" | "error" | "off"
  /** How watched queries read. */
  readonly reads?: ReadOptions
}

/** How `@connection` lists recover. */
export interface ConnectionClientOptions {
  /**
   * Codes on which a refused cursor starts a keyset list again from its first page, under the same stored list: when
   * `loadMore` sends the stored end cursor, or a refresh follows a cursor past its first request. The records keep their
   * identities and the rows loaded so far are read again, as a refresh does; `loadMore`'s rows come with them. It happens at
   * most once per cursor, so a server that refuses every cursor fails with its error instead of looping, and never when an
   * error in the response is about access (`UNAUTHENTICATED`, `FORBIDDEN`, `ACCESS_DENIED`, `STEP_UP_REQUIRED`). It is
   * counted in `ConnectionState.restarts` and reported once per list through `live.onDiagnostic` as `cursor-restarted`.
   *
   * Default `["CURSOR_INVALID"]`, the code graphql-orm sends from 0.94.0. Add `"INVALID_INPUT"` for roots that send that
   * instead. `[]` turns it off: the refusal is the query's `error`, as before.
   */
  readonly restartOn?: readonly ("CURSOR_INVALID" | "INVALID_INPUT")[]
}

/** How watched queries (`watchQuery`, `useQuery`, `loadQuery`, `usePagedQuery`) read. */
export interface ReadOptions {
  /**
   * Opt-in: send a watched query's read again when it failed before any response arrived (a failed connection or a passed deadline,
   * as `createHttpNetwork` marks them, or `markNoResponse` in a custom network). `true` uses the defaults. A read that got a response,
   * GraphQL errors or an HTTP error included, isn't retried, and a write never is. Closing the query, disposing the client or a newer
   * read of the query (a `refetch`, say) ends the wait. The query keeps its status (`loading` or `refreshing`) while it waits.
   * Waits use `live.setTimeout`, else `store.setTimeout`, else the global timer.
   */
  readonly retry?: boolean | ReadRetryOptions
  /**
   * Read open queries in `error` again when the browser says it's back online (the window's `online` event), and send a waiting
   * retry at once. Default true; `false` restores the earlier behaviour of waiting for a refetch.
   */
  readonly refetchOnOnline?: boolean
}

/** Bounded back-off for `reads.retry`. */
export interface ReadRetryOptions {
  /** Attempts after the first. Default 3. */
  readonly retries?: number
  /**
   * The wait before the first retry. Each later wait doubles, up to `maxMs`, and each is jittered to between half and all of
   * that. Default 1000.
   */
  readonly baseMs?: number
  /** Default 30000. */
  readonly maxMs?: number
  /** A number from 0 to 1 for the jitter. Default `Math.random`; pass one for repeatable tests. */
  readonly random?: () => number
}

export interface PollingOptions {
  /**
   * `pollMs` on a query with no `@poll(reason)`. Left unset, it throws on a regenerated module where `process.env.NODE_ENV` is set to
   * something other than `production`, as in development and tests. Elsewhere, including a bundle that doesn't define
   * `process.env.NODE_ENV`, it warns and still polls. `error` always throws on a regenerated module, `warn` always warns, and `off`
   * says nothing. A module generated before `@poll` only warns.
   */
  readonly undeclared?: "error" | "warn" | "off"
  /**
   * How often a query refetches when it shows `@live` records that no subscription covers: types
   * without a usable Changed subscription, records beyond a per-record cap, or a stream waiting out a
   * refusal window. Default 30 s;
   * `null` disables the fallback.
   */
  readonly liveFallbackMs?: number | null
  /** Polls pause while this returns false. Default: the document is visible. */
  readonly isActive?: () => boolean
  readonly setInterval?: (callback: () => void, ms: number) => unknown
  readonly clearInterval?: (handle: unknown) => void
}

export interface WatchOptions {
  readonly policy?: FetchPolicy
  /** Refetch on this interval while the query is open. */
  readonly pollMs?: number
  /**
   * Minimum interval in milliseconds between automatic event-triggered re-reads of this query.
   * Overrides `live.minRereadMs` (default 2000 ms) while this handle is open; when multiple
   * handles share one query, the shortest configured interval wins.
   */
  readonly minRereadMs?: number
  /**
   * Override `live.listReread` for this query while this handle is open (`"affected"` skips
   * HTTP re-reads on in-place `UPDATED` events when no filter or sort field changed; `"always"`
   * re-reads on every event). When multiple handles share one query, `"always"` wins.
   */
  readonly listReread?: ListRereadPolicy
}

/**
 * Which open queries `refetchQueries` reads again: every open instance of an operation (its artifact
 * or name), or `{ query, variables }` for the instances whose variables match. `variables` is a
 * predicate given each instance's variables, or an object whose every field must equal the
 * instance's variable of that name (compared as values, so `{ Id: "a" }` matches
 * `{ Id: "a", Page: { limit: 20 } }`). Without `variables` it selects every instance.
 */
export type RefetchQuery<V extends Variables = any> =
  | OperationArtifact<any, any>
  | string
  | {
      readonly query: OperationArtifact<any, V> | string
      readonly variables?: ((variables: V) => boolean) | Partial<V>
    }

/** A shared, retained view of one query and its variables. */
export interface WatchedQuery<T> {
  getState(): QueryState<T>
  subscribe(listener: () => void): () => void
  refetch(): Promise<void>
  /**
   * Fetch the next page of the query's first stored `@connection` list (the one `hasMore` describes), or of the one whose `key`
   * is `connection`, and append it. Rejects for a key the query doesn't have, and for a keyset list whose paging variable
   * another list shares. Errors that arrive with the page's data go to `errors`.
   */
  loadMore(options?: ConnectionOptions): Promise<void>
  /**
   * Read a `@connection` list again from its first page (the first list, or the one whose `key` is `connection`), under the
   * same stored list: the records keep their identities, the rows loaded so far are read again, and rows past what's read and
   * the stored end cursor are dropped. For an application that knows the list's cursors no longer hold. A refused cursor
   * starts again by itself: see `ClientOptions.connections`. Resolves at once for a query with no `@connection`.
   */
  restart(options?: ConnectionOptions): Promise<void>
}

/** A route read started before mount. Dispose on abandoned navigation; mount with useLoadedQuery. */
export interface LoadedQuery<T> extends WatchedQuery<T> {
  /** Resolves after the first read; inspect getState().error for a read failure. Cancellation resolves quietly. */
  readonly ready: Promise<void>
  /** Identity owner, checked by the React binding. */
  readonly client: Client
  /** Retain while mounted, opening again if the load expired or its last user unmounted. The cleanup tolerates StrictMode effect replay. */
  mount(): () => void
  /**
   * For a suspending read (`useSuspenseLoadedQuery`) before it mounts: a promise, the same one while it is pending, that resolves
   * when the read leaves `loading` (data or an error), when the load is disposed with its client alive, or when the load closes.
   * It never resolves once the client is disposed. Opens an expired load again, as `mount` does, which sends a request. While it
   * is pending the load stays open for up to twice `timeoutMs`; then it closes, so a render that never commits releases it, and a
   * render still waiting opens it again. When it settles the usual deadline starts again. Throws once the load or its client is
   * disposed.
   */
  suspend(): Promise<void>
  /** The promise `suspend()` last returned, kept after it settles (then with `status: "fulfilled"`, which React's `use` reads). */
  readonly waiting: Promise<void> | null
  /** End this loader; it can't be mounted again. Idempotent. Without this, an unused loader only pauses. */
  dispose(): void
}

/** Receives a plain subscription's events (`client.subscribe`). */
export interface SubscriptionObserver<T> {
  /** One event, written into the store first; `errors` are those that arrived with its data. */
  next?(result: { readonly data: T; readonly errors: readonly GraphQLErrorLike[] }): void
  /**
   * The stream failed: a transport error, or an event with errors and no data (an
   * `OperationError` with the codes, such as `SUBSCRIPTION_CONTINUITY_LOST`).
   */
  error?(error: Error): void
  complete?(): void
}

/** One page of a `@paged` query, with the page's position and the list's size. */
export interface PagedState<T> extends QueryState<T> {
  /** The page shown or being loaded, from 0. */
  readonly pageIndex: number
  readonly pageSize: number
  /** The server's `TotalCount`; null when it didn't send one. */
  readonly totalCount: number | null
  /** `ceil(totalCount / pageSize)`; null without a total. */
  readonly pageCount: number | null
  readonly hasNextPage: boolean
  readonly hasPreviousPage: boolean
  /**
   * `data` is the previous page (or the previous variables' page) while this page loads; `status`
   * is then `refreshing`. `hasNextPage` and `hasPreviousPage` are estimated from the previous
   * total until the page arrives.
   */
  readonly placeholder: boolean
}

/** A `@paged` query shown one page at a time (`client.watchPagedQuery`). */
export interface PagedQuery<T, V> {
  getState(): PagedState<T>
  subscribe(listener: () => void): () => void
  open(): void
  close(): void
  /** Fetch the shown page again. */
  refetch(): Promise<void>
  /** Show another page; the current one stays until it arrives. */
  setPage(pageIndex: number): void
  /** Change the page size, keeping the first row of the current page in view. */
  setPageSize(pageSize: number): void
  /**
   * Show other variables (a filter or order), from `pageIndex` (default 0). The current page is
   * dropped at once unless `hold` is true; hold only within one scope, such as one vendor.
   */
  setVariables(variables: V, options?: { hold?: boolean; pageIndex?: number }): void
}
