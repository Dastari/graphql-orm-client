---
name: graphql-orm-client-server
description: Model a graphql-orm service so graphql-orm-client can normalise, page and live-update its data. For backend agents changing entities, relations, roots or write paths.
---

# Serving graphql-orm-client

graphql-orm-client relies on server guarantees instead of client configuration. A backend
change that breaks one of these leaves the client with stale or duplicated data.

## Do

- Model data as graphql-orm entities and relations, and compose every root with
  `schema_roots!`. Hand-composed roots silently drop generated roots. Pass
  `schema_roots!(client_metadata: true)` (graphql-orm 0.171+) and export `GraphqlClientMetadata` v1
  JSON so the client compiler knows each entity's carried stream fields, lifetime policy and
  batchable relationships at build time.
- Keep `Id` (the complete primary key) stable in format and meaning. The client's `NodeId` is
  the type name plus this key. Ids need only be unique within their type.
- Declare `federation_key` on every entity the router serves.
- Add a managed version (`#[graphql_orm(version = "managed", default = "0")]`, i64, from graphql-orm 0.84.0)
  to rows that are rewritten in place while users watch them: sessions, outcomes, snapshots,
  tickets, state rows. A bare `#[graphql_orm(version)]` is compare-and-swap only. Use
  `update_expected_version = "required"` where every update must check versions.
- Add `node_id` (`#[graphql_entity(node_id)]`, graphql-orm 0.86.0) to entities whose fragments
  should be refetchable on their own.
- Set `propagate_change = "up"` on relations whose parent views show child state (and optionally
  `propagate_change_action = "updated"` when child deletes should emit `UPDATED` on the parent). From graphql-orm 0.93.0 deleting a
  child notifies its parent too (#290). Regenerate the client before adopting 0.93.0: a module generated before
  0.1.0-alpha.10 treats that event as the parent being deleted.
- Enable `key_only_deletes` (graphql-orm 0.187.0+) or grant `RowPolicy::can_read_deleted_preimage`
  where clients must see deletes: without either, `DELETED` doesn't reach subscribers.
- Enable the client-alignment opt-ins where available:
  - `changed_started = true` (graphql-orm 0.172.0+): emits `Started: true` after authorization so
    quiet streams confirm as `live` immediately and `doctor` confirms admission without waiting.
  - `changed_replay = true` (graphql-orm 0.221.0+): emits `Cursor` and accepts `After` so reconnects
    replay missed events without a full refetch (ending with `SUBSCRIPTION_REPLAY_RESET` on retention gaps).
  - `subscription_selection_unsupported_code(true)` (graphql-orm 0.171.0+): distinguishes unsupported
    stream selections (`SUBSCRIPTION_SELECTION_UNSUPPORTED`) from generic `INVALID_INPUT`.
  - `aggregate_source = true` (graphql-orm 0.172.0+): exposes `SourceEntity` on generated aggregate
    rows so the client links aggregates directly to their live entity stream.
  - `mutation_error_outcome(true)` and `#[graphql_entity(mutation_error_codes)]` (graphql-orm 0.171.0+):
    emit structured `extensions.outcome` (`committed`, `refused`, `failed`, `unknown`) and coded
    `ErrorCode` on generated mutation results (`classifyMutationResult`).
- On `graphql-orm-router`:
  - Enable `"refusalOutcome": true` (router 0.17.0+) so pre-execution refusals carry `extensions.outcome: "refused"`.
  - **Keep `maskSubgraphErrors` at its default `"all"` (router 0.20.0+)** if clients rely on subgraph
    `extensions.outcome`: `"allowlist-by-code"` and `"none"` strip `extensions.outcome` from subgraph errors.
  - Load the client's `persistedManifest` JSON in router `persistedDocuments` when enforcing an operation allow-list.
  - Expect nested `@authenticated` / `@requiresScopes` failures (router 0.17.0+) to fail closed with no `data` key.
- Keep fields that must update live as persisted scalars. A `Changed` payload refuses relations and
  computed fields. Before graphql-orm 0.92.0, `node_id` and generated `RecordVersion` don't work on an entity with
  relation fields (#270, #288).
- Write live state through the ORM's write paths (generated mutations, repository writes,
  transaction writes). Only those emit `Changed`.
- Treat lifetime fields (`expires_at`, `valid_until`) as data. Expiry emits no event.

## Do not

- Add hand-written `NodeId` fields, `node` resolvers, signal subscriptions (`…Updated: Event!`)
  or multi-key subscriptions. graphql-orm generates these; report a gap there.
- Persist every heartbeat to produce events. Persist the state *transitions* a heartbeat
  sweep already decides (connected, delayed, offline) when they happen; steady state then
  writes nothing, and the generated `Changed` carries every transition.
- Reuse an entity's `Id` for a different record, or change its encoding without coordinating
  with the client's consumers.

Read the installed `docs/graphql-orm-contract.md` for the status of each guarantee.

## Real-server conformance

In this package's repository, `pnpm conformance` runs the generated SQLite example
behind the real router, separately from `pnpm check`. CI runs `graphql-orm-v0.90.1` and `v0.94.0`
(router 0.8.1), `v0.126.0` (router 0.11.0), and `v0.261.0` (router 0.23.0). See `conformance/README.md` for setup, assertions
and fixture accommodations. Computed and relation stream refusals are real
`next` error frames (`INVALID_INPUT`, or `SUBSCRIPTION_SELECTION_UNSUPPORTED` when enabled), followed by `complete`; a managed version
is admitted. `NodeId`, and a federated field keyed on it, are refused the same way on 0.90.1 and admitted from 0.92.0. A
persisted Id-key federated field is admitted and fetched per event on all tested versions.
Do not infer that a compiler-valid stream is admitted by the deployed server.
