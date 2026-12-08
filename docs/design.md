# Design

Status: built for the core client, compiler, live layer, React bindings, and optional subpaths. Implemented and tested:
- the compiler (`compile`, `generate`, `generateArtifacts`, `buildPersistedManifest`, `formatPersistedManifest` from `graphql-orm-client/compiler`), with optional `GraphqlClientMetadata` v1 (`clientMetadata`) and persisted document manifests (`persistedManifest`);
- NodeId;
- the store: normalisation, version ordering, masked reads, conditional selections (`@skip`/`@include`), fragment arguments (`@argumentDefinitions`/`@arguments`), subscriptions, retention and garbage collection, disposal;
- `Client`: `execute`, `watchQuery`, `watchPagedQuery`, `preload`, `loadQuery`, `query`, `mutate`, `mutateOutcome`, `subscribe`, `refetchFragment` (with `nodes` batching) and `refetchQueries` (including by variables);
- transport: `createHttpNetwork` (GraphQL over HTTP, read/write bounds, `persisted: "documentId" | "apq"`, `onInterpretation`) and `graphqlWsTransport` / `graphqlWsSubscribe` (graphql-ws client for the live layer, `persisted`, `onInterpretation`, 4401/4403 authentication close handling);
- `readFragment`, `hasFragment`, `classifyError`, `classifyErrors`, `classifyMutationResult` and `errorsAtPath`;
- React: `ClientProvider`, `useQuery`, `useLoadedQuery`, `useSuspenseLoadedQuery`, `usePagedQuery`, `useFragment`, `useFragmentList`, `useRefetchableFragment`, `useMutation`, `useSubscription`, `useLiveHealth` and `useEphemeralStream`;
- the live layer: `compile(...).live`, `LiveManager`, `createClient({ live })`, full→thin fallback (`INVALID_INPUT` / `SUBSCRIPTION_SELECTION_UNSUPPORTED`), `changed_started` immediate confirmation, `changed_replay` cursor resume and `SUBSCRIPTION_REPLAY_RESET` recovery, `key_only_deletes`, `PROPAGATED` delete re-reads, refusal back-off, list streams, and burst repair;
- the generator and CLI: `graphql-orm-client generate` (`--check`, `--watch`, `persistedManifest`, `clientMetadata`), `schema pull`, `doctor`, and `skills`;
- pagination: `@connection` (keyset or offset, several lists per query, `CURSOR_INVALID` restart), `loadMore`, `restart`, `hasMore` and `loadingMore`;
- page-number navigation: `@paged`, `watchPagedQuery` and `usePagedQuery`;
- optimistic mutations, `no-store` mutations, `@sensitive` operations, interval polling, and the live polling fallback;
- optional entry points: `graphql-orm-client/relations` (`@batch`), `graphql-orm-client/read-all` (`readAll`), `graphql-orm-client/streams` (`createStream`), `graphql-orm-client/persistence` (`persistClient`), `graphql-orm-client/freshness` (`installFreshness`, see [Freshness](#freshness-r30)), `graphql-orm-client/inspector` (`inspect`, see [Store inspector](#store-inspector-r31)), and `graphql-orm-client/test`.

Proposed, not built: a Suspense read for a query started at render, the `scope` store option,
batching writes per tick, and marking records stale after a failed lookup. Sections below label these. What the client still
needs is in [requirements.md](requirements.md).

## Contents

- [Goals](#goals)
- [Fragments and roots](#fragments-and-roots)
- [Schema snapshots](#schema-snapshots)
- [Compiler](#compiler)
- [Store](#store)
- [Live layer](#live-layer)
- [Type-signal follow mode (R43)](#type-signal-follow-mode-r43)
- [Mutations](#mutations)
- [Polling](#polling)
- [Pagination](#pagination)
- [Refetching a fragment](#refetching-a-fragment)
- [Imperative reads](#imperative-reads)
- [Plain subscriptions](#plain-subscriptions)
- [Coming from Apollo](#coming-from-apollo)
- [Security](#security)
- [Several windows (R19) and budgets (R22)](#several-windows-r19-and-budgets-r22)
- [Ephemeral streams (R11)](#ephemeral-streams-r11)
- [Project build policies (R5)](#project-build-policies-r5)
- [Live generation setting (R1)](#live-generation-setting-r1)
- [Bounded read-all (R14)](#bounded-read-all-r14)
- [Generated aggregates and counts (R15)](#generated-aggregates-and-counts-r15)
- [Deleted records (R16)](#deleted-records-r16)
- [Lifetime (R17)](#lifetime-r17)
- [Freshness (R30)](#freshness-r30)
- [Persistence (R17)](#persistence-r17)
- [Batched relation reads (R13)](#batched-relation-reads-r13)
- [Burst repair reads](#burst-repair-reads)
- [Read and stream counters](#read-and-stream-counters)
- [Store inspector (R31)](#store-inspector-r31)
- [Zero keyed subscription cap](#zero-keyed-subscription-cap)
- [Pre-1.0 deprecation schedule](#pre-10-deprecation-schedule)

## Goals

- Each component declares the data it needs, next to its code, and reads only that data.
- Each route makes one request, containing only the fields its components use.
- Every record is cached once. A change re-renders only the components whose fields changed.
- Records on screen stay current through generated `Changed` subscriptions, with polling only
  as a fallback.
- Cache retention, expiry and persistence are configurable per type.
- The client is standalone: no Apollo, no Relay runtime.

Non-goals: supporting arbitrary GraphQL servers, building queries at runtime from mounted
components, and server-side rendering in the first release.

## Fragments and roots

A component declares a fragment on the type it renders. Parents spread their children's
fragments, so every route's query is fully known at build time.

```tsx
const WidgetRowFragment = graphql(`
  fragment WidgetRow on Widget @live {
    Id
    Sku
    UpdatedAt
    ...WidgetHealth
  }
`)

function WidgetRow({ widget }: { widget: FragmentRef<typeof WidgetRowFragment> }) {
  const data = useFragment(WidgetRowFragment, widget)
  return <Row name={data.Sku} seen={data.UpdatedAt} health={data} />
}

const CatalogPageQuery = graphql(`
  query CatalogPage($Where: WidgetWhereInput) {
    Widgets(Where: $Where, Page: { limit: 50 }) {
      Edges { Node { Id ...WidgetRow } }
      PageInfo { HasNextPage EndCursor }
    }
  }
`)

// Browser route loader: return the handle without awaiting ready.
loader: ({ context, deps, signal }) =>
  context.client.loadQuery(CatalogPageQuery, { Where: deps.where }, { signal })

function CatalogPage() {
  const { data } = useLoadedQuery(useLoaderData())
  return data?.Widgets.Edges.map((edge) => <WidgetRow key={edge.Node.Id} widget={edge.Node} />)
}
```

`useFragment` returns only the fragment's own fields. A child's fields are hidden behind its
fragment reference (data masking), so a parent cannot come to depend on them by accident.
The same holds for the fields the compiler adds for identity and ordering (see [Identity](#identity)): the root above
selects `Id` because it uses it as a React key.

### Route loading (R18)

`client.loadQuery(Query, variables, { signal?, timeoutMs? })` starts a retained read immediately,
with no component mounted. Return its handle from the browser router loader and pass it to
`useLoadedQuery(handle)` under the same `ClientProvider`. This hook returns `QueryState` and does
not suspend. `handle.ready` resolves after the first read; inspect the state for errors. Equal query
hashes and variables share a `store-or-network` resource. Mounting a completed or in-flight handle
sends no additional request. The same handle can serve several components. Effect cleanup waits one
microtask, so StrictMode's synchronous cleanup/setup replay neither aborts the read nor churns streams.
A real unmount closes after that microtask. A later mount opens it again, because a handle can outlive that, as when a parent remounts. Only `dispose()` or the abort signal ends it for good; then start a new load.

Pass the router's cancellation signal and call `handle.dispose()` when abandoning a navigation.
Cancellation is quiet, including transports that return after abort; identity disposal clears the store
synchronously and rejects late responses. An unmounted loader closes after 30 seconds by default, and opens again if it's mounted later;
`timeoutMs` must be positive and finite. Adjust it for slow navigation. Mount cancels that deadline.
Disposal releases retention; records then follow the configured store retention/garbage collection.
The handle itself should be dropped by the router when the navigation ends.

R3 list interest opens **before** the loader's first read, even if nobody mounts. Deferring the stream
until mount would create a new read/subscribe gap for the preloaded list. Cancellation or the unused-load
deadline closes this interest automatically. R4 confirming reads, reconnect recovery and live events
may still cause additional requests; "one read" means no duplicate caused by mounting, not disabling
freshness. There is still no server subscribe acknowledgement, and the router can drop frames (#359).
`@sensitive` reads reject before loading because a watch retains results; use `client.query` instead.

Migration is opt-in per route: replace `preload` plus `useQuery` with `loadQuery` plus
`useLoadedQuery`, forward cancellation, and handle `idle`, `loading` and `error` states. The old
`preload` remains an awaitable warm-up that closes on completion. A subsequent default `useQuery`
uses `store-and-network` and may read again. Its legacy StrictMode effect replay can restart a request;
the loader hook avoids that.

#### Suspending read (R29)

`useSuspenseLoadedQuery(handle)` reads the same handle and suspends until it has data, so the route's
`<Suspense>` fallback shows while the loader's read is in flight. It returns `QueryState` with `data` always set. It
sends no request: the loader started the read, so suspending only waits on it, and StrictMode's double render
waits on the same promise. While suspended it calls `handle.suspend()`, which returns one promise per pending read.
The promise resolves when the state leaves `loading`, when the handle is disposed with its client alive, or when the
handle closes. The handle keeps it as `handle.waiting` after it settles, marked `status: "fulfilled"`, and the hook
passes that same promise to `use` on every later render, as React expects of a component that suspended. A
fulfilled promise returns at once.

`suspend()` opens an expired handle again, as `mount` does, which sends the request from render. Otherwise nothing
is retained per render: the handle is already open. While a wait is pending the handle stays open for up to twice
`timeoutMs`, even when the read takes longer than `timeoutMs`. Then it closes and the wait settles, so a render that
never commits (an abandoned navigation without an abort signal, on a read that never settles) still releases the
handle. A render still waiting opens it again with a new request, so keep `timeoutMs` above the slowest read. When
the read settles first, the usual deadline starts again and mount, after the commit, cancels it as with
`useLoadedQuery`. The deadline is per handle. With two handles under one boundary, the faster one's deadline starts
when its read settles, while React still waits on the slower one. If that takes longer than `timeoutMs`, the faster
handle closes and its records follow store retention, and mounting opens it again, reading again if they were
collected.

A first read that fails throws its error to the nearest error boundary. To retry, `await handle.refetch()` and then
reset the boundary. The handle's status stays `error` until that read settles, so resetting first would throw the
same error again. After the first data the hook never suspends again for that handle: a refetch shows
`refreshing` with the data, live updates re-render, and a refetch that fails keeps the data and sets `error`. A
new handle (a navigation, or other variables) suspends again. Set it inside `startTransition`, as routers do for
navigation, to keep the previous screen until the new handle has data; outside a transition the boundary shows
its fallback.

Disposing the client re-renders each mounted reader at once, through the store's disposal notice. That render is
urgent, so it happens even when the next identity's client arrives inside a transition. A reader with data throws
to its error boundary, so none of the old identity's rows stay in the document, not even hidden behind a fallback.
A read still suspended stays suspended for good: its wait never resolves once the client is disposed, and a render
of that handle suspends on the same wait. It never shows the old identity's data, never throws into the next
identity's boundary, and holds no listener or retention. A boundary showing only its fallback lets the next
identity's transition commit. Any other render of a disposed client's handle throws. The next identity's loader
supplies a new handle. A handle disposed or aborted while its client is alive throws `route load was
disposed`, as `useLoadedQuery`'s mount does, and a handle from another live client throws as well.

The hook suspends with React's `use`, so React 19 is required (as the peer range says). In tests, render inside
`await act(async () => render(...))`; with a synchronous `act` React can't wait on the read and never retries it.

Server rendering is a non-goal here too. On the server the hook throws before reading anything, so React
renders the nearest `<Suspense>` fallback in the server HTML and renders that subtree in the browser. React logs
that error on the server, and at hydration reports a recoverable "switched to client rendering" error
(`onRecoverableError`), which error monitors will see; filter it there or keep the hook out of server-rendered
trees. A `useSuspenseQuery` for a query started at render is not built: it would start a request from render,
which the loader pattern avoids.

### Fragment arguments (R28)

A fragment can declare arguments of its own, so one fragment is spread with different values in one query: two
image sizes, two page sizes. The syntax is Relay's, which graphql 16 and 17 both parse with default options (graphql
16 parses variables on a fragment definition only behind `allowLegacyFragmentVariables`, with no way to pass them, and
graphql 17's fragment arguments are behind an experimental parser option):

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

- **Declaring.** Each argument is `name: {type: "<GraphQL type>", defaultValue: <value>}`, with `defaultValue`
  optional. Inside the fragment, `$name` is the argument; any other variable is the operation's, as before. An argument
  of the same name as an operation variable hides it inside that fragment only.
- **Passing.** `@arguments(name: value)` on a spread passes a literal or a variable of the spreading scope: the
  operation's, or the spreading fragment's own argument. An argument not passed takes its default. One with no default
  is unbound, and behaves as an unset variable does: a field argument given it is left out, so the schema's default
  applies; a field of an input object given it is left out (`Where: {Name: {Eq: $name}}` is sent as `{Name: {}}`, which
  filters nothing, not as "name is null"); a list item given it is `null`. Passing on the spreading fragment's own
  argument when it's unbound counts as not passing it, so the spread fragment's default applies. An operation variable
  that's passed and not set is sent as the variable, so the server applies the field's schema default, not the fragment's
  default: the text has no way to say "this default unless the variable is set". The store keys such a field as it keys
  any field given an unset operation variable.
- **Checks.** `generate` fails for a spread missing a required argument (non-null, no default), naming the fragment and
  the argument, and for an argument the fragment doesn't declare, a value of the wrong type, a variable whose type
  doesn't fit the declared one, `@arguments` on a fragment that declares none, a malformed declaration, or a declared
  type that doesn't fit where the argument is used. It also refuses one fragment spread twice on one object with different
  arguments: the object's reference holds one set of values per fragment, so the spreads go under separate aliases. Spreads
  under type conditions that can't both match one object (`... on Widget` and `... on Vendor` of a union) are allowed. A
  fragment that spreads itself fails, naming the cycle, as does a fragment of the application named like a copy.
- **What's sent.** The directives are client-only. The operation text has one copy of the fragment per argument set,
  named `<Fragment>_<hash of the values>`, with the values written in (a variable stays a variable), so it's ordinary
  GraphQL and the same values always give the same text and hash. Each copy counts toward the router's token and depth
  limits like any other text. Normalisation walks the same copies.
- **Reading.** There's still one artifact per fragment, and one `FragmentRefs<"Thumb">` type, whatever the values.
  Each spread carries its arguments (`arguments` on the spread selection), and the reference it produces carries a
  scope with them, so `useFragment(Thumb, data.small)` and `useFragment(Thumb, data.large)` read their own sizes. The
  store keeps both values on the one record, under their own arguments (`Image({"Size":64})`, `Image({"Size":512})`).
  Garbage collection and live holdings read through the same scopes. A `@batch` relation inside such a fragment sends
  none of them: they aren't GraphQL variable names.
- **Conditions.** `@include(if: $arg)` or `@skip(if: $arg)` on one of the fragment's arguments is written into each copy
  with the spread's value (a literal, or the operation variable it passed), and readers, garbage collection and live
  holdings evaluate it in the spread's scope ([conditional selections](#conditional-selections)). Two fields of one
  response key read as one object, so the same fragment with different values in both is refused like two spreads on one
  object. A conditional spread of a fragment with arguments (`...Thumb @arguments(size: 5) @include(if: $show)`) is typed
  as maybe absent, as any conditional spread.
- **Live.** A `@live` fragment with arguments works under the default stream projection: fields with arguments stay out
  of the stream, as for any field with arguments, and the queries holding the record read them again with their own
  values. Under `liveSelection: "as-written"` the stream spreads the fragment, so it can't carry one spread's values, and
  generation fails.
- **Refetching.** A `@refetchable` fragment can't declare arguments: its refetch query couldn't know the values a spread
  passed, and generation fails saying so. A `@refetchable` fragment can pass literal values on to a fragment it spreads.

### Conditional selections

`@skip` and `@include` on fields, fragment spreads and inline fragments are evaluated with the operation's
variables (R27 in [the requirements](requirements.md)). The directive stays in the operation text, and the compiler records
it on the selection as `conditions`: each one is `@skip` or `@include` with a literal `if`, or a variable with the default the
operation declares for it. The reader and the normaliser evaluate them with the selector's variables:

- A selection its condition leaves out isn't read and isn't written. It's absent from the data, it doesn't make the read
  `missing`, and it isn't a reason to read again. A write to a field only a skipped selection reads doesn't change the
  snapshot, so it doesn't notify. `missingFields` reports a field whose condition keeps it and the response leaves out, and
  never one it skips.
- A change of the variable is a different query instance, as with any variable. It reads the store under the new value:
  complete when the store holds what that value selects, otherwise it reads from the network. Neither value makes the other
  look incomplete.
- Garbage collection marks only what the retained selectors' conditions keep, so a record reached only through a skipped
  selection is collected.
- A variable left out takes the default its operation declares. A fragment is compiled once, so the operations that spread it
  must agree on that default; when two give different defaults, the build fails naming the fragment, the variable and the
  operations. An explicit null is null, not the default, as on the server. A variable with no default and no value, or a null,
  counts as false; the server refuses such a request anyway.
- A link selected more than once under one parent, side by side or through an inline fragment without a type condition, is
  merged into one link in the read selections, as GraphQL merges it in the response, so the reader builds one object from all
  of them. A part under `@skip`/`@include` keeps its conditions on an inline fragment inside the merged link. The merged link is
  conditional only when every part is: under the same conditions, or under `anyOf`, which holds when any part's do. The
  normaliser needs no merge, since each part writes into the same stored record, and the operation text is unchanged.
  Selections of one link in inline fragments that narrow an interface or union to different types aren't merged.

Generated types make a selection optional (`readonly Note?: ...`) when a condition can leave it out. A response key selected
both with and without a condition stays required, and the fields only its conditional selection adds are optional. A
conditional spread is typed `({} | FragmentRefs<"Name">)`: the reference is there or it isn't. Narrow it with
`hasFragment(fragment, ref)` before `readFragment` or `useFragment`. A literal `@include(if: true)` or `@skip(if: false)`
doesn't make anything optional.

A stream has no variables to evaluate a condition with. A field that live fragments select only under `@skip` or `@include`
stays out of the full stream projection, the generator warns that the stream excludes it, and the fragments that select it
re-read their holders on an event, with each holder's own variables. A field another live fragment of the type selects
unconditionally rides the stream as before, and the conditional fragment then needs no re-read for it. A literal condition
that always skips a field leaves it out without a re-read. The `@live` holders a query reports come from the spreads its
conditions keep. One limit: whether an event re-reads a query is decided per operation, not per value of the variable, so a
query whose condition currently skips the field still re-reads on an event for its type. It costs a read, never stale data.

`conditionalDirectives` (generator config or compile options) chooses the behaviour. `"evaluate"` is the default. `"reject"`
fails the build on `@skip` and `@include`, as 0.1.0-alpha.13 and earlier did by default. `"legacy"` is deprecated and warns
at each build: the directive stays on the wire only, so a skipped field reads as missing, generated types require it and the
stream selects it unconditionally, as before. Selections compiled with it are marked `conditional` and `missingFields` doesn't
check them. To move off it, remove the setting, regenerate, and handle each conditional field as optional and each
conditional spread with `hasFragment`.

The hook's `skip` option skips a whole operation and is unaffected.

### Framework server shells

Server rendering data is a non-goal: no result streaming and no serialised store handoff.
Entry points import in Node without `window` or `document`. A server shell may render
`ClientProvider` and `useQuery`; it returns `idle` and starts no read, retention, stream or timer.
The query server snapshot is also `idle` during hydration, so the browser first hydrates the same
shell, then observes/loads client data. Create the browser client and invoke browser loaders there;
do not invoke `loadQuery` from a server loader (it deliberately starts I/O). Do not share identity
clients between server requests. `useLoadedQuery` also supplies an idle server snapshot, but creating
its handle is an explicit I/O action. Fragment hooks require real fragment references; omit data
subtrees from the server shell. No per-render query resources are registered by default shell rendering. Migration: render an idle
placeholder on server and browser; `useQuery(..., { serverSnapshot: "legacy" })` temporarily restores
the old server snapshot and resource registration. Remove it after adopting the idle shell.

### View-model fragments

Some screens don't render records one component at a time. A data table needs complete row
objects for sorting, filtering and column rendering, and an application may map server data into
domain models before rendering. A widget catalog table is one example: one `CatalogWidgetFacts`
fragment feeds the table columns, widget identity, navigation and usage views.

In that case the fragment belongs to the adapter that builds the view model, not to a component:

- The adapter declares one fragment per view model and is the only code that reads it, through
  `readFragment(Fragment, ref)`. That is a plain function, not a hook, so it works in mappers.
- `useFragmentList(Fragment, refs)` subscribes to a list of records and returns view models that
  update when any of their fields change. Tables use it instead of one `useFragment` per row.
  It compares the references by what they point at (record, fragments, variables and store), not by the
  array's identity, so `Edges.map(...)` on every render is fine: a render with the same rows reads nothing
  and changes no subscription. Each row keeps its own store subscription while it stays in the list, so a
  change to one row reads that row, an added row is read and subscribed, and a removed one is unsubscribed.
  A row read during render is read again at commit only if a publish came between the two. A reference into a
  store disposed with its identity is never kept: its row is read again from the empty store and never subscribed,
  and `useFragment` does the same.
- Components below the adapter receive domain objects and never see GraphQL.

Masking still applies at the adapter boundary: a query that spreads the fragment can't read its
fields without `readFragment`. Per-component fragments remain the default for screens that
render records one component at a time.

## Schema snapshots

`graphql-orm-client schema pull --url <router>` uses only introspection and writes the configured
`schema` path as lexicographically sorted SDL. A SHA-256 of its exact bytes lives beside it in
`<schema>.sha256`; a sidecar keeps the SDL usable by ordinary GraphQL tools. Commit both files.
`schema pull --check` compares both without writing and names differing paths. Unreachable servers
are unknown, never a match. Credentials use `--token-env NAME` or repeated
`--header-env name=NAME`; literal `--token`, `--header` and `--password` are refused.

Both `schema pull` and `doctor` refuse, with exit 2, to send a credential to an `http:` or `ws:` URL whose host isn't
this machine, because anyone on the path can read it. Only exactly `localhost`, a literal 127.0.0.0/8 address and
`[::1]` count as this machine: `localhost.` and `*.localhost` names can be sent to a DNS server.
`--allow-insecure-credentials` sends it anyway, with a warning, for a network you trust such as a container network
in CI. A refusal, not a warning, because a warning printed in CI goes unread and the credential has gone by then.

Exit codes: 0 success, 1 drift or stale output, 2 bad usage or a refused credential (as in doctor), 3 unreachable,
4 authentication refused (HTTP 401/403 or GraphQL 401/403/4401), 5 introspection unavailable or disabled.
Server error text is suppressed by schema pull to avoid echoing credentials. From graphql-orm-router 0.11.0 introspection is off
unless the router's configuration sets `"introspection": true`; then it also needs a valid bearer when the router authenticates.
`schema pull` and the doctor exit 5 against a router that leaves it off.

Once the sidecar exists, generated modules include the snapshot hash. `generate --check` verifies
both snapshot integrity and generated provenance, even for schema changes that leave artifact types
unchanged. Fix snapshot integrity with `schema pull --url <router>`, then run `generate`.
Projects without a sidecar retain the existing generation and check behavior.

The `graphql` peer is 16 or 17 (R32). The snapshot, the persistence `schemaHash` and every operation's text and hash are
printed the way graphql 16 prints them, whichever is installed: graphql 17 spaces object values (`{ a: 1 }`) and prints a
schema default as written, where 16 prints `{a: 1}` and the coerced default with input fields' own defaults filled in.
`src/compiler/print.ts` does both, and its tests run against each version in CI. graphql 17 also validates schema defaults
that 16 accepted, so a snapshot can fail `generate` on 17 alone; that is a schema fault to fix in the service.

## Compiler

`graphql-orm-client generate` reads every `graphql(...)` document in the application. It uses
`compile` and `generate` from `graphql-orm-client/compiler`, and emits one typed module with an
artifact per root:

- **Query text.** The flattened operation, sent as is. A fragment with arguments is in it once per argument set
  ([fragment arguments](#fragment-arguments-r28)).
- **Hash and persisted documents.** sha256 of the exact operation text. Setting `persistedManifest` in
  `graphql-orm-client.config.json` (or `GenerateOptions.persistedManifest`) writes a deterministic,
  lexicographically sorted `{ "<64-hex-sha256>": "<operation text>" }` JSON file matching
  `graphql-orm-router`'s persisted documents manifest format (graphql-orm#669, #676). The manifest collects every wire
  operation the application can send: queries, mutations, plain subscriptions, full and thin live
  subscriptions, `@refetchable` `node` and `nodes` queries, and `@batch` relation queries.
  `buildPersistedManifest(compiled)` and `formatPersistedManifest(compiled)` expose the same output
  programmatically, and `generate --check` checks that both the generated module and the manifest are
  up to date. At run time, `createHttpNetwork`, `graphqlWsSubscribe` and `graphqlWsTransport` take
  `persisted: "documentId"` (sends `{ documentId: request.hash }` instead of `query`) or
  `persisted: "apq"` (sends `{ extensions: { persistedQuery: { version: 1, sha256Hash: request.hash } } }`
  instead of `query`); omit `persisted` to send `query` text.
- **Client metadata (`clientMetadata`).** `CompileOptions.clientMetadata`, `GenerateOptions.clientMetadata` and
  `clientMetadata` in `graphql-orm-client.config.json` (a path or array of paths, watched by `generate --watch`)
  accept graphql-orm's build-time `GraphqlClientMetadata` v1 JSON (`schema_roots!(client_metadata: true)`,
  graphql-orm#340, #670, #672). Multiple documents merge by `entity_name`. The compiler validates the document
  version (`1`) and structure, then uses it for three things:
  - `changed_stream`: uses `root_field` when `liveField` is not set, and restricts full live stream projections to
    `carried_fields` at build time so computed, relation or policy-excluded fields never enter the stream (avoiding
    a runtime full→thin refusal) and trigger holder re-reads directly.
  - `lifetime`: populates default `lifetimes` policies from `field` and `encoding` (`rfc3339_utc` → `rfc3339`,
    `unix_seconds` → `unix-seconds`, `unix_milliseconds` → `unix-milliseconds`, `sqlite_utc_text` → `sqlite-utc`).
    Explicit `lifetimes` entries override metadata per type.
  - `relationships`: validates `@batch` directives against `key_mapping` (`not_batchable`, `no_exposed_key`, or
    `target_filterable: false` fail compilation with the metadata reason), and lets `@batch` omit `foreignKey`
    and `key` when the relationship has a single-field batchable, filterable mapping.
- **Server interpretation fingerprint.** `createHttpNetwork({ ..., onInterpretation })` calls `onInterpretation(fingerprint)`
  whenever an HTTP response carries a non-empty `graphql-orm-interpretation` header, and
  `graphqlWsTransport(ws, { onInterpretation })` calls it on `connected` when `connection_ack`'s payload carries a
  non-empty string `graphqlOrmInterpretation` (graphql-orm#671). Applications can use it to observe server semantic
  revisions or validate `serverRelease`.
- **Normalisation map.** Where each record sits in the response, its type and its key fields,
  so the store can split the response into records without guessing.
- **Fragment readers.** One per fragment: the fields to read from the store and the child
  fragment references to hand down.
- **Live subscription document.** For roots that contain `@live` fragments, a subscription
  with full and keys-only projections for each type; legacy generation can retain fragment spreading.
- **Types.** TypeScript result, variable and fragment-reference types. The generated module imports only the runtime types it
  actually references (`LiveArtifact`, plus `FragmentArtifact`, `FragmentRefs`, `OperationArtifact` and `RelationState` only when
  used), so projects with `noUnusedLocals: true` compile cleanly ([#123](https://github.com/Dastari/graphql-orm-client/issues/123)).
  A variable or input object
  field is optional when it is nullable or has a default. A non-null one with a default is optional
  but not nullable (`readonly Limit?: number`): leaving it out applies the server's default, and an
  explicit `null` is invalid ([#65](https://github.com/Dastari/graphql-orm-client/issues/65)).

`documents` lists directories, searched recursively for the `extensions` (default `.ts` and `.tsx`), and files; it doesn't
take globs. An entry that contains a glob character and doesn't exist fails `generate`, `generate --check` and `doctor`, and
so does a list in which no entry exists, so a mistyped entry can't give an empty module that `--check` then accepts. One
missing entry among others that exist prints a warning and is skipped.

`generate` takes every `graphql(` followed by a quote as a candidate. When the `typescript` package can be loaded
(an optional peer dependency, found from this package or the current directory), it parses each file that has one,
with JSX for `.tsx` and `.jsx`, and skips a candidate in a comment or inside the text of another string, template,
regular expression or JSX text; one inside a template's `${...}` is code and counts. It never drops a candidate it
can't place: that one is kept with a warning naming the file and line, and a file TypeScript can't parse keeps every
candidate, with a warning. Without TypeScript every candidate is kept, comments and strings included. A dropped
document would silently remove an operation, which is worse than compiling a commented-out one.

`generate --watch` generates, then generates again after a document, the schema snapshot or the config changes
(a directory moved into or out of `documents` counts),
debounced by 100 ms. A failed run prints its error and the watch carries on, and a run that produces the same module
leaves the file alone, so a dev server doesn't reload. It uses `node:fs` `watch` on directories, recursively for
`documents`. The watched paths come from the config at the start, so a change to `schema`, `documents` or
`extensions` needs a restart. It doesn't combine with `--check`.

The compiler validates the documents against the router's schema snapshot. A fragment on a
type without a `NodeId` or a complete key is allowed; its data is stored inside the parent
record, so it can't be refetched or kept live on its own.

## Store

### Identity

Every record that has a complete key is stored under its `NodeId`, an opaque base64url
encoding of `[typename, ...keyParts]`. Keys are unique only within a type, so the type name is
part of the identity. When a type has graphql-orm's generated `NodeId: ID!` field, the compiler
selects it and the store uses the server's value, which is right for any key shape. Otherwise
the store encodes the `NodeId` from the type's key fields (`Id`, or the configured `keys`); both
produce the same value for the same record. A record without a key (an embedded object or an
aggregate row) is stored inside its parent. A server `NodeId` is used only when the type name it
decodes to is the object's `__typename`; otherwise the object is identified by its key fields, so
one response object can never be written over a record of another type.

The compiler adds `__typename`, the key fields, `NodeId` and graphql-orm's `RecordVersion` to every
selection on a type that has them, and the request carries them. They're written to the store, but a
query or fragment reads only the ones its document selects (R35). So a list whose rows are all
behind fragments holds only `__typename` and fragment references per row, and a `Changed` event that
advances a row's version changes the row's fragment data, not the list's. `__typename` is always
read. `identityFields: "always"` (generator config or compile option) reads the added fields
everywhere, as 0.1.0-alpha.12 and earlier did. Results of a `@sensitive` operation are the
response as sent, so they hold the added fields at run time whatever their generated type says.

### Writes and ordering

- A response is split into records using the root's normalisation map. Each field is merged
  into the stored record.
- When the type exposes a version, a write carrying an older version than the stored record
  is dropped. Without a version, the last write to arrive wins. The compiler selects
  graphql-orm's `RecordVersion: Int!` wherever a type has it and uses it as the version, so
  managed versions need no configuration. `versions` names another field for a type, or
  `null` to turn it off. A named field must be `Int` or `Float`, or generation fails with the
  type and field (R34): a version that isn't a number would never be compared. `{ "field":
  "Revision", "compare": "decimal" }` declares a decimal integer sent as a string, compared exactly
  as a big integer; a JSON number under it is compared only up to 2^53, where numbers stop being
  exact. `"compare": "number"` declares a custom scalar sent as a JSON number. A value that can't be
  compared as declared (absent, not a decimal integer, or a number past 2^53) is written, and the
  last write wins. The compiler selects `RecordVersion` itself; a configured field is ordered by
  only where the documents select it.
- A `Changed` event with action `DELETED` removes the record. A query that showed it finds the
  record missing and reads again; lists aren't edited in place. The exception is `DELETED` with change kind
  `PROPAGATED`: a child was deleted under a record that still exists (graphql-orm 0.93.0), so the record stays and
  the queries holding it read again, coalesced by `live.minRereadMs`. Only a generated stream that selects the
  change kind can tell the two apart: without it, on a service that doesn't serve it or in a module generated
  before 0.1.0-alpha.10, every `DELETED` removes the record.
- Each response or event is one batch: subscribers are notified once per batch, synchronously, and
  only those whose fields changed. Proposed: batching writes per tick.
- A subscriber is read again only when the batch wrote a record its last read reached. A snapshot that reached
  fewer than 64 records is read whole. A larger one keeps a memo: each record's result, and which records it was
  reached from. Its next read takes the written records and everything above them from the store, and the rest
  from the memo, so a write to one row of a long list reads that row, its edge, the list and the root. Unchanged
  rows keep the same objects. The memo costs about 300 bytes a row (measured: 3 MB for 10,000 rows) and belongs
  to one subscription. A read that meets a type with a lifetime policy or a `@batch` relation isn't memoised,
  because those change with the clock or a request and not only with a write; such a snapshot is read whole, as
  before. One step per row remains (a memo lookup), and one check per subscriber per batch.
- A watched query works out which records it holds through `@live` fragments when it's read from the network,
  and again after a batch only if that batch created, replaced or removed a record the query reaches, or wrote a
  link on one. A batch that changes scalar values alone, which is what a `Changed` event is, leaves it as it was.

### Retention and garbage collection

A mounted root retains the records it reaches. When it unmounts, its records stay for a
configurable period (`store.retainMs`, default five minutes) and are collected once nothing retains
them, so going back within that period needs no request.

### Cache policy

`store.retainMs` controls retention. Lifetime, freshness and persistence are opt-in; see the R17 and R30 sections
below. One client belongs to one identity: dispose it before exposing a new identity's client.
Automatic `store.scope` switching remains proposed.

### Query states

A root reports `idle` (skipped), `loading`, `ready`, `refreshing` or `error`. `usePagedQuery` and
`watchPagedQuery` keep the previous page while another page loads, and keep it across new
variables within the same hold scope (a new search term on the same vendor), as
`refreshing` instead of blanking. A different scope never shows another scope's records.

A response reaches a watched query's state in one change: its data, `errors`, `status: "ready"` and `error: null` together. The
store still tells every other reader of the records as it writes them, but the query that sent the read takes its own data from the
response, after the write, so no listener sees the new data with the previous response's errors
([#63](https://github.com/Dastari/graphql-orm-client/issues/63)). This holds under both `partialResults` modes. A later write to the
same records by something else (another query, a mutation, a live event) updates `data` and leaves `errors` as the query's own last
response set them.

### Reads that fail before a response (#72)

`createHttpNetwork` gives each query a deadline of `DEFAULT_READ_DEADLINE_MS` (30 seconds). A read with no response by then fails as
a failed connection does: `createHttpNetwork` marks it with `markNoResponse`, `classifyError` reports `network`, and the query ends in
`error`. `reads: { deadlineMs }` changes it and `deadlineMs: null` removes it. The deadline covers reading the body: one that
passes while the body is still arriving is no response too, with or without `maxResponseBytes`, and the caller's abort then is
`cancelled`. Writes keep no
deadline unless `writes.deadlineMs` is set. A custom `Network` sets its own bounds.

`createClient({ reads: { retry } })` is opt-in. With it, a watched query (`watchQuery`, `useQuery`, `loadQuery`, `usePagedQuery`)
whose read failed before any response sends it again: `retries` more times (default 3), waiting `min(maxMs, baseMs * 2^attempt)`
jittered to between half and all of that (`baseMs` 1000, `maxMs` 30000 by default). The query keeps its status (`loading`, or
`refreshing` with its rows) while it waits, and the loop ends in `error` with the last failure. Only failures marked as having no
response are retried: an HTTP error, GraphQL errors and a response with no data are answers. A write is never retried, and nor are
`client.query`, `loadMore` or `refetchFragment`. Closing the query or disposing the client ends the wait, with nothing sent after
it. A newer read of the query (`refetch`, the `online` event) ends the wait and is sent at once, with its own attempts. The wait uses
`live.setTimeout`, else `store.setTimeout`, else the global timer, so `createTestClock` drives it. Retries count as `retry` in
`liveHealth().reads`.

In a browser, the client listens for the window's `online` event. When it fires, every open query in `error`, and every one waiting
to retry, is read again (`online` in the read counters). `reads: { refetchOnOnline: false }` turns this off. Disposing the client
removes the listener.

## Live layer

Streams in `keys` mode keep each key in its chunk until released. Replacing a stream starts
its successor first and retains the baseline for a bounded overlap (`live.settleMs`, default
250 ms; 250 ms when confirming reads are disabled). Only one candidate generation per type
is open at a time. A failed candidate leaves the baseline open; genuine refusals still back off.
`SUBSCRIPTION_LIMIT_EXCEEDED` uses ordinary restart back-off, never the five-minute refusal window.
The router counts both old and new operations against its connection limit (default 32 in router
0.8.1 at graphql-orm-v0.90.1). At a full connection the old coverage stays, newly uncovered records
use the polling fallback, and replacement retries until capacity becomes available. Disable that
fallback only if the application accepts stale uncovered records.

For keyed record streams the first load is **read, subscribe, confirming read**, because keys
are unknown before the read. Regenerated lists subscribe before the first read (R3 below). Queries whose records gained a stream read once more after
`live.settleMs` (default 250 ms). These reads also cover newly subscribed keys during replacement,
coalesce across types, and use `readAgain`: a read in flight is followed by one more. Queries whose
records already have streams do not receive a confirming read. This adds a request per query on
first load. Set `live: { settleMs: false }` to disable these reads and restore the previous request
cost; overlap and reconnect recovery remain enabled.

**Without a server started signal, this narrows the gap rather than closing it.** Older servers provide no
per-subscribe acknowledgement, so waiting a bounded time proves nothing about admission. When the server enables
`changed_started = true` (graphql-orm 0.172.0, #341) — exposing an optional `Boolean` `Started`/`started` argument and
payload field on `<Type>Changed` — the compiler passes `Started: true` and selects `Started` (`LiveArtifact.startedField`).
Receiving `{ Started: true }` transitions the stream immediately from `unconfirmed` to `live` without incrementing burst
counters or writing a record. Versioned writes reject older snapshots delivered by overlapping
streams or reads. An identical unversioned snapshot is harmless, but without versions the last write
to arrive wins, so a stale confirming read can overwrite an event. Disposal cancels overlap and
confirming timers, closes both generations, and prevents late event writes.

1. **Collect.** After a root's query resolves, the live layer collects the `NodeId`s of
   records read by `@live` fragments that are still retained.
2. **Subscribe.** It subscribes to each type's generated `<Entity>Changed` subscription for
   those keys, with a flattened full projection: keys, version and scalars without arguments
   (further restricted to `changed_stream.carried_fields` when `clientMetadata` is supplied).
   Relations, composite fields and `NodeId` are excluded. An `INVALID_INPUT` or
   `SUBSCRIPTION_SELECTION_UNSUPPORTED` (graphql-orm 0.171.0, #342) refusal switches the
   type to its keys-only thin projection for the lifetime of this client; thin refusal uses the
   normal refusal window. Health retains reason `selection-refused` while using thin.
3. **Write and mark stale.** An event writes what it carries, ordered by version. A holder whose
   fragments select omitted fields re-reads, including when a relation link changes. Every thin
   event re-reads holders. When `key_only_deletes` is enabled (graphql-orm 0.187.0, #666), the
   compiler selects `Id` (single-key) or `Key { ... }` (composite-key) on the event payload
   (`LiveArtifact.idField` / `keyField`); a `DELETED` event with `Entity: null` then identifies
   and deletes the record from `Id`/`Key` (or re-reads holders on `ChangeKind: PROPAGATED`)
   without needing a deleted-preimage grant. Without a carried version, writes remain
   last-arrival-wins.

4. **Recover.** graphql-orm (0.88) ends a `Changed` stream that lost events with one error,
   `SUBSCRIPTION_CONTINUITY_LOST` (the subscriber fell behind the event channel) or
   `SUBSCRIPTION_SOURCE_CLOSED`. When the server enables `changed_replay = true` (graphql-orm
   0.221.0, #668) — exposing an optional `String` `After`/`after` argument and payload
   `Cursor`/`cursor` field — the compiler declares `$After` and selects `Cursor`
   (`LiveArtifact.afterArg` / `cursorField`). When both `afterArg` and `startedField` are
   present, the live layer tracks the latest cursor per active stream, resumes with `After` on
   reconnect or restart (skipping the reconnect full refetch for types whose active streams all
   resumed with cursors), and on `SUBSCRIPTION_REPLAY_RESET` clears the stored cursor, restarts
   without `After`, and refetches affected holders. After a random delay below `live.resyncJitterMs` (default
   1 s), the live layer subscribes again, then refetches the roots that show that type (unless
   cursor replay resumed every stream for the type). See
   [Ended streams](#ended-streams): every other end the client didn't ask for takes the same path. A
   stream the server refuses can be held back for a window instead (see
   [Refused streams](#refused-streams)). When graphql-ws reconnects by itself, without ending the
   stream, `graphqlWsTransport` resumes replay-capable streams with their cursors and reads open
   queries holding live records for types without replay; with plain `graphqlWsSubscribe` the
   application calls `client.refetchActive()` from its `connected` event.
5. **Release.** When records are released, it narrows or ends the subscriptions.

Polling remains for state that emits no events (in-memory server state) and when the number
of live keys exceeds the subscription limit.

### Live modes

The compiler reads each type's generated `<Type>Changed` subscription from the schema and picks
how to narrow it:

| Mode | When | Subscriptions |
| --- | --- | --- |
| `keys` | the field has a `Keys` argument (graphql-orm #261) | one per type, in chunks of up to 500 keys |
| `key` | the field has a `Key` argument | one per held record, up to `maxKeyedSubscriptions` (50). Past that, one per type if `Key` is optional; otherwise the rest overflow and their holders poll |
| `unkeyed` | neither | one per type; events for records nobody holds are dropped |

The payload's entity field is found by type (`Widget` in `WidgetChangedEvent`), and its action
by name. Types with `@live` fragments but no usable subscription are listed in
`compile(...).liveUnavailable` when compilation succeeds (R5 requires an explicit polling reason or lowered strictness); their holders poll. `client.live.status()` reports
per-type counts, including overflow beyond the `key`-mode limit. A `DELETED` event removes the
record, and any query that showed it reads again, unless its change kind is `PROPAGATED` (see above).

### Stream projections and re-read scheduling

New generation emits `LiveArtifact.operation` (full), `thinOperation` (keys only), and
`rereadFragments` (fragments selecting fields the full stream omits). Operations also carry
`liveReread` for omitted fields selected directly in the query. Streams never select
`NodeId`; the store encodes identity from complete key fields, using shared NodeId vectors.
Composite keys take their field names from `<Type>KeyInput`, when all of its fields are on the type. The
order can't come from there: introspection through router 0.8.1 at `graphql-orm-v0.90.1` lists `SlotKeyInput` as
`Name, Site`, while the service's SDL and its `NodeId` use `Site, Name`. So the client finds the order by exact
match against a held record's server `NodeId`, without decoding it, before opening a stream.

A field that takes an operation variable (`Label(Locale: $loc)`) is one of the fields with arguments
that the full projection leaves out. One stream serves every query holding a record of the type, so it
can't carry one query's variables. The event writes the other fields at once, and each holding query
re-reads the omitted field with its own variables, through `rereadFragments` (or `liveReread` when the
query selects it directly) ([#64](https://github.com/Dastari/graphql-orm-client/issues/64)).

`liveSelection: "as-written"` in generator config preserves previous subscription text. Generation
warns, naming each fragment and field the new projection would exclude. An as-written stream spreads
the live fragments, so a live fragment there can't use an operation variable: the compiler refuses
it, naming the fragment, the field and the variable, instead of reporting the variable as undefined
in the generated subscription. Old artifacts without
`thinOperation` retain their subscription and refusal behavior; no artifact version bump is needed.

Automatic stale, reconnect and R4 confirming reads share one per-query scheduler. It runs a leading
read and one trailing read when more marks arrive, no faster than `live.minRereadMs` (default 2000).
A mark during a read follows it with one more, respecting the interval. While `polling.isActive()`
is false it waits, checking every 1000 ms, then runs once on return. Closing the query cancels pending
work. Manual refetch and interval polls retain their own behavior. List invalidation shares this limiter (R3 below).

In graphql-orm 0.90.1 and main `9d1a482`, `validate_subscription_selection` maps generated
`RecordVersion` to the managed persisted column before validation. Its subscription policy still
applies. A hand-written computed `RecordVersion` is refused. It is incorrect to say all versions
are refused: full does not degrade every managed entity to thin. `NodeId` has no such mapping.

### Ended streams

A stream the client didn't stop can end for many reasons. Each one restarts the type's streams and then
reads the queries that show the type, because events were missed. `client.live.status()` reports it per
type: `restarting`, `restartAttempts`, and `lastEnd` with its `reason`, `code` and time.

| `lastEnd.reason` | What ended it |
| --- | --- |
| `reload` | `SUBSCRIPTION_SCHEMA_RELOAD`: the router retired the graph the connection selected |
| `lost` | `SUBSCRIPTION_CONTINUITY_LOST`, `SUBSCRIPTION_SOURCE_CLOSED`, or `SUBSCRIPTION_REPLAY_RESET` (which clears the stored replay cursor and refetches) |
| `unavailable` | `SERVICE_UNAVAILABLE`, `SUBGRAPH_UNAVAILABLE`, or `SUBSCRIPTION_LIMIT_EXCEEDED` |
| `unauthenticated` | Socket closed with 4401 or 4403 (stops retries until `client.reconnectLive()` or a new accepted socket) |
| `refused` | GraphQL errors answered the subscribe and no event ever arrived |
| `errored` | GraphQL errors ended a stream that had delivered events |
| `transport` | The socket failed or ran out of reconnect attempts: not GraphQL errors |
| `completed` | The server ended the stream with no error |

- **Back-off.** The first restart waits a random delay below `live.resyncJitterMs` (1 s), which spreads
  clients that lost their streams together. Each further end in a row waits longer: `live.restart.minMs`
  (1 s) doubling to `maxMs` (60 s), each delay reduced by up to half at random. So a router that keeps
  failing sees about one subscribe and one read per query a minute, however often the held records
  change. A stream that stays open for `maxMs` has recovered, and the next end starts from the shortest
  delay again. Streams of one type restart together, so a reload that ends fifty costs one read.
- **Order.** Subscribe, then read. Nothing confirms a subscribe (see the proposal), so a change that lands
  between the two can still be missed until the next event for that record; R4 closes this. A read
  already under way when the restart fires doesn't count, because it may have been answered before the
  gap ended: one more read follows it.
- **While waiting.** The stream isn't started early, however the held records change, and the page keeps
  what it has. A re-read that fails sets the query's `status` to `error` and keeps its `data`.
- **A retired connection.** The router pins a connection to its graph, so a stream can only come back on a
  fresh connection. `graphqlWsSubscribe` and `graphqlWsTransport` close the socket through `ws.terminate()`,
  a task after the last operation has ended after one of these codes. A custom `live.subscribe` has to get
  a fresh connection too, or its restarts go on answering `unavailable`. In a browser, graphql-ws's default
  `lazy` socket closes by itself once nothing is open, and terminating covers `lazy: false`. Router 0.8.1 sends
  `complete` after the reload `error`. On Node, where `ws` delivers several frames in one tick by default, that
  makes graphql-ws release the operation twice, its lock count goes negative, and a later socket failure can leave
  a stream ending as soon as it starts. Against router 0.8.1 or 0.8.2 on Node, pass `{ allowSynchronousEvents: false }`
  to `ws`, as a `webSocketImpl` subclass (graphql-ws 6.4.1, ws 8). Router 0.8.3 sends `error` alone (graphql-orm#339):
  run on 0.11.0 and 0.15.5, recovery passes 8/8 with `ws` defaults and 8/8 without synchronous events, so newer routers
  need no setting.
- **`live.restart: false`** is the 0.1.0-alpha.6 behaviour, for migration: only lost events restart a
  stream, and any other end waits for the next change to the held records, with nothing read. Data can
  stay stale indefinitely with it. `lastEnd` is still reported.

The original recovery runs used a real router with a hand-written Node subgraph.
R21 adds `pnpm conformance`: a generated SQLite service and router built from
`graphql-orm-v0.90.1` (adfa608d, router 0.8.1), with repeated Node scheduling-mode
and Chromium recovery assertions. Its NodeId admission test reproduces the current
compiler/server mismatch; recovery removes NodeId from the stream document to test
transport recovery independently. See [coverage and limits](../conformance/README.md),
including descriptor catalogue gaps and deterministic ORM continuity channels. A stream started with `client.subscribe` is the application's own and doesn't restart.

### Live health

`client.liveHealth()` says what keeps `@live` data fresh right now, per type and for the socket, and works
with no live layer. `client.subscribeLiveHealth(listener)` and `useLiveHealth(typename?)` follow it.
`client.live.status()` keeps its shape underneath.

| `state` | Meaning |
| --- | --- |
| `live` | A stream is open and has delivered an event or a `Started: true` signal since it started |
| `unconfirmed` | Subscribed and not refused, with no event or `Started` signal yet. Without `changed_started`, a quiet stream can't be told from an unanswered one |
| `connecting` | Starting or restarting, or its socket is reconnecting |
| `polling` | No stream covers the records and a poll does; `reason` says why |
| `refused` | The server refused the stream and nothing refreshes the records |
| `unavailable` | No stream, after three restarts in a row or for good, and nothing refreshes the records |
| `idle` | Nothing is held |

- Each type also has `reason` (`no-live-layer`, `no-stream`, `selection-refused`, `refused`, `identity-mismatch`, `over-cap`,
  `socket-down`, `stream-ended`, `schema-reload`, `unauthenticated`), the server's `code`, `held`, `pollMs`, `lastEventAt`,
  `lastReadAt`, `retryAt` and the `fragments` held. A null time means it hasn't happened, not that it was
  long ago. `pollMs` is null if any query holding the type has no poll. `worst` is the worst state of any type.
- `live` is per type: an event on one record confirms the type until its streams next restart.
- `socket` is `unknown` unless the transport reports it. `graphqlWsTransport(ws)` does, and with it a socket
  that recovers by itself reads the queries holding live records again, which `graphqlWsSubscribe` leaves to
  the application. A stream on a socket that's down is `connecting`.
- `selection-refused` means the code was `SUBSCRIPTION_SELECTION_UNSUPPORTED` (graphql-orm 0.171.0) or `INVALID_INPUT` (which older servers also use for other invalid input).
- `identity-mismatch` means a record's server `NodeId` isn't what its key fields encode to in any order. A stream event has only key fields to identify its record, so its events could never reach the record: the type opens no stream and its holders poll. Key order alone doesn't cause it: the served schema doesn't give that order (introspection through router 0.8.1 at `graphql-orm-v0.90.1` lists `SlotKeyInput` as `Name, Site` for a key the server encodes as `Site, Name`), so the client finds it by exact match against a record's `NodeId`, without decoding it.
- Listeners hear about a change once per tick, and a new `lastEventAt` alone at most once a second.
- `live.onDiagnostic` is called once per fragment and reason when a `@live` fragment settles into `refused`,
  `unavailable` or `polling`, naming the fragment. It defaults to `console.warn`, except where
  `process.env.NODE_ENV` is `production`; `null` turns it off. Without `live`, it's the default.
  It also hears, once per list, of a `@connection` list that started again from its first page after
  a refused cursor: reason `cursor-restarted`, with the operation's name as `fragment`. That reason
  never appears in health.
- Types with no stream are learned from what queries hold, so this needs no regeneration.

### A socket closed for authentication

The router closes a socket with 4401 when its bearer is missing, invalid or expired, and expects the client to "obtain
a valid token and open a new connection" (graphql-orm-router `docs/operations.md`, router 0.15.5). graphql-transport-ws
also defines 4403 (Forbidden). Reconnecting with the same credentials can't work, so by default
(`live.unauthenticated: "wait"`):

- **What it sees.** graphql-ws 6 treats 4401 as fatal and hands each operation's sink the close event. It retries 4403
  itself (`retryAttempts`, five by default) with the operations still open, and hands them the close event only when it
  gives up. `graphqlWsTransport` passes the code of every `closed` event to the live layer, so a 4403 stops live delivery
  at the first close; `graphqlWsSubscribe` alone sees it only once graphql-ws gives up.
- **What it does.** Every stream stops, which leaves graphql-ws nothing to reconnect for (a lazy client's retry ends
  without opening a socket), and every waiting restart is cancelled. Every type holding records reports `unavailable`, or
  `polling` when a poll covers it, with reason `unauthenticated` and `code` `"4401"` or `"4403"`. The queries holding
  them poll (`polling.liveFallbackMs`), as for any uncovered type.
- **Until when.** Nothing subscribes again on a timer, and a change to the held records doesn't either. Live delivery
  starts again when the application calls `client.reconnectLive()` once its credentials are renewed (for graphql-ws,
  when `connectionParams` returns them), or when `graphqlWsTransport` reports a `connected` socket, which means the
  server accepted a connection. Either way the held types subscribe, then their queries read, since nothing was
  delivered meanwhile. Credentials that still fail stop it again, with no timer. A `connected` socket ends a stop by
  itself only once: a stop that comes within the longest restart delay (`live.restart.maxMs`, 60 s) of such a resume
  waits for `client.reconnectLive()`, so a server that accepts a connection and then closes it can't make a loop.
- **Refusal windows.** `retryAt` is null while stopped, since nothing is retried. A window that ends during the stop
  starts nothing and reads nothing; the stream starts with the rest on resume. A window still running at resume
  applies as before.
- **Identity.** The stop belongs to the client's live layer. Disposing the client for a new identity drops it, and the
  next client subscribes at once.
- **`UNAUTHENTICATED` is not this.** The router ends a stream with `UNAUTHENTICATED` when it can't confirm a role-bearing
  connection's scopes for now, and says to retry on the same connection once that recovers. It stays a refusal of that
  stream, under `refusalBackoff`, and other types keep streaming.
- **`live.unauthenticated: "restart"`** is the 0.1.0-alpha.12 behaviour, for migration: such a close is a transport
  failure (`socket-down`) and restarts with back-off. Use it when `connectionParams` fetches a fresh token on every
  connect and a restart is how the application recovers.
- **Not covered.** A non-lazy graphql-ws client holds its own lock and keeps retrying a 4403 by itself; give it a
  `shouldRetry` that returns false for 4401 and 4403. Plain subscriptions (`client.subscribe`) are the application's.

### The doctor

`graphql-orm-client doctor --url <router>` compiles the project's documents against its schema snapshot, validates
each one against the schema the router serves, and opens each stream on one connection for up to `--stream-ms`.
A `Keys` stream opens with an empty list, which graphql-orm admits and which matches no rows; an optional `Key`
opens with none, so it can receive events it ignores. A required `Key` can't be opened without naming a record, so
it reports `unknown`. When the served schema's `<Type>Changed` field supports `Started`/`started` (`changed_started = true`,
graphql-orm 0.172.0), the doctor automatically adds `Started: true` and selects `Started` in its probe, so an admitted quiet
stream confirms immediately as `admitted` instead of waiting `--stream-ms`. Without `changed_started`, only an event earns
`admitted` and a quiet stream is `not-refused`. Full refused with `INVALID_INPUT` or `SUBSCRIPTION_SELECTION_UNSUPPORTED`
is retried using thin: the verdict is `fallback-admitted` or `fallback-not-refused` (when refused without a thin fallback,
`SUBSCRIPTION_SELECTION_UNSUPPORTED` reports `the stream selection is unsupported by the server`). Working fallback
passes normally; `--strict` also fails `fallback-not-refused`, preserving the uncertainty rule. `SUBSCRIPTION_SCHEMA_RELOAD`,
`SERVICE_UNAVAILABLE`, `SUBGRAPH_UNAVAILABLE` and `SUBSCRIPTION_LIMIT_EXCEEDED` report `unknown`, not `refused`. One function (`assertReadOnly`)
guards everything it sends. Credentials come only from named environment variables and aren't in its output.

A type with no usable stream in the snapshot is `polling` when every live fragment on it polls by design: it
declares `@poll(reason)`, or it is live only through the `live` setting ("implicit (live default)"). That passes, also
under `--strict`, so turning on `live: "default"` doesn't fail a correct project's doctor. It is `missing` when an
explicit `@live` fragment on it declares no poll (possible only with `strict.liveWithoutStream` lowered), and a stream
the served schema no longer has is `missing` too.

The report holds each error's code and a fixed description, not what the server said: an endpoint can put anything in
an error message, and the report ends up in terminals and CI logs. A code is shown only when it is a plain name.
`--server-messages` (`serverMessages` in `runDoctor`) puts the server's error text and socket close reasons back.

### Refused streams

By default, a refused stream waits out a window of five minutes, varying by 20% either way. It sends nothing
for that stream however often the held records change, and the queries holding it poll
(`polling.liveFallbackMs`, 30 s) so their records still refresh. When the window ends it subscribes again and they
read, because events were missed. `live: { refusalBackoff }` configures it, and `false` leaves refused streams on
the ordinary back-off above, with no window and no poll:

```ts
createClient({
  network,
  live: {
    artifacts: live,
    subscribe,
    // Five minutes for every type, except Ticket, which has no poll behind it and stays on the
    // ordinary restart back-off:
    refusalBackoff: { ms: DEFAULT_REFUSAL_BACKOFF_MS, types: { Ticket: false } },
    // or: refusalBackoff: true            every type, five minutes
    //     refusalBackoff: { types: { Widget: 60_000 } }   Widget only, one minute
  },
})
```

- **What counts as a refusal.** A stream that ends before delivering any event, by either of these: the
  server answers the subscribe with GraphQL errors (graphql-ws delivers an array of errors to the
  sink's `error`, as an `error` message), or it sends frames with errors and no data and then
  completes. Both mean the router said no to this subscribe, whatever the code; the client has no list
  of refusal codes and does not guess one.
- **What does not.** Lost events, `SUBSCRIPTION_SCHEMA_RELOAD` and `SERVICE_UNAVAILABLE`, on either
  channel: these are about the connection or the moment, not the subscribe. A transport failure (an
  `Error`, a socket close event). A `complete` with no frames. A stream that delivered an event and then
  fails. All of these restart with the back-off above and are never remembered.
- **Identity of a stream.** The type's `<Type>Changed` operation; in `key` mode, that operation for one
  record (a refusal of one record's stream doesn't hold back another's, as when the router caps the
  streams per connection). The chunk of keys in `keys` mode is not part of it: it changes whenever a
  list refresh changes the held records, so one refused stream would look new every time.
- **During the window.** No request is sent for that stream however often the held records change, and
  the stream is not removed from the layer: when the window ends, it subscribes again by itself if its
  records are still held. A refusal then starts another window; an admitted stream stays open. The
  window is a timer (`live.setTimeout`, `live.clearTimeout`), so tests drive it without waiting.
  `client.live.status()` reports `backedOff` per type.
- **With the poll off** (`polling.liveFallbackMs: null`), nothing refreshes the records during a window, and
  `client.liveHealth()` says `refused`. With it on, it says `polling`, with the refusal as the `reason`.
- **Disposal.** The memory and its timers belong to the client's live layer and go with the client when
  the identity changes. A refusal recorded for one identity cannot hold back the next identity's
  client, and one that arrives after disposal is ignored.
- **Not covered.** Plain subscriptions (`client.subscribe`) are never restarted by the client, so they
  have no loop to break.

## Mutations

In React, `useMutation(Mutation)` returns `commit`, `inFlight` and `error`; `commit` takes the
same arguments as `client.mutate` and rejects when the mutation fails.

```ts
await client.mutate(RenameWidgetMutation, { Id: id, Name: name }, {
  optimisticResponse: { UpdateWidget: { __typename: "WidgetResult", Success: true, Widget: { __typename: "Widget", Id: id, Name: name } } },
})
```

- **Store updates.** Spread the fragments of the views a mutation affects into its selection, so
  its response updates every view of the record.
- **Optimistic responses.** An `optimisticResponse` is written as a layer and shows at once. When
  the real response or an error arrives, the layer is rolled back field by field, and the real
  response is written. A field that changed since (from a live event or another response) is not
  rolled back.
- **Lists.** Regenerated list queries re-read on Changed events. For writes with no delivered event,
  use `refetchQueries` or polling; the store does not guess membership or sorting.
- **Refetching after.** `mutate(..., { refetchQueries: [TicketsPageQuery, "CatalogPage"] })` reads
  those open queries again once the mutation succeeds, and resolves after them.
  `client.refetchQueries([...])` does the same at any time, and `"active"` refetches every open query.
  An artifact or name selects every open instance of the operation, whatever its variables. To read
  only some, pass `{ query, variables }`: a predicate given each instance's variables
  (`{ query: TicketDetail, variables: (v) => changed.has(v.Id) }`), or an object whose every field must
  equal the instance's variable of that name, compared as values (`{ query: "TicketDetail", variables: { Id: "a" } }`)
  ([#67](https://github.com/Dastari/graphql-orm-client/issues/67)).
- **Cancelling.** `mutate(..., { signal })` cancels the request and rolls back the optimistic layer.
- **Results without a key.** A result type without a key (a hand-written `…Result` object, a list of
  rows, a scalar) is stored inside the mutation's own root, so it never collides with another
  mutation's result; keyed records inside it are normalised as usual. Fragment references in the
  returned `data` keep working until garbage collection.
- **Secrets: `policy: "no-store"`.** A one-time credential, ticket or download link in a mutation's
  response is normalised like any other result, and its unkeyed objects stay in the store until
  garbage collection. `mutate(Mutation, variables, { policy: "no-store" })` (and `commit(variables,
  { policy: "no-store" })` in `useMutation`) returns the same `{ data, errors }` and writes none of the
  response into the store. The rules:
  - *Nothing is written.* The response is read into a private store that only the returned `data` keeps
    alive, so fragment references in it still open with `readFragment` and `useFragment`, and it is
    collected with the result. The client's store, its subscribers, retention, optimistic layers and
    live holders never see it. The client has no logging, devtools hook or request cache of its own,
    and mutations are never de-duplicated, so each call sends its own request.
  - *Keyed records in the same payload are not merged either.* The rule has no exceptions, so a secret
    cannot reach the store through a keyed record that carries it. Other views of that record don't
    update from this response, and a record the store never held isn't created. When views must change,
    pass `refetchQueries`, which works as usual and reads from the server, or keep the updating
    mutation on the default policy and return the secret from a mutation of its own.
  - *`optimisticResponse` is refused*, before anything is sent, because an optimistic layer writes to
    the store. An unknown `policy` value throws instead of storing the result.
  - *Scope.* It governs the mutation's response only. Variables go to the server as usual, and the
    caller owns the returned `data` (don't put it in component state that outlives its use, a logger
    or a persisted store). A query that later reads the same secret from the server stores it like any
    query; plain subscription events are still written to the store.
- **Errors.** When the server returns GraphQL errors, with or without data, `useMutation`'s `error`
  is an `OperationError`, so `error.errors[i].extensions.code` is available. A transport failure
  is the error the network threw.

## Polling

- **Fixed intervals.** `watchQuery(..., { pollMs })` and `useQuery(..., { pollMs })` refetch on
  an interval while that handle is open. The query must declare `@poll(reason: "...")`;
  undeclared intervals fail unless `polling.undeclared` is `"warn"` or `"off"`. Each handle's interval lasts until it closes, and the
  shortest open interval wins; in React, a new `pollMs` (or none) replaces the old one.
- **Live fallback.** A query that shows `@live` records no subscription covers polls every
  `polling.liveFallbackMs` (default 30 s; `null` turns it off). That covers types with no usable
  `Changed` subscription, records beyond the per-record cap in `key` mode, and every `@live`
  record when the client has no live layer.
- **Pausing.** Polls pause while `polling.isActive()` is false (by default, while the document is
  hidden).

## Pagination

Mark a paginated list field `@connection(key: "...")`, and pass its paging argument as a variable:

```graphql
query CatalogScroll($Where: WidgetWhereInput, $Page: KeysetPageInput) {
  Widgets(Where: $Where, Page: $Page) @connection(key: "catalog") {
    Edges { Node { ...WidgetRow } }
    PageInfo { TotalCount }
  }
}
```

- **Merging.** The paging argument (`Page` by default) is left out of the storage key, so every
  page merges into one stored list per filter. The compiler adds `Cursor`, `PageInfo.HasNextPage`
  and `PageInfo.EndCursor` when they're not selected. The directive isn't sent to the server.
- **Loading more.** `loadMore()` (on `watchQuery` and `useQuery`) fetches the next page, with
  the paging variable's `after` set to the stored end cursor, and appends it.
- **State.** `hasMore` and `loadingMore` are in the query state.
- **Several lists in one query.** Each `@connection` is addressed by its `key`:
  `loadMore({ connection: "closed" })` loads more of that list, and `QueryState.connections`
  has each list's `hasMore`, `loadingMore`, `listRefreshTruncated` and `restarts`. `loadMore()`
  and the top-level `hasMore` stay the first stored list's (a list under a null parent isn't
  stored, so the next one is first); the top-level `loadingMore` is true while
  any list loads, and `listRefreshTruncated` while any list's refresh stopped at its bound.
  Loads run one at a time, since each sends the whole query: loading one list reads the
  others' first pages again, which replace their heads and keep their loaded tails. Give each
  list its own paging variable. With one variable shared, a cursor for one keyset list would
  reach the other, so `loadMore` rejects for either; offset lists sharing one keep advancing
  together, as before, since an offset reaches both. A refresh reads lists sharing a variable
  in one request (the larger loaded count) without following cursors. A key the query doesn't have,
  or one used by two lists, rejects. A list is found through single links from the root, as
  before: not inside a list or a fragment spread.
- **A refused cursor.** A keyset cursor is bound to the entity and filter that issued it, and
  graphql-orm (0.93.0 and later) refuses one it won't continue from, with `CURSOR_INVALID` from
  0.94.0. That happens when a list stays open across a change that moves its sort keys, such as
  a deploy. When `loadMore`'s request, or a refresh's request after its first, is refused with a
  code in `connections.restartOn` (default `["CURSOR_INVALID"]`; add `"INVALID_INPUT"` for roots
  that send that), including a refusal that arrives with data because the list sits under a
  nullable parent, and no error in the response is about access (`UNAUTHENTICATED`, `FORBIDDEN`,
  `ACCESS_DENIED`, `STEP_UP_REQUIRED`), the list starts again from its first page under the same
  stored list. For `loadMore`, that is a read of the query with the list's loaded range, the
  asked-for page included, as a refresh reads it; rows past what's read, and the stored end
  cursor, are dropped. For a refresh, the refresh is sent again once. Records keep their
  identities, so selection and scroll state stay attached. It isn't an error: `error` stays
  null, `connections[key].restarts` counts it, and `live.onDiagnostic` hears of it once per list
  with reason `cursor-restarted`. It happens once per stored cursor: a cursor refused again, or
  a restart that is itself refused, fails with the original error, so a server that refuses
  every cursor can't make it loop. `restartOn: []` keeps the earlier behaviour, where the
  refusal is the query's `error`. A refusal with no code (graphql-orm before 0.94.0) is not detected: the client never
  reads message text.
- **Starting again.** `restart({ connection })` (on `watchQuery` and `useQuery`) does the same
  for an application that knows a list's cursors no longer hold for its own reasons: it reads
  the list's loaded range from its first page, drops what it couldn't read and the stored end
  cursor, and refreshes the query's other lists as a refetch does. It waits for any read in
  flight, so it always reads. A `loadMore` response that arrives with data and errors that
  aren't a refused cursor is written, and its errors go to `QueryState.errors`.
- **Refreshing.** Regenerated queries refresh the loaded range as described under R3 below.
  Legacy artifacts replace the head and keep later pages and their end cursor.
- **Offset input.** When the paging argument is graphql-orm's offset `PageInput` (`Limit`,
  `Offset`, no `after`), the compiler records it and `loadMore()` asks for `Offset` = the number of
  rows loaded. With legacy artifacts, a first-page refresh keeps later rows; rows that moved
  between pages can be missed or shown once, so give the root an order with a unique last key
  (`OrderBy: [..., { Id: ASC }]`).
- **Field names** default to graphql-orm's: `Edges`, `Node`, `Cursor`, `PageInfo`, `EndCursor`,
  `HasNextPage`, `Page.after` and `Page.Offset`. Change them with the `connection` compile option.

### Page-number navigation

A table that pages by number marks its list field `@paged` and passes graphql-orm's `PageInput` as
a variable:

```graphql
query TicketsPage($Where: TicketWhereInput, $Page: PageInput) {
  Tickets(Where: $Where, Page: $Page, OrderBy: [{ Opened: DESC }, { Id: ASC }]) @paged {
    Edges { Node { ...TicketRow } }
  }
}
```

```tsx
function TicketTable({ where }: { where: TicketWhereInput }) {
  const [pageIndex, setPageIndex] = useState(0)
  const [pageSize, setPageSize] = useState(25)
  const page = usePagedQuery(TicketsPageQuery, { Where: where }, { pageIndex, pageSize, scope: vendorId })
  const rows = useFragmentList(TicketRowFragment, page.data?.Tickets.Edges.map((edge) => edge.Node))
  return (
    <Table rows={rows} busy={page.placeholder} pageIndex={pageIndex} pageSize={pageSize}
      total={page.totalCount} onPageChange={setPageIndex} onPageSizeChange={setPageSize} />
  )
}
```

- **Compiler.** `@paged` (optionally `@paged(paging: "Page")`) records where the field sits, its page
  variable, and the `PageInput` and `PageInfo` field names in `artifact.paged`. It adds
  `PageInfo { TotalCount HasNextPage HasPreviousPage }` when not selected and strips the directive.
  It refuses a field that is in a fragment, inside a list, also a `@connection`, or whose page
  argument isn't a variable of an input with `Limit` and `Offset`; one `@paged` field per operation.
- **Pages.** `pageIndex` counts from 0 and `pageSize` defaults to the page variable's `Limit`, else
  50 (graphql-orm's default). The client sets the page variable to
  `{ ...Page, Limit: pageSize, Offset: pageIndex * pageSize }`. Unlike a `@connection`, every page is
  stored under its own arguments, so going back to a page seen before shows it at once (and refreshes
  it per the fetch policy). Records stay normalised: an edit or `Changed` event on one page shows on
  every page and view of that record.
- **State.** `PagedState` is a `QueryState` plus `pageIndex`, `pageSize`, `totalCount`,
  `pageCount` (`ceil(totalCount / pageSize)`, null without a total), `hasNextPage`,
  `hasPreviousPage` and `placeholder`. While a page loads, the previous page stays in `data` with
  `placeholder: true` and status `refreshing`; its next/previous flags are then estimated from the
  previous total. A page that fails shows `error`, not the previous page.
- **Hold scope.** A change of page or page size always keeps the previous page on screen. New
  variables keep it only when `scope` is unchanged (`usePagedQuery`), or with
  `setVariables(variables, { hold: true })`; otherwise the table shows `loading`. `scope: null`
  never holds.
- **Live and polling.** Each page is an ordinary watched query, so `@live` fragments on the visible
  page subscribe for that page's rows, `pollMs` and the live polling fallback apply to the visible
  page only, and a deleted row makes the page read again.
- **Outside React.** `client.watchPagedQuery(Query, variables, { pageIndex, pageSize, policy, pollMs })`
  returns a `PagedQuery` with `getState`, `subscribe`, `open`, `close`, `refetch`, `setPage`,
  `setPageSize` (which keeps the first row of the page in view) and `setVariables`. `pageVariables`
  and `pagedState` are exported for code that pages by hand.
- **Not done by the client.** It doesn't move to the last page when the total shrinks below the
  current page; compare `pageIndex` with `pageCount`. graphql-orm clamps an explicit `Limit` to its
  maximum (100 by default) without saying so in `PageInfo`, so `pageCount` is only right for page
  sizes within that maximum (see the contract).

## Refetching a fragment

Mark a fragment `@refetchable` to read its record again without refetching the root that
produced it:

```graphql
fragment WidgetCard on Widget @refetchable {
  Name
  Sku
}
```

- **Query.** The compiler adds `query WidgetCardRefetch($NodeId: ID!) { node(NodeId: $NodeId) { ...WidgetCard } }`
  to the fragment artifact (`fragment.refetch`). `@refetchable(queryName: "...")` renames it.
  The directive isn't sent to the server.
- **Requirements.** The schema needs the router's `node(NodeId)` lookup, and the fragment's
  type must implement `Node` (graphql-orm's `#[graphql_entity(node_id)]`). The fragment can't
  use operation variables. The compiler refuses each of these with a message.
- **Calling it.** `client.refetchFragment(Fragment, ref)` sends the query with the reference's
  `NodeId` and writes the result, so every view of the record updates.
  `useRefetchableFragment(Fragment, ref)` is `useFragment` plus `refetch`, `refetching`, `error`
  and `found`.
- **Missing or denied.** A null `node` without errors means the record is missing or no longer
  readable: the store removes it, as for a `DELETED` event. A null with errors, or a failed
  request, leaves the stored record as it was. The router answers `node` for a missing row with its own
  `{ __typename, NodeId }` when nothing else is selected, and with null once an owner field is (graphql-orm#490;
  run on routers 0.8.1, 0.11.0 and 0.15.5). A fragment that selects only `NodeId` would therefore always be found.
- **Batching.** Where the schema also has the router's `nodes(NodeIds)` (graphql-orm-router
  0.8.0 and later), the compiler adds `<queryName>Nodes($NodeIds: [ID!]!) { nodes(NodeIds: $NodeIds) { ...F } }`
  as `fragment.refetchNodes`. `refetchFragment` calls for the same fragment made in one tick go out
  as one `nodes` request, in chunks of `refetchBatch.maxNodes` ids (default 100, the router's
  default bound; set it to `NodeLookupConfig::with_max_nodes`). A record asked for twice is sent
  once. A tick with one record sends the `node` query, as before. Each caller gets its own result:
  `found`, and the errors at its entry (`path: ["nodes", i, ...]`) plus any with no entry. A null
  entry with no errors removes only that record. A request that fails rejects every caller in it
  and changes no record. Versions order the writes as for any response. A call whose signal aborts
  rejects at once; the request is cancelled when every call in it has. Disposing the client
  rejects queued and in-flight calls and writes nothing. `refetchBatch: false` sends one `node`
  request per call. A module generated before this, or against a schema without `nodes`, keeps one
  `node` request per call. Behind a persisted-operation allow-list, add the `...Nodes` operations
  or turn batching off.

## Imperative reads

`client.query(Query, variables, { policy, signal })` reads a query outside React and resolves with
`{ data, errors }`. `store-or-network` (the default) answers from complete stored data without a
request; `store-and-network` and `network-only` always fetch. What it read stays for the retention
period, like a preload. It rejects with `OperationError` when the server returns no data.
`client.store.lookup(selectorOf(Query, variables))` reads only the store.

## Plain subscriptions

Subscriptions that aren't the live layer's, such as an operation's own
`subscription ExportJobs { ExportJobChanged(...) { ... } }`, run through the same
`live.subscribe` transport. `live.artifacts` can be left out when an application has no `@live`
fragments.

- `client.subscribe(Subscription, variables, { next, error, complete })` returns the function that
  stops it. Each event is written into the store first, so keyed records it carries update every
  view, then passed to `next` as `{ data, errors }` with masked references. An event's objects
  without a key are kept until the next event.
- An event with errors and no data goes to `error` as an `OperationError` with its codes.
  graphql-orm ends a stream that lost events with `SUBSCRIPTION_CONTINUITY_LOST` or
  `SUBSCRIPTION_SOURCE_CLOSED`; subscribe again and refetch what the stream fed.
- `useSubscription(Subscription, variables | null, { skip, onData, onError })` runs it while
  mounted and returns the latest `data`, `errors` and `error`.
- The client interprets nothing in the payload: a `DELETED` action is the consumer's to handle.
  Use `@live` fragments when the aim is to keep records on screen current.

## Coming from Apollo

| Apollo | graphql-orm-client |
| --- | --- |
| `useQuery(Q, { variables, skip })` | `useQuery(Q, variables, { skip })`; `variables: null` also skips. Status `idle` |
| `refetch(newVariables)` | `refetch(newVariables)`: merged into the current variables, and the hook switches to them until the `variables` argument changes |
| `fetchPolicy: "cache-first"` / `"cache-and-network"` / `"network-only"` | `policy: "store-or-network"` / `"store-and-network"` (the default) / `"network-only"` |
| `fetchPolicy: "no-cache"` | Queries: not provided, every result is normalised; use `network-only`. Mutations: `mutate(..., { policy: "no-store" })` returns the result without writing it (see [Mutations](#mutations)) |
| `pollInterval`, `startPolling` | `pollMs`, per hook or handle, alongside the client's live polling fallback |
| `context: { fetchOptions: { signal } }` | `signal` on `client.query`, `client.execute`, `client.mutate` and `client.refetchFragment`. Watched queries cancel their own request when closed |
| `errorPolicy: "all"` | The behaviour: data with `errors`, each with `extensions.code`. For `"none"`, treat `errors.length` as a failure |
| `client.query` | `client.query(Q, variables, { policy, signal })` |
| `client.subscribe`, `useSubscription` | `client.subscribe` and `useSubscription`, through `live.subscribe` |
| `refetchQueries` (client or mutation option) | `client.refetchQueries([...])`, `mutate(..., { refetchQueries })` |
| `fetchMore` with a field policy | `@connection` and `loadMore()`, keyset or offset |
| Offset pages with `previousData` | `@paged` and `usePagedQuery` |
| `useLazyQuery` | `useQuery` with `skip`, or `client.query` |
| `cache.writeQuery`, `cache.modify`, `cache.evict` | Not provided. Spread the views' fragments into the mutation, refetch, or rely on live events; garbage collection drops what no query retains |
| `client.clearStore`, `resetStore` | Dispose the client and create one for the next identity |

## Security

- The store is disposed synchronously when the identity changes. No read runs under the
  outgoing identity.
- Responses can be bounded by time and size: `createHttpNetwork({ url, reads, writes })` takes
  `{ deadlineMs, maxResponseBytes }` for each kind. Reads have a 30-second deadline unless `reads.deadlineMs`
  says otherwise (`null` removes it, the earlier behaviour); the other bounds are off unless set. See
  [reads that fail before a response](#reads-that-fail-before-a-response-72). The deadline covers reading the body as well as the
  headers. A response larger than `maxResponseBytes` is cancelled as it streams in and fails the request. A write
  that passes its deadline is `unconfirmed` and is not sent again.
- Opt-in persistence is keyed by an explicit identity and deleted by `clear()`, which an application calls on
  sign-out. Disposing a client doesn't delete it. It does not encrypt storage; use a storage adapter appropriate
  to the data and threat model.
- The development inspector (`graphql-orm-client/inspector`) never attaches where `NODE_ENV` is `production`, never sees a
  response, and drops what it holds when its client is disposed. See [Store inspector](#store-inspector-r31).
- The client does not authorise anything. A denied field or record arrives as the server
  decides (null or error), and the client stores exactly that.
- A record lookup can fail with "not current" or "unavailable" (a stale row, or a source that
  cannot be verified right now). The store keeps what it has and does not treat the failure as the
  record being absent: only a null result without errors means the record is denied or missing
  (`refetchFragment`). Proposed: marking such a record stale and refetching it later.

## Several windows (R19) and budgets (R22)

R19 keeps one client, store and graphql-ws socket per window. R22 is built as
`pnpm budgets`, separate from `pnpm check`, with a separate CI workflow.
[The budget sources](../budgets/README.md) describe the workloads; every threshold,
baseline and reason for its margin is in [limits.json](../budgets/limits.json).

**Measurement from one machine, 2026-11-06:** AMD Ryzen 9 9955HX, 16 available logical CPUs,
64 GiB RAM, Linux 6.17.13-3-pve, Node 24.13.1, Playwright 1.65.0,
headless Chromium 158.0.8127.18. These are local measurements, not Actions results.
Five complete runs passed, with no observed flakiness. The table gives the median across
those runs; each timing in each run is itself the median of five samples.

| Workload | Measured | Limit |
| --- | ---: | ---: |
| 10,000-row writes (ms) | 23.158 | 500 |
| 10,000 fragment reads (ms) | 7.833 | 300 |
| 10,000-row collection (ms) | 4.14 | 300 |
| Store retained heap (bytes) | 8,196,336 | 24,000,000 |
| Heap after collection (bytes) | 14,960 | 4,000,000 |
| 100-event burst wall time (ms) | 3.145 | 750 |
| 100-event subscriber notifications | 100 | 100 |
| One event, 1,000-row list (ms) | 0.151 | 1.2 |
| One event, 10,000-row list (ms) | 1.255 | 8 |
| 45,000-line schema + 250 documents (ms) | 694 | 5,000 |
| Main standalone raw bundle (bytes) | 86,265 | 87,300 |
| Main standalone gzip bundle (bytes) | 27,809 | 28,100 |
| React standalone raw bundle (bytes) | 9,986 | 11,000 |
| React standalone gzip bundle (bytes) | 3,907 | 4,300 |

Bundles come from the actual built ESM entries, bundled and minified with esbuild; raw means
uncompressed bundle bytes, gzip uses level 9. React and GraphQL peers are external.
Each standalone entry counts all its reachable package modules once, including shared code;
a module reachable from both entries counts in both totals. These totals should not be added
to estimate an application importing both. The React entry does not pull in the entire client.
The compiler fixture has 125 root queries and 125 live fragments, with 500 neutral entity types.
The live burst uses the shipped schema-validating test kit and a simulated second (100 steps of
10 ms), exercising the real live layer and 100 fragment subscribers; it is not a socket throughput
or React rendering benchmark.

For the window measurement, a page served from loopback opens pop-out tool windows with
`window.open`. Each window holds an independent 10,000-row query/store and graphql-ws client.
A **test-owned ws 8.22.1 server**, not a graphql-orm service or router, acknowledges each socket;
every socket must have started a live subscription before measurement.
CDP forces garbage collection and measures retained JS heap, counting each distinct V8 isolate
once. All windows shared one isolate on this machine; summing per-target heap would overcount it.

| Windows open (main + pop-outs) | Rows per window | Total retained JS heap (bytes) | Open sockets |
| ---: | ---: | ---: | ---: |
| 1 | 10,000 | 9,048,332 | 1 |
| 3 | 10,000 | 23,083,224 | 3 |
| 6 | 10,000 | 43,677,244 | 6 |

The larger marginal cost of the 1→3 and 3→6 steps was **7,017,366 JS bytes
and one socket per additional window**. This supports keeping the R19 decision for now.
The burst, per-event and main bundle rows were measured again on 2026-11-13, on the same machine without the window run,
after incremental reads ([#68](https://github.com/Dastari/graphql-orm-client/issues/68)). Before that change one event cost
0.25 ms at 100 rows, 1.6 ms at 1,000 and 25 ms at 10,000, because each event read the whole list twice. The main bundle limit
rose from 65,000 to 68,000 bytes (gzip 21,000 to 22,000) for it. The main bundle was measured again on 2026-11-17, at
67,573 bytes (gzip 21,668), and grew with the changes in this release: the pre-execution error codes and caller evidence for
write outcomes ([#62](https://github.com/Dastari/graphql-orm-client/issues/62)), about 1.8 KB, most of it the validation rule
names the router sends as codes; stopping and resuming live delivery on an authentication close
([#73](https://github.com/Dastari/graphql-orm-client/issues/73)), about 2 KB; and the query-read changes
([#63](https://github.com/Dastari/graphql-orm-client/issues/63), [#66](https://github.com/Dastari/graphql-orm-client/issues/66),
[#67](https://github.com/Dastari/graphql-orm-client/issues/67), [#72](https://github.com/Dastari/graphql-orm-client/issues/72)),
about 4.5 KB; and several `@connection` lists per query, restarting a list on a refused cursor and batched `refetchFragment`
([#83](https://github.com/Dastari/graphql-orm-client/issues/83), [#55](https://github.com/Dastari/graphql-orm-client/issues/55),
[#82](https://github.com/Dastari/graphql-orm-client/issues/82)), about 8 KB. With the rest of this release it is 84,561 bytes
(gzip 27,168); the limits are that plus about 1,000 bytes (gzip 300): 85,500 (gzip 27,500). On 2026-11-18 the suspending read
([#102](https://github.com/Dastari/graphql-orm-client/issues/102)) and conditional selections
([#100](https://github.com/Dastari/graphql-orm-client/issues/100)), which sit on the read path, took it to 85,447 (gzip 27,501). Fragment arguments
([#101](https://github.com/Dastari/graphql-orm-client/issues/101)) took it to 85,814 (gzip 27,650), and the calls into per-type
freshness ([#103](https://github.com/Dastari/graphql-orm-client/issues/103)), whose logic is in its own entry point, to 86,265
(gzip 27,809). The limits are 87,300 (gzip 28,100).

It includes page/runtime, query snapshots and store allocations; it excludes native renderer
memory, browser RSS, GPU memory and server cost. It does not establish a bound on a full
application or on other devices.

The compile, main and react rows were measured again on 2026-11-07 after R2, R3 and R4; the rest are from the first run. Those three
changes took the main bundle from 39,582 to 49,423 bytes. The marginal JS heap per window is unchanged, at about 7.1 MB with 10,000 rows per window. It looked like 11.5 MB for a while, because the budget measured with R4's confirming read still in flight; it now waits for that to finish.

A nested compile for each live type used to re-extend the whole schema, which took the compile from 7.6 s to about 24 s while staying under
the then limit of 30 s. The extended schema is now cached per schema, and the 5 s limit is what guards it.
A missing browser fails with "window budget not run"; an explicit `--skip-window` reports
incomplete and never counts as a pass. CI installs Chromium and does not skip.

### List streams (R3)

Regenerated query artifacts include `lists`, the entity types shown in root lists, connections,
nested relation lists and count-only `PageInfo { TotalCount }` connections. Connection identity
comes from the schema's `Edges.Node`, not the connection name. The generator emits a stream for
count-only queries even when no live fragment selects the entity. Old artifacts without `lists`
retain keyed record behavior until regenerated.

Opening a query registers list interest before its first read, even for an empty list. While any
list of a type is open, the type uses one un-narrowed stream; otherwise it returns to keyed streams
and `maxKeyedSubscriptions` still applies. Replacement temporarily overlaps generations using R4.
An un-narrowed stream costs the server a row-policy check per event per subscriber.
`live.listStreams: false` opts out and lists poll. A schema requiring a key also forces lists to
poll. Health reports `list-streams-disabled` or `list-key-required` and names the operation; with
polling disabled it reports unavailable. Empty lists are `unconfirmed` until an event arrives.

Events of a list's type mark open list queries of that type stale, except when an event provably
leaves the list's membership, order, and aggregates unchanged (`R45`, `#125`, `#127`). For root
list and connection fields whose arguments are limited to `Where`/`where`,
`OrderBy`/`orderBy`/`Order`/`order`, and paging inputs — and for root aggregate fields whose
arguments are limited to `Where`/`where`, `GroupBy`/`groupBy`, explicit `Metrics`/`metrics`, and
`GroupLimit`/`groupLimit` — the compiler emits `OperationArtifact.listDeps` carrying those argument
specs, `Where` logical combinator names (`And`/`Or`/`Not` or camelCase), variable/schema defaults,
and `@skip`/`@include` conditions. At run time, each site in `listDeps` is skipped when:

- **Primary-key exclusion:** the site's resolved `Where` constrains the type's primary key field(s)
  with `Eq`/`eq` or `InList`/`inList`/`In`/`in` (directly or through `And`/`Or`, including composite
  keys) and the event's key values cannot match — skipping even `CREATED`, `DELETED`, thin, and
  unseen unheld events without needing a stored snapshot.
- **Unchanged carried fields:** the event is a non-propagated, full `UPDATED` whose prior carried
  scalars are known — either from the store for a held record (not restored from persistence and
  with no active optimistic layers) or from a bounded per-type LRU shadow cache (`2000` entries per
  active list type, kept inside `LiveManager`, never written to the store, version-ordered, and
  cleared on stream close, non-replayed reconnect, restart, auth stop, or identity disposal) for an
  unheld record seen earlier on the active list stream — and every active field referenced by the
  site's resolved `Where`, `OrderBy`, `GroupBy`, and `Metrics` (`Field`) is unchanged and has not
  changed in the store since the query's last clean read (catching local mutations and concurrent
  writes).

`CREATED`, `DELETED`, `PROPAGATED` (including `PROPAGATED` `UPDATED`), thin, first-seen unheld
events, uncarried filter/sort/group/metric fields, relation filters, custom arguments, `@follows`,
aggregates without explicit `Metrics`, nested lists, and legacy artifacts without `listDeps` always
re-read. Set `live.listReread: "always"` to restore the 0.1.0-alpha.15 unconditional re-read
behaviour globally; individual queries (`watchQuery`, `loadQuery`, `useQuery`, `usePagedQuery`) can
also pass `listReread` (`"always"` wins across shared handles) and `minRereadMs` (shortest interval
wins across shared handles). Unheld rows are never written to the store. Queries with neither a list
of that type nor the changed record do not read.
Stale, gap-recovery and confirming reads share `live.minRereadMs` (default 2000, overridable per
query), including the
inactive-query pause and single catch-up on return. A 100-event one-second burst produces two
reads per query. Newly started list streams schedule a confirming read after `live.settleMs`;
queries opening on an existing stream need none. With no subscribe acknowledgement this narrows
the first-read gap and does not close it. `settleMs: false` disables confirming reads.

`@paged` re-reads the current variables, so page 3 stays page 3. Regenerated `@connection` queries
refresh the loaded range, including explicit refetch and polls. Each request asks for up to
`live.maxRereadRows` rows (default 100, the generated service default maximum), and at least the
query's own page size. Set this to the service's configured maximum: PageInfo does not expose it.
Offset connections request the loaded row count in one request. Keyset connections ask for the
loaded row count too, then follow EndCursor/HasNextPage for the rows still missing, asking only for
those, up to `live.maxRereadPages` requests (default 10). A refresh of 60 loaded rows is one request
either way. graphql-orm's generated keyset roots clamp a larger page to their maximum rather than
refuse it (`pagination.rs`, 0.94.0), so a setting above the service's maximum costs requests, not errors. The loaded range
includes the room on a partly filled last page, so a row created there appears, at no extra request. Responses are assembled before publishing. Load-more and
refresh serialize; the requested loaded range survives overlapping membership changes. Existing
record identities survive, allowing application selection and scroll state to remain attached.

If the bound prevents a complete refresh, the loaded tail stays and
`QueryState.listRefreshTruncated` is true; health reports `list-refresh-truncated`, never healthy.
That tail may be stale and its order is not guaranteed, so the page should show it. Increase the bound or reopen a smaller
range. This is not a snapshot across requests: concurrent server writes between keyset pages
remain a server consistency limit. A query with several `@connection` lists refreshes each one's loaded range: the first
request asks for each list's loaded rows through its own paging variable, and each keyset list's continuation requests set only
its own cursor, leaving the others at their first page, whose rows are ignored. `listRefreshTruncated` is per list in
`QueryState.connections`. A refused cursor in a continuation reads the range again once; see [Pagination](#pagination).

With a preimage grant, `DELETED` removes the held record and re-reads lists. Without
`can_read_deleted_preimage`, graphql-orm sends no delete event; the next event or poll corrects
the list. With polling disabled and no subsequent event, it may stay stale indefinitely.

Validation against generated graphql-orm 0.90.1 and router 0.8.1: 8/8 runs with default Node `ws`
and 8/8 with `allowSynchronousEvents: false`, using HTTP mutations from a second connection.
Each verified first-row creation, filtered/sorted placement, filter entry/exit, TotalCount, page 3,
and three loaded offset and keyset pages. Preimage deletes passed 16/16; one no-preimage delete
stayed stale and repaired on the next update. With 40 held records and `maxKeys: 1`, a regenerated
list used 1 stream with 0 capacity refusals; a legacy artifact hit 32 streams with 8
SUBSCRIPTION_LIMIT_EXCEEDED refusals. Mocks cover bursts, inactive reads, version conflicts,
identity disposal, collection, overlap, reconnect recovery and a load-more race. No browser or
server-main run was performed for R3.

### Type-signal follow mode (R43)

Queries over key-less view objects, custom count/summary resolvers, or projections derived from other entities can't be kept
current through `@live` records alone. Mark the query with `@follows` so it refreshes whenever any followed type emits a
`Changed` event ([#121](https://github.com/Dastari/graphql-orm-client/issues/121)):

```graphql
# Explicit: list the types whose Changed events invalidate this query.
query DashboardSummary @follows(types: ["Ticket", "Vendor"]) {
  Summary { OpenCount ActiveVendors }
}

# Selection-derived: follow every reachable object type (including through key-less objects,
# count-only connections and generated aggregates) that has a usable Changed stream.
query LatestDashboard @follows {
  Dashboard { Headline Latest { Id Title } }
}
```

- **Directives & validation:** `@follows(types: [String!])` is client-only and stripped before sending. An explicit `types` list
  must be non-empty and name object types in the schema; `@follows` with no `types` fails if the selection reaches no type with a
  usable `Changed` stream. `@sensitive` cannot combine with `@follows`. A followed type with no usable `Changed` stream fails
  `strict.liveWithoutStream` unless the query declares `@poll(reason: "...")`.
- **Shared streams & signal projections:** followed types are recorded in `OperationArtifact.follows` and merged into
  `OperationArtifact.lists`. If the project already has `@live` fragments on a followed type, `@follows` queries share that
  type's existing `LiveArtifact` and single un-narrowed stream (zero extra WebSocket operations). If no `@live` fragment exists
  for a followed type, the compiler generates a minimal signal-only `LiveArtifact` selecting only key fields (or `__typename` for
  a keyless type with a usable stream), included in `persistedManifest` and probed by `doctor`.
- **Runtime semantics:** uses the same un-narrowed stream lifecycle, `live.minRereadMs` burst coalescing, `changed_started`,
  `changed_replay` / `SUBSCRIPTION_REPLAY_RESET`, `live.listStreams: false` / `list-key-required` fallback polling,
  `liveHealth()`, `inspect()`, retention/GC, and synchronous identity disposal as R3 list streams. On keyless followed types or
  signal frames where no entity id can be derived, an event with a non-null `Action` still notifies followed/list holders without
  writing bogus records to the store.
### Sensitive operations (R9)

Declare `@sensitive` on a query or mutation. Generation records `sensitive: true` and strips
the directive from the wire document. Results are plain values with fragment selections expanded;
they carry no fragment references and cannot be opened by `readFragment`. No store (including
a private store), retention or inspector receives the result. Existing matching entities remain
unchanged, just as with mutation `policy: "no-store"`. That older option still supports private
fragment reads. Sensitive queries use imperative `client.query`; watched queries, preload and loadQuery
reject them because those retain results. Sensitive mutations reject optimistic responses.
Live fragments anywhere in a sensitive operation, and operation-level `@live`, fail the build.
Persistence excludes these results. Callers own the returned values
and must avoid logging or retaining secrets themselves. No server change is required.

### Write certainty (R10)

`client.mutateOutcome` and React `useMutation(...).commitOutcome` return an outcome even
when legacy `mutate` / `commit` would throw; those existing APIs still return or throw as before.
Statuses are `confirmed`, `refused`, `failed`, `unconfirmed`. No write is retried.
After step-up authentication call `commitOutcome` again explicitly with fresh variables;
the hook queues no replay and holds no credential. Supply `reconcile: () => client.refetchFragment(F, ref)`
(or an explicit network-only query) for known affected records. Unconfirmed writes await that read
and report `reread`, `failed`, or `unavailable` when no record/read is known.
A re-read observes current state; it does not prove this write committed.

The classifier requires evidence: all selected root results with `Success: true` (or camelCase `success: true`) and no errors
confirm a write. Explicit server `extensions.outcome` values — `"committed"` (mapped to `confirmed`), `"refused"` and `"failed"`
(graphql-orm 0.171.0 `mutation_error_outcome(true)`, #371; router 0.17.0 `refusalOutcome: true`, #764) — distinguish those
outcomes when every error carries the same value; `"unknown"` or mixed values stay `unconfirmed`.
Note: from graphql-orm-router 0.20.0, `maskSubgraphErrors` modes `"allowlist-by-code"` and `"none"` strip `extensions.outcome`
from subgraph errors, so hosts relying on subgraph `extensions.outcome` must keep the default `"all"` (see [the contract](graphql-orm-contract.md#write-outcomes-r10)).
A transport can mark an error as coming before the send with `markNotSent`, as `createHttpNetwork` does for a failed `headers()`; that, or cancellation before sending, is failed. The thrown error is unchanged.
Connection loss, cancellation after send, HTTP errors, partial errors and GraphQL `data: null`
are unconfirmed. Neither HTTP status nor error message text proves a refusal. Missing Success,
`Success: false`, and mixed multi-root outcomes are conservatively unconfirmed.

A response with no `data` key is refused only when every error's `extensions.code` is a known pre-execution failure
([#62](https://github.com/Dastari/graphql-orm-client/issues/62)) — or when `extensions.outcome: "refused"` is present
(router 0.17.0 `refusalOutcome: true`, #764). GraphQL over HTTP says such a response means execution never
started, but Hive Router doesn't keep to that: its pipeline error handler (`pipeline/error.rs`, `handle_pipeline_error`) answers
every pipeline error with `{ errors }` and no `data`, including `PLAN_EXECUTION_FAILED`, which can follow a subgraph's commit, and
`GATEWAY_TIMEOUT`, whose timer covers execution. The fallback pre-execution code list, read from Hive Router 0.2.19 and
graphql-orm-router's own hooks through router 0.23.0:

| Group | Codes |
| --- | --- |
| Request body | `BAD_REQUEST` (the JSON body didn't parse), `PAYLOAD_TOO_LARGE_CONTENT_LENGTH`, `PAYLOAD_TOO_LARGE_BODY_STREAM` |
| Parse, variables, validation | `GRAPHQL_PARSE_FAILED`, `OPERATION_RESOLUTION_FAILURE`, `BAD_USER_INPUT`, `GRAPHQL_VALIDATION_FAILED`, `SUBSCRIPTIONS_NOT_SUPPORTED`, `MUTATION_NOT_ALLOWED_OVER_HTTP_GET`, and the validation rule names Hive sends as the code (the 25 default rules of graphql-tools 0.5.8: `FieldsOnCorrectType`, `KnownArgumentNames`, `ValuesOfCorrectType` and the rest) |
| Authentication, authorization | graphql-orm-router's `UNAUTHENTICATED`, `FORBIDDEN` and `INTROSPECTION_DISABLED`, sent from its request, analysis and execute hooks before any subgraph is called; Hive's `UNAUTHORIZED_FIELD_OR_TYPE` (reject mode, checked before planning) |
| Persisted documents | `PERSISTED_DOCUMENT_NOT_FOUND`, `PERSISTED_DOCUMENT_ID_REQUIRED`, `PERSISTED_DOCUMENT_EXTRACTION_FAILED` |
| Limits | graphql-orm-router's `OPERATION_LIMIT_EXCEEDED` and `REQUEST_TOO_LARGE` |
| Misconfiguration | graphql-orm-router's `SUBSCRIPTION_ADMISSION_REQUIRED` and `INPUT_VALIDATION_REQUIRED` |

Any other code, an error with no code, or a body with no `data` and no errors (`{}`) leaves it unconfirmed. Some of Hive's other pre-execution codes are left out to keep the
main bundle small, at the cost of a needless re-read: request errors `createHttpNetwork` doesn't cause (method, content type, GET,
CSRF), and Hive's JWT and cost checks, in whose place graphql-orm-router has its own bearer authentication and field limit. Hive's internal errors that happen before
planning (`NO_SUPERGRAPH_AVAILABLE`, `QUERY_PLAN_BUILD_FAILED`) are left out on purpose: they're masked as "Internal server error"
and a wrong `refused` is worse than a needless re-read. A caller who sees one can name it in `refusedCodes`. A graphql-orm service answering directly (async-graphql 7) always sends `data`,
`null` on a validation error, so this rule only matters behind a router. `createClient({ writeWithoutData: "refused" })` restores
the earlier rule, which refused every response without `data`.

Two per-call options add the caller's own evidence; neither changes what `mutate` or `commit` return or throw:

- `confirm(data)` confirms a write whose result has no `Success` field
  ([#60](https://github.com/Dastari/graphql-orm-client/issues/60)), in place of the `Success: true` rule. It's asked only for a
  response with data and no errors, and receives the data as the server sent it. `false`, or a throw, is unconfirmed. Use it for
  evidence the schema gives, for example `data => data.CloseTicket != null` for a hand-written command that returns the changed
  entity, has no `Success` or `Error` field, and raises an error when it doesn't commit. A non-null root is no evidence for a
  result with its own `Success` or `Error` field: it is non-null when the write failed too.
- `refusedCodes` names codes the server sends only for a write that didn't happen, such as `NOT_FOUND` or `CONFLICT` from a
  hand-written command that sets no `extensions.outcome` ([#61](https://github.com/Dastari/graphql-orm-client/issues/61)). With
  a `data` key (`null` included), the write is refused, and `reconcile` isn't called, only when no error has an
  `extensions.outcome`, every error has one of the codes and a path of exactly one element (a root field), and every root field
  the operation selects is null with its own such error at `[root]`. The root fields come from the artifact's top-level
  selections, not from `response.data`; a root fragment spread means they can't be listed, so the write stays unconfirmed.
  Everything else stays unconfirmed, because null propagation can erase a root's value, or all of `data`, after the root
  committed and a nested field failed, and mutation roots run in order, so in `{ data: null, errors: [{ path: ["b"] }] }` root
  `a` may have committed before `b` was refused. A pathless error belongs to no root. On a response without `data` the codes
  add to the pre-execution list.

There's no client-wide or generated `confirm` rule: whether a non-null root proves a commit depends on how each command reports
failure, and a payload type with its own `ok` or `Error` field would be confirmed wrongly.

Source checked: graphql-orm tag `graphql-orm-v0.90.1`, router 0.8.1:
runtime/mutation.rs marks post-commit payload denial/failure/timeout with
`extensions.outcome: "committed", retryable: false`; outcome unknown also forbids automatic retry.
Generated operations.rs uses boolean Success and free-form Error; these are insufficient for
uniform refusal classification. No client inference from error text is used.

Write limits are opt-in to preserve existing applications: configure
`createHttpNetwork({ url, writes: { deadlineMs: 15000, maxResponseBytes: 1048576 } })`.
`reads` has independent bounds: a 30-second deadline by default, and no size limit unless set.
Limits cover response streaming and are not mutation retries. Custom networks must implement
their own bounds and must not automatically retry mutations.

### Classifying errors (R26)

`classifyError(error)`, `classifyErrors(error)` and `classifyMutationResult(result)`, from the main entry, classify read and write
failures without reading message text. `classifyError` / `classifyErrors` take a `QueryState.error`, what `mutate` or `commit`
rejected with, `QueryState.errors`, or one GraphQL error. `classifyErrors` gives one entry per GraphQL error, in order;
`classifyError` gives the first, or null for nothing. Each `ClassifiedError` has a `kind`, the `code` as sent, `reason`
(`extensions.reason`, such as `AUTHORIZED_PAGE_CURSOR_EXPIRED`), `message`, `path`, graphql-orm's `correlationId`, an
`HttpError`'s `status`, and `writeOutcome` (`extensions.outcome` as sent). Missing fields are null, never guessed.

| Kind | From |
| --- | --- |
| `invalid-input` | `INVALID_INPUT`, `SUBSCRIPTION_SELECTION_UNSUPPORTED`; the router's `GRAPHQL_VALIDATION_FAILED`, `SUBSCRIPTIONS_NOT_SUPPORTED`, `MUTATION_NOT_ALLOWED_OVER_HTTP_GET`, `PERSISTED_DOCUMENT_NOT_FOUND`, `PERSISTED_DOCUMENT_ID_REQUIRED`, `PERSISTED_DOCUMENT_EXTRACTION_FAILED` |
| `unauthenticated` | `UNAUTHENTICATED`, `SUBSCRIPTION_AUTHORIZATION_CHANGED`; HTTP 401 with no GraphQL body |
| `forbidden` | `FORBIDDEN`, `STEP_UP_REQUIRED`, `INTROSPECTION_DISABLED`; HTTP 403 with no GraphQL body |
| `not-found`, `conflict`, `constraint-violation`, `cursor-invalid`, `page-limit-exceeded` | The graphql-orm code of the same name |
| `limit-exceeded` | The router's `OPERATION_LIMIT_EXCEEDED`, `SUBSCRIPTION_LIMIT_EXCEEDED`, `REQUEST_TOO_LARGE` |
| `unavailable` | `SERVICE_UNAVAILABLE`; the router's `SUBGRAPH_UNAVAILABLE`, `SUBSCRIPTION_SCHEMA_RELOAD`, `SUBSCRIPTION_REPLAY_RESET`; HTTP 429, 502, 503, 504 with no GraphQL body |
| `internal` | `INTERNAL_ERROR`, whose cause graphql-orm masks; the router's `SUBGRAPH_FAILURE` |
| `misconfigured` | `AUTHORIZATION_MISCONFIGURED`, `INPUT_VALIDATION_REQUIRED`, `SUBSCRIPTION_ADMISSION_REQUIRED` |
| `outcome-unknown` | `extensions.outcome: "unknown"`, whatever the code |
| `network` | No response arrived: a failed connection or a passed deadline. `createHttpNetwork` marks these; a custom network uses `markNoResponse` |
| `cancelled` | The caller's abort |
| `unknown` | Any other code, no code, or an error that isn't GraphQL or HTTP. A `TypeError` isn't assumed to be a network failure |

The codes are graphql-orm's `OrmErrorCode` (`crates/graphql-orm/src/graphql/errors.rs`, through `graphql-orm-v0.261.0`) and
graphql-orm-router's hooks (through router 0.23.0).
Checked against a generated SQLite service on `graphql-orm-v0.94.0`, with no router: a stale `ExpectedVersion` is `CONFLICT`, a
tampered keyset cursor `CURSOR_INVALID`, `limit: 0` on a keyset root `INVALID_INPUT`, a create naming a missing parent
`CONSTRAINT_VIOLATION`, and a stopped service `network`. Validation errors from the service itself have no code, so they're
`unknown`. An offset `Limit` above the maximum is clamped by default, or refused with `PAGE_LIMIT_EXCEEDED` when the service enables
`refuse_oversized_page_limit` (or past the default `max_page_offset` of 10,000).

Through router 0.8.1 and later (conformance) the codes arrive unchanged, but the router replaces each service error's
message with "Unexpected error", so message text can't be matched through it at all. A selection the router rejects carries the
validation rule's name as its code (`FieldsOnCorrectType` for an unknown field), which is `unknown`.

A generated single-row update or delete of a missing row is not a top-level GraphQL error: it answers `Success: false` (or
camelCase `success: false`). From graphql-orm 0.171.0 (`#[graphql_entity(mutation_error_codes)]`, #385), the result object also
carries a structured `ErrorCode` (`errorCode`) field. Pass the result object to `classifyMutationResult(result)` (typed by
`MutationResultLike`): it returns `null` for nullish input or whenever `Success`/`success` isn't `false`, and otherwise classifies
strictly by `ErrorCode`/`errorCode` without parsing `Error`/`error` text (giving `kind: "unknown"` when `ErrorCode` is absent or
unknown). On older services without `mutation_error_codes`, check `Success` on the result directly.

A refetch that fails keeps the rows it had: the query's status is `error`, `error` is set and `data` is the last good result,
including every loaded page of a `@connection` list. The store is written only after every request of a refresh succeeds. The
exception is a partial response: a nullable field above a list that comes back null with an error is written, so the list reads as
null with status `ready` and the error in `errors`. `partialResults: "preserve-errors"` keeps the rows there.

### Partial responses (R12)

Already supported: an HTTP GraphQL response with both data and errors is returned; successful
aliases normalise and render. `QueryState.errors` and `useQuery().errors` preserve every original
error path (including aliases and list indices). Query state is ready with partial data; React
also exposes an `OperationError` in `error`. No-data responses still throw. `readFragment` and
`useFragment` return only masked data, not operation errors. The query owner must pass error
state to fragment components; use `errorsAtPath(query.errors, ["alias", ...])` to select it.
Pathless errors apply to every path. Do not render missing data as empty or zero.

A response that leaves out a field the operation selects is not a GraphQL error, and the data reads as incomplete (the store's
`missing`), with the typed field `undefined`. The client says so
([#66](https://github.com/Dastari/graphql-orm-client/issues/66)): by default it warns, outside production, once per operation and
path (list indices count as one path), naming the operation, the type, the record's NodeId and the response key.
`createClient({ missingFields: "error" })` adds an error at that path to the result's `errors` instead, with `extensions.code`
`RESPONSE_FIELD_MISSING` (`classifyError` kind `unknown`), so `errorsAtPath` finds it; the query is still `ready` with partial data,
as with a GraphQL error at a path. `missingFields: "off"` says nothing. A null is a value, so a null at a nullable field is never
reported. Nor is a field its `@skip` or `@include` leaves out under the operation's variables, a field under `@skip` or `@include` compiled with
`conditionalDirectives: "legacy"` (the compiler marks those selections `conditional`; a module generated before this skips the check
for documents using them), a `@batch` relation, or a field
at or below a path an error names. It applies to every operation's response, mutations included, but not to subscription events.
The warning causes no read: a query showing an incomplete record reads again only when a write to that record leaves it missing, as before.

Previously (and by default), error-associated nulls overwrite good cached fields. Opt into
`createClient({ network, partialResults: "preserve-errors" })` to omit null writes at error paths
or their null-bubbled ancestors. Other aliases still write, and genuine nulls without errors
still clear values. A refused array position preserves the whole list rather than shifting
positions or guessing identity. Pathless errors cannot identify refused fields, so their nulls
retain legacy handling. Missing fields remain missing. Existing values may therefore be stale;
always render the path error alongside retained data. Fragment readers see retained values;
they do not independently know whether a root was refused. Version ordering, identity disposal
and collection still use the existing store rules. Live recovery continues to re-read holders.

Migration: enable `partialResults: "preserve-errors"`, then audit partial views to check
`errorsAtPath` before displaying retained values. The default remains `"legacy"` so existing
applications keep their null-clearing behaviour.

Real run: generated conformance service from graphql-orm 0.90.1, router 0.8.1, with a failing
remote root and a successful entity alias in one document returned
`data: { bad: null, good: { Id: "w1", Name: "First" } }` and
`errors: [{ message: "Unexpected error", path: ["bad"], extensions: {
code: "DOWNSTREAM_SERVICE_ERROR", service: "remote" } }]` (also source locations).
This confirms the router preserves the good alias for this nullable failing root. A non-null
root can still bubble to data:null; the client cannot recover data the server did not return.
The same real run dropped the HTTP socket after a write committed: outcome was unconfirmed,
reconciliation reread, and a network-only read observed the updated name and version 2.
No real refused-write signal or committed read-back denial was produced; those classifier
cases use mocks. The fixture's public mutation succeeded without an authorization header.
## Ephemeral streams (R11)

`createStream(client, subscription, variables, options)`, from `graphql-orm-client/streams` so it stays out of the main bundle, creates a framework-agnostic handle for progress,
AI text deltas, terminal output and search results. It uses `live.subscribe`, as plain subscriptions
do, but bypasses normalization entirely. Nothing enters the store or persistence. Call `open()`
to start and `dispose()` to stop and synchronously erase the buffer and cursor. The client owns
all handles, including unopened ones, and disposes them on `client.dispose()`. Identity changes
must dispose the old client before creating the next one, as with query data.

```ts
const output = createStream(client, OutputSubscription, {}, {
  select: data => data.output,
  bufferSize: 2000,
  sequence: {
    value: item => item.seq,
    after: 0,
    cursor: item => item.cursor,
    resume: (variables, cursor) => ({ ...variables, after: cursor }),
  },
})
output.open()
// React: useEphemeralStream(output), imported from graphql-orm-client/react.
// The owner opens and disposes the handle; the hook only reads it.
```

The application's subscription must select the sequence and cursor fields and declare the resume
variable. `sequence.value` declares contiguous increasing safe integers; values at or below the
last accepted sequence are discarded. This assumes ordered delivery within that declared sequence,
not arbitrary out-of-order events. `after` establishes the initial expected sequence; without it,
observation starts at the first item and says nothing about earlier items. `cursor` and `resume`
are a pair, omitted when the service cannot replay. Cursors remain opaque to the client.

State has `connecting`, `open` (an item arrived), `reconnecting`, `ended` (normal completion or
disposal) and `failed`. `continuity: observed` means only that observed sequences were contiguous;
it does not prove admission of a quiet stream or delivery of an unseen final item. During reconnect
continuity is `unprovable` until replay delivers another contiguous sequence. Without replay it
stays unprovable after an interruption. A forward jump records the first `gap` with `expected` and
`received`; it remains visible. Without `sequence`, continuity is always `unprovable`, duplicates
are kept, and gaps cannot be detected. `status: open` alone is never a continuity guarantee.

`bufferSize` is required. Oldest items are evicted and `dropped` counts them; eviction is separate
from a transport gap. Notifications and immutable snapshots coalesce over 16 ms using the live timer
seam, so `useSyncExternalStore` does not render for every event. `getState()` returns the last
published snapshot. Disposal publishes an empty snapshot synchronously and cancels all timers.
No browser global is accessed at module import time.

Use `graphqlWsTransport(ws)` so socket recovery signals through `live.connection`; the handle cancels
the transport's stale-variable resubscription and subscribes with the last cursor. Transport errors,
continuity errors, schema reload and capacity/unavailability errors retry using `live.restart`'s
minimum and maximum delays, with jitter and a minimum positive delay. `maxRetries` counts retries in a row, since the last item, including socket recoveries, and defaults to eight.
`live.restart: false` disables automatic retries. Refusals and other GraphQL errors fail immediately;
normal completion ends without retry. Create a new handle explicitly after a failure. Plain
`client.subscribe` and `useSubscription` retain their existing store-writing behavior.

The server must implement replay for the application's custom subscription. Neither graphql-orm
0.90.1 nor 0.91.1 with router 0.8.1 supplies a generic custom-subscription replay protocol.

R11 verification: the test kit drives 1,000 items with overlapping replay across reconnect and fewer
than ten React renders, plus gaps, unprovable continuity, overflow, disposal and refusal/retry cases.
A loopback run used the conformance router binary (graphql-orm-router 0.8.1 built from the 0.90.1
source) with a test-owned Node subgraph declaring `output(after: Int)` and explicit integer replay:
1,000 items, socket dropped after 500, resume at 500, no missing/duplicate items, 278 notifications.
The source sent one item every 5 ms. An unpaced burst through the router loses items, and the stream reports the gap. That loss
is the router's, not the client's: a bare socket with no client received 274 of 1000 frames from the same source, with no error frame
(router 0.8.1 at `graphql-orm-v0.90.1`, graphql-orm#359). So for a source that bursts, declare a sequence so the loss shows, and don't
rely on the router delivering every frame.

R11 budget run (`pnpm budgets --skip-window`): main 48,554 raw / 15,767 gzip bytes and React
7,096 / 2,875, within checked-in limits. Comparing minified source closures with the branch's parent
adds 3,613 raw / 1,151 gzip bytes to main and 127 / 37 to React (source and built closures differ
slightly). The command failed the unrelated compiler timing budget: median 41,678.8 ms exceeded
30,000 ms. Window measurements were explicitly skipped, so that portion is incomplete. No limits
were raised and this is not a full budget pass.

## Project build policies (R5)

Built. `strict` in the generator config accepts `liveWithoutStream`, `pollWithoutReason`,
`rawSubscriptions` and `queryOwnership`, each `"error"` (default), `"warn"` or `"off"`.
An explicit `@live` fragment with no usable stream must remove `@live` or declare
`@poll(reason: "why polling is needed")`. Reasons must be non-empty and are recorded on artifacts.
`liveUnavailable` remains available when a policy is downgraded or polling is declared.

Set `queryOwners: ["src/routes/**", "src/dialogs/**", "src/adapters/**"]` to restrict query documents;
windows, pickers and other project owners can have their own paths. `subscriptionPaths` similarly
restricts raw subscription documents. Both checks are disabled when their setting is absent.
Globs use config-relative source document paths with `/`, `*`, `**` and `?`; brace/extglob syntax
is unsupported. All files declaring identical text are checked. Programmatic compilation can pass
`documentPaths` (document text to file paths); without it diagnostics name the GraphQL source or
`<document N>` and configured path policies cannot match unknown paths.

`pollMs` is a runtime option, including through hooks, so a build can't see it. Declare it instead:
`query Name @poll(reason: "...") { ... }`. An undeclared `pollMs` throws from `watchQuery` on a regenerated module where
`process.env.NODE_ENV` is set to something other than `production`, so development and tests find it. Elsewhere, and on a module generated
before this rule, it warns and still polls, because a working page mustn't crash on upgrade. That includes a bundle that doesn't define
`process.env.NODE_ENV`: with nothing saying which environment it is, it warns. The client reads the exact expression
`process.env.NODE_ENV`, which bundlers replace, inside a `try`, so a browser with no `process` doesn't break it. `polling.undeclared`
on the client sets it outright: `"error"` throws in every environment, and `"warn"` or `"off"` relax it. `strict.pollWithoutReason` covers an empty
reason at build time. Fallback polling is reported through health and needs no declaration. The escape for a raw subscription is
`createStream` from `graphql-orm-client/streams` (R11).

## Live generation setting (R1)

Built. The generator and `compile` default to `live: "explicit"`: only `@live` fragments request
streams. `live: "default"` is opt-in, not recommended by default; the owner must decide before
the package default changes. It makes object fragments live without a directive.
`live: { "default": ["src/area/**"] }` enables that behaviour only for matching fragment document
source files, relative to the config directory. It matches the file a fragment is written in, not the files
that spread it: a page whose rows come from fragments in a shared folder needs that folder in the pattern.
A pattern that matches no file defining a fragment makes nothing live, so the generator warns and names it.
The generator also prints one line per pattern, through `onSummary` (default `console.log`), so a trial reports what it changed without a
diff of the generated module ([#59](https://github.com/Dastari/graphql-orm-client/issues/59)):
`live.default "src/area/**": 3 files, 11 fragments: 4 newly live, 5 opted out, 1 keyless, 1 without a stream`. Each covered fragment is in one
outcome: newly live (with a stream), already live (`@live`), opted out, keyless, without a stream (live, and polls), or on an interface or
union. `compile(...).liveAreas` holds the same report with the fragment names.
Plain-string `compile(schema, sources)` keeps its explicit behaviour; pass `documentPaths` when
using area mode programmatically. Unknown files do not match area globs.

Under `explicit`, a fragment on a keyed type with a `Changed` stream that isn't marked at all gets a generator warning, `strict.fragmentNotLive` (`"warn"` by default; `"error"` or `"off"`). An acceptance test found the reason: an agent given only the package and an ordinary feature request wrote a clean page with no `@live`, and against a real router a row created or renamed elsewhere never appeared, with health reading `idle`. `@live(enabled: false)` says it's meant and silences it.

`@live(enabled: false)` opts a fragment out in every mode; `@live` and `@live(enabled: true)` opt in.
An implicit live fragment with no usable stream warns, appears in `liveUnavailable`, and uses the
normal fallback interval (30 seconds unless changed); health reports `no-stream` and polling, or
unavailable if fallback is disabled. Explicit `@live` on that type follows R5's error policy.
Only fragments on object types with a key become implicitly live. A keyless value type has no identity and no stream, and its data comes with its parent, so it stays as it is. Abstract fragments need explicit intent.
A type can have a usable `Changed` stream and still have no key, usually because the project set `keys: { Type: null }`. Its fragments
can't be live, so under every live setting the compiler reports the type once, naming its unmarked fragments and the cause, at the
`strict.fragmentNotLive` level; `@live(enabled: false)` on a fragment says it's meant. An explicit `@live` on such a type fails under
`strict.liveWithoutStream` with that cause, not "no usable Changed stream"
([#58](https://github.com/Dastari/graphql-orm-client/issues/58)).
Lists open streams only for types with a live fragment somewhere in the project. Default mode
widens that set; an opted-out fragment does not disable another live fragment of the same type.

Migration: keep `"explicit"` to retain current stream scope. Opt in per area, regenerate, and inspect
`liveUnavailable` and `client.liveHealth()`. More live types use more operations: the router's default
32-operation connection budget still applies; capacity refusals remain visible and uncovered data polls.
No setting overrides server admission or guarantees every burst event arrives.

R1 validation: the generated default-mode project updates a directive-free Widget fragment from
a real stream and reports PageInfo polling with `no-stream`, against graphql-orm 0.90.1/router
0.8.1. Mock tests cover versions, reconnect refetch, collection, identity disposal, source-area
globs and 40 live types at a simulated 32-operation limit. Router configuration source at both
0.90.1 and 0.93.0 sets that default limit to 32; this change did not run conformance on 0.93.0.

## Bounded read-all (R14)

`readAll(client, Query, variables, { limit, pageSize?, signal? })`, from `graphql-orm-client/read-all` so it stays out of the main bundle, returns `{ rows, total, truncated }`.
Use exactly one root `@connection`, a variable page input and select `Edges { Node { ...Row } }`
and `PageInfo { TotalCount }`. The positive integer limit is required; optional positive `pageSize` caps each request. Missing metadata or
an absent/null total throws; totals are never inferred. Rows are normalised and deduplicated
by opaque identity. Offset traversal advances by returned edge count; keyset traversal follows
`PageInfo.EndCursor` while `HasNextPage` is true. Empty continuing pages or repeated cursors
fail rather than loop. Pages have no shared snapshot: concurrent movement may omit rows.
`total` is the exact total returned by the last page, not a snapshot-wide guarantee.
Abort and identity disposal cancel traversal. This is a one-time read; watch a root for freshness.

## Generated aggregates and counts (R15)

Aliased count-only connections and multiple counts in one document use the same R3 list
refresh path. Generated aggregates return arrays of aggregate result rows, with
`Groups` and `Metrics` containing nullable `Field`, `Operator`, `Value` strings and a
non-null `Kind` enum. Values stay exact strings; the generator preserves aliases and nullability.
Read from graphql-orm: aggregate roots are opt-in (`aggregate = true`),
accept generated Where, GroupBy, Metrics and GroupLimit inputs, and read their declared entity.
When the entity opts into `aggregate_source = true` (graphql-orm 0.172.0, #372), the generated
`<Entity>AggregateResultRow` exposes a `SourceEntity` (or `sourceEntity`) field typed as the entity,
and the compiler reads its source entity directly from that field. On older schemas using the shared
`GraphqlAggregateResultRow` type without `SourceEntity`, the compiler falls back to matching the
aggregate's input object types to connection-root inputs and deriving the entity from `Edges.Node`,
requiring a unique candidate. Only project-live types enter `OperationArtifact.lists`. Shared result
type or operation naming alone cannot establish entity ownership: with no `SourceEntity` and no unique
matching connection, no aggregate stream coverage is claimed, and the query must poll explicitly.

## Deleted records (R16)

A direct `DELETED` removes the held store record and triggers its owning roots to re-read.
Confirmed in React: a still-mounted row's `useFragment` returns null during the reread and
after the response excludes it. `readFragment` also returns null. Legacy non-null signatures
do not describe this state safely. Migrate by passing `{ deleted: "null" }` as the third
argument to both functions: the return type becomes `D | null`; render a placeholder or
return null before reading fields. Live-record fields and fragment masking stay unchanged.
Null means unavailable (deleted, collected, disposed, or a missing record), not proof of a
delete or permission to infer an empty result.

Opt in to `createClient({ ..., store: { deletedRecords: "omit" } })` and regenerate.
Readers omit missing direct list members and compiled connection edges with missing nodes
while the owning root refreshes. The record is removed from storage immediately; stale
connection references are replaced by the next read and collected normally. Totals still
come from the server, so they may lag until the reread. Without this setting legacy list
shape remains unchanged. Components holding old references must still handle null.
`DELETED` with `PROPAGATED` retains the parent and re-reads its roots (graphql-orm 0.93.0).
When the entity opts into `key_only_deletes` (graphql-orm 0.187.0, #666), the compiler selects
`Id` (for single-key entities) or `Key { ... }` (for composite-key entities) on `<Type>Changed`, and
a `DELETED` event with `Entity: null` identifies and removes the record from `Id`/`Key` without needing
`can_read_deleted_preimage` (respecting `PROPAGATED` as above). Without `key_only_deletes` or a preimage
grant, direct deletes send nothing: lists correct on their next delivered event or poll. A stream alone
cannot promise instant delete visibility. Pages have no shared snapshot. Deletes carry no retained version
tombstone: a late response can restore a removed row, even when that response carries a record version,
because the deleted record no longer supplies a version to compare. Re-reading after
reconnect remains necessary. Without a version, ordinary writes use last-arrival-wins.

## Lifetime (R17)

Lifetime is opt-in. Generator `lifetimes: { Widget: { field: "Expires", format: "unix-seconds" } }`
selects that scalar in reads and carries the policy in artifacts. No field name implies expiry.
When `clientMetadata` (`GraphqlClientMetadata` v1, graphql-orm#670) declares a `lifetime` (`field` +
`encoding`) for an entity, the compiler populates its lifetime policy automatically; explicit `lifetimes`
entries override metadata per type.
`StoreOptions.lifetimes` accepts the same declaration for direct store writers. Regenerate to adopt;
projects without a declaration keep their current behaviour. The available representations are
`unix-seconds` (number or decimal text), `unix-milliseconds` (number or decimal text), `rfc3339`
(explicit zone required), and `sqlite-utc` (an explicit service guarantee that SQLite's zone-less
datetime text, with optional fractional seconds, means UTC).

Expired records read as missing, with `Snapshot.lifetime` and `QueryState.lifetime` set to `expired`;
watched holders re-read. A fragment whose own record has expired reads null, like a missing record. Unknown or absent time values remain visible with lifetime `unknown` and
emit `StoreOptions.onDiagnostic` code `LIFETIME_UNKNOWN`. They are neither expired nor proved valid.
A null lifetime is unknown, not an infinite lease. Calendar dates are validated before parsing.
The store uses one expiry timer, rechecking at the nearest deadline, capped at 2,147,483,647 ms.
A check reads the clock once, and that one reading decides both whether a record has expired and whether it sets the next deadline,
so a record the check finds valid always leaves the timer armed. A timer that fires early (Node truncates a fractional delay, and
its timer clock isn't `Date.now()`) finds the record still valid and arms again.
Expiry does not delete records or synthesize Changed events; normal version ordering and retention
still apply. Disposal clears the timer and records. Browser clock correctness is a consumer dependency.

## Freshness (R30)

Without it, `store-or-network` answers from complete stored data however old it is. `installFreshness` gives types a period
after which their records count as stale:

```ts
import { installFreshness } from "graphql-orm-client/freshness"

const client = createClient({ network, live })
installFreshness(client, { staleMs: { Ticket: 60_000, Vendor: 10 * 60_000 } })
```

A `store-or-network` read (`client.query`, `loadQuery`, `watchQuery(..., "store-or-network")` when it opens, a `@paged` page with that
policy) answers from the store only when its data is complete, not restored, and fresh: every record it reaches, through child
fragments too, whose type has a setting was written whole by the server within that setting. Otherwise it reads. A watched query shows the
stored data while it does, as it does for restored data. `store-and-network` and `network-only` don't change. A type left out never
goes stale this way, and a client without `installFreshness` behaves as before. Install it right after `createClient` and before any
read; a record written before then has no age and counts as stale. `0` makes every such read of the type go to the network, and
`Infinity` keeps a record fresh once a response in this client has written it. A negative or non-numeric value throws.

**Where the setting lives.** It is a runtime setting of one client, not generator configuration. Lifetimes are in the generator
because the compiler has to select the lifetime field; freshness selects nothing, so it needs no regeneration and adds nothing to
the artifacts. It is the application's tolerance for old data, not a fact about the schema, and a test can set it per client. The
cost is that a misspelled type name isn't caught at build time: it is simply never matched. It is its own entry point because the
main bundle is watched for growth: main carries only the calls into it (451 bytes, 159 gzip, measured at 86,265 / 27,809), and
the entry is 7,761 / 3,179 bytes standalone, much of it the store reader and argument keys that main already has, which a
bundler shares.

**What restarts a record's age.** A write the store accepts from a query or refetch response, a mutation's response, a `@batch`
relation's read, or a live event, when it wrote every field the store holds for the record. Each argument-keyed field
(`Label({"Locale":"en"})`) counts on its own, so a fragment spread with other argument values writes other fields. A field that
`@skip` or `@include` left out of the request isn't written, even when the response carries it, and so doesn't count. A record
read under several argument values or conditions is restarted only by a write that carries all of them, which is coarse but never
too fresh. A write that carries fewer fields keeps the earlier deadline: a summary polled every
50 seconds writes `Title` and leaves a detail's `Body` as old as it was, so the detail is read once its age passes. A partial write
can never move a deadline later, and gives none to a record that has none. Not an optimistic write, which is a guess; not a
response the store refused because it carried an older record version, which says nothing about the newer one; not a restore;
not a direct `store.setField`. A response with the same version as the stored one is a confirmation and restarts it. Ages are
per record, not per field: a per-field age would cost a map entry for every field of every record. A deleted or collected record
forgets its age. Comparing what was written costs a set of storage keys per write of a record with a setting: 5 to 10% more time
to write a 10,000-row list whose row type has one.

**Lists.** A list's membership is not a field of its rows: an event that keeps every row fresh says nothing about rows created
since. So a record without a key that holds a list able to reach a type with a setting (a connection, or an embedded object with a
plural field) gets an age of its own: the smallest setting it can reach, from when a response last replaced all of its rows. A
`loadMore` page doesn't restart it, nor does a first page that keeps the pages loaded after it, nor a write under a parent the
store refused as older; the loaded-range read that a `store-or-network` open sends does, because it replaces every loaded row. An
empty list ages too, and a list with no age (written before `installFreshness`) counts as stale. Other records without a key
(edges, an embedded object with only singular links) take no age: they are written with the record or list above them. A plural
field held directly by a record with a key isn't aged apart from its rows; graphql-orm serves lists as connections, so this
affects only a hand-built schema. A singular link on a record (`Ticket.Assignee`) is a field of that record and shares its age.

**Query fields.** A field of the query root that returns a type with a setting, or a list that can hold one, has an age of its own,
from the last response that wrote it. While it points at a record, that record's age decides, so an event on the record keeps a
lookup by key (`Ticket(Id:)`) fresh. When it answered null, or is a list, its own age decides: a `Ticket(Id:)` that found nothing
is asked again once the period passes.

**Streams don't keep a record fresh.** A record covered by an open stream that has sent nothing is not fresh: only what a stream
delivers restarts an age. Without `changed_started` (graphql-orm 0.172.0, #341), a quiet stream looks the same as one the
server never admitted; graphql-orm-router before 0.9.0 can drop frames with no signal (graphql-orm#359); and even with a
started signal, a write made around the ORM sends no event. Counting coverage as freshness would make live delivery the only path to correct data for a covered type,
which the client never allows. An event that says a record changed without carrying what its readers need makes the record stale
at once, whatever its age: a keys-only event (after the server refused the full selection), a `DELETED` with change kind
`PROPAGATED`, any event of a type whose stream leaves out fields some fragment reads (`rereadFragments`), and an event for a
stored record that no open query holds, which the client doesn't write. Open holders read
again as before, and that read restarts the age; a closed query reaching the record reads when it next opens. A reconnect's
re-read restarts the age like any other read.

**Persistence.** A restored record has no age until the network writes all of it, so a restored snapshot is never fresh, however recent
its `savedAt`. `savedAt` is when the snapshot was last flushed, not when each record in it was last written by the server, so it
can't prove any record's age; and restored data is already re-read (`QueryState.stale`). A partial write clears a record's
restored mark but gives it no age, so a query reading the fields the write didn't carry still reads. Ages are not persisted.

**When it is decided.** When a read starts. An open watched query doesn't read again when its records age: `@live` keeps it current,
and `pollMs` reads on a timer. A second handle opening an already open query doesn't read either. Lifetime fields (R17) still decide
expiry: an expired record reads as missing, and so is read, however fresh it is.

**Cost.** Ages are kept in one `Map` from record id to deadline, only for records of a type with a setting and for the lists
described above, and in one from query field to deadline, so a type without a setting costs nothing. A deadline is stored as an
offset from when freshness was installed, which keeps it a small integer that V8 holds in the map entry for about twelve days of a
client's life. Measured with Node 24 on a 10,000-row connection whose row type has a setting: 476 to 488 KB more heap (about 49
bytes a row, 5% of that store). Whether a query can reach a type with a setting, through its fragments too, is worked out once per
query, following conditional parts whatever the variables; one that can't is answered with no further work. A query field inside
an inline part or a spread is keyed with the spread's argument values, and one the variables leave out needs no age. One that can is read once more with fragments inlined: 5 to 7 ms for those
10,000 rows. The ages use the store clock (`store.now`); `createTestClock().store` carries it, so tests drive ages and lifetime
expiry with the clock.

## Persistence (R17)

Import `persistClient` and optionally `indexedDBAdapter` from `graphql-orm-client/persistence`.
Attach once to a fresh client, before starting reads, and await `ready` to draw restored data:

```ts
import { persistClient, indexedDBAdapter } from "graphql-orm-client/persistence"
import { schemaHash } from "./graphql/generated"

const persistence = persistClient(client, {
  adapter: indexedDBAdapter(),
  identityKey: signedInIdentityKey,
  schemaHash,
  serverRelease: deploymentRevision,
  maxAgeMs: 7 * 24 * 3600_000, // the default; Infinity restores a snapshot of any age
  onDiagnostic: diagnostic => report(diagnostic),
})
await persistence.ready
```

The adapter interface is async `get(key): string | null`, `set(key, string)` and `delete(key)`.
There is no default identity: absent or empty `identityKey` disables all storage access. Include
authorization scope in that key. To change identity, dispose the old client synchronously before
creating a new client; changing an application variable does not change an existing client's identity.
Do not attach two persistence controllers to the same client. The adapter must make writes atomic.

**On sign-out, call `clear()`.** Disposing a client doesn't delete what's saved, because the client can't tell a
window closing from a user leaving, and other windows of the identity may rely on it. Nothing else removes saved
data, so an application that skips `clear()` leaves it on the device:

```ts
void persistence.clear() // deletes, and stops this identity's other windows saving it
client.dispose()
```

Windows of one identity share a key, because each has its own store (R19). The last write wins, which costs only staleness, since restored data is re-read. It can also replace a large snapshot with a window's smaller one. So give a secondary window, such as a pop-out, `readOnly: true`: it restores and never writes or deletes, whatever it reads and however it closes. Its `clear()` still deletes.

`clear()` tells the identity's other windows through a `BroadcastChannel`, where one exists. Each stops saving, and a window that can write deletes once more after any write it had under way. They keep their data in memory until the application disposes them. `deleteOnDispose: true` restores the earlier behaviour of deleting on disposal. Use it only with one window per identity.

Envelopes contain format version, package version, schema hash, server release, identity and `savedAt`, the time of
the write. Any mismatch is diagnosed and deleted, with no migration. Every release changes the package version, so a
new release discards what an earlier one saved. Format 2 added `savedAt`; a format 1 envelope, as 0.1.0-alpha.12 and
earlier wrote, is a mismatch, and so is a format 2 envelope without a numeric `savedAt`.

`maxAgeMs` (7 days by default) is the oldest snapshot restored, counted from its last write. An older one is
reported as `PERSISTENCE_EXPIRED`, deleted and not restored, and so is one whose `savedAt` is more than a minute later
than now, which happens only when the device clock moved back. The minute allows for a clock that time
synchronisation stepped back slightly. A read-only window leaves it in place, as it does a mismatch.
`maxAgeMs: Infinity` restores a snapshot of any age. Age is checked when a client attaches, not in the background,
so a snapshot stays on the device until the identity is loaded again or `clear()` runs. A window that reads but
writes nothing doesn't refresh `savedAt`. `now` replaces `Date.now` for tests. Generator setting `persistence: true` exports `schemaHash`, a
SHA-256 of printed schema SDL; a consumer can also supply its tracked R23 snapshot hash consistently.
The application must supply `serverRelease` and change it on every deployment affecting the API.
Neither SDL nor operation hashes can detect a release with unchanged schema. From graphql-orm-router
0.23.0 (graphql-orm#671), the server can emit an interpretation fingerprint (`graphql-orm-interpretation`
HTTP header and `connection_ack.graphqlOrmInterpretation`); `createHttpNetwork` and `graphqlWsTransport`
expose `onInterpretation(fingerprint)` so an application can observe changes and validate or refresh
`serverRelease`. The client cannot detect a misreported release. Connections and their cursors are restored
only under an exact release match; none cross a declared release. Storage remains local to the adapter and identity.

Restored snapshots set `stale: true` in QueryState and Snapshot until network writes reach their
records. Cache-first watched queries fetch on open; imperative queries bypass restored cache hits.
Restore only inserts absent records, so reads and live events arriving during restore always win,
including unversioned writes. Normal version ordering applies after restore; without a version,
arrival order wins. Restoration does not set last-read times or confirm a live stream.

Sensitive and no-store results never enter this store and cannot reach persistence. Active optimistic
layers postpone the entire snapshot until rollback/confirmation, so unconfirmed values never persist.
Writers that put secrets directly into the shared store are responsible for those values.

Writes coalesce for `throttleMs` (250 ms by default). `flush()` awaits restore and a pending snapshot;
call it before navigation when persistence matters. The default `maxBytes` is 1 MiB of UTF-8 JSON,
applied before parse and before writes.

A flush serialises only the records written since the last flush (the first flush serialises them all). Each record's
JSON is measured then and kept while the snapshot fits, so a flush joins kept text instead of copying the store; the
kept text is bounded by `maxBytes`. When a flush finds
the snapshot over `maxBytes`, it reports `PERSISTENCE_SIZE` once, deletes the saved snapshot once, and drops the kept
text. Until the store fits again (records are collected or deleted, or fields shrink), flushes measure what was written
and save nothing; the next load restores nothing. The first flush that fits serialises every record and saves a
complete snapshot. Nothing partial is saved: a subset would have to include every record that any saved record
reaches, or a restored connection would point at rows it doesn't hold, and the store keeps no record of use to
choose a subset by. Raise `maxBytes` for an application whose working set is larger.

Malformed records, envelope mismatches, storage unavailability and quota failures report
`PERSISTENCE_*` diagnostics and never fail a query. Diagnostic callbacks cannot break persistence.
The budget bounds accepted payloads, not an adapter's allocation before returning a value.

Disposal erases memory immediately and cancels pending writes, and a late restore cannot repopulate
disposed memory. `clear()` also queues deletion after any in-flight write in that window, so a late write
cannot survive it. Adapter failures can prevent physical deletion and are diagnosed; isolation still holds in
memory. Adapter operations must eventually settle. Closing a page or disposing a client preserves a snapshot
for the next load; `clear()` deletes it. Apart from that signal, tabs are independent: there is no cross-tab
synchronization of data, or transaction ordering between different adapter instances.

R17 bundle measurement (minified standalone ESM closure, external peers, gzip level 9):
main 59,593 bytes / 19,175 gzip, versus 55,720 / 17,995 before R17 (+3,873 / +1,180).
The separate persistence entry is 3,354 / 1,562 bytes and imports no runtime code from main.
The main growth is lifetime evaluation plus store hooks for stale restoration and optimistic safety.

## Batched relation reads (R13)

Install `installRelationBatching(client)` from `graphql-orm-client/relations` before
opening queries, annotate singular relations and regenerate:

```graphql
fragment TicketRow on Ticket @live {
  Title
  Vendor @batch(foreignKey: "VendorId", root: "Vendors", key: "Id", limit: 100) {
    ...VendorBadge
  }
}
fragment VendorBadge on Vendor @live { Name }
```

The compiler validates the declared foreign key and complete single target key, their scalar
types, `Where.<key>.InList`, `Page.Limit` and `Edges.Node`. It selects the foreign key and
removes the relation and unused child fragments from the parent request. Without `clientMetadata`,
the SDL does not attest the mapping and the directive author supplies `foreignKey` and `key`.
When `clientMetadata` (`GraphqlClientMetadata` v1, graphql-orm#672) provides relationship metadata
for the parent field, the compiler validates it — failing the build for `not_batchable`, `no_exposed_key`,
or `target_filterable: false` — and allows `@batch(root: "Vendors")` to omit `foreignKey` and `key`
when `key_mapping` is a single-field batchable, filterable mapping. Unsupported mappings fail the build
with the parent field and reason. Composite target keys, plural relations, relation arguments,
conditional relation directives, operation variables in the related projection and nested
batches are unsupported.

The generated relation is a discriminated union. Render each state explicitly:

- `{ status: "pending" }`: queued or in flight; render loading.
- `{ status: "ready", data }`: only the selected fields and masked child references.
  Pass `data` to `useFragment(VendorBadge, data)` to read the badge.
- `{ status: "missing" }`: null foreign key or no readable record returned. The server
  cannot distinguish absent from denied records here.
- `{ status: "error", error }`: a failed chunk, reported per requested record. The parent
  query remains usable. Explicit refetch retries missing and failed lookups.

A five-millisecond window coalesces keys across open queries. Batch sites for the same declared
root and key share a build-time union projection, including different fragments. Requests
contain at most `limit` distinct keys (default and maximum 100), and explicitly request that
many rows. Use a lower limit for services configured below the default page maximum. The
smallest declared limit for a shared root wins. No offset or cursor is guessed.

Related records use normal identity and version ordering. Complete stored records are reused, and
configured lifetime expiry (R17) applies. Without a version, the last arrival wins. Related
types get streams only when the project marks their fragments `@live`; otherwise use query
polling or refetch. Parent foreign-key events queue the new target. Polling, refetch and reconnect
invalidate batched dependencies and coalesce reads again. Router burst loss remains a server
gap (graphql-orm#359), so streams alone cannot prove continuity.

Readers track lookup states and related records for notification and collection. Mounted
fragment subscriptions retain their graph even after a query closes. Released subscriptions
and queries no longer retain targets. Identity disposal aborts client requests; queued work
checks disposal before sending or writing. The scheduler is in an optional entry point. On the R13 implementation base, the main
minified browser closure changes from 55,720 to 56,492 bytes; level-9 gzip changes from
17,995 to 18,191 bytes (limits: 60,000 and 20,000).
Documents without the directive keep their existing request behaviour; adoption requires
installation, annotation and regeneration only.

Reading a relation can queue a request, so a read during render can too. That queue only reads, sends each id once however many renders ask, including under StrictMode, and writes to the store only after render, so a render React discards leaves at most a read whose result the next render uses. Tests pin each of these. With no `document`, as when rendering on a server, nothing is sent and the relation stays `pending`, because private reads must never run in server rendering; `withoutDocument: "read"` allows it for a non-browser client that means to.

## Burst repair reads

Router 0.8.1 at graphql-orm 0.90.1 and 0.93.0 can drop frames silently (graphql-orm#359).
`live.burstRead` is enabled by default: `{ events: 32, settleMs: 500, maxWaitMs: 10000 }`.
The threshold matches the router's default broadcast capacity: fewer than 32 events cannot
fill that buffer. Events count while less than 500 ms apart. One manager-wide window waits
until every participating type is quiet, or 10000 ms passes, then reads the union of record
and list holders once per query. Sustained streams start a fresh window after each deadline.
This repairs dropped final frames when enough preceding frames arrive; it cannot detect an
entirely lost or below-threshold burst.

From router 0.9.0 the router signals the loss itself: it ends every open subscription with
`SUBSCRIPTION_CONTINUITY_LOST`, which the client already treats as `lost` (restart, then read).
Run on 2026-11-17: a test-owned stream sending 1000 or 5000 frames as fast as it could lost about 70% of them
silently through router 0.8.1 and ended with that code every time through routers 0.11.0 and 0.15.5. Generated
`Changed` events from eight writers at about 80 a second, to a Node client holding the row, six runs per router: through
0.8.1 frames were lost once with no signal and the burst read repaired it; through 0.11.0 and 0.15.5 they were lost three
times in twelve, each time signalled, and the restart read reached the final row with no burst read. A generated frame
carries the row as it is when the frame is sent, so any frame sent after the last write carries the final row.
Against routers from 0.9.0 a drop is reported and recovered without the burst read, which then adds one read per
query per burst for nothing the router hides. It is still needed for routers before 0.9.0. Whether it stays on by
default is open; `burstRead: false` turns it off.

Reads use `QueryResource.readAgain`: pending R3 or thin invalidations absorb the burst mark;
an automatic read already sent after the last burst event absorbs the mark, including
timers due together. A read predating that event is followed by one more.
The shared `minRereadMs` limiter bounds request frequency; hidden pages wait and read once
on return through `polling.isActive()`. A list burst with a trailing invalidation pending
adds zero requests; other timing can add at most one per window. Disposal cancels all timers.
Restart clears that type's window; reconnect clears the whole window before recovery reads.
Per-type `burstReads` counts actual repair requests (including a shared pending invalidation)
and `lastBurstReadAt` is null until one is sent. Several queries can increment a type's count.

Migration: one extra read per query holding the type per burst of at least 32 events,
coalesced across types and at most one per `minRereadMs`. Set `live: { burstRead: false }`
to restore the old read cost. Modules generated earlier get this without regeneration.

## Read and stream counters

With a live layer, `liveHealth().reads` is an immutable snapshot of monotonic request
counts for this client: `first` (opened query fetch), `manual` (refetch, execute, query and
imperative reads), `poll` (interval including fallback), `stale` (event, missing record or
list invalidation), `confirm` (new coverage), `restart` (ended stream), `reconnect` (socket
recovery), `burst` (burst repair), and `pagination` (load-more). Loaded keyset refresh pages
count individually under the initiating cause. `retry` counts a watched query's retry of a read that got no
response, and `online` a read sent because the browser came back online. A request which fails still counts; one
cancelled before sending, absorbed by an in-flight read, or coalesced in the limiter does
not. The first pending cause owns a coalesced request; per-type `burstReads` can additionally
identify its participation in burst repair. Counters never double-count a shared request.

`streams` counts open managed subscriptions across types, including overlap candidates;
it excludes plain subscriptions and ephemeral streams. `refusedStreams` counts failed or
refused managed operations, including full selections refused before a thin fallback and
synchronous transport failures. Normal completion, reload and continuity-loss ends do not
count as subscribe failures. `hasLiveLayer` explicitly reports configuration. These fields are absent without a live layer: zero means
measured and none. Take two health samples and divide count differences by elapsed minutes.
Counter and read-time changes alone do not notify health listeners. Event timing follows
the existing at-most-once-per-second notification path; state changes still notify promptly.

## Store inspector (R31)

`inspect(client)`, from `graphql-orm-client/inspector`, is a development view of one client's store. It is an object API with
no UI:

| Call | Returns |
| --- | --- |
| `records()` | Each stored record: `id`, `typename`, a copy of its `fields` (links as `{ __ref }` and `{ __refs }`), `heldBy` (the keys of the queries whose reads reach it) and `coveredBy` (the ids of the streams that write its events), with `lifetime` and `restored` where they apply |
| `queries()` | Each query keeping records: `key`, `operation`, `variables`, `state` (`open`, or `released` and waiting out `retainMs`), a watched query's `status` and `pollMs`, and the `records` its read reaches |
| `streams()` | Each open generated `Changed` stream: `id`, `typename`, `operation`, `scope` (`all`, `key` or `keys`), `thin` (keys only, after the full selection was refused) and the held `records` it covers |
| `reads()` | The most recent query reads (`maxReads`, default 200), oldest first: `operation`, `variables`, the `query` key, `cause` and `at` |
| `subscribe(listener)` | Each read as it starts (`{ type: "read", read }`), each batch the store publishes (`{ type: "write", ids }`), and `{ type: "dispose" }` |
| `dispose()` | Detaches. The client is unaffected |

Everything but `reads()` is worked out from the client when it is called, so it is current and the inspector keeps no copy of
the store. `heldBy` comes from what collection uses: the reads of the store's retained queries. A record with none is deleted
by the next collection, unless it is the root record (`client:root`) or, with `@batch` relation batching installed, a mounted
fragment or query reaches it, since collection then keeps what subscribed views read too. A read's `query` is the key of the
retained query under those variables, a watched query's before a `client.query` read's, or null when none is retained, as for
a `loadMore` or `readAll` page.

A read's `cause` is a `ReadCause` from [read and stream counters](#read-and-stream-counters), with the client's `stale` split in two
where an event was behind it. `event` means an event for a record the query holds carried something it couldn't use (a keys-only
stream, a child deleted below the record, a field the stream can't carry). `list` means an event for the type of a list the query
shows. Both name the event's `typename`. `stale` alone now means a record the query shows was deleted or collected. Events that
coalesce into one read give it the first one's cause. The mark an event leaves is used by the re-read it asked for, even when a
refetch or poll is read first, and dropped when the query closes, since closing cancels that re-read. A re-read that goes out
under another cause that came first, such as a burst repair, uses the mark up and keeps that cause. A refresh that reads several
pages of a list is one read; `liveHealth().reads` counts its requests.

What it never receives:

- An `@sensitive` result or a `no-store` mutation result. Neither enters the store ([sensitive operations](#sensitive-operations-r9)),
  and the inspector sees reads only as they start: the operation, its variables and the cause, never a response. Mutations and
  `@sensitive` queries aren't recorded at all. Nothing wraps the network.
- Another identity's data. It shows only its client's store, and when that client is disposed it drops its reads, removes what it
  attached to the client and its listeners, and lets go of the client, inside `client.dispose()`. Its listeners hear `dispose` first.

How it can't be on in production:

- It is its own entry point, so it is in a bundle only if the application imports it. Import it behind a development check, such as
  `if (import.meta.env.DEV) void import("graphql-orm-client/inspector").then(({ inspect }) => inspect(client, { enabled: import.meta.env.DEV }))`.
- Where the bundle's `process.env.NODE_ENV` is `production`, `inspect` returns an inert inspector (`active: false`, every list
  empty) and attaches nothing, whatever `enabled` says. Left out, `enabled` is on only where `NODE_ENV` is set and isn't
  `production`, as in development and tests. Where nothing sets `NODE_ENV`, pass `enabled: import.meta.env.DEV` or your bundler's
  equivalent, not `true`.
- It puts nothing on `window` or any other global.

It attaches by wrapping the client's `executeResponse` on the instance, to see each query read start, the live layer's event
handler, to see which queries an event marked, and a marked query's `cancelRereads`, to see it close. On dispose it puts back
each client member that is still its own wrapper; one that something else wrapped afterwards, such as a second copy of this
module, stays and passes every call straight through. The main entry point has no hook for it and is the same bytes with or
without it. It reads the client's internals, so it works only with a client from the same installed package.

There is one inspector per client. While one is attached, `inspect(client, options)` returns it and ignores `options`, and
`dispose()` from any caller ends it for all of them. `maxReads` that isn't a finite positive number is the default, 200.

## Zero keyed subscription cap

`live.maxKeyedSubscriptions: 0` requests one whole-type stream in `key` and `keys`
modes when the narrowing argument is optional. `unkeyed` already uses one. Changes to
held sets keep the same stream, even if the old and new sets have no rows in common;
events for unheld rows are dropped. List invalidation still sees them. With required
`Keys`, delivery remains narrowed and status and type health expose `keyRequired: true`.
Other cap values are ignored in `keys` mode as before; `maxKeys` still sizes chunks.
Required `Key` retains its existing zero-cap overflow and polling behavior.
This applies equally to explicit and opt-in default live generation, including old artifacts.

Migration for optional `Keys` schemas already setting zero: streams stop narrowing.
The server performs a row-policy check per event per subscriber, including unheld rows.
Remove `maxKeyedSubscriptions: 0` to keep narrowing. No regeneration is needed.

## Pre-1.0 deprecation schedule

While the package is pre-1.0, behaviour changes keep a migration setting so working applications can
move one step at a time. Each compatibility shim below has a replacement path and a planned removal
(or default change) milestone before 1.0:

| Setting / shim | Current state | Replacement | Planned milestone |
| --- | --- | --- | --- |
| `conditionalDirectives: "legacy"` | Deprecated; warns on every build | Remove the setting (default `"evaluate"`), regenerate, treat conditional fields as optional, narrow conditional spreads with `hasFragment` | Remove in `0.2.0` (before `1.0.0`) |
| `liveSelection: "as-written"` | Compatibility option; warns on every build about fields the default projection excludes | Remove the setting (default `"full"` with keys-only thin fallback), regenerate, and supply `clientMetadata` where available | Remove in `0.2.0` (before `1.0.0`) |
| `identityFields: "always"` | Compatibility option | Remove the setting (default `"selected"`), regenerate, and explicitly select `Id`, `NodeId`, or `RecordVersion` where code reads them | Remove in `0.2.0` (before `1.0.0`) |
| `partialResults: "legacy"` | Current default (`createClient`) | Opt into `partialResults: "preserve-errors"` and check `errorsAtPath` alongside retained partial data | Make `"preserve-errors"` the default in `0.2.0`; remove `"legacy"` before `1.0.0` |
| `serverSnapshot: "legacy"` (`useQuery`) | Compatibility option | Render an idle placeholder during server shell rendering and remove the option | Remove in `0.2.0` (before `1.0.0`) |
| `writeWithoutData: "refused"` (`createClient`) | Compatibility option | Remove the setting (default `"by-code"`), enable router `refusalOutcome: true` (router 0.17.0+), and handle `unconfirmed` writes with `reconcile` | Remove in `0.2.0` (before `1.0.0`) |
| `live.burstRead` enabled by default | On by default (`{ events: 32, settleMs: 500, maxWaitMs: 10000 }`) for routers `< 0.9.0` that drop frames silently | Upgrade to graphql-orm-router `>= 0.9.0` (which signals `SUBSCRIPTION_CONTINUITY_LOST`); pass `live: { burstRead: false }` today to skip extra burst reads | Change default to `false` once routers `< 0.9.0` leave the support matrix (before `1.0.0`); keep opt-in config |

Every removal will ship with changelog migration steps and a generator or runtime error naming the
removed setting and its replacement.
