# Requirements for a complete client

What the client still needs, written from running it in real applications. A requirement is done
when its acceptance line passes. Requests from consuming projects join this list; keep the entries
free of any project's names and domain.

## The goal

A developer, or an agent, writes a component with a fragment, says nothing about freshness, and the
data stays correct while it is on screen. If something prevents that, the build says so, or the
running application can say so. It never quietly goes stale.

**The acceptance test for the whole project:** give an agent a small new feature in a real
application and say nothing about live updates. If the feature doesn't update live, or stale data
can't be noticed, the design isn't done.

## Current defaults and remaining gaps

- The live setting remains `explicit`. Opt-in `default` and area modes are built (R1).
- Regenerated lists of project-live types use un-narrowed streams and bounded re-reads (R3).
- Explicit streamless `@live` fails generation unless polling is declared or strictness is lowered (R5).
- Optional query/subscription path ownership checks and declared polling reasons are built (R5).
  Runtime `pollMs` cannot be detected at build time; the runtime enforces the declaration.
- `DELETED` reaches subscribers when the host enables `key_only_deletes` (graphql-orm 0.187.0+) or grants
  `can_read_deleted_preimage`; without either, a row deleted elsewhere sends nothing (R3, R16).

## 1. Staying live without thinking about it

**R1. Live by default. Setting built; package default remains `explicit`.** A fragment on an entity with a usable `Changed` stream is live, with an
explicit opt-out (`@live(enabled: false)`). A `live: "explicit" | "default" | { "default": ["src/area/**"] }` setting lets existing
applications migrate one area at a time, and is proposed to go away at 1.0. An area pattern matches the file a fragment is written
in, and the generator warns about one that matches no fragment's file. Accepted by the owner once R2, R3, R4
and R6 hold; `default` is opt-in, not recommended by default. The owner must decide before changing the package default.
*Acceptance:* a new fragment with no directive updates from a stream.

A trial of the setting reports itself. *Built:* the generator prints one line per area pattern: the files and fragments it covers,
and how many are newly live, already live, opted out, keyless, without a stream, or on an interface or union
([#59](https://github.com/Dastari/graphql-orm-client/issues/59)). *Acceptance:* a pattern over a mixed area prints its counts, and
`compile(...).liveAreas` names the fragments in each outcome.

A type with a usable stream that has no key (often `keys: { Type: null }`) is never skipped silently. *Built:* one diagnostic per type
under every live setting, at the `strict.fragmentNotLive` level, naming its fragments and the configured identity; an explicit `@live` on it
fails naming that cause, not a missing stream ([#58](https://github.com/Dastari/graphql-orm-client/issues/58)). *Acceptance:* the same
message under `default`, an area pattern and `explicit`; `off`, `error` and `@live(enabled: false)` behave as for other fragments.

**R2. The compiler decides what goes in a stream. Built.** Full projections carry keys,
version and scalars without arguments (further restricted to `changed_stream.carried_fields` when
`clientMetadata` is supplied from graphql-orm's `schema_roots!(client_metadata: true)`, #340); thin projections carry keys only. Relations/composites and
`NodeId` never enter a new stream. `INVALID_INPUT` or `SUBSCRIPTION_SELECTION_UNSUPPORTED` (graphql-orm 0.171.0, #342) switches a type to thin for this client, with
health reason `selection-refused`. Omitted fields and changed relation links refresh through bounded
holder re-reads (`live.minRereadMs`, default 2000), including R4 confirmation. Composite key names come
from `<Type>KeyInput` and their order from a record's `NodeId`; key arguments read stored fields. `liveSelection: "as-written"` and old
artifacts preserve legacy selection/refusal behavior.
*Acceptance:* the natural row fragment with a relation and computed field falls back to an accepted
thin stream and refreshes all fields. Verified 8/8 runs per `ws` setting (16 total), against generated
graphql-orm 0.90.1 and router 0.8.1 (and through 0.261.0 / router 0.23.0), including actual admission refusal and a changed relation link.

A live fragment may select a field that takes an operation variable. The stream, shared by every holder, leaves it out, and each
holding query re-reads it with its own variables. Under `liveSelection: "as-written"`, which spreads the fragment into the stream, the
compiler refuses it naming the fragment, field and variable, why, and the fixes
([#64](https://github.com/Dastari/graphql-orm-client/issues/64)). *Acceptance:* an event updates the other fields at once and the
variable field after one re-read of each holder with its own variables (mock network and streams).

**R3. Lists stay correct.** *Built:* regenerated list metadata and un-narrowed streams, including
empty and count-only lists; shared bounded re-reads and loaded-range pagination refresh.
`listStreams: false` opts out; required-key schemas poll with a named health reason.
A refresh asks for up to `maxRereadRows` (100) rows per request: offset in one request, keyset in up
to `maxRereadPages` (10). A retained tail is reported by `QueryState.listRefreshTruncated` and degraded health.
From graphql-orm 0.187.0, `key_only_deletes` (#666) delivers delete identities (`Id`/`Key`) with `Entity: null`
without a preimage grant; without `key_only_deletes` or a preimage grant, deletes still need another event or poll.
Verified against generated graphql-orm 0.90.1/router 0.8.1 (and matrix versions through 0.261.0/router 0.23.0):
8/8 runs per ws setting (16 total), including real filters, ordering, totals and pagination.
Mock bursts produce two reads for 100 events. Aggregate shapes beyond connections are covered in R15.

When a `Changed` event of the type arrives, or a stream resumes, a list
query re-reads what it has on screen, in the same order. This covers new rows, removed rows,
re-sorting and `TotalCount`. Scroll position, selection and loaded pages are kept. Re-reads are
coalesced and rate limited per query, with a limit the application can set, because a re-read can be
expensive on the server. Count-only reads and aggregates follow the same rule (R15).
*Acceptance:* a row created elsewhere appears, in the right place, in a filtered and sorted list,
with no polling and no consumer code. A burst of 100 events causes a small, bounded number of reads.

**R4. No lost events.** Replacing a stream starts its successor before closing the old one,
with bounded overlap and version ordering. Keys stay in stable chunks. Newly streamed records'
holding queries receive one confirming re-read, including on first load, after `live.settleMs`
(default 250 ms; `false` restores the previous request cost). Reconnects and unexpected ends
restart and refetch; a read in flight is followed by one more.
*Built:* overlap, stable chunks, confirming reads, gap recovery, `changed_started` immediate stream
confirmation (graphql-orm 0.172.0, #341), and `changed_replay` cursor resume on reconnect with
`SUBSCRIPTION_REPLAY_RESET` recovery (graphql-orm 0.221.0, #668). Mock tests cover writes during
key-set replacement and between the first snapshot and subscribe, plus `Started: true` and `After`/`Cursor`
replay. On servers without `changed_started`, the first-read gap is narrowed rather than eliminated
because no subscribe acknowledgement exists; with `changed_started = true`, the compiler passes `Started: true`
and selects `Started` so admission confirms immediately. R3's list streams open before the read, with a confirming
read after settling. At a full router connection, old coverage stays open while replacements retry;
newly uncovered records poll meanwhile.

**R5. Build failures in place of conventions. Built**, with per-rule `strict` error/warn/off settings (see design), each with a small, named escape:

| Rule | Default | Escape |
| --- | --- | --- |
| `@live` on a type with no usable stream | Error | Opt out, or `@poll(reason: "...")` |
| `pollMs` on a query | Runtime error; build validates declared reasons, no call-site scan | `@poll(reason: "...")`, recorded in generated output |
| Raw subscriptions outside allowed paths | Error when paths are set | The ephemeral stream (R11) |
| Queries outside query owners | Error when `queryOwners` globs are set | Add the path to the globs |

Query ownership is a project setting, not "routes only". Real applications have legitimate owners
other than routes: windows, dialogs, pickers and data-layer adapters. Keep a required reason on every
poll, because some state has no event and polling is the honest answer there.

## 2. When it can't stay live, say so

Without this section, R1 makes failures quieter, so it comes first.

**R6. A refused stream backs off and recovers, by default.** *Built in 0.1.0-alpha.9:* `live.refusalBackoff`
is on by default with jitter, and a refused stream's records poll while it waits.
*Acceptance:* with no configuration, a refused stream sends a bounded number of subscribes per hour
however often its lists refetch, its records still refresh, and it starts working with no reload once
the server accepts it.

**R7. Live status is visible.** Build on `client.live.status()`: a subscribable status and a hook
report `live`, `unconfirmed`, `connecting`, `refused`, `unavailable`, `polling` or `idle`, with reason
codes and the last update time, per type and for the socket. An application can draw "updated 5 min ago, live updates unavailable". A development
warning names a fragment whose data can't stay live.
A stream with no event or `Started: true` signal yet is `unconfirmed`, because without `changed_started`
(graphql-orm 0.172.0, #341) a subscribe has no acknowledgement and unknown is never shown as healthy. When
`changed_started = true` is enabled on the server, `{ Started: true }` moves health immediately from
`unconfirmed` to `live`. Both `INVALID_INPUT` and `SUBSCRIPTION_SELECTION_UNSUPPORTED` (graphql-orm 0.171.0,
#342) map to reason `selection-refused`.
*Acceptance:* the refused and unavailable states can be drawn with no consumer bookkeeping.
*Built in 0.1.0-alpha.8:* `client.liveHealth()`, `subscribeLiveHealth`, `useLiveHealth`, `graphqlWsTransport` and
`live.onDiagnostic`.
A socket the server closed for authentication is not an outage: it has a reason of its own with the close code, and
nothing reconnects it on a timer until the application has new credentials or the identity changes
([#73](https://github.com/Dastari/graphql-orm-client/issues/73)).
*Acceptance:* after a 4401 or 4403 close, `liveHealth()` reports the reason for every affected type, no connection attempt
is made on a timer, held records poll as for any uncovered type, and live delivery comes back when the application
reconnects. *Built:* reason `unauthenticated`, `client.reconnectLive()`, and `live.unauthenticated: "restart"` for the
previous behaviour. Verified against the real router in `conformance/`.

**R8. A doctor command.** `graphql-orm-client doctor --url <router>`, with credentials from the
environment, checks every document against the served schema and opens each live operation briefly.
It reports what is admitted, refused and missing, for the identity used. Only subscriptions and reads
run, never a mutation. Admission can't be known at build time, and it is the commonest cause of
silently stale data.
*Acceptance:* it names a refused stream and a document that no longer validates, with a non-zero exit.
*Built in 0.1.0-alpha.9.* It runs introspection and subscriptions only, with no reads of application data.
When the served schema supports `changed_started` (`Started` arg + field), the doctor adds `Started: true` and
selects `Started` so admitted quiet streams report `admitted` immediately instead of waiting `--stream-ms` for
`not-refused`. Full streams refused with `INVALID_INPUT` or `SUBSCRIPTION_SELECTION_UNSUPPORTED` probe thin fallback
(`fallback-admitted` / `fallback-not-refused`).
A type whose live fragments poll by design (a declared `@poll(reason)`, or live only through the `live` setting)
reports `polling` and passes; `missing` is for an undeclared one
([#57](https://github.com/Dastari/graphql-orm-client/issues/57)). The report holds error codes and fixed descriptions,
and the server's text only when asked, and a credential isn't sent in clear text to another machine without an
explicit flag ([#76](https://github.com/Dastari/graphql-orm-client/issues/76)).
*Acceptance:* under `live: "default"`, a project whose only streamless type is implicitly live passes; an endpoint's
error message isn't printed by default; a token with a non-loopback `http:` URL is refused in `doctor` and `schema pull`.

**R23. Schema pull with drift detection.** `graphql-orm-client schema pull` writes the snapshot and
its hash. `generate --check` fails when generated output doesn't match. Consumers currently write
their own.
*Built:* sorted SDL snapshots, SHA-256 sidecars, read-only drift checks and opt-in generation integrity checks.
`generate --watch` regenerates after a document, snapshot or config change and reports errors without exiting, and
generation ignores a `graphql()` call inside a comment or another string when TypeScript is installed, never
dropping a call it can't place
([#81](https://github.com/Dastari/graphql-orm-client/issues/81)).
*Acceptance:* a watch regenerates after each change and survives an invalid document; a commented-out call isn't
extracted.

## 3. What real applications need beyond records

**R9. Sensitive results.** *Built:* operation-level `@sensitive`, plain results without fragment references; queries use `client.query`, live combinations fail compilation. R17 must exclude these results. The store inspector (R31) never receives them, nor `no-store` mutation results.

 Mutations have `policy: "no-store"` (0.1.0-alpha.6). What remains: a way to
declare this in the document so it can't be forgotten at a call site, the same for query results, and
keeping such values out of persistence (R17) and any inspector (R31).
*Acceptance:* an operation declared sensitive leaves its values nowhere in the store, with no call-site
option, and a test proves it.

**R10. Honest write outcomes.** *Built:* opt-in `mutateOutcome` / `commitOutcome`, explicit reconciliation reads,
independent HTTP write bounds, and full `extensions.outcome` support (`"committed"` → `confirmed`, `"refused"`,
`"failed"`, `"unknown"` → `unconfirmed`, plus camelCase `success: true`) matching graphql-orm 0.171.0
`mutation_error_outcome(true)` (#371) and router 0.17.0 `refusalOutcome: true` (#764). Hosts relying on subgraph
`extensions.outcome` on router 0.20.0+ must keep the default `maskSubgraphErrors: "all"` (other modes strip it).
Absent server evidence remains conservatively `unconfirmed`.

 A mutation is sent once and never retried automatically. The result
separates **refused** (it didn't happen), **failed**, and **unconfirmed** (the connection was lost
after sending, or the server committed and then refused the read-back, so it may have happened).
Writes have their own deadline and response limit, apart from reads. A hook supports an explicit
retry after step-up authentication, with no queued replay and no credential held.
*Acceptance:* each outcome is distinguishable in a test, and the unconfirmed path re-reads the record.

Accepted additions, built:

- A write whose result has no `Success` field can be confirmed by evidence the caller names, with partial errors still unconfirmed
  and no reading of message text ([#60](https://github.com/Dastari/graphql-orm-client/issues/60)). *Acceptance:* a per-call
  `confirm` confirms a clean response without `Success` and is never asked about one with errors.
- A caller can name error codes that mean its write didn't happen, applied only when the server says nothing about the outcome,
  so a refusal doesn't trigger a pointless reconciliation read ([#61](https://github.com/Dastari/graphql-orm-client/issues/61)).
  *Acceptance:* `refusedCodes` gives `refused` with no re-read when every selected root is null with its own coded error at
  the root's path; a nested or pathless error, a root without its own error, or an `extensions.outcome` keeps it unconfirmed.
- A response with no `data` key is refused only when its error codes are known pre-execution failures, because a router can answer
  an execution failure without `data` ([#62](https://github.com/Dastari/graphql-orm-client/issues/62)). *Acceptance:*
  `PLAN_EXECUTION_FAILED` without `data` is unconfirmed and re-read, a validation code is refused, and a client setting restores
  the earlier rule.

**R11. Ephemeral streams.** A first-class stream for data that isn't an entity and doesn't belong in
the store: progress, AI text deltas, terminal output, search results. It has a resume cursor, sequence
de-duplication, replay after reconnect, a bounded buffer and render coalescing. This replaces the
consumer-written versions and is the one sanctioned exception in R5.
*Built:* `createStream` from `graphql-orm-client/streams` and React `useEphemeralStream`: explicit sequence/cursor/resume declarations,
bounded volatile buffers, coalesced snapshots, socket reconnect replay and visible gaps/evictions.
Replay requires a service-provided custom subscription; no sequence means continuity is unprovable.
*Acceptance:* a high-frequency stream reconnects with no duplicate or missing items and without
re-rendering per event.

**R12. Partial results.** *Built:* existing per-path errors and partial alias data are tested. Opt-in `partialResults: "preserve-errors"` protects good cached values from error-associated nulls; `errorsAtPath` selects alias state. Real router 0.8.1 / graphql-orm 0.90.1 preserved a good alias beside a failing nullable root.

 One refused root or alias must not blank the rest of a response. Errors are
reported per path, so several aliased counts or dashboard reads can show their own state. Confirm what
happens today, and document it.

**R13. Batched relation reads.** Selecting a relation on every row can cost the server a permission
check per row, so consumers hand-write "collect the distinct ids, read them in one `Id InList`,
chunked". The compiler should offer this, for example a directive on a relation selection, with
chunking, de-duplication, a pending state and shared caching.
*Acceptance:* a 200-row list with a related name makes a bounded number of reads, with no consumer
code.
*Built:* opt-in `@batch` with validated mappings (derived automatically when `clientMetadata` from
graphql-orm #672 is supplied) and generated state unions; the optional
`relations` entry point coalesces and chunks lookups. See [R13 design](design.md#batched-relation-reads-r13).

**R14. Bounded read-all.** For roots that only filter on a key, `readAll` pages to a stated limit and
reports whether it truncated, along with the exact total. Consumers have written this several times.
*Built:* `readAll` from `graphql-orm-client/read-all` requires a limit, compiled root connection and selected TotalCount.
It normalises and deduplicates rows, honours cancellation, and rejects unknown totals.
Pages have no shared snapshot; see the design for concurrent-write limits.

**R15. Counts and aggregates.** Typed results for generated aggregates, and aliased count reads, stay
current under R3.
*Built:* aliases retain generated types; when the service enables `aggregate_source = true` (graphql-orm 0.172.0,
#372), the compiler reads the source entity directly from `<Entity>AggregateResultRow.SourceEntity` (`sourceEntity`),
and otherwise falls back to a unique schema input/connection match. Only project-live types use R3 refresh;
ambiguous SDL needs explicit polling and no source is guessed.

**R16. Deleted records.** The live layer removes a deleted record from lists and the store. A
component holding one gets a defined deleted state and doesn't crash. Confirm today's behaviour.
*Built:* opt-in `{ deleted: "null" }` gives fragment readers a required nullable result;
React tests cover a still-mounted row before and after its owning list rereads.
`store.deletedRecords: "omit"` omits absent list nodes with regenerated artifacts.
Legacy readers already returned null at runtime; the old signatures remain for migration.
When the service enables `key_only_deletes` (graphql-orm 0.187.0, #666), `DELETED` events with `Entity: null`
remove the record using `Id`/`Key` without requiring a preimage grant. Without `key_only_deletes` or a preimage grant,
correction waits for another event or poll.
*Built in 0.1.0-alpha.10:* `DELETED` with change kind `PROPAGATED` (a child deleted under a record that still exists,
graphql-orm 0.93.0) keeps the record and re-reads its holders.

**R17. Lifetime and persistence.** Lifetime is built, opt-in through explicit generated field and format policies
(`unix-seconds`, `unix-milliseconds`, `rfc3339`, and `sqlite-utc` with optional fractional seconds), or populated
automatically from `clientMetadata` (`GraphqlClientMetadata` v1, #670). Expired records
read as missing and holders re-read; ambiguous values report unknown lifetime with a diagnostic.
Persistence is built as an opt-in separate entry point with explicit identity, schema and deployment
release envelopes (`onInterpretation` on `createHttpNetwork` and `graphqlWsTransport` surfaces the router's
`graphql-orm-interpretation` / `graphqlOrmInterpretation` fingerprint, #671), stale restoration, bounded coalesced
writes and diagnostic-only storage failures. Persistence is scoped to identity,
excludes R9, and is deleted by an explicit `clear()` on sign-out, which also stops the identity's other windows saving it. Disposing a client, as a pop-out window does on close, keeps it. A cursor is never persisted across a server release:
a stale keyset cursor can be accepted at the wrong place.
*Built after 0.1.0-alpha.12:* a flush costs what was written since the last one, not the size of the store, and a store
over its byte budget is measured without being serialised again, saving nothing until it fits
([#70](https://github.com/Dastari/graphql-orm-client/issues/70)). Acceptance: a flush of an over-budget store doesn't
serialise it again while it's still over budget, and the documented behaviour over budget matches the code, with a test.
Saving a subset that fits is not built: it would need every reachable record and a record of use the store doesn't keep.
A snapshot records when it was saved, and one older than `maxAgeMs` (default 7 days) is deleted and not restored
([#75](https://github.com/Dastari/graphql-orm-client/issues/75)). Acceptance: such a snapshot isn't restored and is
deleted from the adapter; an envelope without `savedAt`, from an earlier version, is deleted as a mismatch; tests use an
injected clock.

**R18. Route loading.** `loadQuery`, or similar, starts a route's query before mount, so a router's
loader can avoid a waterfall. Suspense is optional (R29). Fragment arguments (R28) and `@skip`/`@include` (R27)
are recorded separately. Server rendering stays a non-goal, but
document how the client behaves inside a framework that renders a shell on the server.
*Built:* `client.loadQuery` and `useLoadedQuery` share a retained read across loader and mount,
with abort, unused-load timeout and StrictMode replay cleanup. `useSuspenseLoadedQuery` is the suspending read (R29). Conditional selections
are evaluated (R27); fragment arguments are built (R28). Node server shells return idle without starting queries; no data streaming or store
handoff. See [route loading](design.md#route-loading-r18) for lifecycle and migration.

**R19. Several windows.** An application with pop-out windows or several tabs opens one socket and
store per window. The owner decided to keep that for now; R22 measures the cost, including pop-out tool
windows.

**R26. Typed errors.** An application tells one failure from another by meaning, not by matching message text: a stale
version, an expired cursor, a missing or invisible row, a masked internal error, an outage, a connection with no response, and a
code it doesn't know, which it must handle. *Built:* `classifyError` and `classifyErrors` map graphql-orm's `OrmErrorCode` values
(including `extensions.reason` in `ClassifiedError.reason`) and the router's codes (through graphql-orm 0.261.0 / router 0.23.0)
to an `ErrorKind`, with `unknown` for anything else. For generated mutation result objects (`Success: false`),
`classifyMutationResult` classifies `ErrorCode`/`errorCode` from graphql-orm 0.171.0's `#[graphql_entity(mutation_error_codes)]`
([graphql-orm#385](https://github.com/Dastari/graphql-orm/issues/385)) without reading message text.

**R27. Conditional selections** ([#100](https://github.com/Dastari/graphql-orm-client/issues/100), from
[#84](https://github.com/Dastari/graphql-orm-client/issues/84)). `@skip` and `@include` on fields, spreads and inline fragments are evaluated with the
operation's variables in readers and normalisation, so a skipped field is neither missing nor a cause of a re-read.
Generated types make conditional selections optional. A live projection never selects a field unconditionally that a
holder selects conditionally. `conditionalDirectives: "legacy"` goes away afterwards, with migration steps.
*Acceptance:* a query with `@include(if: $detail)` on a field and `@skip` on a spread reads complete for both values,
has optional generated types for both, and re-reads on a change of the variable without treating the record as
missing. No stream selects a field that a holder includes only conditionally.
*Built:* selections carry `conditions` (literal, or variable with the operations' declared default), evaluated by the reader,
the normaliser, `missingFields` and garbage collection; a link selected more than once under one parent is merged into one
read selection, each conditional part keeping its conditions. Generated types make a conditional field optional and type a
conditional spread `({} | FragmentRefs<"Name">)`, narrowed with `hasFragment`. A field live fragments select only
conditionally stays out of the stream and its fragments re-read their holders. `conditionalDirectives` defaults to
`"evaluate"`; `"reject"` keeps the build error; `"legacy"` still works, is deprecated and warns at each build, and is removed
in a later release. Limit: whether an event re-reads a query is decided per operation, not per value of the variable.
See [conditional selections](design.md#conditional-selections).

**R28. Fragment arguments.** ([#101](https://github.com/Dastari/graphql-orm-client/issues/101), from
[#84](https://github.com/Dastari/graphql-orm-client/issues/84)). A fragment declares local arguments with types and defaults (`@argumentDefinitions`), and a
spread passes values (`@arguments`). Each argument set has its own fragment reference identity and reader scope.
Fields with arguments stay out of streams, as R2 already requires.
*Acceptance:* one query spreads a fragment twice with different values under two aliases, and each reader gets its own
values, with exact generated types. A spread missing a required argument fails `generate`, naming the fragment and the
argument.
*Built:* Relay's directive syntax, which graphql 16 and 17 both parse. The text sent has a copy of the fragment per
argument set, with the values written in, so the router gets ordinary GraphQL; an argument with no value and no default is
left out, as an unset variable is, so the schema's default applies. Each spread carries its values and each
reference a scope with them; the store keeps every value under its own arguments. `generate` also fails for an undeclared
argument, a value or variable of the wrong type, a declared type that doesn't fit where it's used, and one fragment
spread twice on one object with different arguments. A `@live` fragment with arguments works under the default stream
projection, and its fields with arguments refresh through holder re-reads; under `liveSelection: "as-written"` it fails
generation. A `@refetchable` fragment can't declare arguments, and fails generation saying why. Tested against the mock
network with graphql-js executing the sent text, with graphql 16 and 17. A conformance case sends a fragment with
arguments through the real router; the service has no entity field with arguments, so the two-alias case is mock-only. See
[fragment arguments](design.md#fragment-arguments-r28).

**R29. Suspense** ([#102](https://github.com/Dastari/graphql-orm-client/issues/102), from [#84](https://github.com/Dastari/graphql-orm-client/issues/84)). A React read of a
`loadQuery` handle that suspends until it has data and sends errors to an error boundary. The loader still starts the
request, so suspending adds no waterfall. Disposing the client releases a suspended read and never resolves it into
another identity's tree. Server rendering stays a non-goal.
*Acceptance:* a route loaded in its loader and read with the suspending hook shows its fallback, then its data, with one
request under StrictMode; an error reaches an error boundary; disposing the client while suspended leaves nothing
retained and nothing rendered under the next identity.
*Built:* `useSuspenseLoadedQuery(handle)` in `graphql-orm-client/react`, with `LoadedQuery.suspend()` for the wait.
After the first data a refetch or live update doesn't suspend again; a new handle does, and keeps the previous screen
when set in a transition. Disposing the client re-renders a reader showing data at once, outside any transition, and it
throws to its error boundary; a read still suspended stays suspended without showing data or an error. A pending wait
holds the handle open for at most twice `timeoutMs`. On the server it throws, so the Suspense fallback is rendered there. A `useSuspenseQuery` for a query started at render is not built.
See [suspending read](design.md#suspending-read-r29).

**R30. Per-type freshness.** ([#103](https://github.com/Dastari/graphql-orm-client/issues/103), from [#85](https://github.com/Dastari/graphql-orm-client/issues/85)). A per-type
`staleMs`: how long a record counts as fresh after a server write. A `store-or-network` read answers from the store
only when every record it reaches is complete and fresh. A type with no setting behaves as today, and lifetime fields
(R17) still decide expiry. Whether a stream's coverage keeps a record fresh is decided while building, since live
delivery is never the only path to correct data.
*Acceptance:* with one minute for a type, on the test clock, a `store-or-network` read within a minute of the last write
sends no request and one after a minute sends one; a type with no setting is unchanged; an event's write restarts the
age.
*Built in 0.1.0-alpha.14:* `installFreshness(client, { staleMs })` from its own entry point,
`graphql-orm-client/freshness`, so the main bundle carries only the calls into it. A response, a re-read or an event that
the store accepts restarts a record's age only when it wrote every field the store holds for the record; a partial write, an
optimistic write, a write refused as older, and a restore don't. A list (a record without a key that holds one) able to
reach a type with a setting takes the smallest such setting from when a response last replaced all its rows, so a list is
aged by when it was read, not by its rows, and an empty list ages too. A query field that answered null ages on its own.
A stream's coverage doesn't keep a record fresh, and a keys-only event, a `PROPAGATED` delete, an event whose stream leaves
out fields some fragment reads, or an event for a record no open query holds makes it stale. The decision is made when a
read starts, and skipped for a query that can't reach a type with a setting; an open query doesn't read again when its
records age. `createTestClock().store` now carries `now`, so the test clock drives ages and lifetime expiry. See
[freshness](design.md#freshness-r30).

**R31. A store inspector.** ([#104](https://github.com/Dastari/graphql-orm-client/issues/104), from [#85](https://github.com/Dastari/graphql-orm-client/issues/85)). A
development-only inspector, in its own entry point, shows the records in a client's store, the queries holding each,
the streams covering it, and why a query re-read. It never receives an R9 (`@sensitive`) result or a `no-store`
mutation result, from the store or the network layer, and it drops everything when its client is disposed.
*Acceptance:* in a test it lists a record with its holders and covering stream and records a re-read's cause; nothing
it was given contains a value from an `@sensitive` query or a `no-store` mutation; it holds nothing after dispose; the
main bundle is unchanged.
*Built:* `inspect(client)` from `graphql-orm-client/inspector`, an object API (`records`, `queries`, `streams`, `reads`,
`subscribe`, `dispose`) with no UI. It sees reads only as they start, never a response, and skips mutations and `@sensitive`
queries; it detaches and drops everything inside `client.dispose()`. It never attaches where `NODE_ENV` is `production`, and by
default only where `NODE_ENV` says development or tests. The main bundle is byte-for-byte the same (84,561 raw, 27,168 gzip);
the inspector's own closure is 8,369 raw, 3,494 gzip.

**R32. Both current graphql versions.** An application can use graphql 16 or 17 as the single copy of `graphql`, and
the generated output, operation hashes and schema snapshot are the same text with either
([#80](https://github.com/Dastari/graphql-orm-client/issues/80)).
*Acceptance:* `pnpm check` and `pnpm build` pass with graphql 16 and 17 in CI, the peer range admits both, and anything the
compiler uses that changed between them is handled.
*Built:* peer `^16.9.0 || ^17.0.0`, a CI job on 17, and printing of object values and schema defaults that matches graphql 16.

**R33. Generated input types follow input coercion. Built.** A non-null input object field with a default may be left out, so its
generated type is optional and not nullable (`readonly Limit?: number`), as a defaulted variable already was. Callers no longer repeat
server defaults ([#65](https://github.com/Dastari/graphql-orm-client/issues/65)). *Acceptance:* nested inputs and lists of inputs
generate optional, non-nullable fields for `Int! = 0`, `Boolean! = false`, `[String!]! = []` and similar.

**R34. Version ordering can't turn off unseen.** A configured version field the store can't compare fails generation, naming
the type and field, unless its comparison is declared; decimal integers sent as strings can be declared and are compared exactly
([#74](https://github.com/Dastari/graphql-orm-client/issues/74)). *Built:* `versions` entries are checked against the schema;
`{ field, compare: "decimal" | "number" }` declares the comparison. A value that can't be compared leaves last-write-wins.
*Acceptance:* a non-numeric version field without a declared comparison fails generation with a message naming the type and
field, and with `compare: "decimal"` an older string-versioned write arriving after a newer one is dropped.

**R35. Data holds what the document selects.** The key, `NodeId` and version fields the compiler adds for identity and ordering
are sent and stored, but aren't part of what a query or fragment reads unless its document selects them, so a version advancing
behind a fragment doesn't change the data of the list spreading it
([#87](https://github.com/Dastari/graphql-orm-client/issues/87)). *Built:* the default; `identityFields: "always"` restores
reading them everywhere. *Acceptance:* a `Changed` event for a versioned row whose fields are all behind fragments neither
changes the list query's data nor notifies its subscribers through the store (the list's own R3 re-read, coalesced by
`live.minRereadMs`, still runs), and a document that selects `Id` or the version reads it.

**R36. A response arrives whole.** A response's data and its errors reach a query's state in one change, so no render shows a
partial response as complete ([#63](https://github.com/Dastari/graphql-orm-client/issues/63)).
*Acceptance:* under both `partialResults` modes, a refetch that returns a refused field produces no state with the new data and
the previous errors. *Built.*

**R37. A left-out field is reported.** A response that omits a selected field (a non-conformant server, a gateway that drops a
field, a schema changed under the client) is reported, not silently `ready`: a development warning naming the operation, type,
record and response key, once per operation and path, and an opt-in mode that reports it as an error at that path. No warning for
a null at a nullable field, a field `@skip`/`@include` leaves out, or a legacy `@skip`/`@include` field, and no read loop
([#66](https://github.com/Dastari/graphql-orm-client/issues/66)).
*Acceptance:* a test shows the warning once, its absence for nulls and conditional fields, the strict error at the path, and a
bounded number of reads. *Built:* `missingFields: "warn" | "error" | "off"`.

**R38. Refetch by variables.** `refetchQueries`, on the client and on `mutate`, selects open queries by their variables as well as
by operation, with a predicate or a partial object, so a change stream naming a few records reads only the views showing them
([#67](https://github.com/Dastari/graphql-orm-client/issues/67)).
*Acceptance:* with two open instances on different variables, only the matching one fetches; existing forms are unchanged. *Built.*

**R39. Reads recover by themselves.** A read has a default deadline, with a setting to change or remove it. Opt-in, a read that
failed before any response is retried a bounded number of times with back-off and jitter, never a write, and the wait ends with
disposal or a newer read. Open queries in `error` read again when the browser comes back online
([#72](https://github.com/Dastari/graphql-orm-client/issues/72)).
*Acceptance:* a read that never answers ends in `error` at the deadline. With retry on, a read that fails twice and then succeeds
ends `ready` with no call from the application, and a write is never sent twice. Tests cover disposal during a retry. *Built.*

**R40. Several lists in one query** ([#83](https://github.com/Dastari/graphql-orm-client/issues/83)). A route query with two paginated
lists loads more of either, addressed by its `@connection` key, with `hasMore` per list, and a refresh keeps every loaded range.
The single-list API stays as it was.
*Acceptance:* a query with two `@connection` lists loads more of either independently, and a live refresh keeps both loaded
ranges; tests cover ordering and reconnect replay for the second list.
*Built:* `loadMore({ connection })`, `restart({ connection })` and `QueryState.connections`; see [Pagination](design.md#pagination).

**R41. A list whose cursor is refused** ([#55](https://github.com/Dastari/graphql-orm-client/issues/55)). A keyset cursor is bound to
the entity and filter that issued it, so a list left open across a change that moves its sort keys gets its cursor refused, and
nothing short of discarding the list recovered it. On a refused cursor with no access error, the list starts again from its first
page under the same stored list, keeping record identities and reading the loaded rows again, once per cursor, and says so as a
diagnostic rather than an error. An explicit restart is available for other reasons.
*Acceptance:* a refused cursor on a later page or a refresh's later request restarts once, reads the loaded range again, and
sends no repeated refused request; a server refusing every cursor fails with its error. A real-router case where the sort key
moves between pages is proposed for conformance.
*Built:* `connections.restartOn` (default `CURSOR_INVALID`), `ConnectionState.restarts`, the `cursor-restarted` diagnostic and
`restart()`, tested against the mock network and run against the real router in `conformance/` (from graphql-orm 0.94.0).

**R42. Refetching many records at once** ([#82](https://github.com/Dastari/graphql-orm-client/issues/82)). A view that refetches many
`@refetchable` records at once sent one request each. Calls for one fragment in one tick share one `nodes(NodeIds)` request,
chunked within the router's bound, and each caller still gets its own result.
*Acceptance:* 100 calls in one tick send one request; a missing id among them removes that record only; a failed request leaves
every stored record as it was; tests cover version ordering and disposal during the request.
*Built:* `fragment.refetchNodes` where the schema has `nodes`, and `refetchBatch` (`maxNodes`, default 100, or `false`), tested
against the mock network and run against the real router in `conformance/`.

**R43. Type-signal follow mode for key-less and derived queries** ([#121](https://github.com/Dastari/graphql-orm-client/issues/121)).
Queries over key-less view objects, custom count or summary resolvers, or derived projections can't be followed through `@live`
records and aren't always covered by generated list or aggregate detection. An operation-level `@follows` directive declares which
entity types a query depends on (`@follows(types: ["Ticket", "Vendor"])`), or derives them from the query's selection tree
(`@follows`, including through key-less objects, count-only connections and aggregates). The live layer shares one un-narrowed
`<Type>Changed` stream per followed type across `@follows` queries and `@live` record/list holders, emitting a minimal signal
subscription when no `@live` fragments exist for that type, and coalesces re-reads through `live.minRereadMs`, `liveHealth()`,
`doctor` and `inspect()`.
*Acceptance:* a key-less summary or count query marked `@follows(types: [...])` with no `@live` fragments opens one shared stream
per followed type, coalesces a 100-event burst into bounded reads, shares a single stream with `@live` queries on the same type,
handles keyless followed types, reconnect/replay and disposal, enforces `strict.liveWithoutStream` unless `@poll(reason)` is
declared, and passes a real-router conformance check.
*Built:* `@follows` (`OperationArtifact.follows`, merged into `lists`), signal-only `LiveArtifact` generation, keyless signal
event dispatch, `doctor` probing, unit tests and real-router conformance.

**R44. Generated modules compile cleanly under strict unused-local checks, and camelCase `Changed` streams resolve without extra config** ([#123](https://github.com/Dastari/graphql-orm-client/issues/123)).
Generated TypeScript modules import only the runtime types they actually reference (`LiveArtifact`, plus `FragmentArtifact`,
`FragmentRefs`, `OperationArtifact`, `RelationState` only where emitted), so projects with `noUnusedLocals: true` don't fail
with `TS6196`. When neither `liveField` nor `clientMetadata` names a subscription field and `${Type}Changed` is absent from
`Subscription`, the compiler falls back to camelCase `${lcFirst(Type)}Changed` automatically.
*Acceptance:* generated modules without `@batch`, fragments, or spreads compile under `tsc --noEmit` with `noUnusedLocals: true`,
and a camelCase `<type>Changed` schema compiles `@live`, `@follows`, and `strict.fragmentNotLive` without manual `liveField` or
`clientMetadata`. *Built.*

**R45. Skip automatic HTTP list/count re-reads on `UPDATED` events when no filter, sort, or aggregate field changed, with per-query re-read controls** ([#125](https://github.com/Dastari/graphql-orm-client/issues/125), [#127](https://github.com/Dastari/graphql-orm-client/issues/127)).
A list, count, or grouped aggregate query on a `@live` type does not send repeated HTTP re-reads on events that cannot affect its
result:
- Primary-key `Where` filters (`Eq`/`eq`, `InList`/`inList`/`In`/`in`, plus `And`/`Or` and composite keys) skip re-reads immediately
  whenever an event's key values cannot match the filter, without needing a prior stored snapshot.
- Full, non-propagated `UPDATED` events for held records (via the store) and unheld records on active list streams (via a bounded per-type
  LRU cache of last-seen carried scalars, cleared on reconnect/restart/close/disposal and never written to the store) skip HTTP re-reads
  when every active field referenced by the query's `Where`, `OrderBy`, `GroupBy`, and `Metrics` arguments was carried and unchanged since
  the query's last clean read.
- `CREATED`, `DELETED`, `PROPAGATED` (including `PROPAGATED` `UPDATED`), thin, unseen unheld events (first occurrence), uncarried
  filter/sort/group/metric fields, relation filters, custom arguments, `@follows`, aggregates without explicit `Metrics`, nested lists,
  optimistic layers, restored records, and legacy artifacts continue to re-read conservatively.
- `live.listReread: "always"` restores the earlier unconditional behaviour globally; individual queries (`watchQuery`, `loadQuery`,
  `useQuery`, `usePagedQuery`) can also configure per-query `minRereadMs` and `listReread`.
*Acceptance:* frequent non-filter/non-sort scalar `UPDATED` heartbeats patch held records in-place and cache unheld records in the bounded
LRU with zero repeated HTTP re-reads on lists, count-only breakdowns, paginated lists, and grouped aggregates; primary-key `Where` filters
skip non-matching keys even on `CREATED`/`DELETED`/unheld events; modifying a filtered, sorted, grouped, or aggregated field (via event or
local mutation), `CREATED`, `DELETED`, `PROPAGATED`, thin, or unseen unheld events trigger re-reads; `live.listReread: "always"` and
per-query `minRereadMs` / `listReread` work across shared handles and React hooks. *Built.*

## 4. Proving it

**R20. A test kit.** `graphql-orm-client/test`: a mock transport keyed by operation name that validates
against the schema, and scripted streams including refusal, continuity loss and reconnect, on a
controllable clock. Consumers currently write these mocks themselves, and so can't test freshness.
*Built in 0.1.0-alpha.8:* `createMockNetwork`, `createMockStreams`, `createTestClock`. The client's own tests run
on it.

**R21. Conformance against the real server.** CI runs an example graphql-orm service behind the router
and proves stream admission, keyed streams, continuity codes, node lookup, version ordering and list
behaviour. Mocks can't prove a document is accepted.
*Built:* `pnpm conformance`, separate from `pnpm check`, runs the SQLite example and router
from `graphql-orm-v0.90.1` (router 0.8.1), with a version matrix in CI. It asserts admission,
key modes, continuity frames, `node` and batched `nodes` lookup (`R42`), managed version ordering,
pagination, `CURSOR_INVALID` restart (`R41`), `4401` authentication close recovery (`#73`), and repeats
Node and browser recovery, on Chromium, Firefox and WebKit. See [the coverage and fixture limits](../conformance/README.md).
A conformance failure remains a failure.
The matrix keeps a current graphql-orm and router in it, and the suite follows router changes that alter what it can read, such as
introspection turned off by default ([#56](https://github.com/Dastari/graphql-orm-client/issues/56)), and re-checks what the client
does because of server bugs once they are fixed ([#78](https://github.com/Dastari/graphql-orm-client/issues/78)).
*Acceptance:* CI runs the current graphql-orm release and its router; the contract's status line and rows say what was read or run
at which version; burst loss, `complete` after `error`, and `node` for an unknown id each have a recorded result.
*Built:* CI runs `graphql-orm-v0.90.1`, `v0.94.0`, `v0.126.0` (router 0.11.0) and `v0.261.0` (router 0.23.0); results are in
[the contract](graphql-orm-contract.md).

**R22. Budgets.** Checked in CI: 10,000 rows in the store, a burst of 100 events a second, the
compile time of 250 documents against a 45,000-line schema, the bundle size of the main and react
entry points, and the cost of one socket and store per window with pop-out tool windows open (R19).
The cost of one event must follow what changed, not the length of the list showing it: the burst also runs at 1,000 and
10,000 rows with a limit on time per event ([#68](https://github.com/Dastari/graphql-orm-client/issues/68)).
The same holds for a list of rows a component reads whole: rendering it again with the same rows costs nothing, and a
change to one row reads that row ([#69](https://github.com/Dastari/graphql-orm-client/issues/69)).
*Acceptance:* rendering a parent of `useFragmentList` again with the same rows makes no store subscription changes and
no reads, and a change to one row of N reads one row; a test counts both.
*Built:* `pnpm budgets` and the separate budgets CI workflow. Thresholds, baselines and margins
are in `budgets/limits.json`; the method and one-machine window measurement are in
[the design](design.md#several-windows-r19-and-budgets-r22). A skipped browser measurement is incomplete,
never a pass.

**R24. Release discipline.** *Built:* the rules are in `AGENTS.md`, and `test/release.test.ts` checks the version, changelog and shipped skills agree. While pre-1.0, every breaking change has migration steps in the changelog
and a generator error or warning where one is possible. A behaviour change that alters what a working
application does has a setting. Consumers pin exact versions.

**R25. Agent-ready documentation.** *Built, and tested below.* Skills, `llms.txt` and the README describe the default path first.
An agent following them, with no other knowledge, passes the acceptance test at the top.

## Suggested order

The design for groups 1 and 2, with its direction approved and labelled proposed until built, is in
[proposals/live-by-default.md](proposals/live-by-default.md).

1. **R7, R8, R20, and R6's default.** Failures become visible and testable.
2. **R4, then R2, then R3, then R1.** Live by default turns on last, after what makes it safe.
3. **R5, R11.** Strictness arrives once the default path works, and the exception exists.
4. **R9, R10, R12.** These are safety fixes: pull them forward if a consumer needs them.
5. **R13 to R19, then R21, R22, R24, R25,** in the order consumers ask.

## Decisions from the owner (2026-11-06)

- **R1:** accepted: default on with an opt-out, behind the `live` setting, once R2, R3, R4 and R6 hold.
  Check with the owner before turning it on.
- **R5:** accepted: errors by default for streamless `@live` and for polls without a reason; query
  ownership per project, by globs.
- **R7:** `unconfirmed` and `idle` are added to the states.
- **R19:** one socket and store per window for now; R22 measures it.

## Decisions from the owner and a large application (2026-11-07)

- **R1:** the default stays `explicit` until a large application reports a trial of `live: { default: [...] }` on one area: stream count, refusals, reads per minute and peak operations per connection, before and after. It already holds about 20 of the router's 32 operations per connection, so headroom is the question.
- **Burst read:** on by default with a setting to turn it off, coalesced per query across types, respecting a read in flight and a hidden page, and visible in health.
- **`pollMs`:** no static scan. A heuristic that can flag the wrong call is worse than development and tests catching it.
- **`@batch` reads during render:** accepted on conditions, each with a test: no request during server rendering, no store notification during render, a discarded render leaves only a read, and no double sends under StrictMode.

## The acceptance test at the top: results

Run on 2026-11-07 with fresh agents given only the installed package and an ordinary feature request that didn't mention freshness, then running what they wrote against a real router (graphql-orm 0.90.1, router 0.8.1).

| Run | Used `@live`? | Row created elsewhere | Row renamed elsewhere | Health |
| --- | --- | --- | --- | --- |
| First agent, under `explicit` | No | Never appeared | Never updated | `idle` |
| The same documents, under `default` | Not needed | Appeared | Updated | `live` |
| Second agent, with the generator warning, under `explicit` | Yes | Appeared | Failed, which found a bug in list re-reads | `live` |
| The second agent's documents, after the fix | Yes | Appeared | Updated | `live` |

So under `explicit` this test depends on the reader acting on a warning, and the second agent left the warning on an existing fragment it didn't write. Neither agent used `useLiveHealth` by itself. One run each is evidence and not a proof. This is the case for R1, subject to the trial above.

## What the server needs

Tracked in [graphql-orm-contract.md](graphql-orm-contract.md). Most earlier items shipped in
graphql-orm `0.171.0`–`0.261.0` and router `0.17.0`–`0.23.0` (`GraphqlClientMetadata` v1 build-time JSON
for carried stream fields, lifetimes and batchable relationships; `changed_started`; `changed_replay`;
`key_only_deletes`; `SUBSCRIPTION_SELECTION_UNSUPPORTED`; `aggregate_source`; `mutation_error_outcome`
and `mutation_error_codes`; router `refusalOutcome`, persisted documents, and interpretation fingerprint).
What remains open upstream:

- Router-served delivery of `GraphqlClientMetadata` (currently exported as build-time JSON from each service).
- Applied `Limit` and `Offset` in `PageInfo` (`max_page_limit` is in the semantic catalogue and
  `refuse_oversized_page_limit` can reject oversized limits, but `PageInfo` still omits applied bounds).
- A repeatable multi-page snapshot/revision token for consistent multi-page reads (`#673`).
- One unified connection shape (offset and keyset connections remain separate).
- Independent audience delete notification (`#217`, parked) and in-memory field overlays (`#223`, parked).
- A consistent default time format across generated `String` timestamps (`GraphqlClientMetadata` v1
  `lifetime.encoding` makes declared lifetime fields unambiguous, while arbitrary `String` time columns
  still vary).

**Burst repair:** built, on by default. After at least 32 delivered events in a type's
burst, record and list holders re-read through the shared limiter, coalesced across types.
Health distinguishes these reads. This bounds silent router loss repair after qualifying
bursts; below-threshold or entirely lost bursts still need server continuity signalling.
See [burst repair](design.md#burst-repair-reads) for cost and opt-out.

Read measurement is built: live-layer health exposes cumulative request counts by explicit
cause, open managed stream count and cumulative refused/failed operations. Without a live
layer these counts are absent. Counter changes alone do not notify health subscribers.

A zero keyed cap now requests one whole-type stream for optional `Keys` as well as optional
`Key`. Required `Keys` remains narrowed and health reports `keyRequired`; other values in
keys mode remain ignored. Held-set changes do not replace whole-type streams.
