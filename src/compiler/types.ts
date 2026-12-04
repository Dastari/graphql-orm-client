import type { DocumentNode, FragmentDefinitionNode, GraphQLSchema, OperationDefinitionNode } from "graphql"
import type {
  FragmentArtifact,
  LiveArtifact,
  OperationArtifact,
  PagedSpec,
} from "../artifact.js"
import type { LifetimePolicy } from "../store/lifetime.js"

/** Severity of a project policy diagnostic. */
export type StrictLevel = "error" | "warn" | "off"

/** Lifetime encoding declared by graphql-orm's `GraphqlClientMetadata` v1 (`#670`). */
export type ClientMetadataLifetimeEncoding =
  | "rfc3339_utc"
  | "unix_seconds"
  | "unix_milliseconds"
  | "sqlite_utc_text"

/** Stream capability metadata emitted per entity in `GraphqlClientMetadata` v1 (`#340`). */
export interface ClientMetadataChangedStream {
  readonly root_field: string
  readonly carried_fields: readonly string[]
  readonly identity_carried: boolean
  readonly started_signal: boolean
  readonly replay?: boolean | Readonly<Record<string, unknown>> | null
}

/** Lifetime policy metadata emitted per entity in `GraphqlClientMetadata` v1 (`#670`). */
export interface ClientMetadataLifetime {
  readonly field: string
  readonly encoding: ClientMetadataLifetimeEncoding
}

/** Relationship batchability metadata emitted per entity in `GraphqlClientMetadata` v1 (`#672`). */
export type ClientMetadataKeyMapping =
  | {
      readonly mode: "batchable"
      readonly source_fields: readonly string[]
      readonly target_fields: readonly string[]
      readonly target_filterable: boolean
    }
  | { readonly mode: "not_batchable"; readonly reason?: string }
  | { readonly mode: "no_exposed_key" }

export interface ClientMetadataRelationship {
  readonly field_name: string
  readonly target: string
  readonly key_mapping: ClientMetadataKeyMapping
}

export interface ClientMetadataEntity {
  readonly entity_name: string
  readonly changed_stream?: ClientMetadataChangedStream | null
  readonly lifetime?: ClientMetadataLifetime | null
  readonly relationships?: readonly ClientMetadataRelationship[]
}

/** Opt-in `GraphqlClientMetadata` v1 document exported by graphql-orm. */
export interface GraphqlClientMetadata {
  readonly version: 1
  readonly entities: readonly ClientMetadataEntity[]
}

export interface CompileOptions {
  /** Live fragments remain explicit by default. Default mode is opt-in, optionally by source path. */
  readonly live?: "explicit" | "default" | { readonly default: readonly string[] }
  /** Policy severities; each rule defaults to error. */
  readonly strict?: Partial<Record<"liveWithoutStream" | "pollWithoutReason" | "rawSubscriptions" | "queryOwnership", StrictLevel>> & {
    /**
     * A fragment on a keyed type with a `Changed` stream that isn't live, and so won't update on screen. Default `warn`: it's easy to miss, and
     * nothing says so at run time. `@live(enabled: false)` on a fragment says it's meant.
     */
    readonly fragmentNotLive?: StrictLevel
  }
  /** Query document owners, relative to the config directory; absent disables ownership checks. */
  readonly queryOwners?: readonly string[]
  /** Paths allowed to declare raw subscriptions; absent disables this check. */
  readonly subscriptionPaths?: readonly string[]
  /** Source text to all declaring files, relative to the config directory. CLI supplies this. */
  readonly documentPaths?: Readonly<Record<string, readonly string[]>>
  /**
   * How `@skip` and `@include` on fields, spreads and inline fragments compile. Default `"evaluate"`: readers and
   * normalisation evaluate them with the operation's variables, generated types make the selection optional, and streams
   * leave out a field that live fragments select only conditionally. `"reject"` fails the build on them, as 0.1.0-alpha.13
   * and earlier did by default. `"legacy"` is deprecated: it keeps the directive on the wire only, so a skipped field reads
   * as missing and its type is required, as before; it warns at each build.
   */
  readonly conditionalDirectives?: "evaluate" | "reject" | "legacy"

  /** Stream projection; as-written preserves legacy fragment spreading. */
  readonly liveSelection?: "full" | "as-written"
  /** Reports fields omitted from generated stream projections. */
  readonly onWarning?: (message: string) => void
  /**
   * Key fields per type, in primary-key order. `null` marks a type without a key (its records
   * are stored inside their parent). Types not listed use `<Type>KeyInput` field order, else `Id` when present.
   */
  readonly keys?: Readonly<Record<string, readonly string[] | null>>
  /** Explicit expiry field and representation; no fields are inferred by name. */
  readonly lifetimes?: Readonly<Record<string, LifetimePolicy>>
  /**
   * Optional `GraphqlClientMetadata` v1 document(s) emitted by graphql-orm. Restricts live stream
   * projections to `carried_fields`, populates default `lifetimes`, and validates/derives `@batch` relations.
   */
  readonly clientMetadata?: GraphqlClientMetadata | readonly GraphqlClientMetadata[]
  /**
   * The record-version field per type. A write carrying an older version never replaces a newer
   * stored record. Types not listed use graphql-orm's `RecordVersion` when they have it, and the
   * compiler selects it; `null` turns that off for a type, and the last write to arrive wins.
   *
   * A field named on its own must be `Int` or `Float`; anything else fails generation, naming the
   * type and field. `{ field, compare }` declares how its values compare: `"number"` for a custom
   * scalar sent as a JSON number, `"decimal"` for a decimal integer sent as a string, compared
   * exactly as a big integer, past 2^53 too. Under `"decimal"` a JSON number is compared only up to
   * 2^53. A value that can't be compared that way (absent, not a decimal integer, or a number past
   * 2^53) is written: the last write to arrive wins.
   */
  readonly versions?: Readonly<Record<string, string | VersionPolicy | null>>
  /**
   * Whether the key, `NodeId` and version fields the compiler adds to a selection are read into query and fragment data.
   * Default `"selected"`: they're sent and stored, but data holds them only where the document selects them itself, so a
   * version that advances behind a fragment doesn't change the data of the query that spreads it. `"always"` reads them
   * everywhere, as 0.1.0-alpha.12 and earlier did. Either way the operation text and what's stored are the same.
   */
  readonly identityFields?: "selected" | "always"
  /** The generated subscription field for a type. Default `${typename}Changed`. */
  readonly liveField?: (typename: string) => string
  /** Connection field names, when they differ from graphql-orm's PascalCase defaults. */
  readonly connection?: Partial<Omit<import("../artifact.js").ConnectionSpec, "key">>
  /** `@paged` field names, when they differ from graphql-orm's `PageInput` and `PageInfo`. */
  readonly paged?: Partial<Omit<PagedSpec, "path" | "variable">>
}

/** A version field with a declared comparison (see `CompileOptions.versions`). */
export interface VersionPolicy {
  readonly field: string
  readonly compare: "number" | "decimal"
}

export interface CompileResult {
  // Runtime-compiled artifacts carry no static types; generated code supplies them.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly operations: Readonly<Record<string, OperationArtifact<any, any>>>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly fragments: Readonly<Record<string, FragmentArtifact<any, string>>>
  /** Live subscriptions per type with live fragments (explicit or enabled by the live setting). */
  readonly live: Readonly<Record<string, LiveArtifact>>
  /** Types with live fragments but no usable `Changed` subscription; they need polling. */
  readonly liveUnavailable: readonly string[]
  /**
   * Live fragments with no `@live` directive, which are live through the `live` setting. The doctor reports a type
   * whose streamless fragments are all implicit, or declare `@poll(reason)`, as polling by design. Absent in a result
   * built before this field existed, which the doctor reads as no implicit fragments.
   */
  readonly implicitLive?: readonly string[]
  /** What each `live: { default: [...] }` pattern covered, in pattern order. Absent under any other live setting. */
  readonly liveAreas?: readonly LiveAreaReport[]
}

/**
 * The fragments one `live.default` pattern covers: those written in a file the pattern matches.
 * Every fragment it covers is in exactly one of the outcome lists. Names are sorted.
 */
export interface LiveAreaReport {
  readonly pattern: string
  /** Matched files that define at least one fragment, relative to the config directory. */
  readonly files: readonly string[]
  readonly fragments: readonly string[]
  /** Made live by the pattern, with a usable `Changed` stream. */
  readonly newlyLive: readonly string[]
  /** Marked `@live` already, so the pattern changed nothing. */
  readonly alreadyLive: readonly string[]
  /** Marked `@live(enabled: false)`. */
  readonly optedOut: readonly string[]
  /** On an object type without a key (configured `null`, or none found), so not live. */
  readonly keyless: readonly string[]
  /** Made live by the pattern, but the type has no usable `Changed` stream: its holders poll. */
  readonly withoutStream: readonly string[]
  /** On an interface or union, which needs an explicit `@live`. */
  readonly abstract: readonly string[]
}

export class CompileError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`GraphQL documents failed to compile:\n${problems.join("\n")}`)
    this.name = "CompileError"
  }
}

export const NODE_ID = "NodeId"
export const RECORD_VERSION = "RecordVersion"

export const CLIENT_DIRECTIVE_NAMES = new Set([
  "live",
  "follows",
  "poll",
  "connection",
  "refetchable",
  "paged",
  "sensitive",
  "batch",
  "argumentDefinitions",
  "arguments",
])

/** graphql-orm's connection and keyset field names. */
export const DEFAULT_CONNECTION = {
  paging: ["Page"],
  edges: "Edges",
  node: "Node",
  cursor: "Cursor",
  pageInfo: "PageInfo",
  endCursor: "EndCursor",
  hasNextPage: "HasNextPage",
  after: "after",
} as const

/** graphql-orm's offset `PageInput` and `PageInfo` field names, for `@paged`. */
export const DEFAULT_PAGED = {
  limit: "Limit",
  offset: "Offset",
  totalCount: "TotalCount",
  hasPreviousPage: "HasPreviousPage",
} as const

export type PagedNames = { readonly [K in keyof Omit<PagedSpec, "path" | "variable">]: string }

/**
 * `streamProjection`: a generated stream's selection, which carries no `NodeId` or added version.
 * `readSelection`: the selection data is read through, which leaves out the identity fields the document didn't select.
 */
export type ProjectionOptions = CompileOptions & { readonly streamProjection?: boolean; readonly readSelection?: boolean }

/** A Boolean variable's default, or "conflict" when the operations spreading a fragment declare different ones. */
export type ConditionDefault = { readonly value: boolean | "conflict"; readonly operations: readonly string[] }

/** The fragment whose selections are being converted, when it declares arguments: a variable of one of those names is its own. */
export type Locals = { readonly fragment: string; readonly names: ReadonlySet<string> } | undefined

/** What `convert` needs to compile `@skip`/`@include`: the defaults of the variables, and where they are, for errors. */
export type ConvertOptions = CompileOptions & {
  readonly conditionScope?: string
  readonly conditionDefaults?: ReadonlyMap<string, ConditionDefault>
  readonly locals?: Locals
}

/** Callback for compiling a generated live, refetch, or batch operation without circular module imports. */
export type NestedCompiler = (
  schema: GraphQLSchema,
  sources: readonly (string | DocumentNode)[],
  options: CompileOptions
) => CompileResult

export type StrictRule = keyof NonNullable<CompileOptions["strict"]>
export type PolicyReporter = (rule: StrictRule, node: FragmentDefinitionNode | OperationDefinitionNode, message: string) => void

/** Match a config-relative POSIX path using *, ** and ? globs (no brace or extglob syntax). */
export function matchesPath(path: string, glob: string): boolean {
  const pattern = glob.replaceAll("\\", "/").replace(/^\.\//, "")
  let expression = ""
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!
    if (c === "*" && pattern[i + 1] === "*") {
      i++
      if (pattern[i + 1] === "/") { i++; expression += "(?:.*/)?" }
      else expression += ".*"
    } else if (c === "*") expression += "[^/]*"
    else if (c === "?") expression += "[^/]"
    else expression += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  }
  return new RegExp(`^${expression}$`).test(path.replaceAll("\\", "/").replace(/^\.\//, ""))
}
