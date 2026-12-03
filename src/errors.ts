import { OperationError, type GraphQLErrorLike } from "./client.js"
import { ERROR_CODE_GROUPS, hadNoResponse, isObj } from "./outcome.js"
import { HttpError } from "./transport.js"

/**
 * What went wrong, by meaning rather than by message text. Each graphql-orm code (from `OrmErrorCode`) has its own kind, router
 * codes map to the nearest one, and `unknown` covers a code this version doesn't know and an error with no code. `unknown` is part
 * of the type, so an exhaustive `switch` has to handle it.
 *
 * - `invalid-input`: `INVALID_INPUT`, `SUBSCRIPTION_SELECTION_UNSUPPORTED`, or the router's `GRAPHQL_VALIDATION_FAILED`,
 *   `SUBSCRIPTIONS_NOT_SUPPORTED`, `MUTATION_NOT_ALLOWED_OVER_HTTP_GET`, and `PERSISTED_DOCUMENT_*` codes.
 * - `unauthenticated`: `UNAUTHENTICATED`, `SUBSCRIPTION_AUTHORIZATION_CHANGED`, or HTTP 401 with no GraphQL body.
 * - `forbidden`: `FORBIDDEN`, `STEP_UP_REQUIRED`, `INTROSPECTION_DISABLED`, or HTTP 403 with no GraphQL body.
 * - `not-found`, `conflict`, `constraint-violation`, `cursor-invalid`, `page-limit-exceeded`: the graphql-orm code of the same
 *   name. `NOT_FOUND` also means "not visible to this identity". A generated update or delete passed `ExpectedVersion` answers
 *   `conflict` when the record has moved on, and writes nothing.
 * - `limit-exceeded`: the router's `OPERATION_LIMIT_EXCEEDED`, `SUBSCRIPTION_LIMIT_EXCEEDED`, or `REQUEST_TOO_LARGE`.
 * - `unavailable`: `SERVICE_UNAVAILABLE` (graphql-orm uses it for retryable database failures, such as SQLite busy), the router's
 *   `SUBGRAPH_UNAVAILABLE`, `SUBSCRIPTION_SCHEMA_RELOAD`, and `SUBSCRIPTION_REPLAY_RESET`, or HTTP 429, 502, 503 or 504 with no
 *   GraphQL body.
 * - `internal`: `INTERNAL_ERROR`, or the router's `SUBGRAPH_FAILURE`. graphql-orm masks the cause: the message is "internal error",
 *   and the server logs the rest.
 * - `misconfigured`: `AUTHORIZATION_MISCONFIGURED`, `INPUT_VALIDATION_REQUIRED`, or `SUBSCRIPTION_ADMISSION_REQUIRED`.
 * - `outcome-unknown`: a write whose error says the server can't tell whether it committed (`extensions.outcome: "unknown"`).
 * - `network`: no response arrived, because the connection failed or the network's deadline passed. `createHttpNetwork` marks
 *   these; a custom network marks them with `markNoResponse`. For a write, the outcome isn't known.
 * - `cancelled`: aborted by the caller's signal.
 */
export type ErrorKind =
  | "invalid-input"
  | "unauthenticated"
  | "forbidden"
  | "not-found"
  | "conflict"
  | "constraint-violation"
  | "cursor-invalid"
  | "page-limit-exceeded"
  | "limit-exceeded"
  | "unavailable"
  | "internal"
  | "misconfigured"
  | "outcome-unknown"
  | "network"
  | "cancelled"
  | "unknown"

/** One error, classified. Fields the error doesn't carry are null, never guessed. */
export interface ClassifiedError {
  readonly kind: ErrorKind
  /** `extensions.code` as the server sent it, or null. */
  readonly code: string | null
  /** Machine-readable sub-reason from `extensions.reason` (such as `AUTHORIZED_PAGE_CURSOR_EXPIRED`), or null. */
  readonly reason: string | null
  readonly message: string
  /** The GraphQL error's path, or null for a pathless or non-GraphQL error. */
  readonly path: readonly (string | number)[] | null
  /** graphql-orm's `extensions.correlationId`, to quote to whoever reads the server log. */
  readonly correlationId: string | null
  /** The HTTP status of an `HttpError`, or null. */
  readonly status: number | null
  /**
   * What the server says about a write: `extensions.outcome`, such as `"committed"` or `"unknown"`, or null when it says nothing.
   * Null doesn't mean nothing was written.
   */
  readonly writeOutcome: string | null
}

/** A generated mutation result object carrying `Success`/`success` and optional `ErrorCode`/`errorCode` and `Error`/`error`. */
export interface MutationResultLike {
  readonly Success?: boolean | null
  readonly success?: boolean | null
  readonly ErrorCode?: string | null
  readonly errorCode?: string | null
  readonly Error?: string | null
  readonly error?: string | null
}

const CODES = new Map<string, ErrorKind>()
for (const kind of "not-found conflict constraint-violation cursor-invalid page-limit-exceeded".split(" ") as ErrorKind[])
  CODES.set(kind.toUpperCase().replace(/-/g, "_"), kind)
for (const [kind, a, b] of [
  ...ERROR_CODE_GROUPS,
  ["unavailable", "SERVICE_UNAVAILABLE SUBGRAPH_UNAVAILABLE SUBSCRIPTION_SCHEMA_RELOAD SUBSCRIPTION_REPLAY_RESET"],
  ["internal", "INTERNAL_ERROR SUBGRAPH_FAILURE"],
] as const) for (const code of (b ? a + " " + b : a).split(" ")) CODES.set(code, kind)

const str = (value: unknown): string | null => (typeof value === "string" ? value : null)
const make = (kind: ErrorKind, message: string, extra?: Partial<ClassifiedError>): ClassifiedError => ({
  kind,
  code: null,
  reason: null,
  message,
  path: null,
  correlationId: null,
  status: null,
  writeOutcome: null,
  ...extra,
})

function fromGraphQL(error: GraphQLErrorLike): ClassifiedError {
  const extensions = error.extensions ?? {}
  const code = str(extensions.code)
  const writeOutcome = str(extensions.outcome)
  return make(writeOutcome === "unknown" ? "outcome-unknown" : (code && CODES.get(code)) || "unknown", error.message, {
    code,
    reason: str(extensions.reason),
    path: error.path ?? null,
    correlationId: str(extensions.correlationId),
    writeOutcome,
  })
}

/**
 * Classify what a query or mutation failed with: a `QueryState.error`, what `mutate` or `commit` rejected with, a GraphQL error,
 * or `QueryState.errors`. One entry per GraphQL error, in order, or one for an error that isn't GraphQL. Empty for nothing.
 */
export function classifyErrors(error: unknown): readonly ClassifiedError[] {
  if (error == null) return []
  if (Array.isArray(error)) return error.flatMap(classifyErrors)
  if (error instanceof OperationError && error.errors.length) return error.errors.map(fromGraphQL)
  const isErr = error instanceof Error
  if (!isErr && isObj(error) && typeof error.message === "string") return [fromGraphQL(error as unknown as GraphQLErrorLike)]
  const status = error instanceof HttpError ? error.status : null
  const kind: ErrorKind = status === 401
    ? "unauthenticated"
    : status === 403
      ? "forbidden"
      : status === 429 || (status! >= 502 && status! <= 504)
        ? "unavailable"
        : hadNoResponse(error)
          ? "network"
          : isErr && error.name === "AbortError"
            ? "cancelled"
            : "unknown"
  return [make(kind, isErr ? error.message : String(error), { status })]
}

/** The first of `classifyErrors(error)`, or null for nothing. */
export const classifyError = (error: unknown): ClassifiedError | null => classifyErrors(error)[0] ?? null

/**
 * Classify a generated mutation result object (`#[graphql_entity(mutation_error_codes)]`). Returns `null` for nullish input or
 * when `Success`/`success` isn't `false`. Otherwise classifies strictly by `ErrorCode`/`errorCode` without parsing message text.
 */
export function classifyMutationResult(result: MutationResultLike | null | undefined): ClassifiedError | null {
  if (!result || (result.Success ?? result.success) !== false) return null
  const code = str(result.ErrorCode ?? result.errorCode)
  return make((code && CODES.get(code)) || "unknown", str(result.Error ?? result.error) ?? "", { code })
}
