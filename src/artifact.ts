/**
 * Compiled artifacts. The compiler produces them from GraphQL documents at build time; the runtime
 * never parses GraphQL. They are plain JSON so a codegen step can write them to disk.
 */

/** A field argument: a literal value or a reference to an operation variable. */
export type ArgumentSpec =
  | { readonly kind: "literal"; readonly name: string; readonly value: unknown }
  | { readonly kind: "variable"; readonly name: string; readonly variable: string }
  | { readonly kind: "object"; readonly name: string; readonly fields: readonly ArgumentSpec[] }
  | { readonly kind: "list"; readonly name: string; readonly items: readonly ArgumentSpec[] }

/**
 * A `@skip` or `@include` on a selection. `if` is a literal, or an operation variable with the default the operations
 * declare for it (absent when they declare none). A selection applies when no `@skip` holds and every `@include` does.
 *
 * `anyOf` is on a link the compiler merged from several selections of one response key, each under its own conditions:
 * it holds when any of those lists does.
 */
export type SelectionCondition =
  | { readonly directive: "skip" | "include"; readonly if: boolean | { readonly variable: string; readonly default?: boolean } }
  | { readonly anyOf: readonly (readonly SelectionCondition[])[] }

export interface ScalarSelection {
  readonly kind: "scalar"
  readonly responseKey: string
  readonly fieldName: string
  readonly args: readonly ArgumentSpec[]
  /** The selection has `@skip` or `@include`, kept under `conditionalDirectives: "legacy"`: the response can leave it out. */
  readonly conditional?: true
  /** Its `@skip` and `@include`: it applies only when they hold for the operation's variables. */
  readonly conditions?: readonly SelectionCondition[]
}

/** A paginated list field marked `@connection`: its pages merge into one stored list. */
export interface ConnectionSpec {
  /** Distinguishes connections on the same field; part of the storage key. */
  readonly key: string
  /** Arguments that select a page; left out of the storage key so pages merge. */
  readonly paging: readonly string[]
  readonly edges: string
  readonly node: string
  readonly cursor: string
  readonly pageInfo: string
  readonly endCursor: string
  readonly hasNextPage: string
  /** Schema field accepting the requested page size. Absent in legacy artifacts. */
  readonly limit?: string
  /** The field of the paging argument that carries the cursor to continue after. */
  readonly after: string
  /**
   * Set when the paging argument is graphql-orm's offset `PageInput`: the field that carries the
   * offset. `loadMore` then continues at the number of rows loaded, not after a cursor.
   */
  readonly offset?: string
}

/**
 * A list field marked `@paged`: shown one page at a time. Each page is stored under its own
 * arguments; the client sets the page variable's limit and offset from a page index and size.
 */
export interface PagedSpec {
  /** Response keys from the operation's data to the paged field. */
  readonly path: readonly string[]
  /** The operation variable that holds the page input (`$Page`). */
  readonly variable: string
  /** Page-input fields for the page size and the offset (`Limit`, `Offset`). */
  readonly limit: string
  readonly offset: string
  readonly edges: string
  readonly pageInfo: string
  readonly totalCount: string
  readonly hasNextPage: string
  /** Null when the schema's page info has no such field. */
  readonly hasPreviousPage: string | null
}

/** State of an explicitly batched relation. Missing includes unreadable records. */
export type RelationState<T> =
  | { readonly status: "pending" }
  | { readonly status: "ready"; readonly data: T }
  | { readonly status: "missing" }
  | { readonly status: "error"; readonly error: unknown }

/** Compiler-validated, single-key relation lookup. */
export interface BatchSpec {
  readonly foreignKey: string
  readonly key: string
  readonly operation: OperationArtifact
  readonly limit: number
}

export interface LinkSelection {
  readonly kind: "link"
  readonly responseKey: string
  readonly fieldName: string
  readonly args: readonly ArgumentSpec[]
  readonly plural: boolean
  /** Concrete types the field can return. */
  readonly types: readonly string[]
  readonly selections: readonly Selection[]
  readonly batch?: BatchSpec
  /** Selected node response key on schema-derived connection edges, for deleted-node omission. */
  readonly listNode?: string
  readonly connection?: ConnectionSpec
  /** The selection has `@skip` or `@include`, kept under `conditionalDirectives: "legacy"`: the response can leave it out. */
  readonly conditional?: true
  /** Its `@skip` and `@include`: it applies only when they hold for the operation's variables. */
  readonly conditions?: readonly SelectionCondition[]
}

export interface InlineFragmentSelection {
  readonly kind: "inline"
  /** null for an inline fragment without a type condition. */
  readonly typeCondition: string | null
  /** Concrete types the condition matches; null when there is no condition. */
  readonly possibleTypes: readonly string[] | null
  readonly selections: readonly Selection[]
  /** The selection has `@skip` or `@include`, kept under `conditionalDirectives: "legacy"`: the response can leave it out. */
  readonly conditional?: true
  /** Its `@skip` and `@include`: it applies only when they hold for the operation's variables. */
  readonly conditions?: readonly SelectionCondition[]
}

/**
 * One argument a fragment declares, at a spread of it. Its value is what the spread passes, resolved in the spreading scope;
 * else the default. Passing one of the spreading fragment's own arguments that has no value counts as not passing it. With
 * neither, the argument is unbound, and a field argument given it is left out, as for an unset variable.
 */
export interface FragmentArgumentSpec {
  readonly name: string
  /** What the spread passes with `@arguments`. */
  readonly value?: ArgumentSpec
  /** The declared default, as JSON. */
  readonly defaultValue?: unknown
}

/** A spread of another fragment. Readers return a masked reference; normalisers inline it. */
export interface FragmentSpreadSelection {
  readonly kind: "spread"
  readonly name: string
  readonly typeCondition: string
  readonly possibleTypes: readonly string[]
  /**
   * For a fragment that declares arguments (`@argumentDefinitions`): each one at this spread. The fragment is read with
   * their values; inside it, a variable naming one of them is `<Fragment>.<argument>`. Absent when the fragment declares none.
   */
  readonly arguments?: readonly FragmentArgumentSpec[]
  /** The selection has `@skip` or `@include`, kept under `conditionalDirectives: "legacy"`: the response can leave it out. */
  readonly conditional?: true
  /** Its `@skip` and `@include`: it applies only when they hold for the operation's variables. */
  readonly conditions?: readonly SelectionCondition[]
}

export type Selection =
  | ScalarSelection
  | LinkSelection
  | InlineFragmentSelection
  | FragmentSpreadSelection

/**
 * Type-only marker for masked fragment references: an object that a spread of fragment `N`
 * produced. Only `readFragment`, `useFragment` and `useFragmentList` read through it.
 */
export type FragmentRefs<N extends string> = {
  readonly " $fragmentRefs": { readonly [K in N]: true }
}

/**
 * The reference a fragment accepts: a typed fragment (literal name) requires a reference from a
 * spread of that fragment; an untyped artifact (`string` name) accepts any value.
 */
export type FragmentRefFor<N extends string> = string extends N ? unknown : FragmentRefs<N>

export interface FragmentArtifact<TData = unknown, TName extends string = string> {
  /** Type-only: the fragment's own data. */
  readonly " $data"?: TData
  /** Justification for deliberate polling of this fragment. */
  readonly pollReason?: string
  readonly kind: "fragment"
  readonly name: TName
  readonly typeCondition: string
  /** What `readFragment` and `useFragment` return: only this fragment's own fields. */
  readonly selections: readonly Selection[]
  /** Whether the fragment requests live coverage, explicitly or through the generator live setting. */
  readonly live: boolean
  /** For a `@refetchable` fragment: the query that reads it again by `NodeId`. */
  readonly refetch?: OperationArtifact
  /**
   * For a `@refetchable` fragment, where the schema has the router's `nodes(NodeIds)` lookup: the query that reads several of its
   * records in one request. `refetchFragment` calls made in one tick share it. Absent from earlier artifacts, which read one record a request.
   */
  readonly refetchNodes?: OperationArtifact
}

/**
 * Filter, sort, and aggregate argument metadata for one root list, connection, or aggregate field
 * on a query, used to skip automatic HTTP re-reads on `UPDATED` events when the event cannot
 * affect the query's result.
 */
export interface ListDependency {
  /** `Where`/`where` argument spec from the root field, when passed or defaulted in the schema. */
  readonly where?: ArgumentSpec
  /** `OrderBy`/`orderBy`/`Order`/`order` argument spec from the list field, when passed or defaulted. */
  readonly orderBy?: ArgumentSpec
  /** `GroupBy`/`groupBy` argument spec on an aggregate root, when passed or defaulted. */
  readonly groupBy?: ArgumentSpec
  /** `Metrics`/`metrics` argument spec on an aggregate root, when passed or defaulted. */
  readonly metrics?: ArgumentSpec
  /** Self-referential logical combinator keys on the `Where` input type (e.g. `And`, `Not`, `Or`). */
  readonly combinators?: readonly string[]
  /** Operation variable defaults for variables referenced in `where`, `orderBy`, `groupBy`, or `metrics`. */
  readonly defaults?: Readonly<Record<string, unknown>>
  /** `@skip`/`@include` conditions governing the root selection, when present. */
  readonly conditions?: readonly SelectionCondition[]
}

export interface OperationArtifact<TData = unknown, TVariables = Record<string, unknown>> {
  /** Plain result only: no normalisation, retention, fragment references or live delivery. */
  readonly sensitive?: true
  /** Type-only: the root's data and variables. */
  readonly " $types"?: { readonly data: TData; readonly variables: TVariables }
  /** Declared justification for explicit interval polling. Absent in older artifacts. */
  readonly pollReason?: string
  readonly kind: "query" | "mutation" | "subscription"
  readonly name: string
  /** The operation text with every fragment it uses, as sent to the server. */
  readonly text: string
  /** sha256 of `text`, hex; the persisted-operation identity. */
  readonly hash: string
  readonly rootType: string
  /** What the root reads: its own fields, with child fragments as masked references. */
  readonly selections: readonly Selection[]
  /** Every field the response contains, fragments inlined: what the normaliser walks. */
  readonly normalization: readonly Selection[]
  /** Types whose full stream omits fields selected by this query. Absent in legacy artifacts. */
  readonly liveReread?: readonly string[]
  /** Entity types shown in lists, including count-only connections and `@follows` targets. Absent in legacy artifacts. */
  readonly lists?: readonly string[]
  /**
   * Root list/connection filter and sort dependencies per type in `lists`, used to skip
   * automatic HTTP re-reads on in-place `UPDATED` events when no referenced field changed.
   * A type in `lists` absent here (`@follows` targets, aggregates, nested lists, lists with
   * custom arguments, or legacy artifacts) always re-reads on events.
   */
  readonly listDeps?: Readonly<Record<string, readonly ListDependency[]>>
  /** Entity types explicitly or automatically followed by `@follows` on this query. Absent when `@follows` is not used. */
  readonly follows?: readonly string[]
  /** Key fields per concrete type, in primary-key order. */
  readonly keys: Readonly<Record<string, readonly string[]>>
  /** Explicit lifetime policy selected by the generator. */
  readonly lifetimes?: Readonly<Record<string, import("./store/lifetime.js").LifetimePolicy>>
  /** Record-version field per type, where the type has one. */
  readonly versions: Readonly<Record<string, string>>
  /**
   * Types whose version is a decimal integer, compared as a big integer: exactly when sent as a string, and up to 2^53
   * when sent as a number. Versions of other
   * types are compared as numbers. Absent when no type declares it.
   */
  readonly versionCompare?: Readonly<Record<string, "decimal">>
  /** Fragments referenced anywhere in this operation, by name. */
  readonly fragments: Readonly<Record<string, FragmentArtifact>>
  /** The operation's `@paged` list field, when it has one. */
  readonly paged?: PagedSpec
}

/**
 * How a type's generated `<Type>Changed` subscription can be narrowed to the records on screen:
 * - `keys`: one subscription per type with a bounded `Keys` list;
 * - `key`: one subscription per record with `Key`;
 * - `unkeyed`: one subscription per type; the client ignores records it does not hold.
 */
export type LiveMode = "keys" | "key" | "unkeyed"

export interface LiveArtifact {
  readonly typename: string
  readonly mode: LiveMode
  /** The subscription field, e.g. `WidgetChanged`. */
  readonly field: string
  /** The payload field holding the changed entity. */
  readonly entityField: string
  /** The payload field holding CREATED / UPDATED / DELETED. */
  readonly actionField: string
  /**
   * The payload field holding DIRECT / PROPAGATED, where the service serves it. Absent in earlier artifacts, and then
   * a `DELETED` event always removes the record.
   */
  readonly changeKindField?: string
  /** The payload field holding a single-key deleted record id (`key_only_deletes`). */
  readonly idField?: string
  /** The payload field holding a composite-key deleted record key object (`key_only_deletes`). */
  readonly keyField?: string
  /** The payload field carrying the stream-started signal (`changed_started`). */
  readonly startedField?: string
  /** The subscription argument name carrying the replay resume cursor (`changed_replay`). */
  readonly afterArg?: string
  /** The payload field carrying the replay cursor (`changed_replay`). */
  readonly cursorField?: string
  /** The argument and variable name for keys (`Keys` or `Key`); null when unkeyed. */
  readonly keyArgument: string | null
  /** The key fields in primary-key order; composite keys are sent as input objects. */
  readonly keyFields: readonly string[]
  /** The field also works without a key: past the `key`-mode limit, use one stream of the type. */
  readonly keyOptional?: boolean
  /** The full subscription projection, or legacy fragment-spreading operation. */
  readonly operation: OperationArtifact
  /** Keys-only projection; absent in legacy artifacts. */
  readonly thinOperation?: OperationArtifact
  /** Fragments requiring holder re-reads even on full events. */
  readonly rereadFragments?: readonly string[]
}

export type Artifact = OperationArtifact | FragmentArtifact | LiveArtifact
