import type { LiveArtifact } from "../artifact.js"
import { DEFAULT_REFUSAL_BACKOFF_MS, type LiveEndReason, type LiveOptions } from "./types.js"

export const REPLAY_RESET = "SUBSCRIPTION_REPLAY_RESET"

const END_REASONS: Readonly<Record<string, LiveEndReason>> = {
  SUBSCRIPTION_CONTINUITY_LOST: "lost",
  SUBSCRIPTION_SOURCE_CLOSED: "lost",
  [REPLAY_RESET]: "lost",
  SUBSCRIPTION_SCHEMA_RELOAD: "reload",
  SERVICE_UNAVAILABLE: "unavailable",
  SUBGRAPH_UNAVAILABLE: "unavailable",
  SUBSCRIPTION_LIMIT_EXCEEDED: "unavailable",
}

export const isSelectionRefusal = (code: string | null): boolean => code === "INVALID_INPUT" || code === "SUBSCRIPTION_SELECTION_UNSUPPORTED"

export type GraphQLErrors = readonly { readonly message: string; readonly extensions?: Readonly<Record<string, unknown>> }[]

export function graphQLErrorsOf(failure: unknown): GraphQLErrors | null {
  const list = Array.isArray(failure) ? failure : (failure as { errors?: unknown } | null)?.errors
  return Array.isArray(list) && list.length > 0 && list.every((e) => typeof e === "object" && e !== null && typeof (e as { message?: unknown }).message === "string")
    ? (list as GraphQLErrors)
    : null
}

export function firstCode(errors: GraphQLErrors | null): string | null {
  const code = errors?.find((error) => error.extensions?.code !== undefined)?.extensions?.code
  return code === undefined ? null : String(code)
}

export function authenticationCode(failure: unknown): string | null {
  const code = Array.isArray(failure) ? null : (failure as { code?: unknown } | null)?.code
  return code === 4401 || code === 4403 ? String(code) : null
}

export function reasonFor(errors: GraphQLErrors | null, delivered: boolean): LiveEndReason {
  if (!errors) return "transport"
  const found = errors.map((error) => END_REASONS[String(error.extensions?.code)])
  return (["lost", "reload", "unavailable"] as const).find((target) => found.includes(target)) ?? (delivered ? "errored" : "refused")
}

export function refusalIdentity(artifact: LiveArtifact, key: string): string {
  return artifact.mode === "key" && key !== "all" ? `${artifact.typename}\0${key}` : artifact.typename
}

export function refusalBackoffMs(options: LiveOptions, typename: string): number {
  const config = options.refusalBackoff ?? true
  const value = config === true ? DEFAULT_REFUSAL_BACKOFF_MS : config ? config.types?.[typename] ?? config.ms : 0
  return value === true ? DEFAULT_REFUSAL_BACKOFF_MS : typeof value === "number" && value > 0 ? value : 0
}

export function restartMaxMs(options: LiveOptions): number {
  return (typeof options.restart === "object" ? options.restart.maxMs : undefined) ?? 60_000
}

export function restartDelayMs(options: LiveOptions, attempts: number): number {
  if (!attempts || options.restart === false) return Math.random() * (options.resyncJitterMs ?? 1000)
  const minMs = (typeof options.restart === "object" ? options.restart.minMs : undefined) ?? 1000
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
