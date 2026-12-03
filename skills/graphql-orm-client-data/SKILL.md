---
name: graphql-orm-client-data
description: Data flows with graphql-orm-client. Use whenever a component shows or changes server data: fragments and route roots (loadQuery), fragment arguments, @skip/@include, pagination (@paged, @connection), refetching (@refetchable), mutations, write outcomes, secrets (@sensitive), @batch relations, readAll, deleted rows, freshness (installFreshness), persistence, porting from Apollo, and tests.
---

# Fragments, roots, pagination and mutations

Status: early alpha. Check the installed `docs/design.md` for the current API.

## The default path

1. Give each component that shows server data its own fragment, in the same file. Mark it `@live` if the record can change while it's on
   screen (see the live skill).
2. Spread that fragment up to one query owned by the route. Start it in the route loader.
3. Run `graphql-orm-client generate`, or `generate --watch` while you work. Import `graphql` from the generated module, so a wrong field fails the build. Read its warnings: one
   saying a fragment won't update on screen means it should be `@live`.
4. Change data with `useMutation`. Spread the affected fragments into the mutation so the response updates the store.

```tsx
import type { FragmentRefs, LoadedQuery } from "graphql-orm-client"
import { useFragment, useLoadedQuery } from "graphql-orm-client/react"
import { graphql, type TicketsPageQuery } from "./graphql/generated"

const TicketRow = graphql(`fragment TicketRow on Ticket @live { Title State }`)
function Row({ ticket }: { ticket: FragmentRefs<"TicketRow"> }) {
  const { Title, State } = useFragment(TicketRow, ticket)
  return <li>{Title}: {State}</li>
}

const TicketsPage = graphql(`
  query TicketsPage($Where: TicketWhereInput) {
    Tickets(Where: $Where) { Edges { Node { Id ...TicketRow } } }
  }
`)
// In the route's loader: return client.loadQuery(TicketsPage, { Where: where }, { signal })
function Page({ loaded }: { loaded: LoadedQuery<TicketsPageQuery> }) {
  const { data } = useLoadedQuery(loaded)
  return <ul>{data?.Tickets.Edges.map(({ Node }) => <Row key={Node.Id} ticket={Node} />)}</ul>
}
```

## Components declare their own data

- Give every component that renders server data its own fragment, in the same file, on the
  type it renders. Name it after the component (`WidgetRow` → `fragment WidgetRow on Widget`).
- Read it with `useFragment(Fragment, ref)`. The component receives a fragment reference,
  never a raw result object. Type the prop `FragmentRefs<"WidgetRow">`, from `graphql-orm-client`.
- Select only the fields the component renders. To render a child component, spread the
  child's fragment (`...WidgetHealth`) and pass the reference down. Do not select the child's
  fields in the parent.
- You don't need to select `NodeId`, the key fields or `RecordVersion` for the store; the compiler
  adds them to the request. They aren't in your data unless you select them: select `Id` where you
  read it, as a React key on a list row (`Node { Id ...Row }`) or after a mutation. That keeps a
  row's version, which every `Changed` event advances, out of the list's data. `identityFields:
  "always"` in the generator config reads them everywhere, as 0.1.0-alpha.12 and earlier did. A type
  without a `NodeId` or a complete key is stored inside its parent, not as its own record.
- A table or adapter that needs whole rows uses `useFragmentList(Fragment, refs)` instead of one
  `useFragment` per row. Passing `data?.Things.Edges.map((edge) => edge.Node)` on every render is fine:
  it compares rows by record, so a render with the same rows does no work, and a change to one row reads
  only that row.

## Roots own the request

- Only route-level components write queries. A root spreads its children's fragments and
  supplies variables (`Where`, order, page size).
- Never fetch inside a child component to fill in missing data. Add the field to the child's
  fragment instead, so the root's query includes it.
- Start the root in the browser route loader (`client.loadQuery`) and consume its handle with
  `useLoadedQuery`; forward the router abort signal and dispose abandoned handles. `useLoadedQuery` does not
  suspend. `useSuspenseLoadedQuery(handle)` reads the same handle and suspends until it has data (no extra
  request); a first-read error goes to the error boundary (`await handle.refetch()` before resetting it). It
  suspends again only for a new handle: set that in `startTransition` to keep the previous screen. Disposing the
  client makes a reader showing data throw to its error boundary. Browser only; the server renders the Suspense
  fallback, and React reports a recoverable error at hydration. In tests, render it inside `await act(async () => ...)`: React waits on
  the suspended read inside an awaited `act`.
- `@skip`/`@include` on fields, spreads and inline fragments are evaluated with the operation's
  variables: a skipped field is absent, not missing, and its generated type is optional. A conditional
  spread is typed as maybe absent; check `hasFragment(Fragment, ref)` before `useFragment`. A variable's
  default must be the same in every operation that spreads the fragment. A field a `@live` fragment
  selects only conditionally isn't carried by the stream; its holders read it again on an event.
  `conditionalDirectives: "legacy"` is deprecated: remove it and regenerate. `"reject"` keeps the
  old build error. Whole-query hook `skip` is still supported.

## Fragment arguments

When one component is shown twice with different field arguments (two image sizes, two note limits),
give its fragment arguments instead of writing a second fragment:

```graphql
fragment Thumb on Widget @argumentDefinitions(size: {type: "Int!", defaultValue: 64}) {
  Name
  Image(Size: $size)
}
query WidgetPage($Id: String!, $Big: Int!) {
  small: Widget(Id: $Id) { ...Thumb }
  large: Widget(Id: $Id) { ...Thumb @arguments(size: $Big) }
}
```

- Declare each as `name: {type: "<GraphQL type>", defaultValue: <value>}` (default optional). Inside the
  fragment `$name` is the argument; other variables are the operation's.
- Pass a literal or a variable with `@arguments`. One not passed takes its default; without one it acts as an unset
  variable: the field argument is left out and the schema's default applies. A passed operation variable that isn't set
  gets the schema's default too, not the fragment's.
  `generate` fails for a missing required argument, an undeclared one, or a wrong type.
- Each spread's reference carries its own values: `useFragment(Thumb, data.small)` and
  `useFragment(Thumb, data.large)` read different sizes. Spread one fragment twice with different values
  under separate aliases, never twice on one object (a build error).
- `@include(if: $arg)` and `@skip(if: $arg)` on one of the fragment's arguments are evaluated with each spread's value.
- `@live` fragments with arguments work: fields with arguments refresh through the holding query's re-read,
  not the stream. Not under `liveSelection: "as-written"`, and a `@refetchable` fragment can't declare
  arguments (both are build errors).

## Filters and lists

- Map every filter and search onto graphql-orm `Where` inputs. Filtering a downloaded page
  does not filter the dataset.
- Use offset connections for sortable tables and keyset lists for a fixed order.
- For a table with page numbers, mark the offset list field `@paged` and pass `Page: $Page`
  (graphql-orm's `PageInput`). Read it with `usePagedQuery(Query, variables, { pageIndex,
  pageSize, scope })`; `pageIndex` counts from 0. Feed `totalCount`, `pageCount`,
  `hasNextPage`/`hasPreviousPage` to the pager and dim the rows while `placeholder` is true (the
  previous page is shown while the next loads). Pass `scope` (the vendor, say) to keep rows
  on screen across a filter change; without it, only page changes keep them. Order by a unique last
  key (`{ Id: ASC }`) so pages don't overlap, and keep `pageSize` within the server's maximum (100).
  Don't build `Limit`/`Offset` by hand, and don't put the page in component state twice.
- For an infinite list, mark the list field `@connection(key: "...")` and pass its paging
  argument as a variable (`Page: $Page`). Call `loadMore()` from `useQuery`, and show
  `loadingMore`/`hasMore`. Pages merge into one list per filter; a refresh keeps the scrolled
  pages. It works on keyset inputs (continues after `EndCursor`) and offset `PageInput`
  (continues at the rows loaded).
- A query can hold several `@connection` lists. Give each its own `key` and its own paging
  variable (`$OpenPage`, `$ClosedPage`); call `loadMore({ connection: "closed" })` and read
  `connections.closed.hasMore`/`loadingMore`. Plain `loadMore()` and `hasMore` are the first list's.
  Keyset lists sharing one paging variable can't load more: `loadMore` rejects and says so.
- When the server refuses a keyset cursor (`CURSOR_INVALID`, after a deploy moves the sort keys),
  the list starts again from its first page by itself and reads the loaded rows again; don't add
  your own recovery or change variables to get a fresh list. `connections[key].restarts` counts it.
  Call `restart({ connection })` when your app knows the cursors no longer hold for another reason.

## Refetching one record

- Mark a fragment `@refetchable` to refresh its record alone (a detail panel's refresh
  button, after an action whose effects the response doesn't carry). Use
  `useRefetchableFragment` or `client.refetchFragment`; don't refetch the whole root.
- It needs the router's `node(NodeId)` lookup and a type that implements `Node`, and the
  fragment can't use operation variables. The compiler says which is missing.
- `found: false` means the record is gone or no longer readable; it has been removed from the
  store. Show that, rather than the stale record.
- Calls for one fragment made in the same tick (a list of refetchable rows) go out as one
  `nodes(NodeIds)` request, in chunks of `refetchBatch.maxNodes` (default 100, the router's bound),
  when the schema has `nodes`. Each call still gets its own `found` and errors; don't batch by hand.

## Porting from Apollo

- `skip: true` → `{ skip: true }` (or `variables: null`); the status is `idle`.
- `fetchPolicy` → `policy`: `cache-first` is `store-or-network`, `cache-and-network` is
  `store-and-network` (the default), `network-only` is the same. There is no `no-cache` for queries;
  for a mutation use `policy: "no-store"` (see Mutations).
- `pollInterval` → `pollMs`, after declaring `@poll(reason: "...")` on the query. `refetch(vars)` merges and switches, as in Apollo.
- `errorPolicy: "none"` → treat `query.errors.length` as an error; codes are on
  `errors[i].extensions.code`. `useMutation`'s `error` is an `OperationError` with the same codes.
- `client.query` → `client.query(Query, variables, { policy, signal })`, resolving `{ data, errors }`.
- `refetchQueries` → `client.refetchQueries([Query, "Name"])` or `mutate(..., { refetchQueries })`. To read again only the open
  instances showing some records, pass `{ query: Detail, variables: (v) => changed.has(v.Id) }` or `{ query: Detail, variables: { Id: "a" } }`.
- `useSubscription`/`client.subscribe` for a plain subscription document → the same names; they
  use `live.subscribe`. For records that should stay current on screen, use `@live` instead.
- Offset `fetchMore` → `@connection` + `loadMore()`; offset tables with `previousData` → `@paged`.
- `cache.writeQuery`/`modify`/`evict` have no equivalent. Spread the affected fragments into the
  mutation, refetch the list, or rely on live events.

## Mutations

- In components, use `useMutation(Mutation)`: `commit(variables, { optimisticResponse, signal,
  refetchQueries, policy })`, `inFlight` and `error`. `commit` rejects on failure, so await it or catch it.
- A result without a key (a hand-written result object, rows, a scalar) is fine: it is stored
  inside the mutation's root, and the keyed records in it are normalised.
- A mutation that returns a one-time secret (credential, ticket, download link) must be committed
  with `policy: "no-store"`: `commit(variables, { policy: "no-store" })` or
  `client.mutate(Mutation, variables, { policy: "no-store" })`. The caller gets the full typed result,
  and nothing from the response is written to the store, not even keyed records in the same payload,
  so no view updates from it; add `refetchQueries` if views must change. It can't be combined with
  `optimisticResponse`. Without it, the response is stored and unkeyed objects stay until garbage
  collection. Don't copy the secret into long-lived state, and don't select it in a query.
- Spread the fragments of the views the mutation affects into its selection, so the response
  updates the store.
- Use an optimistic update only when the result is predictable. Lists aren't edited for you and
  there is no updater: pass `refetchQueries` for lists a mutation adds to or removes from.
- Use the generated mutations (`Create…`, `Update…`, `Delete…`). Do not ask the backend for
  hand-written resolvers.

## Testing

`graphql-orm-client/test` has what a test needs, with no test runner dependency. Don't write your own mock
transport: scripted frames only prove something if they match what the router sends.

```tsx
import { createMockNetwork, createMockStreams, createTestClock } from "graphql-orm-client/test"

const clock = createTestClock()
// With `schema`, a document or variables that no longer fit fail the request.
const network = createMockNetwork({ schema, operations: { TicketPage: { data: { Ticket: ticket } } } })
const streams = createMockStreams({ schema })
const client = createClient({
  network,
  store: clock.store,
  polling: clock.polling,
  live: { artifacts: live, subscribe: streams.subscribe, ...clock.live },
})

// Then render with ClientProvider and drive it, inside act() when React renders it.
await clock.tick(100)                                // pass time, let requests settle
streams.one("LiveTicket").emit({ ...ticket, Title: "new" })
streams.reload()                                     // the router retired its graph
await clock.tick(1000)                               // the stream restarts and the query reads again
expect(client.live.status().Ticket.subscriptions).toBe(1)
```

- An operation with no answer fails, and so does a request that doesn't fit `schema`. A query keeps a
  rejection in its state, so check `network.failures` where a test could miss it.
- On one stream: `emit`, `next`, `refuse(code, { frame })`, `loseContinuity`, `reload`, `unavailable`,
  `fail`, `end`. `streams.reload()` and `streams.fail()` act on all of them; `streams.fail({ code: 4401, reason: "Unauthorized", wasClean: true })`
  closes them for authentication. `streams.reconnect()` is a
  socket drop the transport recovers from by itself, where nothing ends: use it with `onReconnect`.
- `clock.advance(ms)` fires timers without letting promises settle; use `clock.tick(ms)` when a request is
  involved.
- `clock.store` carries the clock's `now`, so lifetime expiry and freshness ages follow it. To keep `Date.now` for those, pass
  `store: { ...clock.store, now: Date.now }`. The clock starts at 1,000,000 ms, in January 1970, so a lifetime value from a real
  date (`1_700_000_000` seconds) is in the future and reads as valid: give expiries relative to `clock.now()`, or start the clock
  later (`createTestClock(Date.parse("2026-01-01"))`). Such an expiry is decades away on the clock, so `clock.pending()` shows
  its timer capped at `ms: 2147483647`.

## Secrets, write outcomes and partial results

- Put `@sensitive` on a query or mutation whose result must stay out of the store: tokens, one-time secrets. Results are plain
  values with fragments expanded, not fragment references. Use `client.query` for a sensitive query: watching one is an error,
  because a watch retains results. A sensitive document spreading a `@live` fragment fails the build.
- Use `client.mutateOutcome`, or `commitOutcome` from `useMutation`, when the UI must tell the user whether a write happened. Status is
  `confirmed`, `refused`, `failed` or `unconfirmed`. `mutate` and `commit` are unchanged. A write is never retried: pass `reconcile` to
  read the record again after an `unconfirmed` one, and call again yourself after step-up authentication. A write confirms when
  every root has `Success: true` (or camelCase `success: true`) and there are no errors, or when every error carries
  `extensions.outcome: "committed"` (`"refused"` and `"failed"` map directly; on router 0.20.0+, keep default
  `maskSubgraphErrors: "all"` or subgraph `extensions.outcome` is stripped). For a mutation with no `Success` field, pass `confirm: data => ...` naming
  what your schema guarantees (say, a non-null root, but only for a result with no `Success` or `Error` field). It's never asked
  about a response with errors. Pass `refusedCodes` (for example `["NOT_FOUND", "CONFLICT"]`) for codes your server sends only when
  nothing was written; a write reads as `refused`, without a re-read, only when every root field the mutation selects is null with
  its own such error at that root's path. A nested error, a pathless one, or a root with no error of its own stays `unconfirmed`. A response with no `data` is `refused` when `extensions.outcome: "refused"` is present (router 0.17.0+ `refusalOutcome: true`) or for known pre-execution parse, validation, auth, persisted-document, limit and misconfiguration codes: a router
  can answer a failure after a commit without `data`.
- To decide what to do about a failure, use `classifyError(error)`, never the message text. Pass it `query.error`, what `commit`
  rejected with, or `query.errors`. Switch on `kind`: `conflict` (a stale `ExpectedVersion`: reload the record), `cursor-invalid`
  (start the list again; `reason` carries `extensions.reason` such as `AUTHORIZED_PAGE_CURSOR_EXPIRED`), `not-found`, `unauthenticated`, `forbidden`, `unavailable` (try later), `network` (no response: for a
  write the outcome isn't known), `internal` (the server masked the cause; quote `correlationId`), `cancelled`, and `unknown`, which
  every switch must handle. A generated update or delete of a missing row isn't a top-level error: it answers `Success: false`
  (or `success: false`). On services with `mutation_error_codes`, pass the result object to `classifyMutationResult(result)` to
  classify `ErrorCode`/`errorCode` without parsing message text; otherwise check `Success`.
- A failed refetch keeps the rows already shown: `status` is `error`, `error` is set, and `data` is the last good result. Show the
  error beside the rows, not instead of them. Don't render a failed read as an empty list.
- Use `errorsAtPath(errors, ["alias"])` to show one refused root or alias beside the rest of the response. Set
  `partialResults: "preserve-errors"` on the client so a refused field doesn't overwrite a good stored value with null. A
  response's data and its errors reach the query state in one change, so a render never sees new data without its errors.
  Note that from router 0.17.0, nested `@authenticated` / `@requiresScopes` checks fail closed with no `data` rather than returning partial data.
- A response that leaves out a selected field logs a warning outside production, naming the operation, type, record and key. Fix the
  server or gateway, or regenerate; don't paper over it with a default. `createClient({ missingFields: "error" })` reports it in
  `errors` at that path instead (code `RESPONSE_FIELD_MISSING`).


## Polling and query owners

A query passed `pollMs` declares why: `query Name @poll(reason: "...") { ... }`. `queryOwners` globs say where queries may be written. See the live skill.

## Reading everything, counts and deleted rows

- `readAll(client, Query, variables, { limit, pageSize?, signal? })`, from `graphql-orm-client/read-all`, returns `{ rows, total, truncated }`, for one root `@connection` selecting
  `PageInfo { TotalCount }`. The limit is required, and a missing total throws. It's a one-time read: watch a root for freshness.
- Aliased counts, several counts in one document, and generated aggregates stay current like lists, on types the project made live. When the
  service enables `aggregate_source = true`, the compiler reads the source entity directly from `<Entity>AggregateResultRow.SourceEntity`;
  otherwise it matches a unique connection input. An aggregate whose source entity the schema can't establish isn't covered: poll it.
- A record can disappear under a mounted component. `useFragment(Fragment, ref, { deleted: "null" })` types that as `D | null`, so handle null before
  reading fields. `store: { deletedRecords: "omit" }` drops missing rows from lists while the query re-reads. Both are opt-in.


## Lifetime

Declare generator `lifetimes` only when the service guarantees the field's meaning and format
(`unix-seconds`, `unix-milliseconds`, `rfc3339`, or `sqlite-utc` with optional fractional seconds),
or supply `clientMetadata` (`GraphqlClientMetadata` v1) to populate them automatically.
Regenerate to adopt. Handle `QueryState.lifetime` (`expired` or `unknown`); unknown time values
are not proved valid. Formats and diagnostics are in the installed design.

## Freshness

`store-or-network` (what `loadQuery` and `client.query` use) answers from complete stored data however old it is. To read again
once a type's records are older than some period, install freshness once, right after `createClient` and before any read:

```ts
import { installFreshness } from "graphql-orm-client/freshness"
installFreshness(client, { staleMs: { Ticket: 60_000 } })
```

- A `store-or-network` read then answers from the store only while every `Ticket` it reaches, and every list that can hold
  one, was written whole by a response or an event within the last minute. Otherwise it reads, showing the stored data meanwhile.
  A query field that answered null (`Ticket(Id:)` with no such ticket) is asked again after the minute too.
- A watched query decides when it opens. An open query doesn't read again when its records age: use `@live` or `pollMs` for that.
- Types left out behave as without it. `store-and-network` and `network-only` are unchanged.
- An optimistic write, a restored record, and a stream with no event don't make a record fresh. A keys-only event, a
  `PROPAGATED` delete, or an event for a record no open query holds makes it stale. A lifetime field still expires a fresh record.
- A response, mutation response or event restarts a record's age only when it carries every field stored for the record. One that
  carries fewer, such as a polled summary or a mutation selecting two fields, leaves the age as it was, so the detail that read the
  other fields is read again on time. Select the fields a detail shows in the mutation's response if it should count.
- In tests, `store: clock.store` from `createTestClock()` drives the ages.

## Persistence

Use `persistClient` from `graphql-orm-client/persistence` only with an explicit identity key, generated
`schemaHash` (enable generator `persistence: true`) and a deployment revision in `serverRelease`
(`onInterpretation` on `createHttpNetwork` and `graphqlWsTransport` surfaces the router's
`graphql-orm-interpretation` / `graphqlOrmInterpretation` fingerprint to detect server semantic changes).
Await `ready` before starting reads; show
`QueryState.stale` until a network write confirms restored data. Dispose the client before an identity
change. Sensitive operations and no-store mutation results are excluded automatically.
Adapter, budget and failure behaviour are in the installed design.

- **On sign-out, call `persistence.clear()`, then dispose.** Disposing alone keeps the saved data, and nothing else removes it. `clear()` also stops the identity's other windows saving it.
- **In a pop-out or other secondary window, pass `readOnly: true`.** It restores and never writes or deletes. Without it, the window's own smaller snapshot can replace the main window's.
- A snapshot older than `maxAgeMs` (default 7 days since its last write) is deleted and not restored; `maxAgeMs: Infinity` restores any age. Pass `now` to control the clock in tests.
- A store larger than `maxBytes` (default 1 MiB) saves nothing until it fits again, and reports `PERSISTENCE_SIZE` once. Watch for it in `onDiagnostic` and raise `maxBytes` if the working set is larger.

## Batched relation names

For repeated singular relations, use
`Vendor @batch(foreignKey: "VendorId", root: "Vendors", key: "Id") { ...VendorBadge }`.
When `clientMetadata` (`GraphqlClientMetadata` v1) provides single-field batchable, filterable relationship
metadata, you can omit `foreignKey` and `key` (`@batch(root: "Vendors")`), and the compiler rejects
non-batchable relations at build time.
Install `installRelationBatching(client)` from `graphql-orm-client/relations` before opening
queries and regenerate. With no `document`, as when rendering on a server, nothing is sent and the relation stays
`pending`. Supply the schema's actual mapping and list root. Keep the limit
within the service's page maximum (default 100). Render `pending`, `missing`, `error` and
`ready` separately. In `ready`, pass `.data` to the related fragment reader. Mark related
fragments `@live` when live delivery is wanted. See the installed design's section on batched relation reads.
