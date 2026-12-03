---
name: graphql-orm-client-adopt
description: Install graphql-orm-client in an application: pin a version, pull the schema, generate, configure the network and one client per signed-in identity, wire route loaders, and move an Apollo application across route by route.
---

# Adopt graphql-orm-client

Status: early alpha. Check the installed package's `docs/design.md` and changelog before
writing code, and do not invent APIs it does not list.

Install a versioned GitHub release archive (`pnpm add https://github.com/Dastari/graphql-orm-client/releases/download/v<version>/graphql-orm-client-<version>.tgz`), pin that exact version, and keep the lockfile. It needs one copy of `graphql`, version 16 or 17; generated output and schema snapshots are the same with either. While the package is pre-1.0, read the changelog's migration steps for each version you move to. Then read the installed `README.md`, `docs/design.md` and `docs/graphql-orm-contract.md`.
The client only works against graphql-orm services and their router.

1. **Schema snapshot.** Keep the router's SDL in the repository (for example
   `schema/router.graphql`) and refresh it with `graphql-orm-client schema pull --url <router> --token-env TOKEN`.
   Set `schema` in the project config first. Commit the SDL and its `.sha256` sidecar.
   Use `schema pull --check` in CI for server drift; it never writes and an unreachable server fails.
   Credentials come from `--token-env NAME` or `--header-env name=NAME`, never literal flags.
   A credential isn't sent to an `http:` URL on another machine: use `https:`, or pass
   `--allow-insecure-credentials` for a trusted network such as a CI container network.
   It reads the schema by introspection, which graphql-orm-router 0.11.0 and later refuse unless their configuration sets
   `"introspection": true` (exit 5).
   Once the hash exists, `generate --check` also verifies snapshot integrity and provenance.
   After pulling a changed schema, run `generate`. Existing projects without a sidecar keep working.
2. **Generate.** Add `graphql-orm-client.config.json` (`schema`, `documents` as directories or files, not globs, `out`,
   `scalars`; `keys` for composite or non-`Id` keys on types without `NodeId`; `versions` only for a version field other than graphql-orm's `RecordVersion`, or `null` to stop selecting it). A `versions`
   field must be `Int` or `Float`, or generation fails; for a decimal integer sent as a string write
   `{ "field": "Revision", "compare": "decimal" }`.
   When the service exports `GraphqlClientMetadata` v1 JSON (`schema_roots!(client_metadata: true)`), point `clientMetadata`
   (a file path or array of paths, watched by `generate --watch`) at it so the compiler restricts live streams to carried
   fields, populates lifetimes, and validates/derives `@batch` relations. Set `persistedManifest` to a JSON file path to emit
   the router's sorted `{ "<sha256>": "<operation text>" }` persisted documents manifest (verified by `generate --check`).
   Run `graphql-orm-client generate` (`generate --watch` keeps it running and regenerates on each change), and run
   `generate --check` in CI. With `typescript` installed, a `graphql()` call inside a comment or another string isn't a document; without it, every call is. Write every document with
   the generated `graphql()`, one operation or fragment per call, so each carries its own types
   and an invalid field fails the build.
3. **Client.** Create one client per signed-in identity with `createClient`. When the identity
   changes, call `client.dispose()` and pass a new client to the provider; never reuse one. There
   is no `store.scope` option yet.
4. **Network.** Use `createHttpNetwork({ url })` for queries and mutations (a same-origin BFF
   where the project has one; pass `headers` or a wrapped `fetch` for auth). For subscriptions,
   create a graphql-ws client, authenticate it in `connectionParams`, and pass
   `live: { artifacts: live, ...graphqlWsTransport(ws) }`. After a reconnect, streams on services
   with `changed_replay` and `changed_started` resume with their last cursor, and all other live
   types read open queries again automatically.
   Pass `persisted: "documentId"` or `"apq"` to `createHttpNetwork` and `graphqlWsTransport` when the router enforces
   persisted documents from `persistedManifest`. Pass `onInterpretation(fingerprint)` to observe the router's
   `graphql-orm-interpretation` HTTP header and `connection_ack.graphqlOrmInterpretation` payload.
   Write a custom `Network` only when the project needs something these don't do.
5. **Provider.** Wrap the application in `ClientProvider` from `graphql-orm-client/react`.
6. **Routes.** Each route that shows data owns one root query. Start it in the route loader
   with `client.loadQuery(Query, variables, { signal })`, return the handle and read it with
   `useLoadedQuery(handle)`, or `useSuspenseLoadedQuery(handle)` under a `<Suspense>` boundary. Forward router cancellation; dispose abandoned handles. An unused
   handle expires after 30 seconds (`timeoutMs` adjusts this). Mount under the same identity client.
   Server shells render idle; run loaders in the browser. No server data/store handoff is supported.
   To migrate, replace the paired `preload`/`useQuery` calls; keeping them retains the older warm-up
   and mount refetch behaviour.
7. **Migrate gradually.** An application already on Apollo can move one route at a time.
   Move the fragments next to their components first (see `graphql-orm-client-data`, which maps
   Apollo's options). The installed `docs/design.md` has a table under "Coming from Apollo".
   Offset tables become `@paged` queries with `usePagedQuery`; plain subscriptions need
   `live: { subscribe }` even without `@live` fragments.

Verify: the route makes one request on first load, a second visit within the retention
period makes none, and signing out clears every record.

## Network bounds

`createHttpNetwork({ url, reads, writes })` takes `{ deadlineMs, maxResponseBytes }` for each. A read has a 30-second deadline unless
`reads.deadlineMs` says otherwise (`null` removes it); a query past it ends in `error`, classified `network`. Everything else is off
unless set, and a write past its deadline is `unconfirmed`, not retried. See the data skill for `@sensitive`, write outcomes and partial results.

`createClient({ reads: { retry: true } })` retries a watched query's read that got no response (a failed connection or a passed
deadline) with back-off, up to three times; writes are never retried. Queries in `error` read again when the browser comes back
online; `reads: { refetchOnOnline: false }` turns that off.


## Build policies and the live setting

Generator settings `strict`, `queryOwners`, `subscriptionPaths` and `live`: see the live skill.
