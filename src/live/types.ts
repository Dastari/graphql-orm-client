import type { LiveArtifact, LiveMode } from "../artifact.js"
import type { GraphQLResponse, OperationRequest } from "../client.js"
import type { LiveDiagnostic, LiveSocketState } from "../health.js"

export interface SubscriptionSink {
  next(response: GraphQLResponse): void
  error(error: unknown): void
  complete(): void
}

/** How long a refused stream waits before it is subscribed again: five minutes. */
export const DEFAULT_REFUSAL_BACKOFF_MS = 5 * 60_000

/**
 * Back-off for streams the server refuses. A refused stream is not subscribed again for a window,
 * however often the records it covers change, and is then subscribed again by itself.
 */
export interface RefusalBackoff {
  /**
   * Window in milliseconds for every type not listed in `types`. Omit it to leave other types on
   * the ordinary back-off.
   */
  readonly ms?: number
  /**
   * Per type (the generated `<Type>Changed` subscription is the operation). A number sets that
   * type's window, `true` uses `DEFAULT_REFUSAL_BACKOFF_MS` and `false` leaves the type on the
   * ordinary back-off (`LiveOptions.restart`), as without the option. Use `false` for a stream with
   * no poll behind it.
   */
  readonly types?: Readonly<Record<string, number | boolean>>
}

/** Back-off for a stream that ended without the client asking. See `LiveOptions.restart`. */
export interface StreamRestart {
  /** The delay after the second end in a row; it doubles after each further end. Default 1000 ms. */
  readonly minMs?: number
  /**
   * The longest delay, default 60000 ms. A stream that stays open this long has recovered, so its
   * next end starts again from the shortest delay.
   */
  readonly maxMs?: number
}

/**
 * Why a stream ended without the client asking.
 * - `reload`: the router retired the graph the connection selected (`SUBSCRIPTION_SCHEMA_RELOAD`).
 * - `lost`: events were lost (`SUBSCRIPTION_CONTINUITY_LOST`, `SUBSCRIPTION_SOURCE_CLOSED`).
 * - `unavailable`: the router can't serve it now (`SERVICE_UNAVAILABLE`, as a retired connection answers, or
 *   `SUBGRAPH_UNAVAILABLE`, `SUBSCRIPTION_LIMIT_EXCEEDED`).
 * - `refused`: GraphQL errors answered the subscribe and no event ever arrived.
 * - `errored`: GraphQL errors ended a stream that had delivered events.
 * - `transport`: the socket failed, or its reconnect attempts ran out.
 * - `completed`: the server ended the stream with no error.
 * - `unauthenticated`: the server closed the socket for authentication (graphql-transport-ws close code 4401 or 4403). The
 *   code is the close code, `"4401"` or `"4403"`. An `UNAUTHENTICATED` GraphQL error isn't this: the router sends it when it
 *   can't confirm a connection's scopes for now, and the connection recovers, so it ends a stream as any other error does.
 */
export type LiveEndReason = "reload" | "lost" | "unavailable" | "refused" | "errored" | "transport" | "completed" | "unauthenticated"

/** The last time a type's stream ended without the client asking. */
export interface LiveEnd {
  readonly reason: LiveEndReason
  /** The GraphQL error code, when the server gave one. */
  readonly code: string | null
  /** When it ended, in milliseconds since the epoch. */
  readonly at: number
}

/** What a transport can say about its socket. `graphqlWsTransport` provides it. */
export interface LiveConnection {
  /** The socket's state now. */
  state(): LiveSocketState
  /**
   * Call `listener` when it changes; `reconnected` is true on a connect that recovered a lost socket. `closeCode` is the
   * close event's code when the socket closed, so a close for authentication (4401, 4403) is seen before the transport
   * retries it.
   */
  subscribe(listener: (change: { readonly reconnected: boolean; readonly closeCode?: number }) => void): () => void
}

/**
 * When an in-place `UPDATED` event on a held record triggers an automatic HTTP re-read of a list
 * or count query.
 * - `"affected"` (default): skip the HTTP re-read when the event is a non-propagated, full `UPDATED`
 *   on a held record and every field referenced by the query's `Where` and `OrderBy` arguments was
 *   carried and unchanged since the query's last read. `CREATED`, `DELETED`, `PROPAGATED`, thin,
 *   unheld, `@follows`, aggregate, nested-list, and unknown-argument queries still re-read.
 * - `"always"`: re-read on every event for a type in `lists` (restores 0.1.0-alpha.15 behaviour).
 */
export type ListRereadPolicy = "affected" | "always"

/**
 * Extra metadata about an inbound `Changed` event passed to list/record re-read decisions.
 */
export interface LiveEventDetail {
  /** The event's target record NodeId, when identified. */
  readonly recordId?: string
  /** Primary key field values of the event's target record, when complete. */
  readonly keyValues?: Readonly<Record<string, unknown>>
  /**
   * When the event is a non-propagated, full `UPDATED` on a record whose prior scalar fields
   * were known (either held in the store or cached from an earlier event on the active list
   * stream, with no active optimistic layers and not restored from persistence): the scalar
   * field names present before the event, carried by the event payload, and unchanged
   * afterwards. Undefined otherwise (list holders must re-read unless excluded by primary key).
   */
  readonly unchangedFields?: ReadonlySet<string>
}

export interface LiveOptions {
  /**
   * Repair silent router frame loss after bursts. On by default: 32 events, 500 ms quiet,
   * 10000 ms maximum wait. Below 32 events the router's default broadcast_capacity (32)
   * cannot overflow. Types share one window and holders share one limited read.
   * `false` disables this extra read; no generated artifact changes are required.
   */
  readonly burstRead?: false | { readonly events?: number; readonly settleMs?: number; readonly maxWaitMs?: number }

  /** Use one un-narrowed stream per open list type. Default true; false makes lists poll. */
  readonly listStreams?: boolean
  /** Maximum requests in one automatic keyset refresh. Default 10. */
  readonly maxRereadPages?: number
  /**
   * The service's maximum page size, which the schema doesn't give. Default 100, the generated default. A refresh asks for up to this
   * many rows per request: an offset list in one request, a keyset list in up to `maxRereadPages`. Set it to the service maximum.
   */
  readonly maxRereadRows?: number
  /** Minimum interval between automatic re-reads of a query. Default 2000 ms. */
  readonly minRereadMs?: number
  /**
   * When an in-place `UPDATED` event on a held record triggers an automatic HTTP re-read of a list
   * or count query. Default `"affected"`; set `"always"` to restore 0.1.0-alpha.15 behaviour.
   */
  readonly listReread?: ListRereadPolicy
  /**
   * Compiled live artifacts per type (`compile(...).live`). Leave it out to use `subscribe` only
   * for plain subscriptions (`client.subscribe`).
   */
  readonly artifacts?: Readonly<Record<string, LiveArtifact>>
  /**
   * Start a subscription (for example through graphql-ws); returns its disposer. The live layer
   * and `client.subscribe` both use it.
   */
  readonly subscribe: (request: OperationRequest, sink: SubscriptionSink) => () => void
  /**
   * Per-record subscriptions allowed per type in `key` mode. Past it, a field whose key is
   * optional uses one stream of the type; otherwise the rest overflow. Default 50.
   * In `keys` mode only 0 has an effect: use one un-narrowed stream when Keys is optional;
   * required Keys stays narrowed. Other values are ignored in keys mode.
   */
  readonly maxKeyedSubscriptions?: number
  /** Largest `Keys` list per subscription in `keys` mode. Default 500. */
  readonly maxKeys?: number
  /** Delay before changes to the held records reach the server. Default 50 ms. */
  readonly debounceMs?: number
  /**
   * Confirm newly subscribed records or list queries with one read after this delay (default 250 ms).
   * No subscribe acknowledgement exists: this narrows, but cannot close, the first-read gap.
   * `false` disables confirming reads, restoring the previous request cost.
   */
  readonly settleMs?: number | false
  /**
   * Longest random delay before resubscribing and refetching after a subscription lost events.
   * Spreads the load when one burst ends every client's subscription at once. Default 1000 ms.
   */
  readonly resyncJitterMs?: number
  /**
   * What happens when a stream ends and the client didn't ask, for any reason. By default (`true`)
   * the type's streams start again and the queries showing the type read again, after a random
   * delay below `resyncJitterMs`; further ends in a row wait longer, from `minMs` doubling to `maxMs`
   * with jitter, so a failing router sees no storm. A refused stream under `refusalBackoff` waits
   * out its window instead. `false` is the 0.1.0-alpha.6 behaviour, for migration: an ended stream
   * stays down, with nothing read, until the held records next change, and only lost events restart
   * it. Data can stay stale indefinitely with `false`.
   */
  readonly restart?: boolean | StreamRestart
  /**
   * On by default. When a stream ends because the server refused it (see `docs/design.md`), the live layer
   * remembers that for a window, starts no request for it however often the held records change, has the
   * queries holding it poll (`polling.liveFallbackMs`), and subscribes again and reads when the window ends.
   * `true` is five minutes for every type; a window varies by 20% either way. See `RefusalBackoff` for a window
   * per type and opting a type out; `false` leaves refused streams on the ordinary back-off (`restart`). A close that reports
   * lost events (`SUBSCRIPTION_CONTINUITY_LOST`, `SUBSCRIPTION_SOURCE_CLOSED`), a schema reload
   * (`SUBSCRIPTION_SCHEMA_RELOAD`), `SERVICE_UNAVAILABLE`, `SUBSCRIPTION_LIMIT_EXCEEDED` and a transport failure are never remembered. The memory belongs to the client and goes with it when the
   * identity changes. Uses `setTimeout` and `clearTimeout` below, so tests can drive the window.
   */
  readonly refusalBackoff?: boolean | RefusalBackoff
  /**
   * What happens when the server closes the socket for authentication: graphql-transport-ws close code 4401 (the router's
   * answer to a missing, invalid or expired bearer) or 4403, seen through a stream's close event or `connection`.
   *
   * By default (`"wait"`) every stream stops, every type holding records reports reason `unauthenticated` with the code, the
   * queries holding them poll (`polling.liveFallbackMs`), and nothing subscribes again on a timer or when the held records
   * change. Live delivery starts again when the application calls `client.reconnectLive()` with new credentials in place,
   * or when `connection` reports a socket connected. A connected socket ends a stop only once: a stop within `restart.maxMs`
   * (60 s) of that waits for `reconnectLive()`. `retryAt` is null while stopped. The stop belongs to the client and goes with it
   * when the identity changes.
   *
   * `"restart"` is the 0.1.0-alpha.12 behaviour, for migration: such a close is a transport failure (`socket-down`),
   * restarted with back-off.
   */
  readonly unauthenticated?: "wait" | "restart"
  readonly setTimeout?: (callback: () => void, ms: number) => unknown
  readonly clearTimeout?: (handle: unknown) => void
  /** Clock seam for tests. Defaults to `Date.now`. */
  readonly now?: () => number
  /**
   * The socket's state, for `client.liveHealth()`. With it, a socket that recovers by itself also reads
   * the queries that hold live records, because events in the gap weren't replayed.
   */
  readonly connection?: LiveConnection
  /**
   * Called once per fragment and reason when a `@live` fragment can't stay live. Defaults to `console.warn`
   * unless `process.env.NODE_ENV` is `production`. `null` turns it off.
   */
  readonly onDiagnostic?: ((diagnostic: LiveDiagnostic) => void) | null
}

export interface LiveTypeStatus {
  /** Zero requested whole-type delivery but the schema requires Keys, so it stays narrowed. */
  readonly keyRequired: boolean

  /** Requests sent to repair bursts for this type. */
  readonly burstReads: number
  /** Last burst repair request time; null means never. */
  readonly lastBurstReadAt: number | null

  /** Full projection was refused; this client uses keys only. */
  readonly selectionRefused?: boolean
  /**
   * The server's `NodeId` isn't what the key fields encode to in any order, so a stream's events couldn't
   * reach the records. Nothing streams; holders poll.
   */
  readonly identityMismatch?: boolean
  readonly mode: LiveMode
  readonly held: number
  readonly subscriptions: number
  /** Records held but not covered by a subscription; their holders must poll. */
  readonly overflow: number
  /** At least one of the type's streams is waiting out a refusal window (`refusalBackoff`). */
  readonly backedOff: boolean
  /** A stream of the type ended without the client asking, and its restart is waiting. */
  readonly restarting: boolean
  /** Ends in a row with no stream staying open for the longest delay. 0 when it is healthy. */
  readonly restartAttempts: number
  /** The last end the client didn't ask for; null if there has been none. */
  readonly lastEnd: LiveEnd | null
  /** The refusal behind `backedOff`, which a later end of another stream doesn't replace; null if none. */
  readonly lastRefusal: LiveEnd | null
  /** The last event delivered for the type; null if none has been. */
  readonly lastEventAt: number | null
  /** When a waiting restart or refusal window ends; null if nothing is waiting. */
  readonly retryAt: number | null
  /** An event has arrived since the type's streams last started. Nothing else confirms a stream. */
  readonly confirmed: boolean
  /**
   * Live delivery stopped because the server closed the socket for authentication. The same for every type; null when it
   * hasn't stopped. See `LiveOptions.unauthenticated`.
   */
  readonly unauthenticated: LiveEnd | null
}

/** Held records per GraphQL type for one watcher. */
export type Targets = ReadonlyMap<string, ReadonlySet<string>>

/** Open subscriptions, stable key chunks and overlap transition state for one live type. */
export interface ActiveType {
  /** Subscription key → disposer. Keys are record ids (`key` mode) or chunk signatures. */
  readonly subscriptions: Map<string, () => void>
  overflow: number
  readonly chunks: Set<string>[]
  readonly coverage: Map<string, ReadonlySet<string>>
  transition: { handle: unknown } | null
}

/** A type's restart: the waiting timer, the ends in a row, and when its streams last started. */
export interface RestartState {
  handle: unknown
  attempts: number
  startedAt: number
  lastEnd: LiveEnd | null
  lastRefusal: LiveEnd | null
  retryAt: number | null
  lastEventAt: number | null
}

/** A stream waiting out a refusal window, with the timer handle that ends the wait. */
export interface RefusedEntry {
  readonly typename: string
  readonly handle: unknown
  readonly until: number
}

export type ResyncCause = "burst" | "confirm" | "restart" | "reconnect"

export type ResyncCallback = (
  holders: ReadonlySet<string>,
  cause?: ResyncCause,
  sent?: (holder: string, request: object) => void,
  since?: number
) => void
