import type { Selection } from "./artifact.js"
import type { GraphQLResponse } from "./client.js"

/** A write's certainty, independent of whether the legacy API returns or throws. */
export type WriteStatus = "confirmed" | "refused" | "failed" | "unconfirmed"
/** Reconciliation never retries the write. */
export interface WriteOutcome {
  readonly status: WriteStatus
  readonly reconciliation: "not-needed" | "unavailable" | "reread" | "failed"
}

/** @internal */
export const isObj = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null

const marker = () => {
  const set = new WeakSet<object>()
  return [
    <E>(error: E): E => (isObj(error) && set.add(error), error),
    (error: unknown): boolean => isObj(error) && set.has(error),
  ] as const
}

/**
 * A transport says this error came before the request was sent. The error itself is left as it is, so what
 * `mutate` throws doesn't change.
 */
export const [markNotSent, wasNotSent] = marker()

/**
 * A transport says no response arrived for this request: the connection failed, or its deadline passed. For a write, that means
 * the outcome isn't known. `createHttpNetwork` marks these itself; a custom network can call this so `classifyError` reports
 * `network`. The error itself is left as it is.
 */
export const [markNoResponse, hadNoResponse] = marker()

/** @internal Pre-execution and execution error codes grouped by `ErrorKind`, shared with `errors.ts`. */
export const ERROR_CODE_GROUPS = [
  [
    "invalid-input",
    "GRAPHQL_VALIDATION_FAILED SUBSCRIPTIONS_NOT_SUPPORTED MUTATION_NOT_ALLOWED_OVER_HTTP_GET PERSISTED_DOCUMENT_NOT_FOUND PERSISTED_DOCUMENT_ID_REQUIRED PERSISTED_DOCUMENT_EXTRACTION_FAILED",
    "INVALID_INPUT SUBSCRIPTION_SELECTION_UNSUPPORTED",
  ],
  ["unauthenticated", "UNAUTHENTICATED", "SUBSCRIPTION_AUTHORIZATION_CHANGED"],
  ["forbidden", "FORBIDDEN INTROSPECTION_DISABLED", "STEP_UP_REQUIRED"],
  ["limit-exceeded", "OPERATION_LIMIT_EXCEEDED REQUEST_TOO_LARGE", "SUBSCRIPTION_LIMIT_EXCEEDED"],
  ["misconfigured", "SUBSCRIPTION_ADMISSION_REQUIRED INPUT_VALIDATION_REQUIRED", "AUTHORIZATION_MISCONFIGURED"],
] as const

/**
 * Error codes that, on a response with no `data` key, mean the operation was never executed. Read from Hive Router 0.2.19,
 * which graphql-orm-router pins (`pipeline/error.rs`, `http_utils/body.rs`, and graphql-tools 0.5.8's validation rule names,
 * which Hive sends as the code), and from graphql-orm-router's hooks (`server.rs`: `UNAUTHENTICATED`, `FORBIDDEN`,
 * `OPERATION_LIMIT_EXCEEDED`, `INTROSPECTION_DISABLED`, `SUBSCRIPTIONS_NOT_SUPPORTED`, `MUTATION_NOT_ALLOWED_OVER_HTTP_GET`,
 * `REQUEST_TOO_LARGE`, `SUBSCRIPTION_ADMISSION_REQUIRED`, and `INPUT_VALIDATION_REQUIRED`, answered before any subgraph is
 * called). Hive's other request errors are ones `createHttpNetwork` doesn't cause, or come from its JWT and cost checks, which
 * graphql-orm-router replaces with its own; they stay unconfirmed, for size. So do `GATEWAY_TIMEOUT`, whose timer covers
 * execution, and every other code, such as `PLAN_EXECUTION_FAILED`, which may follow a commit.
 */
const PRE_EXECUTION_CODES: readonly string[] = (
  // Request body, parsing, variables and validation.
  "BAD_REQUEST PAYLOAD_TOO_LARGE_CONTENT_LENGTH PAYLOAD_TOO_LARGE_BODY_STREAM GRAPHQL_PARSE_FAILED OPERATION_RESOLUTION_FAILURE " +
  "BAD_USER_INPUT FieldsOnCorrectType FragmentsOnCompositeTypes KnownArgumentNames KnownDirectives " +
  "KnownFragmentNames KnownTypeNames LeafFieldSelections LoneAnonymousOperation NoFragmentsCycle NoUndefinedVariables " +
  "NoUnusedFragments NoUnusedVariables OverlappingFieldsCanBeMerged PossibleFragmentSpreads ProvidedRequiredArguments " +
  "SingleFieldSubscriptions UniqueArgumentNames UniqueDirectivesPerLocation UniqueFragmentNames UniqueInputFieldNames " +
  "UniqueOperationNames UniqueVariableNames ValuesOfCorrectType VariablesAreInputTypes VariablesInAllowedPosition " +
  // Authorization plus shared pre-execution router codes.
  "UNAUTHORIZED_FIELD_OR_TYPE " + ERROR_CODE_GROUPS.map((entry) => entry[1]).join(" ")
).split(" ")

/** What counts as evidence of a write's outcome beyond what the client reads by default. Internal; see `MutateOptions`. */
export interface WriteEvidence {
  readonly confirm?: ((data: Record<string, unknown>) => boolean) | undefined
  readonly refusedCodes?: readonly string[] | undefined
  /** The response keys of the root fields the operation selects, or null when they can't be listed. */
  readonly roots?: readonly string[] | null | undefined
  readonly withoutData?: "by-code" | "refused"
}

/** Root response keys from the operation's own selections, never from the response. Null for a root fragment spread. */
export function rootKeys(selections: readonly Selection[]): string[] | null {
  const keys: string[] = []
  for (const s of selections) {
    if (s.kind === "spread") return null
    if (s.kind === "inline") {
      const inner = rootKeys(s.selections)
      if (!inner) return null
      keys.push(...inner)
    } else if (s.responseKey !== "__typename") keys.push(s.responseKey)
  }
  return keys
}

/**
 * Conservative: null data, HTTP status and free-form error messages prove no write outcome. A response with no `data` key
 * is refused only when every error's code says execution never started: a router can answer an execution failure, after a
 * subgraph committed, without `data` too. One with no `data` key and no errors (`{}`) is unconfirmed.
 */
export function writeStatus(response: GraphQLResponse, evidence: WriteEvidence = {}): WriteStatus {
  const withoutData = !("data" in response)
  if (withoutData && evidence.withoutData === "refused") return "refused"
  const errors = response.errors ?? []
  if (errors.length) {
    const first = errors[0]!.extensions?.outcome
    if (!errors.every((e) => e.extensions?.outcome === first)) return "unconfirmed"
    if (first !== undefined) return first === "committed" ? "confirmed" : first === "refused" || first === "failed" ? first : "unconfirmed"
    const refused = evidence.refusedCodes ?? []
    const data = response.data
    const roots = evidence.roots
    // What the server says about the outcome wins over any code. With data, null propagation can erase a root that committed,
    // and roots run in order, so every selected root must be null with its own error at its own path, and no error may be
    // deeper than a root.
    return errors.every(({ extensions, path }) => {
      const code = extensions?.code
      return typeof code === "string" && (withoutData
        ? refused.includes(code) || PRE_EXECUTION_CODES.includes(code)
        : refused.includes(code) && path?.length === 1)
    }) && (withoutData || !!roots?.length && roots.every((root) => (data === null || data?.[root] === null) &&
      errors.some((e) => e.path?.[0] === root))) ? "refused" : "unconfirmed"
  }
  if (evidence.confirm && response.data) {
    try { return evidence.confirm(response.data) === true ? "confirmed" : "unconfirmed" }
    catch { return "unconfirmed" }
  }
  const roots = Object.values(response.data ?? {}).filter((v) => v !== "Mutation")
  return roots.length && roots.every((v) => isObj(v) && (v.Success ?? v.success) === true)
    ? "confirmed" : "unconfirmed"
}
