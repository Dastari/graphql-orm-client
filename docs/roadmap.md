# Roadmap

Each phase is usable on its own. Phases 1 to 5 are built except where noted.

1. **Server contract.** In graphql-orm: `NodeId`, a uniform managed version field (`RecordVersion`),
   `Changed` for a list of keys, `changed_started`, `changed_replay` (cursors and `After` replay),
   `key_only_deletes`, `SUBSCRIPTION_SELECTION_UNSUPPORTED`, `aggregate_source`, `mutation_error_outcome`,
   `mutation_error_codes`, `GraphqlClientMetadata` v1 (build-time JSON), and router persisted documents
   and `refusalOutcome` are released. Router-served client metadata delivery, applied page size in
   `PageInfo`, multi-page snapshot tokens, and one unified connection shape remain open; see
   [the contract](graphql-orm-contract.md).
2. **Colocation on the existing client.** Consumers give each component, or each adapter that
   builds view models, its own fragment, and make sure every query selects stable keys. Fragment
   masking is optional at this stage. It adds most where several components share one query, and
   least where one adapter maps all rows for a table.
3. **Compiler and store.** (Built: the compiler, generator, store, client, React hooks, keyset and
   offset pagination, page-number navigation with `@paged` and `usePagedQuery`, optimistic updates,
   `@refetchable` fragments with batched `nodes` refetch, `@skip`/`@include` evaluation, fragment
   arguments, `useMutation`, plain subscriptions, `client.query`, `refetchQueries` and the HTTP and
   graphql-ws transport.) The codegen preset, the normalised store, `useQuery`, `useFragment`,
   pagination and `useMutation`, behind an API that consumers can adopt one route at a time, with
   the Apollo options a straight port needs.
4. **Live layer.** Built: store-driven `Changed` subscriptions, version ordering, recovery from a
   continuity error, automatic reconnect refetch through `graphqlWsTransport`, immediate stream
   confirmation (`changed_started`), `key_only_deletes`, `SUBSCRIPTION_SELECTION_UNSUPPORTED` thin
   fallback, and `changed_replay` cursor replay (resuming with `After` on reconnect and recovering
   on `SUBSCRIPTION_REPLAY_RESET`). With plain `graphqlWsSubscribe` (without `graphqlWsTransport`),
   an application still calls `client.refetchActive()` after a reconnect.
5. **Persistence and tooling.** Built: opt-in adapter and IndexedDB persistence (R17), per-type
   freshness (`installFreshness`, R30), a development store inspector (`inspect`, R31), and
   persisted-operation manifests (`persistedManifest`) with wire modes (`persisted: "documentId" | "apq"`).

What is still needed for a complete client, with acceptance tests and a suggested order, is in
[requirements.md](requirements.md).
