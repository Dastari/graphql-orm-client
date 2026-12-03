import { isObj, markNoResponse, markNotSent } from "./outcome.js"
import type { GraphQLResponse, Network, OperationRequest } from "./client.js"
import type { LiveSocketState } from "./health.js"
import type { LiveConnection, SubscriptionSink } from "./live.js"

/** How long `createHttpNetwork` waits for a query's response unless `reads.deadlineMs` says otherwise. */
export const DEFAULT_READ_DEADLINE_MS = 30_000

/** The server answered with an HTTP status and no GraphQL result. */
export class HttpError extends Error {
  constructor(readonly status: number) {
    super(`The GraphQL endpoint answered ${status}`)
    this.name = "HttpError"
  }
}

/** How a transport sends compiled operations instead of full GraphQL text. */
export type PersistedDocumentMode = "documentId" | "apq"

/** Options for `graphqlWsSubscribe` and `graphqlWsTransport`. */
export interface GraphQLWsTransportOptions {
  /**
   * Send compiled subscriptions by hash instead of document text: `"documentId"` sends `{ documentId: request.hash }`,
   * `"apq"` sends `{ extensions: { persistedQuery: { version: 1, sha256Hash: request.hash } } }`. Omit to send `query`.
   */
  readonly persisted?: PersistedDocumentMode
  /**
   * Called on `graphqlWsTransport`'s `connected` event when `connection_ack`'s payload carries a non-empty string
   * `graphqlOrmInterpretation`, reporting the server's interpretation fingerprint.
   */
  readonly onInterpretation?: (fingerprint: string) => void
}

export interface HttpNetworkOptions {
  /** The router's GraphQL endpoint. */
  readonly url: string | URL
  /**
   * Read bounds. `deadlineMs` defaults to `DEFAULT_READ_DEADLINE_MS` (30 seconds): a query with no response by then fails, as a
   * failed connection does, and `classifyError` reports `network`. `null` removes it, which restores the earlier behaviour. `maxResponseBytes`
   * is unlimited unless set.
   */
  readonly reads?: { readonly deadlineMs?: number | null; readonly maxResponseBytes?: number }
  /** Independent write bounds, both unlimited unless set. A write past its deadline is `unconfirmed`. The network never sends a request twice; a client can retry reads (`reads.retry` on `createClient`), never writes. */
  readonly writes?: { readonly deadlineMs?: number; readonly maxResponseBytes?: number }
  /** Defaults to the global `fetch`. Pass a wrapper for logging or additional bounds; mutation requests must never be retried. */
  readonly fetch?: typeof globalThis.fetch
  /** Extra headers, such as `authorization`; a function is called for every request. */
  readonly headers?: HeadersInit | (() => HeadersInit | Promise<HeadersInit>)
  /** Defaults to `same-origin`. */
  readonly credentials?: RequestCredentials
  /**
   * Send compiled operations by hash instead of document text: `"documentId"` sends `{ documentId: request.hash }`,
   * `"apq"` sends `{ extensions: { persistedQuery: { version: 1, sha256Hash: request.hash } } }`. Omit to send `query`.
   */
  readonly persisted?: PersistedDocumentMode
  /**
   * Called whenever an HTTP response carries a non-empty `graphql-orm-interpretation` header, reporting the server's
   * interpretation fingerprint.
   */
  readonly onInterpretation?: (fingerprint: string) => void
}

const operationPayload = (request: OperationRequest, persisted?: PersistedDocumentMode) => ({
  operationName: request.name,
  variables: request.variables,
  ...(persisted === "documentId"
    ? { documentId: request.hash }
    : persisted === "apq"
      ? { extensions: { persistedQuery: { version: 1, sha256Hash: request.hash } } }
      : { query: request.text }),
})

/**
 * A `Network` that POSTs each operation as GraphQL over HTTP. A response with a GraphQL body is
 * returned as it is, whatever its status, so errors reach the caller with their codes. A
 * response without one throws `HttpError`.
 */
export function createHttpNetwork(options: HttpNetworkOptions): Network {
  const send = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args))
  return {
    async execute(request: OperationRequest, { signal }) {
      let headers: Headers
      try {
        headers = new Headers(typeof options.headers === "function" ? await options.headers() : options.headers)
        if (signal?.aborted) throw signal.reason
      } catch (error) { throw markNotSent(error) }
      const isWrite = request.kind === "mutation"
      const bounds = isWrite ? options.writes : options.reads
      const deadlineMs = !isWrite && bounds?.deadlineMs === undefined ? DEFAULT_READ_DEADLINE_MS : bounds?.deadlineMs
      // A timer of our own rather than `AbortSignal.timeout`, so it is cleared once the body is read.
      let deadline: ReturnType<typeof setTimeout> | undefined
      let boundedSignal = signal
      const timeout = new AbortController()
      const timeoutSignal = timeout.signal
      // A deadline that passes while the body is still arriving is no response too, not a bad body.
      const unanswered = (error: unknown) => timeoutSignal.aborted && !signal?.aborted ? markNoResponse(error) : error
      if (deadlineMs != null) {
        deadline = setTimeout(() => timeout.abort(new DOMException(`No response within ${deadlineMs} ms`, "TimeoutError")), deadlineMs)
        ;(deadline as { unref?: () => void }).unref?.()
        boundedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
      }
      try {
        headers.set("content-type", "application/json")
        headers.set("accept", "application/graphql-response+json, application/json;q=0.9")
        let response: Response
        try {
          response = await send(options.url, {
            method: "POST",
            headers,
            credentials: options.credentials ?? "same-origin",
            body: JSON.stringify(operationPayload(request, options.persisted)),
            signal: boundedSignal,
          })
        } catch (error) { throw signal?.aborted ? error : markNoResponse(error) }
        const interpretation = response.headers?.get("graphql-orm-interpretation")
        if (interpretation) options.onInterpretation?.(interpretation)
        let text = ""
        const limit = bounds?.maxResponseBytes
        const reader = response.body?.getReader()
        try {
          if (reader) {
            const decoder = new TextDecoder()
            for (let length = 0; ;) {
              const { done, value } = await reader.read()
              if (!done && limit !== undefined && (length += value.byteLength) > limit)
                throw new Error("GraphQL response exceeds configured byte limit")
              text += decoder.decode(value, { stream: !done })
              if (done) break
            }
          } else if (limit === undefined) text = await response.text()
        } catch (error) { await reader?.cancel().catch(() => {}); throw unanswered(error) }
        let body: unknown = null
        try { body = JSON.parse(text) } catch {}
        if (!isObj(body) || !("data" in body || "errors" in body) || (!response.ok && !(body as GraphQLResponse).errors?.length))
          throw new HttpError(response.status)
        return body as GraphQLResponse
      } finally {
        clearTimeout(deadline)
      }
    },
  }
}

/** The part of a graphql-ws `Client` the live layer uses. */
export interface GraphQLWsClientLike {
  subscribe(
    payload: {
      operationName?: string | null
      query?: string
      documentId?: string
      variables?: Record<string, unknown> | null
      extensions?: Record<string, unknown> | null
    },
    sink: { next(value: any): void; error(error: unknown): void; complete(): void }
  ): () => void
  /** Closes the socket and forgets it, so the next subscribe opens a fresh connection. */
  terminate?(): void
  /** Socket events; `graphqlWsTransport` needs `connecting`, `connected` and `closed`. */
  on?(event: "connecting" | "connected" | "closed", listener: (...args: any[]) => void): () => void
}

/**
 * `live.subscribe` for a graphql-ws client. Missed events aren't replayed after a reconnect, so
 * call `client.refetchActive()` from the graphql-ws `connected` event when `wasRetry` is true.
 *
 * The router pins a connection to the graph it selected. Once that graph is retired, the connection
 * answers every new subscribe with `SERVICE_UNAVAILABLE`, so a stream can only come back on a fresh
 * connection. When the last operation has ended after such an answer, this closes the socket through
 * `ws.terminate()`, for a client graphql-ws wouldn't close by itself (`lazy: false`, or another operation
 * opening meanwhile). It waits a task first: graphql-ws has to finish releasing the operation, because
 * terminating while one is still releasing starts graphql-ws's reconnect loop for an operation that's over.
 */
export function graphqlWsSubscribe(
  ws: GraphQLWsClientLike,
  options?: GraphQLWsTransportOptions
): (request: OperationRequest, sink: SubscriptionSink) => () => void {
  let open = 0
  let retired = false
  let waiting = false
  return (request, sink) => {
    open += 1
    let ended = false
    const release = () => {
      if (ended) return
      ended = true
      if (!--open && retired && !waiting) {
        waiting = true
        setTimeout(() => {
          waiting = false
          if (retired && !open) {
            retired = false
            ws.terminate?.()
          }
        }, 0)
      }
    }
    // graphql-ws validates that `query` is a string; graphql-orm-router treats `""` as absent and resolves `documentId`/APQ.
    const payload = operationPayload(request, options?.persisted)
    const dispose = ws.subscribe(
      options?.persisted ? { query: "", ...payload } : payload,
      {
        next: (value: GraphQLResponse) => sink.next(value),
        error: (error) => {
          if (Array.isArray(error) && error.some((e) => ["SUBSCRIPTION_SCHEMA_RELOAD", "SERVICE_UNAVAILABLE"].includes(e?.extensions?.code)))
            retired = true
          release()
          sink.error(error)
        },
        complete: () => {
          release()
          sink.complete()
        },
      }
    )
    return () => {
      release()
      dispose()
    }
  }
}

/**
 * `live.subscribe` and `live.connection` for a graphql-ws client: spread it into `live`. As well as
 * `graphqlWsSubscribe`, `client.liveHealth()` reports the socket, and a socket that recovers by itself reads
 * the queries holding live records again, so there's no need to call `refetchActive` for those.
 *
 * It also passes on the close event's code, so a socket closed for authentication (4401, 4403) stops live delivery at
 * once, before graphql-ws retries a 4403 by itself (see `LiveOptions.unauthenticated`). A later `connected` event, from a
 * connection the server accepted, starts it again.
 */
export function graphqlWsTransport(
  ws: GraphQLWsClientLike,
  options?: GraphQLWsTransportOptions
): {
  readonly subscribe: (request: OperationRequest, sink: SubscriptionSink) => () => void
  readonly connection: LiveConnection
} {
  let state: LiveSocketState = ws.on ? "closed" : "unknown"
  const listeners = new Set<(change: { readonly reconnected: boolean; readonly closeCode?: number }) => void>()
  const set = (next: LiveSocketState, reconnected = false, closeCode?: number) => {
    state = next
    const change = closeCode === undefined ? { reconnected } : { reconnected, closeCode }
    for (const listener of [...listeners]) listener(change)
  }
  if (ws.on) {
    ws.on("connecting", () => set("connecting"))
    ws.on("connected", (_socket: unknown, payload: unknown, wasRetry: boolean) => {
      const value = (payload as { graphqlOrmInterpretation?: unknown } | null)?.graphqlOrmInterpretation
      if (typeof value === "string" && value) options?.onInterpretation?.(value)
      set("connected", wasRetry === true)
    })
    ws.on("closed", (event: unknown) => {
      const code = (event as { code?: unknown } | null)?.code
      set("closed", false, typeof code === "number" ? code : undefined)
    })
  }
  return {
    subscribe: graphqlWsSubscribe(ws, options),
    connection: {
      state: () => state,
      subscribe(listener) {
        listeners.add(listener)
        return () => void listeners.delete(listener)
      },
    },
  }
}
