import type { LiveArtifact } from "../artifact.js"
import { DEFAULT_REFUSAL_BACKOFF_MS, type LiveEndReason, type LiveOptions } from "./types.js"

/**
 * graphql-orm (0.88) ends a generated `Changed` stream with one of these codes when events were
 * lost: the subscriber fell behind the event channel, or the channel closed.
 */
export const CONTINUITY_CODES: ReadonlySet<string> = new Set(["SUBSCRIPTION_CONTINUITY_LOST", "SUBSCRIPTION_SOURCE_CLOSED"])

/** The router retired the graph this connection selected, and ends its streams with this code. */
export const RELOAD_CODES: ReadonlySet<string> = new Set(["SUBSCRIPTION_SCHEMA_RELOAD"])

/** The router can't serve the stream right now. A connection on a retired graph answers this. */
const UNAVAILABLE_CODES: ReadonlySet<string> = new Set(["SERVICE_UNAVAILABLE", "SUBGRAPH_UNAVAILABLE", "SUBSCRIPTION_LIMIT_EXCEEDED"])

/** graphql-transport-ws close codes for a connection whose credentials the server doesn't accept: Unauthorized, Forbidden. */
export const AUTH_CLOSE_CODES: ReadonlySet<number> = new Set([4401, 4403])

const DEFAULT_RESTART_MIN_MS = 1000
const DEFAULT_RESTART_MAX_MS = 60_000

export type GraphQLErrors = readonly { readonly message: string; readonly extensions?: Readonly<Record<string, unknown>> }[]

/**
 * The GraphQL errors a stream failed with, if the failure was the server answering with errors
 * (graphql-ws delivers a rejected subscribe as an array; an `OperationError` carries `errors`).
 * An `Error` without errors, or a socket close event, is a transport failure: null.
 */
export function graphQLErrorsOf(failure: unknown): GraphQLErrors | null {
  const list = Array.isArray(failure) ? failure : (failure as { errors?: unknown } | null)?.errors
  if (!Array.isArray(list) || list.length === 0) return null
  const errors = list as Record<string, unknown>[]
  return errors.every((entry) => typeof entry === "object" && entry !== null && typeof entry.message === "string")
    ? (errors as unknown as GraphQLErrors)
    : null
}

export function hasCode(errors: GraphQLErrors, codes: ReadonlySet<string>): boolean {
  return errors.some((error) => codes.has(String(error.extensions?.code)))
}

export function firstCode(errors: GraphQLErrors | null): string | null {
  const code = errors?.find((error) => error.extensions?.code !== undefined)?.extensions?.code
  return code === undefined ? null : String(code)
}

/**
 * The code of a close for authentication, 4401 or 4403, when the failure is a close event: graphql-ws gives each operation's
 * sink the close event once it stops retrying. Null for anything else, GraphQL errors included.
 */
export function authenticationCode(failure: unknown): string | null {
  if (Array.isArray(failure)) return null
  const code = (failure as { code?: unknown } | null)?.code
  return typeof code === "number" && AUTH_CLOSE_CODES.has(code) ? String(code) : null
}

/** Why a stream that failed with these errors ended (null: not GraphQL errors, the transport). */
export function reasonFor(errors: GraphQLErrors | null, delivered: boolean): LiveEndReason {
  if (errors === null) return "transport"
  if (hasCode(errors, CONTINUITY_CODES)) return "lost"
  if (hasCode(errors, RELOAD_CODES)) return "reload"
  if (hasCode(errors, UNAVAILABLE_CODES)) return "unavailable"
  return delivered ? "errored" : "refused"
}

/**
 * What "a stream" is for remembering a refusal: the type's generated `Changed` subscription, and in
 * `key` mode the record it is for. The chunk of keys in `keys` mode is left out on purpose: it
 * changes whenever a list refresh changes the held records, which would make every refresh a new
 * stream. The manager belongs to one client, and so to one identity, so identity is not part of it.
 */
export function refusalIdentity(artifact: LiveArtifact, key: string): string {
  return artifact.mode === "key" && key !== "all" ? `${artifact.typename}\u0000${key}` : artifact.typename
}

/** The window for a type's refused streams, in ms; 0 for the ordinary back-off. */
export function refusalBackoffMs(options: LiveOptions, typename: string): number {
  const config = options.refusalBackoff ?? true
  if (!config) return 0
  const own = config === true ? undefined : config.types?.[typename]
  const fallback = config === true ? DEFAULT_REFUSAL_BACKOFF_MS : config.ms
  const value = own === undefined ? fallback : own
  if (value === true) return DEFAULT_REFUSAL_BACKOFF_MS
  return typeof value === "number" && value > 0 ? value : 0
}

export function restartMaxMs(options: LiveOptions): number {
  return (typeof options.restart === "object" ? options.restart.maxMs : undefined) ?? DEFAULT_RESTART_MAX_MS
}

export function restartDelayMs(options: LiveOptions, attempts: number): number {
  if (attempts === 0 || options.restart === false) {
    return Math.random() * (options.resyncJitterMs ?? 1000)
  }
  const minMs = (typeof options.restart === "object" ? options.restart.minMs : undefined) ?? DEFAULT_RESTART_MIN_MS
  return Math.min(restartMaxMs(options), minMs * 2 ** (attempts - 1)) * (0.5 + Math.random() * 0.5)
}

export function nowOf(options: LiveOptions): number {
  return (options.now ?? Date.now)()
}

export function cancelTimer(options: LiveOptions, handle: unknown): void {
  ;(options.clearTimeout ?? clearTimeout)(handle as ReturnType<typeof setTimeout>)
}

/** A timer that must not keep a Node process (SSR, tests) alive. */
export function afterDelay(options: LiveOptions, callback: () => void, ms: number): unknown {
  if (options.setTimeout) return options.setTimeout(callback, ms)
  const timer = setTimeout(callback, ms)
  ;(timer as { unref?: () => void }).unref?.()
  return timer
}
