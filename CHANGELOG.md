# Changelog

## 0.1.0-alpha.17 (2026-12-08)

Install from the GitHub release archive:
`pnpm add https://github.com/Dastari/graphql-orm-client/releases/download/v0.1.0-alpha.17/graphql-orm-client-0.1.0-alpha.17.tgz`.

Regenerate (`graphql-orm-client generate`) to emit `listDeps` for grouped aggregate queries as well as lists/counts (`#127`). Existing `0.1.0-alpha.16` artifacts automatically gain primary-key exclusion and bounded unheld-event diffing on upgrade. No breaking changes; set `live: { listReread: "always" }` to restore unconditional re-reads globally.

### Improved: skip redundant HTTP list, count, and aggregate re-reads on unheld `UPDATED` events and non-matching primary-key filters

In `0.1.0-alpha.16`, `listDeps` skipped `UPDATED` re-reads only when the updated record was currently held by an open `@live` fragment, so count-only queries (0 held records), primary-key-filtered queries (`Where: { Id: { Eq: $id } }`), paginated lists (rows off page 1), and grouped aggregates still re-read over HTTP every `minRereadMs` on high-churn scalar heartbeats ([#127](https://github.com/Dastari/graphql-orm-client/issues/127)):

- **Primary-key `Where` exclusion:** when a site's resolved `Where` constrains the entity's primary key field(s) via `Eq`/`eq` or `InList`/`inList`/`In`/`in` (directly or under `And`/`Or`, including composite keys and count-only or aggregate queries), events whose key values cannot match skip the HTTP re-read immediately without needing a stored prior snapshot.
- **Bounded unheld shadow cache (`MAX_UNHELD_PER_TYPE = 2000`):** on active un-narrowed list streams, `LiveManager` maintains a bounded per-type LRU cache of last-seen carried scalar fields for unheld records (never written into `Store`, version-ordered, and cleared on stream close, non-replayed reconnect, restart, auth stop, or identity disposal). After an unheld record's first event on the stream (which still re-reads conservatively), repeated `UPDATED` heartbeats that leave all `Where`, `OrderBy`, `GroupBy`, and `Metrics` fields unchanged skip HTTP re-reads, while transitions in any referenced field trigger re-reads immediately.
- **Grouped aggregate `listDeps`:** root `*Aggregate` queries whose arguments are limited to `Where`/`where`, `GroupBy`/`groupBy`, explicit `Metrics`/`metrics`, and `GroupLimit`/`groupLimit` now emit `listDeps` (`groupBy` and `metrics`) so unchanged-field heartbeats skip HTTP re-reads while changes to any `Where`, `GroupBy`, or `Metrics.Field` column still trigger re-reads. Aggregates without explicit `Metrics` remain conservative and always re-read.

## 0.1.0-alpha.16 (2026-12-08)

Install from the GitHub release archive:
`pnpm add https://github.com/Dastari/graphql-orm-client/releases/download/v0.1.0-alpha.16/graphql-orm-client-0.1.0-alpha.16.tgz`.

Regenerate (`graphql-orm-client generate`) to emit `OperationArtifact.listDeps` so list and count queries skip redundant HTTP re-reads on in-place `UPDATED` events (`#125`). No breaking changes; set `live: { listReread: "always" }` to restore the 0.1.0-alpha.15 behaviour where every event for a list type triggers a re-read.

### Improved: skip automatic HTTP list/count re-reads on `UPDATED` events when no filter or sort field changed

Previously, any `Changed` event on a type held by a list or count query scheduled an automatic HTTP re-read every `minRereadMs` (2000 ms), even for in-place `UPDATED` events changing a scalar (such as a heartbeat timestamp) that wasn't referenced by `Where` or `OrderBy` ([#125](https://github.com/Dastari/graphql-orm-client/issues/125)).

- **Compiler (`OperationArtifact.listDeps`):** root list and connection fields whose arguments are limited to `Where`/`where`, `OrderBy`/`orderBy`/`Order`/`order`, and paging inputs now record their argument specs, `Where` logical combinators (`And`/`Or`/`Not` or camelCase), variable/schema defaults, and `@skip`/`@include` conditions. Aggregates, nested lists, `@follows` targets, and lists with custom arguments omit `listDeps` and continue to re-read unconditionally.
- **Runtime (`live.listReread`, default `"affected"`):** on a non-propagated, full `UPDATED` event for an already-stored held record (not restored from persistence and with no active optimistic layers), list and count queries skip the HTTP re-read when every active field referenced by their resolved `Where` and `OrderBy` arguments was carried in the event and unchanged since the query's last clean read (while the record still patches in-place in the store). `CREATED`, `DELETED`, `PROPAGATED` (including `PROPAGATED` `UPDATED`), thin, unheld, uncarried filter/sort fields, relation filters, local mutations changing a filtered field, and legacy artifacts without `listDeps` continue to re-read.
- **Per-query controls:** `watchQuery`, `loadQuery`, `useQuery`, and `usePagedQuery` now accept optional `minRereadMs` (shortest interval wins across shared handles) and `listReread: "affected" | "always"` (`"always"` wins across shared handles), and `LiveOptions` accepts `listReread: "affected" | "always"` (`"always"` restores the 0.1.0-alpha.15 behaviour globally).

## 0.1.0-alpha.15 (2026-12-07)

Install from the GitHub release archive:
`pnpm add https://github.com/Dastari/graphql-orm-client/releases/download/v0.1.0-alpha.15/graphql-orm-client-0.1.0-alpha.15.tgz`.

Regenerate (`graphql-orm-client generate`) to pick up trimmed runtime type imports (`#123`) and, where used, `@follows` artifacts (`#121`) or camelCase `<type>Changed` streams (`#123`). No breaking changes or migration steps.

### Fixed: generated modules no longer emit unused runtime type imports under `noUnusedLocals`

The generator used to import `FragmentArtifact`, `FragmentRefs`, `LiveArtifact`, `OperationArtifact`, and `RelationState` unconditionally, causing `TS6196` in TypeScript projects with `noUnusedLocals: true` when a document set didn't use `@batch`, fragments, or fragment spreads ([#123](https://github.com/Dastari/graphql-orm-client/issues/123)). It now imports only the runtime types referenced by the generated module.

Also included from [#123](https://github.com/Dastari/graphql-orm-client/issues/123): when neither `liveField` nor `clientMetadata` names a subscription field and `${Type}Changed` is absent from `Subscription`, the compiler now falls back to camelCase `${lcFirst(Type)}Changed` automatically for `@live`, `@follows`, and `strict.fragmentNotLive`.

Regenerate (`graphql-orm-client generate`) to get the trimmed import list.

### Added: `@follows` type-signal follow mode for key-less and derived queries

Queries over key-less view objects, custom count/summary resolvers, or derived projections can now declare `@follows(types: ["Ticket", "Vendor"])` — or bare `@follows` to automatically derive every reachable object type (including through key-less objects, count-only connections, and generated aggregates) that has a usable `Changed` stream ([#121](https://github.com/Dastari/graphql-orm-client/issues/121)):

- Shares one un-narrowed `<Type>Changed` stream per type across `@follows` queries and `@live` record/list holders, reusing the existing `LiveArtifact` when `@live` fragments exist and generating a minimal signal-only `LiveArtifact` (key fields, or `__typename` for a keyless type with a usable stream) when none do.
- Coalesces re-reads through `live.minRereadMs`, participates in `liveHealth()`, `changed_started`, `changed_replay`, `persistedManifest`, `doctor`, and `inspect()`, and falls back to polling under `live.listStreams: false` or required-key streams.
- Enforces `strict.liveWithoutStream` on streamless followed types unless `@poll(reason: "...")` is declared, and rejects `@sensitive @follows`.

No migration needed; queries without `@follows` compile to identical artifacts and hashes.

## 0.1.0-alpha.14 (2026-12-03)

Install from the GitHub release archive:
`pnpm add https://github.com/Dastari/graphql-orm-client/releases/download/v0.1.0-alpha.14/graphql-orm-client-0.1.0-alpha.14.tgz`.

This is the final feature alpha before stabilizing for `0.1.0-beta.1`. Most additions are opt-in and require no migration; regenerate (`graphql-orm-client generate`) to pick up conditional selections, duplicate-link merging, graphql 17 list-printing parity, and new `graphql-orm` 0.171–0.261 stream fields where the schema exposes them. In short:

- **Build & CLI:** `documents` entries that use globs or don't exist at all now fail instead of writing an empty module (`#108`). `@skip` and `@include` now evaluate by default (`conditionalDirectives: "reject"` restores the build error; `"legacy"` is deprecated and warns).
- **Types:** `ClassifiedError` gains `readonly reason: string | null` (test doubles constructing `ClassifiedError` literals directly need `reason: null`).
- **Tests:** `createTestClock().store` now carries `now` (`store: { ...clock.store, now: Date.now }` restores wall-clock expiry).
- **Deprecations:** See the [pre-1.0 deprecation schedule](docs/design.md#pre-10-deprecation-schedule) for legacy shims planned for removal in `0.1.0-beta.x`.

### Added: persisted documents manifest and persisted wire modes

`persistedManifest` in `graphql-orm-client.config.json` (or `GenerateOptions.persistedManifest`) emits a deterministic,
lexicographically sorted `{ "<64-hex-sha256>": "<exact operation text>" }` JSON file matching `graphql-orm-router`'s
persisted documents manifest format (graphql-orm#669, #676). It covers every wire operation the application can send:
queries, mutations, plain subscriptions, full and thin live subscriptions, `@refetchable` `node` and `nodes` queries,
and `@batch` relation queries. `graphql-orm-client generate --check` checks both the generated module and the manifest.
`buildPersistedManifest`, `formatPersistedManifest`, and `generateArtifacts` are exported from `graphql-orm-client/compiler`.

At run time, `createHttpNetwork`, `graphqlWsSubscribe`, and `graphqlWsTransport` accept `persisted: "documentId" | "apq"`
(`PersistedDocumentMode`): `"documentId"` sends `{ documentId: request.hash }` instead of `query`, and `"apq"` sends
`{ extensions: { persistedQuery: { version: 1, sha256Hash: request.hash } } }` (over `graphql-ws`, payloads include `query: ""`
for `graphql-ws` validation, which `graphql-orm-router` treats as absent). Omit `persisted` to keep sending full
operation text. No migration needed.

### Added: `clientMetadata` (`GraphqlClientMetadata` v1) support

`CompileOptions.clientMetadata`, `GenerateOptions.clientMetadata`, and `clientMetadata` in `graphql-orm-client.config.json`
(a JSON path or array of paths, watched by `generate --watch`) consume graphql-orm's build-time `GraphqlClientMetadata` v1
output (`schema_roots!(client_metadata: true)`, graphql-orm#340, #670, #672):

- `changed_stream`: uses `root_field` when `liveField` is not set, and restricts full live stream projections to
  `carried_fields` at build time so excluded fields trigger holder re-reads directly instead of hitting a runtime
  full→thin refusal.
- `lifetime`: populates default per-type `lifetimes` policies (`rfc3339_utc`, `unix_seconds`, `unix_milliseconds`,
  `sqlite_utc_text`); explicit `lifetimes` entries override metadata per type.
- `relationships`: validates `@batch` fields against `key_mapping` (failing the build on `not_batchable`, `no_exposed_key`,
  or `target_filterable: false`) and lets `@batch(root: "...")` omit `foreignKey` and `key` when the relationship has a
  single-field batchable, filterable mapping.

Nothing changes when `clientMetadata` is omitted.

### Added: live stream alignment with graphql-orm 0.171–0.261

- **`changed_started` (graphql-orm 0.172.0, #341):** when `<Type>Changed` exposes an optional `Boolean` `Started`/`started`
  argument and field, the compiler passes `Started: true` and selects `Started` (`LiveArtifact.startedField`). Receiving
  `{ Started: true }` moves `liveHealth()` immediately from `unconfirmed` to `live` without incrementing burst counters.
  `doctor` automatically adds `Started: true` / `Started` when the served schema supports it, confirming quiet streams
  immediately as `admitted`.
- **`SUBSCRIPTION_SELECTION_UNSUPPORTED` (graphql-orm 0.171.0, #342):** triggers full→thin stream fallback alongside
  `INVALID_INPUT`, maps to `selection-refused` in `liveHealth()`, and is probed for thin fallback and reported distinctly
  by `doctor`.
- **`key_only_deletes` (graphql-orm 0.187.0, #666):** when `<Type>Changed` carries `Id` (single-key) or `Key` (composite-key),
  the compiler selects it (`LiveArtifact.idField` / `keyField`) and `DELETED` events with `Entity: null` remove the record
  (or re-read holders on `ChangeKind: PROPAGATED`) without requiring `can_read_deleted_preimage`.
- **`changed_replay` (graphql-orm 0.221.0, #668):** when `<Type>Changed` exposes an optional `String` `After`/`after`
  argument and `Cursor`/`cursor` field (`LiveArtifact.afterArg` / `cursorField`) alongside `changed_started`, `LiveManager`
  tracks the latest cursor per active stream, resumes with `After` on reconnect/restart (skipping full refetch for types
  whose active streams all resumed), and on `SUBSCRIPTION_REPLAY_RESET` clears the stored cursor, restarts without `After`,
  and refetches affected holders.
- **`aggregate_source` (graphql-orm 0.172.0, #372):** the compiler reads `<Entity>AggregateResultRow.SourceEntity`
  (`sourceEntity`) directly to link generated aggregates to their live entity stream, keeping the unique input/connection
  fallback for older schemas.

Regenerate to pick up the new stream fields on schemas that expose them; existing generated modules continue to work.

### Added: `classifyMutationResult`, `ClassifiedError.reason`, `extensions.outcome: "committed"`, and 13 upstream error codes

- **`classifyMutationResult(result)`** (and `MutationResultLike`, exported from the main entry) classifies generated
  mutation result objects (`#[graphql_entity(mutation_error_codes)]`, graphql-orm 0.171.0, #385): returns `null` unless
  `Success`/`success` is `false`, then classifies strictly by `ErrorCode`/`errorCode` without parsing `Error`/`error` text.
- **`ClassifiedError.reason`:** exposes `extensions.reason` (such as `AUTHORIZED_PAGE_CURSOR_EXPIRED`), or `null`.
  Migration: any test double or consumer helper constructing a `ClassifiedError` literal directly now needs `reason: null`.
- **13 new upstream error codes** mapped in `classifyError` / `classifyErrors`: `SUBSCRIPTION_SELECTION_UNSUPPORTED`,
  `SUBSCRIPTIONS_NOT_SUPPORTED`, `MUTATION_NOT_ALLOWED_OVER_HTTP_GET`, `PERSISTED_DOCUMENT_NOT_FOUND`,
  `PERSISTED_DOCUMENT_ID_REQUIRED`, `PERSISTED_DOCUMENT_EXTRACTION_FAILED` (`invalid-input`);
  `SUBSCRIPTION_AUTHORIZATION_CHANGED` (`unauthenticated`); `STEP_UP_REQUIRED`, `INTROSPECTION_DISABLED` (`forbidden`);
  `REQUEST_TOO_LARGE` (`limit-exceeded`); `SUBSCRIPTION_REPLAY_RESET` (`unavailable`); `INPUT_VALIDATION_REQUIRED`,
  `SUBSCRIPTION_ADMISSION_REQUIRED` (`misconfigured`).
- **Write outcomes (`mutateOutcome` / `commitOutcome`):** `extensions.outcome: "committed"` now maps to `"confirmed"`
  (alongside `"refused"` and `"failed"`, graphql-orm#371 / router#764), camelCase `success: true` is accepted alongside
  `Success: true`, and `PRE_EXECUTION_CODES` adds `INTROSPECTION_DISABLED`, `SUBSCRIPTIONS_NOT_SUPPORTED`,
  `MUTATION_NOT_ALLOWED_OVER_HTTP_GET`, `REQUEST_TOO_LARGE`, `SUBSCRIPTION_ADMISSION_REQUIRED`, and
  `INPUT_VALIDATION_REQUIRED`. Note: on graphql-orm-router 0.20.0+, keep `maskSubgraphErrors` at its default `"all"` if
  relying on subgraph `extensions.outcome` (other modes strip it).

### Added: `onInterpretation` callback for server interpretation fingerprints

`createHttpNetwork({ ..., onInterpretation })` calls `onInterpretation(fingerprint)` on any HTTP response with a non-empty
`graphql-orm-interpretation` header, and `graphqlWsTransport(ws, { onInterpretation })` calls it on `connected` when
`connection_ack`'s payload carries a non-empty string `graphqlOrmInterpretation` (graphql-orm#671). No migration needed.

### Added: `unix-milliseconds` lifetime format and fractional seconds in `sqlite-utc`

`LifetimePolicy.format` now supports `"unix-milliseconds"` (number or decimal text) in addition to `"unix-seconds"`,
`"rfc3339"`, and `"sqlite-utc"`, and `"sqlite-utc"` accepts optional fractional seconds (graphql-orm#670). No migration needed.

### Changed: source maps, inspector hardening, conformance matrix, and pre-1.0 deprecation schedule

- Published `dist/` builds now emit `.js.map` source maps with inline TypeScript sources (`inlineSources: true`) for debugging.
- Hardened `graphql-orm-client/inspector` internal boundary detachment when multiple wrappers or disposal occur.
- Real-router conformance (`pnpm conformance`) now runs `graphql-orm-v0.261.0` (router `0.23.0`) in the matrix and adds
  real-router coverage for batched `nodes` refetch (`R42`), `4401` WebSocket auth close recovery (`#73`), and
  `CURSOR_INVALID` keyset restart (`R41`).
- Documented the [pre-1.0 deprecation schedule](docs/design.md#pre-10-deprecation-schedule) for legacy compatibility shims
  (`conditionalDirectives: "legacy"`, `liveSelection: "as-written"`, `identityFields: "always"`, `partialResults: "legacy"`,
  `serverSnapshot: "legacy"`, `writeWithoutData: "refused"`, and the `live.burstRead` default).

### Fixed: a `documents` entry that doesn't exist was skipped without a word

`documents` takes directories and files. An entry that didn't exist, such as a glob like `"src/**/*.ts"`, was skipped silently, so
`generate` wrote a module with no documents and `generate --check` accepted it
([#108](https://github.com/Dastari/graphql-orm-client/issues/108)). Now `generate`, `generate --check` and `doctor` fail with
exit 1, naming the entry, when an entry with a glob character doesn't exist or when no entry exists at all. A missing entry
next to others that exist prints a warning and is skipped, as before.

Migration: if generation now fails naming a `documents` entry, replace a glob with the directory it was meant to cover
(`"src/**/*.ts"` becomes `"src"`; `extensions` picks the file types), or remove an entry for a directory that's gone. The
module generated before was missing those documents.

### Fixed: graphql 17 printed a long list value over several lines

0.1.0-alpha.13 printed object values in operation text as graphql 16 does, but not list values: graphql 17 breaks a list longer
than 80 characters over several lines, without commas, where 16 keeps it on one line. An operation with a long list argument,
such as `Where: {And: [...]}`, got different text and a different hash on 17, so `generate --check` failed after moving to it
and a team on mixed versions disagreed ([#110](https://github.com/Dastari/graphql-orm-client/issues/110)). The compiler now
prints list values as graphql 16 does too, in operation text and in schema snapshot defaults.

Nothing changes on graphql 16. On graphql 17, run `graphql-orm-client generate` once; the output then matches what graphql 16
generates.

### Added: a development store inspector

`inspect(client)`, from the new `graphql-orm-client/inspector` entry point, shows in development the records in a client's store,
the queries holding each, the streams covering each, and why each query was read: `records()`, `queries()`, `streams()`,
`reads()` and `subscribe(listener)`. A read's cause is one of `liveHealth().reads`' causes, with `event` and `list` where an event
made the query read again. It never sees a response, so an `@sensitive` result or a `no-store` mutation result can't reach it,
and it drops everything when its client is disposed. It doesn't attach where `NODE_ENV` is `production`; import it behind a
development check so it isn't bundled. See "Store inspector" in `docs/design.md`.

Nothing changes for an application that doesn't import it: the main entry point is the same bytes.

### Added: `useSuspenseLoadedQuery`, a suspending read of a loader handle

`useSuspenseLoadedQuery(handle)` from `graphql-orm-client/react` reads a `client.loadQuery` handle and suspends until it
has data, so a route's `<Suspense>` fallback shows while the loader's read is in flight. It sends no request of its own,
StrictMode included. A first read that fails throws to the nearest error boundary; `await handle.refetch()` before
resetting the boundary. After the first data it doesn't suspend again for that handle; a new handle does, and keeps the
previous screen when set inside `startTransition`. Disposing the client re-renders a reader showing data at once, even
when the next client arrives in a transition, and it throws to its error boundary, so the old identity's data leaves the
page. A read still suspended stays suspended: it never shows data or throws under the next identity, and retains nothing.
On the server it throws, so React renders the fallback there and reports a recoverable error at hydration.
`LoadedQuery` gains `suspend()`, which the hook uses while it waits, and `waiting`, the promise it last returned. A pending
wait holds the handle open for up to twice `timeoutMs`, then closes it. Nothing changes for `useLoadedQuery`. No
migration.

### Added: `@skip` and `@include` are evaluated with the operation's variables

`@skip` and `@include` on fields, fragment spreads and inline fragments now compile by default
([#100](https://github.com/Dastari/graphql-orm-client/issues/100)). The directive stays in the operation text, and readers and
normalisation evaluate it with the operation's variables: a field the condition leaves out is absent from the data, not missing, and
causes no read. `missingFields` reports a field the condition keeps and the response leaves out. Generated types make a conditional
field optional, and type a conditional spread as maybe absent; narrow it with the new `hasFragment(fragment, ref)` before
`readFragment` or `useFragment`. A field `@live` fragments select only conditionally stays out of the stream (the generator warns
that the stream excludes it), and the fragments selecting it re-read their holders on an event with their own variables. A variable's
declared default applies when it's left out; operations that spread one fragment must give its variable the same default, or the
build fails naming them.

Nothing changes for a working application: until now these directives failed the build unless `conditionalDirectives: "legacy"` was set.

- **Without `conditionalDirectives`:** nothing to do. Documents that failed the build with `@skip` or `@include` now build. To keep
  that build error, set `conditionalDirectives: "reject"`.
- **With `conditionalDirectives: "legacy"`:** it still works as before (a skipped field reads as missing, its type is required, and
  the stream selects it), and it now warns at each build that it's deprecated and will be removed. To move off it: remove the
  setting and regenerate; fix what the type checker reports by handling each conditional field as possibly `undefined`, and wrapping
  each read through a conditional spread in `if (hasFragment(Fragment, ref))`. A fragment whose condition variable has different
  defaults in the operations that spread it fails the build: give it the same default in each, or none.
- **With any other `conditionalDirectives` value:** generation now fails with `conditionalDirectives must be "evaluate", "reject"
  or "legacy"`. An unknown value used to act as `"reject"`; set `"reject"` to keep that, or remove the setting.

### Fixed: a link selected twice under one parent read only its last selection

A link field selected more than once under one parent, such as `Vendor { Id } Vendor { Name }`, or once beside an inline fragment
without a type condition that selects it again, read as the last selection alone: fields and fragment references from the others
were absent from the data although the response and the store held them. The compiler now merges those selections into one link
in the read selections, so the data holds all of them; a part under `@skip`/`@include` keeps its condition inside the merged link.
The operation sent to the server is unchanged, and so are the artifacts of documents that select no link twice. Regenerate to get
the fix. Selections of one link in inline fragments that narrow an interface or union to different types are still read separately.

### Added: fragment arguments

A fragment can declare arguments with `@argumentDefinitions(size: {type: "Int!", defaultValue: 64})`, and a spread passes them
with `@arguments(size: 512)` or `@arguments(size: $Big)`, so one fragment can be spread twice in a query with different values
under two aliases. Each spread's reference reads the fragment with its own values, the store keeps each value under its own
arguments, and the generated types are the fragment's own, as for any fragment. The directives aren't sent: the operation text
has one copy of the fragment per argument set, named `<Fragment>_<hash>`, with the values written in. An argument with no value
and no default acts as an unset variable: a field argument given it is left out, so the schema's default applies. A passed
operation variable that isn't set gets the schema's default, not the fragment's. `generate` fails for a spread missing a
required argument (naming the fragment and the argument), an undeclared argument, a value or variable of the wrong type, a
fragment that spreads itself, and one fragment spread twice on one object with different arguments. A `@live` fragment with
arguments keeps its fields with arguments out of the stream and refreshes them through the holding query's re-read; under
`liveSelection: "as-written"` it fails generation. A `@refetchable` fragment can't declare arguments. See
[fragment arguments](docs/design.md#fragment-arguments-r28).

Migration: none. Documents that used these directives failed generation before. Documents without them compile to the same
text and hashes. `FragmentSpreadSelection` gains an optional `arguments`.

### Added: per-type freshness for `store-or-network` reads

`installFreshness(client, { staleMs: { Ticket: 60_000 } })`, from the new `graphql-orm-client/freshness` entry point, gives types a
period after which their stored records are read again ([#103](https://github.com/Dastari/graphql-orm-client/issues/103)). A
`store-or-network` read (`client.query`, `loadQuery`, a watched query when it opens) then answers from the store only while every
record it reaches with a setting, and every list that can hold one, was written whole by a response or an event within that period;
otherwise it reads, showing the stored data meanwhile. A write that carries fewer fields than the store holds for a record, such as a
polled summary, doesn't restart its age. A query field that answered null is asked again after the period. An optimistic write, a
write refused as older, a restore and a stream with no event don't make a record fresh. A lifetime field still expires a record.
Install it right after `createClient`, before any read.

Nothing changes without it, and types left out of `staleMs` read as before. The main bundle grows by 451 bytes (159 gzip) for the calls
into it.

### Changed: the test clock's `store` carries `now`

`createTestClock().store` now includes `now`, so a client built with `store: clock.store` evaluates lifetime expiry, and freshness
ages, on the test clock instead of `Date.now`. A test that already passed its own `now` is unaffected. What a test can notice:

- The clock starts at 1,000,000 ms, in January 1970. A lifetime value from a real date, such as `1_700_000_000` unix seconds, was in
  the past on `Date.now` and expired; on the test clock it is in the future and reads as valid. Give expiries relative to
  `clock.now()`, or start the clock at a real date: `createTestClock(Date.parse("2026-01-01"))`.
- The store's lifetime expiry timer is measured from the test clock too. An expiry at a real date is then decades away, so
  `clock.pending()` shows that timer capped at `{ ms: 2147483647, ... }` where it showed the real delay, or none for an expiry
  already past.

To keep the earlier behaviour, pass `store: { ...clock.store, now: Date.now }`.

### Fixed: a record could stay valid after its lifetime ran out

The store read the clock twice when it checked a record's lifetime: once for whether it had expired, and again for whether to
arm the timer for it. If the clock passed the expiry between the two, as it can when the timer fires a moment early, the record
was left valid with no timer, so its holders never saw it expire or read it again until something else wrote to the store. In a
local measurement with real timers, about one expiry in 2,500 did this. One reading now decides both. This intermittently failed the conformance suite's
lifetime scenario ([#109](https://github.com/Dastari/graphql-orm-client/issues/109)). Nothing to change in an application.

## 0.1.0-alpha.13 (2026-11-17)

Install from the GitHub release archive:
`pnpm add https://github.com/Dastari/graphql-orm-client/releases/download/v0.1.0-alpha.13/graphql-orm-client-0.1.0-alpha.13.tgz`.

Regenerate (`graphql-orm-client generate`), then fix what the type checker reports. A module generated earlier keeps working
as it did, apart from the runtime defaults below. Each entry further down has its own steps; in short:

- **After regenerating:** data holds `Id`, `NodeId` and `RecordVersion` only where the document selects them; select them where
  you read them, or set `identityFields: "always"`. A `versions` entry for a field that isn't `Int` or `Float` fails generation
  until it declares `compare`. Non-null input fields with a default become optional.
- **Runtime defaults that change:** queries have a 30-second read deadline (`reads: { deadlineMs: null }` on `createHttpNetwork`
  restores none); queries in `error` read again on the browser's `online` event (`reads: { refetchOnOnline: false }`); a socket
  closed with 4401 or 4403 stops live delivery until `client.reconnectLive()` (`live: { unauthenticated: "restart" }`); a saved
  snapshot older than 7 days isn't restored (`maxAgeMs: Infinity`), and snapshots from earlier releases are discarded once; a
  response that leaves out a selected field prints a development warning (`missingFields: "off"`); `refetchFragment` calls in
  one tick share a `nodes` request (`refetchBatch: false`).
- **CLI:** `doctor` and `schema pull` won't send a credential to a plain `http:` or `ws:` URL on another machine
  (`--allow-insecure-credentials`), and the doctor withholds server error text (`--server-messages`).
- `graphql` 17 is accepted as a peer, and `typescript` is an optional peer used only by the generator's document extraction.

### Added: `classifyError`, to tell one failure from another

`classifyError(error)` and `classifyErrors(error)` take a `QueryState.error`, what `mutate` or `commit` rejected with, or
`QueryState.errors`, and give each error a `kind`: `conflict`, `cursor-invalid`, `not-found`, `unauthenticated`, `forbidden`,
`unavailable`, `internal`, `network`, `cancelled` and the rest, with `unknown` for a code this version doesn't know. Each keeps the
code as sent, the path, graphql-orm's `correlationId` and `extensions.outcome`. Use it in place of matching message text.

`createHttpNetwork` now marks a request that got no response (a failed connection or a passed deadline), so `classifyError` reports
`network`. What it throws is unchanged. A custom network can do the same with `markNoResponse`.

### Changed: an event costs what it changed, not the length of the list showing it

One `Changed` event for one row used to read every query showing that row from top to bottom, twice: once for the query's
data and once to work out which records it holds live. On a 10,000-row list that was 25 ms an event. Now the store keeps a memo
for each large subscriber and reads only the written records and what's above them, and a query works out what it holds only
when rows arrive, leave or are relinked. Measured with the mock network, per event: 0.25 ms to 0.05 ms at 100 rows, 1.6 ms to
0.15 ms at 1,000, and 25 ms to 1.3 ms at 10,000
([#68](https://github.com/Dastari/graphql-orm-client/issues/68)).

No setting and no regeneration: results, notifications and ordering are the same. Three things to know:

- `Snapshot.seen` on a large subscription can now include records an earlier read reached and the latest didn't. Nothing in the
  package's documented API exposes it; code that reads `client.store` directly and treats `seen` as exact should call
  `store.lookup(selector)` for an exact set.
- `store.subscribe`'s callback gets a second argument, `{ structural }`: the records the batch created, replaced, removed or
  relinked.
- The memo uses about 300 bytes a row, and the main bundle grew by about 2 KB (0.8 KB gzipped).
### Fixed: a render React threw away left its query behind for good

`useQuery` calls `client.watchQuery` during render. When React discarded that render without running its effects (a suspended
sibling, an interrupted transition, StrictMode's extra render), the query stayed registered until the client was disposed, so a
page with changing variables, such as a search box, grew without bound. A query nobody has opened is now held only by its handles
and freed with them; handles for the same variables still share it
([#71](https://github.com/Dastari/graphql-orm-client/issues/71)). Nothing to change in applications.

### Added: a complete example

`docs/example.md` builds two related graphql-orm entities, their service, and a page that lists, adds and closes rows and stays
current, checked against graphql-orm 0.94.0.

### Changed: conformance runs against graphql-orm 0.170.0 and router 0.15.5

The real-server suite now runs on `graphql-orm-v0.90.1`, `v0.94.0`, `v0.126.0` (router 0.11.0) and `v0.170.0` (router 0.15.5)
([#56](https://github.com/Dastari/graphql-orm-client/issues/56), [#78](https://github.com/Dastari/graphql-orm-client/issues/78)).
The package's behaviour doesn't change. What the runs found, recorded in `docs/graphql-orm-contract.md`:

- From router 0.11.0, `schema pull` and the doctor need `"introspection": true` in the router's configuration; without it they
  exit 5.
- From router 0.8.3 a schema reload no longer sends `complete` after `error`, so Node clients need no `allowSynchronousEvents: false`.
- From router 0.9.0 a router that drops frames ends the streams with `SUBSCRIPTION_CONTINUITY_LOST`, and they restart and read.
  `live.burstRead` stays on by default, still needed for routers before 0.9.0.
- `node` for a missing row is null once an owner field is selected, so `refetchFragment` of a row deleted elsewhere removes it.

Nothing to change in applications.

### Added: graphql 17 as a peer

The `graphql` peer range is now `^16.9.0 || ^17.0.0`, so an application on graphql 17 no longer gets a peer warning or a second
copy of `graphql` ([#80](https://github.com/Dastari/graphql-orm-client/issues/80)). CI runs `pnpm check` and `pnpm build` with
both.

What you get from `generate` and `schema pull` is the same text with either version. graphql 17 prints an object value as
`{ a: 1 }` where 16 prints `{a: 1}`, and prints a schema default as written where 16 prints it coerced, with the input fields' own
defaults filled in. Left alone, that would have changed operation text and hashes, the persistence `schemaHash`, and the schema
snapshot and its `.sha256` whenever a project changed graphql version, so `generate --check` and `schema pull --check` would fail
for a team on mixed versions. The compiler and `schema pull` now print both as graphql 16 does. Nothing changes for a project on 16.

Moving an application to graphql 17:

1. Install graphql 17 and remove any override that held it at 16.
2. Run `graphql-orm-client generate --check` and `graphql-orm-client schema pull --check`; both should pass with no changes.
3. graphql 17 validates more of a schema than 16 did, for example argument and input field defaults. A router snapshot 16
   accepted can fail `generate` on 17; the message names the default to fix, and the fix belongs in the service's schema.
4. Validation messages from `generate` and `doctor` come from graphql and read differently on 17. Don't match on their text.

### Fixed: a keyless type with a `Changed` stream was skipped without a word

A type can have a usable `Changed` stream and still have no key, usually because the project set `keys: { Type: null }`. Its fragments
can't be live, and under `live: "default"`, an area pattern or `strict.fragmentNotLive` nothing said so. The compiler now reports each
such type once, naming its unmarked fragments and the configured identity, at the `strict.fragmentNotLive` level (`"warn"` unless set).
An explicit `@live` on one fails under `strict.liveWithoutStream` saying the identity is configured off, where it used to say the type
had no usable `Changed` stream ([#58](https://github.com/Dastari/graphql-orm-client/issues/58)).

No regeneration needed to keep working. On regenerating:

- If you set `strict.fragmentNotLive: "error"`, the build fails for these fragments. Mark each one `@live(enabled: false)` if it's meant
  to stay as it is, or remove the `keys` entry, or set `fragmentNotLive: "warn"` to get the earlier build back.
- A test matching the old `@live` error text ("no usable Changed stream") on such a type needs the new text.

### Added: a summary line per `live.default` pattern

`generate` prints one line per pattern in `live: { default: [...] }`, for example
`live.default "src/area/**": 3 files, 11 fragments: 4 newly live, 5 opted out, 1 keyless, 1 without a stream`, so a trial says what it
changed without a diff of the generated module. `compile(...).liveAreas` holds the same report with fragment names, and
`GenerateOptions.onSummary` receives the lines (default `console.log`)
([#59](https://github.com/Dastari/graphql-orm-client/issues/59)). Nothing prints under `"explicit"` or `"default"`. A script that reads
`graphql-orm-client generate`'s standard output under an area pattern sees these lines before `Wrote ...`.

### Fixed: a live fragment with an operation variable failed naming a generated operation

With the default stream projection, a `@live` fragment may select a field that takes an operation variable (`Label(Locale: $loc)`): the
stream leaves it out, and each query holding the record reads it again with its own variables. This already worked; it is now tested
and documented. Under `liveSelection: "as-written"`, whose stream spreads the fragment, it failed with `Variable "$loc" is not defined by
operation "LiveFoo"`, naming an operation nobody wrote. It now fails naming the fragment, the field and the variable, why (one stream
serves every holder), and the fixes: a literal argument, moving the field to a fragment that isn't live, `@live(enabled: false)`, or
leaving `"as-written"` ([#64](https://github.com/Dastari/graphql-orm-client/issues/64)). Nothing to change in applications.

### Fixed: generated input types required non-null fields that have a default

An input object field that is non-null with a default, such as `Limit: Int! = 50` or `Tags: [String!]! = []`, may be left out: the
server applies the default. The generated type made it required, so callers repeated server defaults. It is now optional and not
nullable (`readonly Limit?: number`), in nested inputs and lists of inputs as well, as a variable with a default already was
([#65](https://github.com/Dastari/graphql-orm-client/issues/65)).

Regenerate to get the new types. A module generated before keeps compiling and working; nothing changes at run time. After
regenerating, callers that pass these fields still compile and may drop them. Code that reads such a field from a value typed as the
generated input type now sees `number | undefined` and needs a fallback.

### Fixed: persistence copied and encoded the whole store on every flush, and kept doing so over budget

Each flush copied every record, serialised it and encoded the result again only to measure it. A store over `maxBytes`
paid that on every flush, deleted the saved snapshot each time and reported `PERSISTENCE_SIZE` each time
([#70](https://github.com/Dastari/graphql-orm-client/issues/70)). Now a flush serialises only the records written since
the last one and measures UTF-8 length without encoding. Over budget it reports `PERSISTENCE_SIZE` and deletes the
saved snapshot once, then saves nothing until the store fits, when it saves a complete snapshot again. Nothing partial
is saved. Nothing to change in applications. If you counted `PERSISTENCE_SIZE` diagnostics, expect one each time the
store goes over, not one per flush.

### Changed: a saved snapshot older than 7 days isn't restored

The persistence envelope now records `savedAt`, the time of its last write, and `persistClient` takes `maxAgeMs`
([#75](https://github.com/Dastari/graphql-orm-client/issues/75)). A snapshot older than that, by default 7 days, is
reported as `PERSISTENCE_EXPIRED`, deleted and not restored: the application starts as it would with nothing saved.
So is one saved more than a minute later than the device clock says it is now; the minute allows for a clock that
time synchronisation stepped back. A read-only window leaves it in place. The clock is
`Date.now` unless you pass `now`.

- To keep restoring a snapshot of any age, as before, pass `maxAgeMs: Infinity`.
- The envelope format is now 2. A snapshot saved by 0.1.0-alpha.12 or earlier is deleted on first load and not
  restored, as every release's snapshots already were (the envelope carries the package version).

### Changed: data holds the key, `NodeId` and version fields only where the document selects them

The compiler adds each record's key fields, `NodeId` and `RecordVersion` to every selection, so the store can identify and order
records. Until now they were also read into the data of every query and fragment, so a list's rows held `Id` and `RecordVersion`
although the document selected neither. A `Changed` event advances `RecordVersion`, so the data of every query showing a
versioned row changed on every event for it, and the component holding a list rendered again with a new `Edges` array even when
everything it shows is behind fragments
([#87](https://github.com/Dastari/graphql-orm-client/issues/87)).

Now they're still sent and stored, and a query or fragment reads them only where its own document selects them. The operation
text, what's stored, ordering, streams and refetches are unchanged; the generated types follow the data.

To move:

1. Regenerate (`graphql-orm-client generate`). Until you do, the old module keeps the old behaviour.
2. Fix what the type checker reports. Each error is a read of `Id`, `NodeId` or the version where the document doesn't select
   it, such as `key={Node.Id}` under `Node { ...Row }`. Select the field there (`Node { Id ...Row }`). A mutation result reads
   only what the mutation selects, too.
3. Code that reads data without the generated types (`any`, `JSON.stringify` of results, snapshot tests) won't be reported:
   search it for those fields.

`identityFields: "always"` in the generator config (or compile options) restores reading them everywhere, with no other change.
`readAll` still deduplicates rows that select no key.

### Changed: a version field that isn't a number fails generation

The store orders records by comparing versions as numbers. A `versions` entry naming a field that isn't `Int` or `Float`, such
as a `String` holding a 64-bit value, was never compared, so its type quietly had last-write-wins
([#74](https://github.com/Dastari/graphql-orm-client/issues/74)). Generation now fails with `versions.<Type>: <Type>.<field> is
<type>, not Int or Float`. It also fails when the field doesn't exist, or is a list, a Boolean or an object.

To move, give the entry the comparison it needs:

- `{ "field": "Revision", "compare": "decimal" }`: a decimal integer sent as a string, compared exactly as a big integer, past
  2^53 too. A JSON number is compared too, but only up to 2^53, where a number stops being exact. A value that can't be
  compared (not a decimal integer, or a number past 2^53) can't be ordered, and the last write to arrive wins.
- `{ "field": "Revision", "compare": "number" }`: a custom scalar sent as a JSON number.
- `null`: no ordering for the type, which is what it had.

Nothing changes for `RecordVersion` or a configured `Int` or `Float` field. A `versions` entry for a type the schema doesn't
have, which did nothing, now prints a generator warning; it still builds.

### Fixed: a server `NodeId` is checked against the record's type

The store used a response object's `NodeId` as its identity whenever it decoded, whatever type it named. It now uses it only
when it names the object's own `__typename`; otherwise the object is identified by its key fields, as a type without `NodeId`
is. graphql-orm always encodes the object's own type, so nothing changes for a response it serves.

### Changed: a write answered without `data` is refused only for pre-execution error codes

`mutateOutcome` and `commitOutcome` reported every response with no `data` key as `refused`. Hive Router, which graphql-orm-router
is built on, answers every pipeline error that way, including `PLAN_EXECUTION_FAILED` and `GATEWAY_TIMEOUT`, which can come after a
subgraph committed the write. Such a response is now `refused` only when every error's code is a known pre-execution failure
(parse, validation, variables, authentication, authorization, persisted document, request limits; the list is in
docs/design.md); otherwise it's `unconfirmed`, and `reconcile` runs
([#62](https://github.com/Dastari/graphql-orm-client/issues/62)). `mutate` and `commit` return and throw as before.

Migration: none needed for most applications. An application that treated `refused` as final now sees `unconfirmed` for a router
execution failure, a timeout, or an error with no code, and should show it as "may have happened". To keep the earlier rule, set
`createClient({ network, writeWithoutData: "refused" })`.

### Added: `confirm`, for writes whose mutation doesn't select `Success`

`mutateOutcome(CloseTicket, variables, { confirm: data => data.CloseTicket != null })`, for a hand-written command that returns the
changed entity (no `Success` or `Error` field) and raises an error when it doesn't commit, confirms a write by a rule the caller
names, in place of requiring `Success: true` on every root. Don't use a non-null root as the rule for a result that has its own
`Success` or `Error` field: it is non-null when the write failed too. It's asked only about a response with data and no errors, so partial errors stay
`unconfirmed`; `false` or a throw leaves it `unconfirmed`
([#60](https://github.com/Dastari/graphql-orm-client/issues/60)). `MutateOptions<T>` is exported for its type. Nothing changes
without it.

### Added: `refusedCodes`, so a known refusal skips the reconciliation read

`refusedCodes: ["NOT_FOUND", "CONFLICT"]` on `mutateOutcome` or `commitOutcome` reads a write as `refused`, with no `reconcile`,
when no error has an `extensions.outcome`, every error has one of those codes at the path of a root field (exactly one path
element), and every root field the operation selects is null with its own such error
([#61](https://github.com/Dastari/graphql-orm-client/issues/61)). Anything else stays `unconfirmed`: an error further down can null
a root, or all of `data`, after the root committed, and roots run in order, so an earlier root with no error may have committed
before a later one was refused. A pathless error counts for no root. On a response with no `data` key the codes add to the
pre-execution list. Nothing changes without it.

### Fixed: `useFragmentList` redid every row on every render

`useFragmentList` compared its references by the array's identity, so the documented `Edges.map(...)`, a new array each
render, unsubscribed and resubscribed every row and read each one twice on every render of the parent, and one row changing
read all of them again. It now compares rows by record, fragments, variables and store: a render with the same rows reads
nothing and changes no subscription, each row keeps its subscription while it stays in the list, and a change to one row reads
that row ([#69](https://github.com/Dastari/graphql-orm-client/issues/69)). A row from a client disposed with its identity is
read again and never subscribed, here and in `useFragment`, so it can't show the previous identity's data. The rows it returns
are otherwise the same. Nothing to change in applications.

### Changed: a socket closed for authentication waits for new credentials

When the server closed the socket with 4401 (the router's answer to a missing, invalid or expired bearer) or 4403, the live
layer took it for an outage and reconnected with back-off, with the same credentials, for as long as records were held. Now
every stream stops, every type holding records reports reason `unauthenticated` with `code` `"4401"` or `"4403"`, the queries
holding them poll (`polling.liveFallbackMs`), and nothing subscribes again on a timer
([#73](https://github.com/Dastari/graphql-orm-client/issues/73)). `graphqlWsTransport` sees a 4403 at the close event, before
graphql-ws retries it by itself, and stops those retries. An `UNAUTHENTICATED` error on one stream is unchanged: the router
sends it when the same connection will recover, and it stays a refusal of that stream.

- Added `client.reconnectLive()`: call it once the socket's credentials are renewed (for graphql-ws, once `connectionParams`
  returns them). The held types subscribe again and their queries read. A `connected` socket reported by `graphqlWsTransport`
  starts them again too, once per stop: a stop within a minute of such a resume waits for `reconnectLive()`. Disposing the
  client for a new identity clears the stop. `retryAt` is null while stopped, and a refusal window still running at resume
  applies as before.
- Added `LiveReason` and `LiveEndReason` `unauthenticated`, `LiveTypeStatus.unauthenticated`, and `closeCode` on a
  `LiveConnection` change. `createMockStreams().fail(event)` closes every open stream with a given close event.

Migration: an application that recovered by letting the client reconnect, with a `connectionParams` that fetches a fresh token
on every connect, either calls `client.reconnectLive()` after renewing the token, or sets `live: { unauthenticated: "restart" }`
for the previous behaviour. A custom `LiveConnection` can pass `closeCode` so a close is seen before its sinks fail. Code that
switches over `LiveReason` or `LiveEndReason` has one more case.

### Fixed: the doctor failed a type that polls by design

A type with no `Changed` stream whose live fragments all poll by design, because each declares `@poll(reason)` or is live
only through `live: "default"`, now reports `polling` and passes, with the reason or "implicit (live default)". It used to
report `missing` and fail the run, so turning on the live default failed a correct project's doctor
([#57](https://github.com/Dastari/graphql-orm-client/issues/57)). `missing` remains for an explicit `@live` with no declared
poll and for a stream the served schema lacks. `CompileResult.implicitLive` lists the fragments live through the setting.

If a script reads `--json` and switches on `verdict`, add `polling`.

### Changed: the doctor withholds server error text, and the CLI won't send a credential in clear text

- `doctor` reports each error's code and a fixed description, such as "the server refused the stream; its message is
  withheld", instead of the server's message, and a socket's close code without its reason. An introspection failure says
  "introspection unavailable or disabled (HTTP <status>)", and an introspection result graphql-js can't build says
  "the served introspection result isn't a usable schema". A code that isn't a plain name is left out.
  `--server-messages` restores the previous text.
- `doctor` and `schema pull` refuse, with exit 2, to send a credential (`--token-env`, `--header-env`) to an `http:` or `ws:`
  URL whose host isn't this machine. Only exactly `localhost`, a literal 127.0.0.0/8 address and `[::1]` are allowed;
  `localhost.` and `*.localhost` names can go to DNS, so they aren't.
  `--allow-insecure-credentials` sends it with a warning. `doctor --ws-url` now has to be a `ws:` or `wss:` URL without
  embedded credentials.

([#76](https://github.com/Dastari/graphql-orm-client/issues/76))

Migration: a CI job that runs either command with a credential against `http://<host>` on another machine, such as a
container network, now fails. Use `https:`, or add `--allow-insecure-credentials`. To see server messages in the doctor's
report again, add `--server-messages`.

### Added: `generate --watch`, and extraction that skips comments and strings when TypeScript is installed

`graphql-orm-client generate --watch` generates, then regenerates after a document, the schema snapshot or the config
changes, including a directory moved in or out. A failed run prints its error and the watch continues. It uses `node:fs`
and adds no dependency.

Fixed with it: generation found `graphql(` followed by a quote anywhere in a file, so a commented-out call was compiled and
could fail generation or add an operation nothing used. When the `typescript` package can be loaded (it is now an optional
peer dependency), each file is parsed with it, JSX for `.tsx` and `.jsx`, and a call in a comment, or inside the text of
another string, template or regular expression, is skipped ([#81](https://github.com/Dastari/graphql-orm-client/issues/81)).
Nothing else is dropped: a call whose place can't be told is kept with a warning naming the file and line, and a file
TypeScript can't parse, or a project without TypeScript, keeps every call, as before. Run `generate`: if the module
changes, it had an operation or fragment that was only in a comment or a string.

### Fixed: a refetch showed its data before its errors

A refetch wrote its response to the store, and the query's store watch published the new data with the previous response's
`errors` (usually none) before the query set the new ones. For a render or more, a partial response looked complete: under
`legacy` always, and under `partialResults: "preserve-errors"` whenever another field changed or an error had no path. A watched
query now takes its own response's data, errors and status in one state change
([#63](https://github.com/Dastari/graphql-orm-client/issues/63)). Nothing to change in applications; a workaround that treated
data as complete only at `status: "ready"` can stay or go.

### Added: a warning for a response that leaves out a selected field

A response missing a field the operation selects used to make the query `ready` with `undefined` in the typed data and nothing
logged. Now, outside production, the client warns once per operation and path, naming the operation, type, record and response key
([#66](https://github.com/Dastari/graphql-orm-client/issues/66)). `createClient({ missingFields: "error" })` reports it as an
error at that path in `errors` instead (code `RESPONSE_FIELD_MISSING`), and `"off"` says nothing. A null at a nullable field is
never reported.

Regenerate if you compile with `conditionalDirectives: "legacy"`: the compiler now marks `@skip`/`@include` selections, so a
field they leave out isn't reported. A module generated earlier skips the check for documents that use them.

### Added: `refetchQueries` by variables

`client.refetchQueries` and `mutate(..., { refetchQueries })` take `{ query, variables }` entries, where `variables` is a
predicate given each open instance's variables or an object whose fields must match, so only the instances showing the changed
records read again ([#67](https://github.com/Dastari/graphql-orm-client/issues/67)):
`client.refetchQueries([{ query: Detail, variables: (v) => changed.has(v.Id) }])`. Artifacts, names and `"active"` work as before.

### Changed: reads have a 30-second deadline; opt-in retry; queries in error read again when the browser is back online

- `createHttpNetwork` now gives each query a deadline of 30 seconds (`DEFAULT_READ_DEADLINE_MS`). A read with no response by then
  ends the query in `error`, classified `network`, where it used to stay `loading`. **To keep the old behaviour, pass
  `createHttpNetwork({ url, reads: { deadlineMs: null } })`**; to change the time, pass a number. Writes still have no deadline
  unless `writes.deadlineMs` is set. A read that needs longer than 30 seconds needs a larger `reads.deadlineMs`.
- A deadline that passes while the body is still arriving now fails as no response (`network`, retried with `reads.retry`), and the
  caller's abort at that point as `cancelled`. Both used to throw `HttpError(200)` without a byte limit, and an unmarked
  `AbortError` with one.
- `createClient({ reads: { retry: true } })` (or `{ retries, baseMs, maxMs, random }`) retries a watched query's read that failed
  before any response, up to 3 more times with back-off and jitter. Off unless set. A write is never retried. Closing the query,
  disposing the client or a newer read ends the wait.
- In a browser, open queries in `error` now read again on the window's `online` event. **To keep the old behaviour, pass
  `createClient({ reads: { refetchOnOnline: false } })`.**
- `liveHealth().reads` counts two new causes, `retry` and `online`, and `ReadCause` has the two new members. A `switch` over
  `ReadCause` with no `default` needs the two cases.

([#72](https://github.com/Dastari/graphql-orm-client/issues/72))

### Added: every `@connection` in a query, by its key

A query with two paginated lists can load more of either: `loadMore({ connection: "closed" })`, and `QueryState.connections`
has each list's `hasMore`, `loadingMore`, `listRefreshTruncated` and `restarts`, by key. A refresh reads every list's loaded range
again, each through its own paging variable ([#83](https://github.com/Dastari/graphql-orm-client/issues/83)). `loadMore()` and
`hasMore` are still the first list's. The top-level `loadingMore` and `listRefreshTruncated` are now true when any list is
loading or was cut short, which for a query with one list is what they were.

Two keyset lists sharing one paging variable sent one list's `after` cursor to both, so the other list was refused or appended
rows from the wrong place. `loadMore` now rejects for them with a message; give each list its own variable (`$OpenPage`,
`$ClosedPage`). Offset lists sharing a variable are unchanged: an offset reaches both, and lists of one page size load more
together. `WatchedQuery` has a new method, `restart`, so code that implements the interface itself (a hand-written test double)
needs one.

A response to `loadMore` that arrives with data and errors now puts its errors in `QueryState.errors`; before, they were dropped.
When those errors refuse the cursor (a list under a nullable parent, whose null would otherwise replace the list), the list starts
again as below, and nothing from that response is written.

### Added: a list whose cursor is refused starts again from its first page

When `loadMore`, or a refresh past its first request, gets `CURSOR_INVALID` back (graphql-orm 0.94.0, after a deploy moved the
list's sort keys, say) and no access error, the list reads its loaded rows again from its first page under the same stored list,
instead of failing every later `loadMore` with the same cursor ([#55](https://github.com/Dastari/graphql-orm-client/issues/55)).
Records keep their identities. It happens once per cursor, so a server that refuses every cursor still fails with its error.
`error` stays null, `connections[key].restarts` counts it, and `live.onDiagnostic` reports it once per list with the new reason
`cursor-restarted` (only in diagnostics; health never has it). `restart({ connection })` does the same on request.

This changes what an application sees after a refused cursor: a fresh list where it had an error. To keep the error, pass
`connections: { restartOn: [] }` to `createClient`. To restart on `INVALID_INPUT` too, pass
`connections: { restartOn: ["CURSOR_INVALID", "INVALID_INPUT"] }`. A workaround that changed the list's variables to get a new
stored list can go. An exhaustive `switch` on `LiveReason` needs a case for `cursor-restarted`.

### Added: `refetchFragment` calls in one tick share a `nodes(NodeIds)` request

Regenerate. Where the schema has the router's `nodes(NodeIds)`, a `@refetchable` fragment also gets `<queryName>Nodes`
(`fragment.refetchNodes`), and `refetchFragment` calls for that fragment made in the same tick go out as one request, in chunks of
100 ids ([#82](https://github.com/Dastari/graphql-orm-client/issues/82)). Each call still resolves with its own `found` and errors;
a missing entry removes only its record, and a failed request rejects each call and changes nothing. A tick with one call sends
the `node` query as before.

- Set `refetchBatch: { maxNodes }` to the router's bound if it isn't the default 100.
- Behind a persisted-operation allow-list, add the generated `...Nodes` operations, or pass `refetchBatch: false` for one `node`
  request per call, as before.
- Generation fails if an operation already has a fragment's batched name (`<queryName>Nodes`); rename one with
  `@refetchable(queryName: "...")`.

The main bundle grew by about 8 KB (2.5 KB gzipped) for the three changes above.

## 0.1.0-alpha.12 (2026-11-07)

Install from the GitHub release archive:
`pnpm add https://github.com/Dastari/graphql-orm-client/releases/download/v0.1.0-alpha.12/graphql-orm-client-0.1.0-alpha.12.tgz`.

No regeneration is needed. Regenerate to see the new `live.default` warning.

### Changed: disposing a client no longer deletes its saved data

`persistClient` used to delete an identity's saved data when its client was disposed. A pop-out window calling `dispose()` on close deleted what the main window had saved. Now:

- `persistence.clear()` deletes it, and stops the identity's other windows saving it. **If you use `persistClient`, call it on sign-out:** `void persistence.clear(); client.dispose()`. Without this the data stays on the device. An application with one window per identity can pass `deleteOnDispose: true` instead, which restores the earlier behaviour.
- `readOnly: true` makes a window restore and never write or delete. Use it for a pop-out. Otherwise the window's own smaller snapshot can replace the main window's, since the last write wins.

Applications that don't use `graphql-orm-client/persistence` aren't affected.

### Fixed: an undeclared `pollMs` threw in a production browser bundle

The check for production read `typeof process` first, which is `"undefined"` in a browser, and `process.env?.NODE_ENV`, which bundlers don't replace. So in a built page an undeclared `pollMs` threw and could blank the page. Now it reads `process.env.NODE_ENV` as bundlers write it:

- Where it's `production`, it warns and still polls, as documented.
- Where it's set to anything else, as in development and tests, it throws.
- Where the bundle doesn't define it, it warns: with nothing saying which environment it is, it doesn't crash the page. This used to throw. To get the error there, set `polling.undeclared: "error"`.
- **Changed:** `polling.undeclared: "error"` now throws in every environment, including production. It used to warn in production like the default. If you set it, set `"warn"` in production builds, or leave it unset.

`live.onDiagnostic`'s default, which stays quiet in production, now reads the same way, so a production browser bundle no longer logs live diagnostics to the console. Pass `live: { onDiagnostic: (d) => console.warn(d.message) }` to keep them.

### Changed: refreshing a keyset list costs one request, not one per loaded page

`refetch()`, polls and live re-reads of a regenerated keyset `@connection` used to read the loaded range a page at a time, so three loaded pages cost three requests on every poll. Now the first request asks for every loaded row, up to `live.maxRereadRows` (100), and later requests ask only for the rows still missing. Offset lists already did this. The rows read are the same: the loaded rows, plus the room on a partly filled last page, so a row created there still appears.

- `live.maxRereadPages` (10) now counts requests, not pages. A keyset list loaded past ten pages, which used to keep a possibly stale tail and set `QueryState.listRefreshTruncated`, now refreshes up to 1,000 rows. Set `maxRereadPages` lower to bound it.
- `live.maxRereadRows` now applies to keyset lists too. Set it to your service's maximum page size, as alpha.11 asked. A larger value isn't an error: graphql-orm's generated keyset roots clamp the page to their maximum and the client reads the rest.
- To keep one request per page, set `live.maxRereadRows` to your page size. It also bounds offset refresh.

### Added: a warning for a `live.default` pattern that matches no fragment

A pattern in `live: { default: [...] }` matches the file a fragment is written in, not the files that spread it. A page whose rows come from fragments in a shared folder needs that folder in the pattern. `generate` now warns about a pattern that matches no file defining a fragment, since it makes nothing live.

### Migration from alpha.11

1. If you use `persistClient`, call `void persistence.clear()` before `client.dispose()` on sign-out, or pass `deleteOnDispose: true` if each identity has one window. Pass `readOnly: true` in a pop-out window.
2. If you set `polling.undeclared: "error"`, set `"warn"` in production builds, or leave it unset.
3. If you read live diagnostics from the console in production, pass `live: { onDiagnostic: (d) => console.warn(d.message) }`.
4. Check `live.maxRereadRows` against your service's maximum page size: a keyset refresh now asks for up to that many rows in one request. Set it to your page size to keep one request per page, and lower `live.maxRereadPages` to bound a long list.
5. Regenerate, and fix any `live.default` pattern the generator says matches nothing.

## 0.1.0-alpha.11 (2026-11-07)

Install from the GitHub release archive:
`pnpm add https://github.com/Dastari/graphql-orm-client/releases/download/v0.1.0-alpha.11/graphql-orm-client-0.1.0-alpha.11.tgz`.

Regenerate. Most of what's new turns on when you do, and a module generated earlier keeps working as it did, apart from the burst read and the settings marked below.

### Build errors after regenerating

Each of these can be relaxed while you migrate:

- **`@live` on a type with no usable `Changed` stream fails the build,** including on an interface or union fragment, which used to be silently not live. Remove it, use `@live(enabled: false)`, or declare `@poll(reason: "...")`. `strict: { liveWithoutStream: "warn" }` relaxes it.
- **`@skip` and `@include` fail the build.** An omitted field used to read as missing, generated types marked it required, and streams lost the condition. Split the query. `conditionalDirectives: "legacy"` keeps the old behaviour while you do.
- **`@poll` needs a reason.** `strict: { pollWithoutReason: "warn" }` relaxes it.
- Fragment arguments stay unsupported, now with a clear error.
- **New warning, no error:** `generate` names any fragment on a keyed type with a `Changed` stream that isn't live, because it won't update on screen and nothing says so at run time. Mark it `@live`, or `@live(enabled: false)` if that's meant. `strict: { fragmentNotLive: "off" }` silences it, and `"error"` fails the build.

### Changed at run time

- **Lists stay correct (R3).** After regenerating, a list of a live type opens one stream for the type before its first read, even when empty. New rows, removed rows, re-sorting and totals then follow, in the same order, with loaded pages kept. It costs the server a row-policy check per event per subscriber, and `live: { listStreams: false }` makes lists poll instead. A list opens a stream only for a type with a `@live` fragment somewhere in the project. `refetch()` and polls on a regenerated `@connection` read the loaded range, not only the first page, up to `live.maxRereadPages` (10) and `live.maxRereadRows` (100). Past that they keep the tail and set `QueryState.listRefreshTruncated`. Set `maxRereadRows` to your service's maximum.
- **Burst read, on by default, with no regeneration needed.** The router can drop subscription frames under a burst with no signal (graphql-orm#359). So when a type gets at least 32 events, the queries holding it read once more after they settle. **Cost per burst:** one extra read per query holding the type, coalesced across types and at most one per `live.minRereadMs`. `live: { burstRead: false }` turns it off. A burst under 32 events, or one where every frame is lost, still can't be noticed.
- **`live.maxKeyedSubscriptions: 0` now means one stream per type in `keys` mode too, with no regeneration needed.** It used to be ignored there, so a project setting it got a narrowed stream replaced whenever its held set changed. The server now does a row-policy check per event per subscriber, including rows nobody holds. Remove the setting to keep narrowing. Where the argument is required it stays narrowed, and health shows `keyRequired`.
- **An undeclared `pollMs` throws from `watchQuery` outside production, on a regenerated module.** Declare `@poll(reason: "...")` on the query. In production, and on a module generated earlier, it warns and still polls. `polling.undeclared: "warn" | "off"` relaxes this.
- **`useQuery` renders idle on the server,** starting no watch or I/O. `{ serverSnapshot: "legacy" }` restores the previous snapshot.

### Added, all opt-in

- `client.loadQuery` and `useLoadedQuery`: start a route's read before mount, with no second request. Forward the router's abort signal. Unused loads close after 30 s (`timeoutMs`) and open again if mounted later.
- `@sensitive` on a query or mutation: the result stays out of the store, and it's a plain value. `client.mutateOutcome` and `commitOutcome`: `confirmed`, `refused`, `failed` or `unconfirmed`, never retried. No graphql-orm version sends a refusal signal yet, so a write refused during execution reads as `unconfirmed`. `createHttpNetwork` gets separate `reads` and `writes` bounds. `errorsAtPath` and `partialResults: "preserve-errors"`.
- `live: "default"` or `{ default: ["src/area/**"] }` in the generator (R1), and `@live(enabled: false)`. The default stays `"explicit"`. Each newly live type costs an operation on a connection, and the router allows 32 by default.
- `strict`, `queryOwners` and `subscriptionPaths` in the generator (R5).
- Entry points: `graphql-orm-client/streams` (`createStream`, for progress, AI text deltas, terminal output), `/read-all` (`readAll`), `/relations` (`@batch`, `installRelationBatching`), `/persistence` (`persistClient`, `indexedDBAdapter`). `@batch` sends nothing when rendering on a server.
- `{ deleted: "null" }` on `useFragment` and `readFragment` types a removed record as null, and `store: { deletedRecords: "omit" }` drops missing rows from lists during the re-read. Generated aggregates and aliased counts of live types stay current. Generator `lifetimes` declares a lifetime field and its format.
- `liveHealth()` gains `reads` by cause, `streams` and `refusedStreams`, and each type gains `burstReads` and `lastBurstReadAt`. They're absent with no live layer.

### Fixed

- A generated `@connection` list with room on its page lost its last row when one was created above it. Found by running an agent's page against a real router.
- A compile on a large schema took about 24 s since alpha.10, re-extending the schema per live type. It now takes under a second on the budget's 45,000-line schema.

### Migration from alpha.10

1. Regenerate, and deal with any build errors above. Read the warnings: each names a fragment that won't update.
2. If you set `maxKeyedSubscriptions: 0`, decide whether you want the un-narrowed stream, since it costs the server more.
3. If you set `pollMs`, add `@poll(reason: "...")` to those queries.
4. If you render a shell on a server, check it renders idle as you expect.
5. Set `live.maxRereadRows` to your service's maximum page size.
6. Run `doctor` against the deployed identity.

## 0.1.0-alpha.10 (2026-11-06)

Install from the GitHub release archive:
`pnpm add https://github.com/Dastari/graphql-orm-client/releases/download/v0.1.0-alpha.10/graphql-orm-client-0.1.0-alpha.10.tgz`.

**Regenerate before adopting graphql-orm 0.93.0.** The fix below needs the stream to select the change kind, and a module
generated earlier doesn't. `generate --check` fails on such a module, because the generated streams changed.

### Fixed: a child delete removed its parent

Since graphql-orm 0.93.0 (#290), deleting a child under a relation with `propagate_change = "up"` sends subscribers of the
parent an event with action `DELETED` and change kind `PROPAGATED`. The parent still exists, but the client removed it from the
store, so it disappeared from every open view until a read restored it.

- Generated streams now select the change kind where the type serves it, in the service's casing. This includes
  `liveSelection: "as-written"`, whose stream text otherwise stays as it was.
- `DELETED` with `PROPAGATED` keeps the record and reads the queries holding it again. Deleting N children sends N events, and
  they coalesce through `live.minRereadMs`.
- `DELETED` with `DIRECT` still removes the record.
- A service that doesn't serve the change kind, and a module generated before this release, keep the old behaviour: every
  `DELETED` removes the record.
- This was the only place an event's action removes a record. `client.subscribe` leaves a `DELETED` action to the application,
  so a hand-written subscription handler must check the change kind itself.

### Changed: streams compile from what they can carry (R2)

After regenerating, a stream selects key fields, the version and scalars with no arguments. It never selects `NodeId`, a
relation or a scalar with arguments. Queries re-read what the stream can't carry, which also catches a changed relation link. If
the server refuses that selection with `INVALID_INPUT`, the client uses keys only for its lifetime, and health keeps reason
`selection-refused`. `doctor` adds the verdicts `fallback-admitted` and `fallback-not-refused`.

- Composite keys need no `keys` setting. Their names come from `<Type>KeyInput` and their order from a held record's `NodeId`, by
  exact match, because introspection through the router doesn't give the order (graphql-orm#356). If no order matches, health shows
  `identity-mismatch`: that type opens no stream and polls.
- `key` mode reads key fields from the stored record, and no longer decodes `NodeId`.

### Changed: no lost events (R4)

- Replacing a stream starts the new one first and keeps the old one for `live.settleMs` (default 250 ms). An old stream closes only
  once a wanted stream covers every held record it covers.
- In `keys` mode a key keeps its chunk until released, so adding a key replaces one stream.
- **More requests:** a live query reads once more when its records first gain a stream. This narrows the first-read gap and
  doesn't close it, because nothing acknowledges a subscribe (graphql-orm#341).
- `SUBSCRIPTION_LIMIT_EXCEEDED` is now an outage on the ordinary back-off, not a five-minute refusal. Open streams stay, and
  uncovered records poll.
- Automatic re-reads share `live.minRereadMs` (default 2000 ms) per query, and pause while `polling.isActive()` is false. This also
  applies to the re-read after a restart or reconnect, which can now wait up to that long.

### Added

- `graphql-orm-client schema pull --url <router>`, and `--check` to detect drift without writing (R23). It writes sorted SDL and
  `<schema>.sha256`. Once that file exists, `generate --check` also fails on a hand-edited snapshot. Projects without it behave as
  before.
- `pnpm budgets` and its CI workflow (R22), in this repository only.

### Migration from alpha.9

1. Regenerate, then read the generator's warnings. Each names a fragment and field the stream now excludes, which that fragment's
   queries will re-read on an event.
2. To regenerate without the new stream selection, set `liveSelection: "as-written"` in the generator config. The change-kind
   fix still applies. An as-written stream selects `NodeId`, which a server before graphql-orm 0.92.0 refuses on an entity that has it, so
   those types get no live events there: use the default selection on those versions. Run on 0.90.1 (refused) and 0.93.0 (admitted).
3. To keep the old read count, set `live: { settleMs: false }`. Overlap stays on either way, at 250 ms.
4. If a re-read's timing matters, set `live.minRereadMs`.
5. Run `doctor` against the deployed identity to see which types fall back to keys only.
6. Check any hand-written subscription handler that removes a record on `DELETED`: it needs the change kind too.

## 0.1.0-alpha.9 (2026-11-06)

Install from the GitHub release archive:
`pnpm add https://github.com/Dastari/graphql-orm-client/releases/download/v0.1.0-alpha.9/graphql-orm-client-0.1.0-alpha.9.tgz`.
No artifact or generated-module change: no need to regenerate.

- **Behaviour change: refused streams back off by default (R6).** `live.refusalBackoff` is now on with no
  configuration. A refused stream waits five minutes, sends nothing for it meanwhile, and subscribes again and
  reads when the window ends. Every window now varies by 20% either way, including one you set. The queries holding it poll
  during the window (`polling.liveFallbackMs`, 30 s), so their records still refresh. `SUBGRAPH_UNAVAILABLE` joins
  the codes that are never refusals.

  To keep the behaviour you had: `live: { refusalBackoff: false }` for alpha.7 and alpha.8's ordinary back-off, or
  `live: { restart: false, refusalBackoff: false }` for alpha.5 and alpha.6's. To keep the window with no poll, set
  `polling: { liveFallbackMs: null }`, but that also turns off the poll for types with no stream. An application
  with its own back-off around `live.subscribe` should remove it.
- `graphql-orm-client doctor --url <router>` (R8) checks every document against the schema the router serves and
  opens each live stream briefly, for the identity whose credential you name. It prints `admitted`, `not-refused`,
  `refused <code>`, `missing`, `invalid` or `unknown` per type, and exits non-zero for all but the first two.
  `--strict` fails `not-refused` too. Credentials come only from named environment variables (`--token-env`,
  `--header-env`). It runs introspection and subscriptions only, never a query for data or a mutation.

What it ran against: unit tests with mocks, and a real `graphql-orm-router` 0.8.1 built from the
`graphql-orm-v0.90.1` tag, with real sockets and a test-owned subgraph that refuses like graphql-orm's source does.
Not run against a generated graphql-orm service. The refusal runs were on Node only.

Migration from alpha.8 (from an earlier version, follow its steps as well):

1. Decide about refused streams: the default now waits five minutes between attempts and polls meanwhile, where
   alpha.8 retried about once a minute with no poll. Set `live: { refusalBackoff: false }` to keep alpha.8's.
2. Expect polling reads for a refused type, every `polling.liveFallbackMs` (30 s) per query holding it, paused when
   the page is hidden. Past the router's 32 operations per connection, the extra streams count as refused too.
3. To see what your router refuses before you deploy, run `graphql-orm-client doctor`.

## 0.1.0-alpha.8 (2026-11-06)

Install from the GitHub release archive:
`pnpm add https://github.com/Dastari/graphql-orm-client/releases/download/v0.1.0-alpha.8/graphql-orm-client-0.1.0-alpha.8.tgz`.
No artifact or generated-module change: no need to regenerate.

- **Fix: a stream could stay down after a schema reload on Node (0.1.0-alpha.7).** The socket was closed while
  graphql-ws was still releasing the operation, which started its reconnect loop. On Node, where `ws` delivers
  the router's `error` and `complete` in one tick, 1 run in 8 then ended every restart as soon as it started.
  `graphqlWsSubscribe` now waits a task before closing. Not seen in headless Chromium, where alpha.7 recovered
  in 5 of 5 runs; if your client runs on Node, see [the design](docs/design.md#ended-streams).
- Live health (R7). `client.liveHealth()`, `client.subscribeLiveHealth(listener)` and, in the React bindings,
  `useLiveHealth(typename?)` report `live`, `unconfirmed`, `connecting`, `polling`, `refused`, `unavailable` or
  `idle` per type, with the reason, code, poll, times and fragments, and the socket's state. It works with no
  live layer.
- `graphqlWsTransport(ws)` gives `subscribe` and `connection`: spread it into `live`. It reports the socket, and
  a socket that recovers by itself reads the queries holding live records again, so you can remove a
  `refetchActive` call from graphql-ws's `connected` event. `graphqlWsSubscribe` is unchanged and still needs that
  call.
- **New console output:** a `@live` fragment that settles into `refused`, `unavailable` or `polling` warns once,
  naming the fragment, except where `process.env.NODE_ENV` is `production`. Pass `live: { onDiagnostic }` to send
  these elsewhere, or `null` to turn them off. A client with no `live` option uses the default.
- `client.live.status()` gains `lastEventAt`, `retryAt` and `confirmed`. Existing fields are unchanged. No
  regeneration needed.

- A test kit, `graphql-orm-client/test` (R20). `createMockNetwork({ schema, operations })` answers by
  operation name and fails anything unanswered or not valid for the schema. `createMockStreams({ schema })`
  is a `live.subscribe` with the router's frames: `emit`, `refuse`, `loseContinuity`, `reload`, `unavailable`,
  `fail`, `end`, and `reconnect` for a recovery the transport makes by itself. `createTestClock()` fills the
  `live`, `store` and `polling` timer seams. It needs `graphql`, which is already a peer dependency, and no
  test runner. Nothing else changes.

What it ran against: unit tests with mocks, and a real `graphql-orm-router` 0.8.1 built from the
`graphql-orm-v0.90.1` tag, with real sockets and a test-owned subgraph, on Node and in headless Chromium.
Not run against a generated graphql-orm service, or in Firefox or Safari. The test kit and the status API
were tested with mocks; the status states were also read during the router runs.

Migration from alpha.7 (from alpha.5 or alpha.6, follow alpha.7's steps as well):

1. Nothing is required. Update the archive URL.
2. Expect one console warning per fragment and reason for a `@live` fragment that can't stay live, outside
   production. Pass `live: { onDiagnostic }` to send them elsewhere, or `null` to turn them off. A test that fails
   on console output needs one of these.
3. Optional: replace `subscribe: graphqlWsSubscribe(ws)` with `...graphqlWsTransport(ws)`, and remove any
   `refetchActive` call from graphql-ws's `connected` event.

## 0.1.0-alpha.7 (2026-11-06)

Install from the GitHub release archive:
`pnpm add https://github.com/Dastari/graphql-orm-client/releases/download/v0.1.0-alpha.7/graphql-orm-client-0.1.0-alpha.7.tgz`.
No artifact or generated-module change: no need to regenerate.

- **Fix: a `@live` stream that ended stayed down, and data went stale with no sign of it.** A router
  schema reload, a socket out of retries or a plain `complete` left the stream closed, with nothing read,
  until the held records next changed, which they couldn't without a stream. Any end the client didn't ask
  for now restarts the type's streams and reads the queries that show the type. The first restart is within
  `live.resyncJitterMs`; repeated ends back off to about once a minute with jitter (`live.restart: { minMs,
  maxMs }`), and no change to the held records shortens the wait.
- **Fix: a schema reload no longer counts as a refusal** under `refusalBackoff`, on either channel, and
  neither does `SERVICE_UNAVAILABLE`, which is what a retired connection answers. In alpha.6 a reload of a
  quiet stream started a five-minute window.
- **Fix: a stream can come back after a schema reload.** The router pins a connection to its graph, and
  answers every new subscribe on a retired one with `SERVICE_UNAVAILABLE`. `graphqlWsSubscribe` now closes
  that socket through `ws.terminate()` once its last operation has ended, so the next subscribe gets a fresh
  connection. `GraphQLWsClientLike` gains an optional `terminate`.
- `client.live.status()` gains `restarting`, `restartAttempts` and `lastEnd` (`{ reason, code, at }`) per
  type. Existing fields are unchanged. New exports: `LiveEnd`, `LiveEndReason`, `StreamRestart`. `live` gains
  `restart` and a `now` test seam.
- A window under `refusalBackoff` now ends with a read of the queries that show the type.

**Known issue, found after publishing:** on Node, where `ws` delivers the router's `error` and `complete` in one
tick, 1 run in 8 stayed down after a schema reload. In headless Chromium it recovered in 5 of 5 runs. The fix is in
the next release.

What it ran against: unit tests with mocks, and a real `graphql-orm-router` 0.8.1 built from the
`graphql-orm-v0.90.1` tag, with real `graphql-ws` 6.4.1 sockets and a test-owned Node subgraph that speaks
graphql-transport-ws. Not run against a generated graphql-orm service; the frames the router forwards are
what was tested.

Migration from alpha.5 or alpha.6:

1. Nothing is required. Update the archive URL.
2. Expect more requests when streams fail: a type whose stream keeps ending now costs about one subscribe,
   and one read per query that shows it, a minute. A refused stream with no `refusalBackoff` is included;
   set `refusalBackoff: true` for one attempt in five minutes. Past the router's 32 operations per connection
   (its default; the client's `key` mode allows 50), the extra streams are refused with
   `SUBSCRIPTION_LIMIT_EXCEEDED` and count here too.
3. A retry that started on the next change to the held records now waits for its back-off. That includes
   `refusalBackoff: { types: { Type: false } }`, which now means the ordinary back-off and not retry on change.
4. Remove any retry, back-off or refetch you wrapped around `live.subscribe`. Keep calling
   `client.refetchActive()` from graphql-ws's `connected` event when `wasRetry` is true: a reconnect graphql-ws
   handles itself doesn't end the stream.
5. A custom `live.subscribe` that doesn't use `graphqlWsSubscribe` must open a fresh connection after
   `SUBSCRIPTION_SCHEMA_RELOAD`, or its restarts keep answering `SERVICE_UNAVAILABLE`.
6. To keep the old behaviour while you migrate, set `live: { restart: false }`. Ended streams then stay down
   until the held records change, and data can stay stale indefinitely. The reload and refusal fix still applies.

Documentation published with this release corrects 0.1.0-alpha.6: **the skills shipped in alpha.6 tell agents
to pass `store.scope` and `store.types` and to use a list updater, none of which exist,** and alpha.6's README,
design, contract and roadmap describe options that aren't built. Reinstall skills with
`graphql-orm-client skills install --target <target> --update`. Examples now use a neutral domain.

## 0.1.0-alpha.6 (2026-11-06)

Install from the GitHub release archive:
`pnpm add https://github.com/Dastari/graphql-orm-client/releases/download/v0.1.0-alpha.6/graphql-orm-client-0.1.0-alpha.6.tgz`.
No artifact or generated-module change.

- One-time secrets can stay out of the store (#11). `client.mutate(Mutation, variables, { policy:
  "no-store" })`, and `commit(variables, { policy: "no-store" })` in `useMutation`, return the full
  typed result and write none of the response into the store: not its unkeyed objects, and not keyed
  records in the same payload either, so no other view updates from it. Fragment references in the
  result still open. It is refused together with `optimisticResponse`, and an unknown `policy` throws.
  Default behaviour (`policy: "store"`) is unchanged. New type `MutationPolicy`.
- Back-off for refused streams (#13). `live: { refusalBackoff }`, off by default, remembers a stream
  the server refused (GraphQL errors answering the subscribe, or an error-only frame and then
  `complete`, before any event): no request for it for a window (`true` is five minutes), however
  often the held records change, then it subscribes again by itself. `{ ms, types: { Type: ms | true
  | false } }` sets a window per type and keeps a type on immediate retry with `false`. A stream is
  a type's `Changed` subscription, per record in `key` mode. `SUBSCRIPTION_CONTINUITY_LOST` and
  `SUBSCRIPTION_SOURCE_CLOSED` still restart at once, transport failures are never remembered, and
  disposing the client clears the memory. `client.live.status()` gains `backedOff`. New exports:
  `DEFAULT_REFUSAL_BACKOFF_MS`, `RefusalBackoff`. Default behaviour is unchanged.

## 0.1.0-alpha.5 (2026-11-04)

Install from the GitHub release archive:
`pnpm add https://github.com/Dastari/graphql-orm-client/releases/download/v0.1.0-alpha.5/graphql-orm-client-0.1.0-alpha.5.tgz`.
Regenerate the typed module (`graphql-orm-client generate`): artifacts gain `paged` and
`connection.offset`.

- Page-number navigation for offset connections. Mark a list field that takes graphql-orm's
  `PageInput` `@paged` and read it with `usePagedQuery(Query, variables, { pageIndex, pageSize,
  scope })`, or `client.watchPagedQuery` outside React. The client sets `Limit` and `Offset`,
  stores each page under its own variables, keeps records normalised across pages, and reports
  `totalCount`, `pageCount`, `hasNextPage`, `hasPreviousPage` and `placeholder`. The previous page
  stays on screen (`refreshing`) while another loads. Live events and polling update the visible
  page. `pageVariables` and `pagedState` are exported.
- `@connection` on an offset `PageInput` continues at the number of rows loaded.
- `client.query(Query, variables, { policy, signal })` reads a query outside React; complete stored
  data answers `store-or-network` without a request.
- Plain subscriptions: `client.subscribe` and `useSubscription` run an application's own
  subscription documents through `live.subscribe`, writing each event into the store.
  `live.artifacts` is now optional. An event without data reports an `OperationError` with its codes.
- `client.refetchQueries([...] | "active")`, and `mutate(..., { refetchQueries, signal })`.
- `useQuery`: `skip`, `refetch(variables)` (merged, and the query switches to them), and a new
  `idle` status for skipped queries (previously `loading`).
- Poll intervals belong to the handle that asked for them: a new `pollMs`, or none, replaces the
  old interval, and closing the handle stops it. Previously the shortest interval ever requested
  stayed for the query's lifetime.
- `useMutation` and `useRefetchableFragment` report GraphQL errors as `OperationError`, so
  `extensions.code` is available.
- Each `watchQuery` handle opens and closes at most once at a time.
- A request whose signal is already aborted is not sent.
- A live event's payload object is no longer left in the store until garbage collection.
- Documentation: a "Coming from Apollo" mapping in the design, and the effective-page-size gap in
  the graphql-orm contract.

## 0.1.0-alpha.4 (2026-11-03)

Install from the GitHub release archive:
`pnpm add https://github.com/Dastari/graphql-orm-client/releases/download/v0.1.0-alpha.4/graphql-orm-client-0.1.0-alpha.4.tgz`.
No artifact or API change.

- A query closed and reopened in the same tick fetches again. `close()` aborted the request but
  kept it as in flight, so the reopen waited on it and the query stayed `loading` with no error.
  React's StrictMode closes and reopens every effect on mount, so `useQuery` hung in development.
  A late result of an aborted request also no longer clears a newer request.

## 0.1.0-alpha.3 (2026-11-01)

Install from the GitHub release archive:
`pnpm add https://github.com/Dastari/graphql-orm-client/releases/download/v0.1.0-alpha.3/graphql-orm-client-0.1.0-alpha.3.tgz`.
Regenerate artifacts to use the new stream; older artifacts keep the previous behaviour.

- In `key` mode, a type holding more records than `maxKeyedSubscriptions` uses one stream of the
  type when the field's `Key` is optional, as graphql-orm generates it, instead of polling the
  rest. `maxKeyedSubscriptions: 0` always uses that stream.

## 0.1.0-alpha.2 (2026-11-01)

Install from the GitHub release archive:
`pnpm add https://github.com/Dastari/graphql-orm-client/releases/download/v0.1.0-alpha.2/graphql-orm-client-0.1.0-alpha.2.tgz`.
`RecordVersion` detection needs graphql-orm 0.87.0, and continuity recovery needs graphql-orm 0.88.0
(`workspace-2026.10.31.2`). With an earlier server both are inactive and everything else works.

- The live layer recovers from lost events. When graphql-orm (0.88.0) ends a `Changed` stream with
  `SUBSCRIPTION_CONTINUITY_LOST` or `SUBSCRIPTION_SOURCE_CLOSED`, it subscribes again after a
  random delay below `live.resyncJitterMs` (default 1 s), then refetches the queries that show
  that type. A stream that ends any other way is released and starts again on the next change to
  the held records; it used to stay counted as open.

- The compiler selects graphql-orm's `RecordVersion: Int!` (graphql-orm 0.87.0) on every type
  that has it, and the store orders writes by it, so managed versions need no `versions`
  configuration. `versions` still names another field for a type, and `null` turns it off.

## 0.1.0-alpha.1 (2026-10-31)

Install from the GitHub release archive:
`pnpm add https://github.com/Dastari/graphql-orm-client/releases/download/v0.1.0-alpha.1/graphql-orm-client-0.1.0-alpha.1.tgz`.
`@refetchable` needs graphql-orm 0.86.0 and graphql-orm-router 0.8.0 (workspace release
`workspace-2026.10.30.4`); everything else works with earlier versions.

- Built-in transport: `createHttpNetwork({ url, headers, fetch, credentials })` sends GraphQL
  over HTTP and throws `HttpError` for a response without a GraphQL body.
  `graphqlWsSubscribe(ws)` adapts a graphql-ws client for `live.subscribe`. graphql-ws stays
  the application's dependency; the adapter is checked against its types.
- `useMutation(Mutation)` in `graphql-orm-client/react`: `commit`, `inFlight` and `error`.
- `@refetchable` fragments. The compiler adds a `node(NodeId)` query to the fragment artifact
  (`fragment.refetch`, named `<Fragment>Refetch` or `queryName`). `client.refetchFragment` and
  `useRefetchableFragment` read one record again; a null result without errors removes it. The
  compiler refuses a type that doesn't implement `Node`, a schema without `node(NodeId)`,
  fragments that use operation variables, and name clashes. Needs graphql-orm 0.86.0 and
  graphql-orm-router 0.8.0.
- Records of a type with graphql-orm's generated `NodeId: ID!` are stored under the server's
  `NodeId`. The compiler selects it on such types and on `interface Node`, so composite and
  non-`Id` keys need no `keys` configuration. The encoding is tested against graphql-orm's
  shared vectors.

## 0.1.0-alpha.0 (2026-10-30)

First alpha. Install from the GitHub release archive:
`pnpm add https://github.com/Dastari/graphql-orm-client/releases/download/v0.1.0-alpha.0/graphql-orm-client-0.1.0-alpha.0.tgz`.

- Compiler: validates documents against the schema; adds `__typename` and key fields; emits operation text, a sha256 hash, masked reader selections, inlined normalisation selections, per-type keys and versions, and `@live` flags.
- Store: one record per NodeId, with storage keys per argument set and keyless objects kept under their parent. An older record version never replaces a newer one. Reads give masked fragment references with structural sharing. Subscriptions notify only affected readers. Retention and garbage collection, and synchronous disposal.
- Client: `execute`, shared `watchQuery`, `preload`, `mutate` and `readFragment`. Request cancellation on disposal.
- React: `ClientProvider`, `useQuery`, `useFragment` and `useFragmentList`.
- Optimistic mutations: `mutate(..., { optimisticResponse })` writes a layer that is rolled back field by field, never over a newer write.
- Polling: `pollMs` on `watchQuery` and `useQuery`. A live fallback polls queries showing `@live` records that no subscription covers. Polls pause while inactive.
- Pagination:
  - `@connection(key, paging)` merges pages into one stored list per filter. A cursor appends; a first-page refresh keeps the later pages.
  - `loadMore`, `hasMore` and `loadingMore` on `watchQuery` and `useQuery`.
  - The compiler adds the cursor and page-info fields, and strips client directives from the operation text.
- Generator:
  - `graphql-orm-client generate [--config] [--check]`, with `extractDocuments` and `generate` from `graphql-orm-client/compiler`.
  - Typed artifacts. Masked `FragmentRefs` types. Enum and input types. Union variants keyed by `__typename`.
  - `live` and `liveUnavailable` exports. A `graphql()` overload per exact document.
  - Router or subgraph SDL is accepted.
  - Typed `readFragment`, `useFragment` and `useFragmentList` refuse a reference from a different fragment.
- Live layer:
  - The compiler emits one subscription per type with `@live` fragments, and picks `keys`, `key` or `unkeyed` mode from the schema.
  - `LiveManager` keeps subscriptions open for exactly the held records and writes events into the store.
  - DELETED removes the record and refetches the queries that showed it.
  - Status reports overflow. `client.refetchActive()` is available for use after a reconnect.
- Design, graphql-orm contract, roadmap, agent guidance and four bundled skills.
