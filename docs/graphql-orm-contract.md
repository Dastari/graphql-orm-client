# graphql-orm contract

What the client needs from graphql-orm and its router, and where each item stands. Every
addition to graphql-orm is opt-in and ships through graphql-orm's normal release process. The
client never works around a missing item by guessing.

Status checked 2026-12-03 against tag `graphql-orm-v0.261.0` (`workspace-2026.12.03.1`, graphql-orm `0.261.0`,
graphql-orm-router `0.23.0`), the latest release: its changelogs, ORM source and router source were read, and the
conformance matrix runs against `graphql-orm-v0.90.1` and `v0.94.0` (router `0.8.1`), `v0.126.0` (router `0.11.0`)
and `v0.261.0` (router `0.23.0`). Rows that name no later version were checked against `0.90.1` / `0.94.0` / `0.126.0` / `0.170.0`
and re-verified against `0.261.0`. Findings come from reading source unless a row says it was run. "Proposed" means not yet
filed or agreed with graphql-orm.

R21 runs the assertions in `conformance/` against **graphql-orm-v0.90.1
(revision adfa608d), router 0.8.1, SQLite**, rather than a hand-written entity-event
subgraph, and in CI also against `graphql-orm-v0.94.0` (router 0.8.1), `graphql-orm-v0.126.0` (router 0.11.0) and
`graphql-orm-v0.261.0` (router 0.23.0). Verified: empty `Keys` matches no rows; key/keys/unkeyed delivery; managed
`RecordVersion` delivery and advancement; NodeId agreement, router `node` lookup and batched `nodes` lookup (`R42`);
filter/sort/count/offset/keyset reads; `CURSOR_INVALID` keyset restart (`R41`, from graphql-orm 0.94.0);
`4401` WebSocket authentication close pause and `reconnectLive()` (`#73`); preimage-gated deletes; reload and connection
limit frames. NodeId, relation, computed Summary and a hand-written RecordVersion
produce **`next` with `INVALID_INPUT`, then `complete`** (or `SUBSCRIPTION_SELECTION_UNSUPPORTED` when opted in from 0.171.0). **Federation changes the fact list:** `Vendor.RemoteName`, owned by the second
subgraph through a persisted Id key, is admitted and fetched per event. The same
extension pattern on Widget using the NodeId key produces `INVALID_INPUT` on 0.90.1 and is admitted from 0.92.0.
Federated fields cannot all be classified as refused; admission depends on the
selection the router sends to the source subgraph. Continuity codes run through the real ORM adapter on deterministic test-owned
lagged/closed channels, not by overflowing a generated event bus over a slow socket.

**Server integration gap found by R21:** 0.90.1's operation catalogue omits
`ExpectedVersion` on managed mutations, which prevents the router accepting its
generated descriptor unchanged. The fixture supplies argument metadata from its
served SDL and recomputes protocol fingerprints. Composite placeholder mutations
also lack catalogue metadata; Slot uses repository writes and is excluded from
GraphQL mutations. See [conformance](../conformance/README.md) for reproductions
and recovery coverage.

| Need | Why the client needs it | Status |
| --- | --- | --- |
| Complete key on every entity | The store's `NodeId` is built from it | Exists. Every generated entity has a primary key, possibly composite |
| `federation_key` on every routed entity | Records can be looked up by key across subgraphs; basis for `node` | Exists, opt-in per entity |
| Global `NodeId` and a router `node(NodeId)` lookup | Refetch one fragment (`@refetchable`); one identity across subgraphs | Released in graphql-orm 0.86.0 and graphql-orm-router 0.8.0 (#260): `#[graphql_entity(node_id)]` generates `NodeId: ID!` and `@key(fields: "NodeId")`; the router hosts `interface Node`, `node(NodeId)` and `nodes(NodeIds)` (default bound 100). Encoding: base64url of `[typename, ...keyParts]`, checked against graphql-orm's shared vectors. **A missing row** ([graphql-orm#490](https://github.com/Dastari/graphql-orm/issues/490), closed; router 0.13.0 kept the documented contract, run on routers 0.8.1, 0.11.0, 0.15.5 and 0.23.0): `node` for a NodeId of a composed type with no row returns the router's own `{ __typename, NodeId }` when the query selects only those, and `null` with no errors once it selects an owner field. A NodeId of a type the router doesn't compose, or one that doesn't decode, is `null`. A `@refetchable` fragment selects owner fields, so `refetchFragment` of a row deleted elsewhere gets `null` and removes the record. Where `NodeId` exists the client stores records under it, so composite and non-`Id` keys need no `keys` configuration. The client relies on the decoded type name being the object's own `__typename`, and ignores a `NodeId` that names another type; no hand-written `NodeId` fields in services. Before 0.92.0 an entity with relations can't declare `node_id` (#270), and a `Changed` payload can't select `NodeId` (run on 0.90.1). Both are fixed in 0.92.0 (#312). New stream projections omit it on every version and encode identity from key fields. Legacy `as-written` projections select it, so they're refused before 0.92.0. `refetchFragment` batches calls in one tick into `nodes(NodeIds)` (entries in the order of `NodeIds`, null for an id of a type the router doesn't compose, `INVALID_INPUT` past the bound) and relies on that order; the bound isn't in the schema, so the client takes it as `refetchBatch.maxNodes`. A null entry without errors removes only its record. Both `node` and batched `nodes` (`R42`) run against the real router in `conformance/` |
| Record version | Drop an older poll result that arrives after a newer event | Bare `#[graphql_orm(version)]` is compare-and-swap only, so ordinary writes don't advance it. Managed versions (`version = "managed"`, advanced by every generated write) and an optional `ExpectedVersion` are released in graphql-orm 0.84.0 (#259). graphql-orm 0.87.0 (#264) also serves a managed version as `RecordVersion: Int!`, with the declared field's read policy; the client selects it and orders by it with no configuration. Entities with relations work from 0.92.0 (#288, #312). `update_expected_version = "required"` (#851) lets services require `ExpectedVersion` on generated updates. Generated `RecordVersion` maps to the persisted managed column and its subscription policy before validation; a hand-written `RecordVersion` is computed and refused |
| `<Entity>Changed` subscriptions carrying the entity | Write changes into the store without a refetch | Exists for write-capable entities. Filters: `Actions`, one exact `Key`, a bounded `Keys`, and opt-in `ChangedWhereInput` (#994) plus `#[graphql_orm(subscribe)]` (#808) for custom subscription filtering/hooks. A stream narrowed by key sees nothing about other rows, so it can't report a new row. Payloads carry persisted, subscribable scalars only: selecting a relation or computed field refuses the whole stream (`INVALID_INPUT`, or `SUBSCRIPTION_SELECTION_UNSUPPORTED` from 0.171.0) |
| `Changed` for a list of keys | One subscription per type, not one per record | Released in graphql-orm 0.85.0 (#261): a bounded `Keys` argument, default maximum 500. The client uses it automatically |
| Continuity signal | Know when a subscriber missed events, so it can refetch | Released in graphql-orm 0.88.0 (#225): a stream that falls behind ends with `SUBSCRIPTION_CONTINUITY_LOST`, a closed channel with `SUBSCRIPTION_SOURCE_CLOSED` (a `next` frame with the error, then `complete`). From router 0.9.0 the router also ends a stream with `SUBSCRIPTION_CONTINUITY_LOST` when it drops frames, as an `error` frame (see below). With `changed_replay = true` (0.221.0, #668), a cursor that has fallen out of retention ends with `SUBSCRIPTION_REPLAY_RESET`. The client subscribes again (clearing the cursor on reset), then refetches the roots showing that type |
| Upward change propagation | Parent views update when a child changes | Exists, opt-in per relation: `propagate_change = "up"`. Cross-crate propagation shipped ([graphql-orm#249](https://github.com/Dastari/graphql-orm/issues/249), closed). A child delete notifies the parent from 0.93.0 (#290): `DELETED` with change kind `PROPAGATED`, null source fields, and the current parent row; services can also opt into `propagate_change_action = "updated"` (#812) so child deletes emit `UPDATED` on the parent instead. `ComputedFieldInvalidation` (#842) adds invalidation metadata for computed fields. The client keeps the parent on `PROPAGATED` deletes and re-reads the queries holding it |
| Which fields a stream can carry | The compiler keeps other fields out of the stream (R2) | **Shipped (build-time JSON):** [graphql-orm#340](https://github.com/Dastari/graphql-orm/issues/340) closed. `schema_roots!(client_metadata: true)` emits `GraphqlClientMetadata` v1 JSON listing each entity's `changed_stream.carried_fields`, `root_field`, `identity_carried`, `started_signal`, and `replay`. The client consumes it via `clientMetadata` (compiler/generator/config) to keep non-carried fields out of full projections at build time. **Remaining gap:** router-served delivery of `GraphqlClientMetadata` is not built yet, so consumers export the JSON at service build time. Without `clientMetadata`, the client still works via full→thin fallback. From router 0.9.1 (graphql-orm#356) introspection keeps the subgraph's key field order (`Site, Name`); the client also matches key order against `NodeId` for router 0.8.1 |
| Introspection | The doctor and `schema pull` read the served schema | Router 0.11.0 turns it off by default: every caller gets `INTROSPECTION_DISABLED` until the router sets `"introspection": true` (`RouterConfig::with_introspection(true)`), and then it needs a valid bearer when authentication is configured. The doctor reports `introspection unavailable or disabled`. Conformance turns it on from 0.11.0 ([#56](https://github.com/Dastari/graphql-orm-client/issues/56)) |
| Connection operation budget during overlap | Replacement needs temporary capacity for both generations | Router 0.8.1 through 0.23.0 counts operation ids in its connection's `operations` set before forwarding a subscribe; the default is 32. `SUBSCRIPTION_LIMIT_EXCEEDED` rejects only the new operation. The client retains baseline coverage, uses ordinary restart back-off and polls newly uncovered records until room is available. This is a capacity failure, not a five-minute selection refusal |
| Stream-started signal | Tell a quiet admitted stream from one that hasn't been answered, and confirm admission promptly (R4, R7, R8) | **Shipped:** [graphql-orm#341](https://github.com/Dastari/graphql-orm/issues/341) closed. `changed_started = true` (graphql-orm 0.172.0) adds an optional `Started: Boolean` argument and `Started: Boolean` payload field on `<Entity>Changed` (emitted after authorization). The compiler detects it automatically, passes `Started: true` and selects `Started`; receiving `{ Started: true }` moves health immediately from `unconfirmed` to `live` (without counting toward bursts), and `doctor` confirms quiet streams immediately as `admitted` |
| Stable refusal code for a stream | Tell an unsupported selection from a denial or an outage (R6, R8) | **Shipped:** [graphql-orm#342](https://github.com/Dastari/graphql-orm/issues/342) closed. `subscription_selection_unsupported_code(true)` (graphql-orm 0.171.0) emits `SUBSCRIPTION_SELECTION_UNSUPPORTED` instead of generic `INVALID_INPUT`. The client triggers full→thin fallback on both codes, maps `SUBSCRIPTION_SELECTION_UNSUPPORTED` to `selection-refused` in `liveHealth()` and `invalid-input` in `classifyError()`, and `doctor` probes thin fallback and reports it distinctly |
| Stable error codes and sub-reasons | Tell a stale version, an expired cursor, a missing row and an outage apart without reading message text (R26) | **Shipped:** top-level `extensions.code` from `OrmErrorCode` plus `extensions.reason` (such as `AUTHORIZED_PAGE_CURSOR_EXPIRED`), mapped by `classifyError`/`classifyErrors` (`ClassifiedError.reason`). For generated result objects (`Success: false`), [graphql-orm#385](https://github.com/Dastari/graphql-orm/issues/385) closed: `#[graphql_entity(mutation_error_codes)]` (graphql-orm 0.171.0) adds structured `ErrorCode` (`errorCode`) on generated mutation results; the client exports `classifyMutationResult` to classify it without parsing free text. A `@connection` list whose cursor is refused with `CURSOR_INVALID` (graphql-orm 0.94.0+) starts again from its first page; `R41` now runs against the real router in `conformance/`. Also added upstream: `RuntimeInt64` (#528) and `GeneratedInputValidation` (#753) |
| Every frame reaches a subscriber, or it is told otherwise | A stream can be trusted while open | Exists from router 0.9.0 ([#359](https://github.com/Dastari/graphql-orm/issues/359)): when the router's executor buffer overflows or a subscriber lags, it ends the stream with an `error` frame carrying `SUBSCRIPTION_CONTINUITY_LOST`. It can't tell whose frames were lost, so it ends every subscription open on the router, and answers a new subscribe with the same error until a second passes with no loss. Before router 0.9.0 the loss is silent. Client burst repair (`live.burstRead`) stays on by default for routers `< 0.9.0` (planned default change to `false` once routers `< 0.9.0` are retired; see [Pre-1.0 deprecation schedule](design.md#pre-10-deprecation-schedule)) |
| `DELETED` reaches subscribers | Lists and records drop a deleted row (R3, R16) | **Shipped (key-only opt-in):** [graphql-orm#666](https://github.com/Dastari/graphql-orm/issues/666) (`key_only_deletes`, graphql-orm 0.187.0) emits `DELETED` with `Entity: null` and `Id` (single-key) or `Key` (composite-key) without requiring `RowPolicy::can_read_deleted_preimage`. The compiler selects `Id`/`Key` when present, and the live layer removes the record (or re-reads on `PROPAGATED`). On services without `key_only_deletes`, `DELETED` still requires `can_read_deleted_preimage`. Independent audience delete notification ([graphql-orm#217](https://github.com/Dastari/graphql-orm/issues/217)) remains open/parked |
| Authentication close on the socket | Tell a socket whose credentials no longer work from an outage, so the client stops reconnecting with them ([#73](https://github.com/Dastari/graphql-orm-client/issues/73)) | Exists (router 0.15.5 through 0.23.0): a missing, invalid or expired bearer closes the socket with 4401 ("obtain a valid token and open a new connection"). The client stops live delivery on 4401 (and 4403) until `client.reconnectLive()` or a newly accepted socket. `UNAUTHENTICATED` on one stream remains a refusal of that stream. `SUBSCRIPTION_AUTHORIZATION_CHANGED` classifies as `unauthenticated`. **Run against the real router** in `conformance/` (`#73`) |
| Nested `@authenticated` / `@requiresScopes` failure | Partial data must not leak past nested auth checks | **Router 0.17.0** ([graphql-orm#729](https://github.com/Dastari/graphql-orm/issues/729)): nested `@authenticated` and `@requiresScopes` directives fail closed at the router with no `data` key and `UNAUTHENTICATED` / `FORBIDDEN` (`extensions.outcome: "refused"` when `refusalOutcome: true`). Clients see an error response with no partial data |
| Graph replacement signal | Streams end when the router replaces its schema | Exists: an `error` frame with `SUBSCRIPTION_SCHEMA_RELOAD`, and the retired connection answers new subscribes with `SERVICE_UNAVAILABLE`. The client restarts, on a fresh connection, and re-reads. Fixed in router 0.8.3 ([#339](https://github.com/Dastari/graphql-orm/issues/339)) so `error` is terminal without a trailing `complete` |
| Sequence numbers and replay | Recover missed events after a reconnect without refetching everything | **Shipped for generated `Changed` streams:** [graphql-orm#668](https://github.com/Dastari/graphql-orm/issues/668) (`changed_replay = true`, graphql-orm 0.221.0) adds an optional `After: String` argument and `Cursor: String` payload field, and ends streams with `SUBSCRIPTION_REPLAY_RESET` when a requested cursor has expired from retention. When both `After`/`Cursor` and `Started` are present, the client tracks cursors per active stream, resumes with `After` on reconnect (skipping full refetch when all active streams for a type resume), and clears the cursor and refetches on `SUBSCRIPTION_REPLAY_RESET`. Custom non-entity subscriptions (`R11` ephemeral streams) still supply their own sequence/resume contract |
| One connection shape | Generic pagination | Planned. Offset connections and keyset lists both exist today; the client supports both until they are unified (`@connection` on either, `@paged` on offset connections) |
| Effective page size and bounds | `@paged` computes `pageCount` from the page size it asked for; `@batch` and list refreshes need the effective cap | **Partly shipped (#667, #674, #456):** `max_page_limit` is published in the semantic catalogue, services can enable `refuse_oversized_page_limit` to return `PAGE_LIMIT_EXCEEDED` instead of silently clamping, and `max_page_offset` defaults to `10_000` (returning `PAGE_LIMIT_EXCEEDED` past it). **Still missing:** `PageInfo` does not carry the applied `Limit` or `Offset`, so keep `@paged` `pageSize` and `live.maxRereadRows` within the service's maximum |
| Repeatable multi-page snapshot | Consistent reads across pages of a list or `readAll` | **Not built (#673):** no multi-page snapshot/revision token exists yet. Concurrent writes between pages can still shift rows across page boundaries |
| Persisted operations | Smaller requests; an allow-list of compiled operations at the router | **Shipped:** [graphql-orm#669](https://github.com/Dastari/graphql-orm/issues/669), [#676](https://github.com/Dastari/graphql-orm/issues/676) (router persisted documents). The client emits the router's `{ "<sha256>": "<text>" }` manifest via `persistedManifest` (checked by `generate --check`) and sends operations by hash via `persisted: "documentId" | "apq"` on `createHttpNetwork`, `graphqlWsSubscribe` and `graphqlWsTransport` |
| Plain named fragments in operation text | Fragment arguments (R28) need nothing from the server | Exists. `@argumentDefinitions` and `@arguments` never reach the router: the client sends a copy of the fragment per argument set, named `<Fragment>_<hash>`, with the values written in. Each copy counts toward the router's `max_tokens` and `max_depth` limits like other text. Run in `conformance/` |
| Shareable shared objects | Two subgraphs must compose | `PageInfo` is shareable. Aggregate result objects are fixed in 0.81.2, and per-entity `<Entity>AggregateResultRow` with `SourceEntity` shipped in 0.172.0 (#372) |
| Lifetime metadata in the schema / metadata | The compiler can configure expiry without hand-written policy | **Shipped (build-time JSON):** [graphql-orm#670](https://github.com/Dastari/graphql-orm/issues/670). `GraphqlClientMetadata` v1 declares per-entity `lifetime: { field, encoding }` (`rfc3339_utc`, `unix_seconds`, `unix_milliseconds`, `sqlite_utc_text`). The client reads it via `clientMetadata` and supports all four formats (including `unix-milliseconds` and fractional seconds in `sqlite-utc`). Without `clientMetadata`, explicit per-type `lifetimes` configuration is still required; names alone never imply expiry |
| Server interpretation fingerprint | Detect semantic/cursor changes across deploys with unchanged SDL (R17) | **Shipped:** [graphql-orm#671](https://github.com/Dastari/graphql-orm/issues/671). The router can emit `graphql-orm-interpretation` on HTTP responses and `graphqlOrmInterpretation` in WebSocket `connection_ack` payloads. `createHttpNetwork` and `graphqlWsTransport` expose `onInterpretation(fingerprint)` so applications can observe changes and validate `serverRelease` |
| Relationship key mappings | Validate and derive `@batch` foreign-key mappings without hand-written duplication (R13) | **Shipped (build-time JSON):** [graphql-orm#672](https://github.com/Dastari/graphql-orm/issues/672). `GraphqlClientMetadata` v1 declares per-entity `relationships` with `key_mapping` (`batchable` + `source_fields`/`target_fields`/`target_filterable`, `not_batchable`, `no_exposed_key`). The client validates `@batch` against it and derives `foreignKey`/`key` when omitted |
| In-memory server state | Connection and liveness changes reach the client as `Changed` | Not needed as an ORM feature for now: a service persists state *transitions* (connected, delayed, offline), not heartbeats, so the generated `Changed` covers them. Field overlay ([graphql-orm#223](https://github.com/Dastari/graphql-orm/issues/223)) remains open/parked |

## Rules for services

These go in each service, not in graphql-orm or the client:

- Write live state only through the ORM's write paths. Writes made around the ORM emit no
  `Changed`, and the client must keep polling that state.
- Compose roots with `schema_roots!`, so no generated root is left out. Pass `client_metadata: true`
  (graphql-orm 0.171+) and export `GraphqlClientMetadata` v1 JSON so the client compiler knows
  carried stream fields, lifetimes and batchable relationships at build time.
- Keep `Id` values stable. The `NodeId` is built on them.
- Add `#[graphql_orm(version = "managed")]` to rows that are rewritten in place while users watch
  them. A bare `version` is compare-and-swap only, and ordinary writes don't advance it. Consider
  `update_expected_version = "required"` (#851) where every update must check versions.
- Give a managed version column an SQL default (the SQLite fixture uses `default = "0"`),
  since generated create inputs omit it.
- Set `propagate_change = "up"` on relations whose parent views show child state (and optionally
  `propagate_change_action = "updated"`, #812, when child deletes should emit `UPDATED` on the parent).
- Enable the client-alignment opt-ins where supported: `changed_started = true` (#341),
  `changed_replay = true` (#668), `key_only_deletes` (#666) or `RowPolicy::can_read_deleted_preimage`,
  `subscription_selection_unsupported_code(true)` (#342), `aggregate_source = true` (#372),
  `mutation_error_outcome(true)` (#371), `#[graphql_entity(mutation_error_codes)]` (#385), and
  `upsert_acknowledge` (#908) where upserts need explicit acknowledgement. On the router, enable
  `"refusalOutcome": true` (router 0.17.0+, #764), keep `maskSubgraphErrors` at its default `"all"` if
  clients rely on subgraph `extensions.outcome` (router 0.20.0+), and configure persisted documents
  with the client's `persistedManifest` where allow-listing is wanted.
- Do not add hand-written `NodeId` fields, `node` resolvers or replacement subscriptions.
  Report the gap to graphql-orm instead.

## R3 list validation and remaining pagination limits

Run against generated graphql-orm 0.90.1 / router 0.8.1 (and matrix versions through 0.261.0 / router 0.23.0):
real filtered/sorted creation, update, totals and both pagination forms.
A list of 40 held rows used one stream with no operation-limit refusal; legacy `maxKeys: 1` used
32 streams and received 8 capacity refusals. Every un-narrowed subscriber incurs a row-policy
check for every event. One no-preimage deletion emitted nothing and repaired on the next event;
preimage-enabled deletes corrected lists in 16/16 runs. From graphql-orm 0.187.0, `key_only_deletes` (#666)
delivers delete identities (`Id`/`Key`) with `Entity: null` without requiring a preimage grant.

`PageInfo` still gives no effective offset maximum or applied page size (though `max_page_limit` is
in the semantic catalogue, `refuse_oversized_page_limit` can turn clamping into `PAGE_LIMIT_EXCEEDED`,
and `max_page_offset` defaults to 10,000; #667/#674/#456). The client exposes
`live.maxRereadRows` (default 100) to match the service configuration and never infers an offset from
short pages. Requests beyond that bound retain the loaded tail with explicit truncated state.
Keyset refresh asks for the loaded rows, up to `maxRereadRows` per request, and follows returned
cursors for the rest, up to `maxRereadPages` (10) requests, with the same retained-tail state.
Generated keyset roots clamp a page above the service maximum unless `refuse_oversized_page_limit` is set.
A repeatable snapshot across pages is still not guaranteed (#673): writes during traversal
can change ordering.

### Write outcomes (R10)

The client can only prove a write's outcome from what the server says. Today that means:

- `Success: true` (or camelCase `success: true`) on every selected root, with no errors, is `confirmed`.
  A caller's `confirm(data)` can take its place for a result with no `Success` field; it's never asked about a response with errors.
- **Explicit `extensions.outcome`:** shipped in graphql-orm 0.171.0 (`mutation_error_outcome(true)`, [graphql-orm#371](https://github.com/Dastari/graphql-orm/issues/371), closed)
  and router 0.17.0 (`refusalOutcome: true`, [graphql-orm#764](https://github.com/Dastari/graphql-orm/issues/764), closed).
  When every error carries the same `extensions.outcome`, `"committed"` maps to `confirmed`, `"refused"` to `refused`,
  `"failed"` to `failed`, and `"unknown"` (or mixed outcomes) to `unconfirmed`.
  > **Important router `0.20.0` caveat (`maskSubgraphErrors`):** From graphql-orm-router 0.20.0, configuring
  > `maskSubgraphErrors` as `"allowlist-by-code"` or `"none"` strips `extensions.outcome` from subgraph errors.
  > Hosts that rely on subgraph `extensions.outcome` for `mutateOutcome` / `commitOutcome` must keep the default
  > `maskSubgraphErrors: "all"`.
- A response with no `data` key and no `extensions.outcome` is `refused` only when every error's code is a pre-execution failure
  the router is known to send: parse, validation, variables, authentication, authorization, persisted document, request limits, or
  pre-execution misconfiguration (`SUBSCRIPTION_ADMISSION_REQUIRED`, `INPUT_VALIDATION_REQUIRED`; the full list is in
  [docs/design.md](design.md#write-certainty-r10)). Hive Router 0.2.19 answers every pipeline error without
  `data`, including `PLAN_EXECUTION_FAILED` and `GATEWAY_TIMEOUT`, which can follow a commit
  ([#62](https://github.com/Dastari/graphql-orm-client/issues/62)). `writeWithoutData: "refused"` restores the earlier rule.
- A caller's `refusedCodes` refuse a write only when no error has an `extensions.outcome`, every error has one of the codes at a
  root field's path (one element), and every root field the operation selects is null with its own such error. Null propagation
  and in-order root execution mean anything less doesn't prove that nothing committed.
- Anything else stays `unconfirmed`, including `Success: false` (unless an error carries `extensions.outcome`), because a generated
  result can report an error from after a commit.

## Aggregates and deletes (R15, R16)

- **Aggregates:** from graphql-orm 0.172.0 (`aggregate_source = true`, [graphql-orm#372](https://github.com/Dastari/graphql-orm/issues/372), closed),
  generated `<Entity>AggregateResultRow` exposes `SourceEntity` (`sourceEntity`), which the compiler reads directly. On older schemas
  using the shared `GraphqlAggregateResultRow`, the compiler falls back to matching the aggregate's input types to a connection root's
  and taking the entity from `Edges.Node`, needing a unique candidate; otherwise it claims no stream coverage and the query must poll.
- **Direct deletes:** from graphql-orm 0.187.0 (`key_only_deletes`, [graphql-orm#666](https://github.com/Dastari/graphql-orm/issues/666)),
  `DELETED` carries `Id`/`Key` with `Entity: null`, so the client deletes the record and refreshes lists without a preimage grant.
  Without `key_only_deletes` or `can_read_deleted_preimage`, direct deletes send nothing and lists correct on their next delivered event or poll.
- **No tombstone:** a late response can restore a removed row, because the deleted record no longer has a version to compare. The read that follows the
  event corrects it.

### Persistence release identity (R17)

From graphql-orm-router 0.23.0 ([graphql-orm#671](https://github.com/Dastari/graphql-orm/issues/671)), the router can emit a server
interpretation fingerprint in the `graphql-orm-interpretation` HTTP response header and `connection_ack.graphqlOrmInterpretation`
WebSocket payload. `createHttpNetwork` and `graphqlWsTransport` surface it through `onInterpretation(fingerprint)`.
Persistence still takes an application-supplied `serverRelease` at attachment time (before any request runs), and an envelope mismatch
discards all connections and cursors along with records; applications can compare or persist the observed fingerprint alongside
`serverRelease`. The client cannot detect an incorrectly reused deployment identifier.

## Batched relation lookup (R13)

Source read at `graphql-orm-v0.90.1` through `graphql-orm-v0.261.0`: `graphql-orm-macros/src/relations.rs` binds declared
`from` source fields to `to` target fields. Served SDL exposes scalar foreign keys and
relation types without encoding the mapping, while `GraphqlClientMetadata` v1 (`schema_roots!(client_metadata: true)`,
[graphql-orm#672](https://github.com/Dastari/graphql-orm/issues/672)) publishes per-entity `relationships` with `key_mapping`
(`batchable`, `not_batchable`, `no_exposed_key`). When `clientMetadata` is supplied to the compiler, `@batch` validates against
it and can omit `foreignKey` and `key` for single-field batchable, filterable relations; without `clientMetadata`, `@batch`
requires them explicitly.

`graphql-orm-macros/src/entity.rs` emits `<Entity>WhereInput` fields only for filterable columns. Generated list roots accept `Where`
and `Page`, returning `Edges { Node }`. `graphql-orm/src/graphql/filters.rs` supplies scalar `InList` lists; String, UUID and Int have
no separate list-length cap in that source, while Signed64 filters limit lists to 256 operands. `graphql-orm` defaults to 50 rows,
with a default maximum of 100 (`max_page_limit` in the semantic catalogue, #667). The client explicitly requests at most 100 keys and
rows, or a lower declared service limit. It never assumes an Id is filterable or guesses a plural root; generated requests are
validated against the served schema.

R13 conformance ran against the real router: 200 Ticket/Vendor pairs,
two parent-page requests and two 100-key related reads, counted in the HTTP bridge
forwarding to the router. Related names were read through masked fragments. The real
R13 scenario runs in Node; the complete suite also runs its browser recovery checks.
Pending, missing, chunk errors, cross-query deduplication, live foreign-key changes,
ordering/version conflicts, disposal, collection, polling and reconnect recovery are
additionally covered by mock tests.
