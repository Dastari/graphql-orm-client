---
name: graphql-orm-client-live
description: Keep data current on screen with graphql-orm-client, using @live fragments and generated Changed streams; draw live status (useLiveHealth); recover live updates after the socket's sign-in expires (reconnectLive); diagnose stale data, refused streams and polling with the doctor and, in development, the store inspector. Use when data must update by itself or looks stale.
---

# Live data

Status: early alpha. Check the installed `docs/design.md` and `docs/graphql-orm-contract.md`.

## The default path

1. **Mark a fragment `@live` if it shows a record that can change while it's on screen.** If you aren't sure, mark it. Fields can include
   relations, computed fields and fields under `@skip`/`@include`. The compiler builds a stream that can carry them, and re-reads what
   it can't. A stream has no variables, so it carries a conditional field only when another live fragment selects it unconditionally.
2. **Pass `live` to `createClient`:** `live: { artifacts: live, ...graphqlWsTransport(ws) }`, with `live` from the generated module and
   `ws` from graphql-ws. Don't write subscription operations, reconnect handling, restarts or refetches around a stream.
3. **Regenerate.** `@live` on a type with no usable `Changed` stream fails the build, naming the fragment. Remove `@live`, or declare
   `@poll(reason: "...")` if polling is the honest answer. A fragment on a type that has a stream and isn't live gets a warning, because it won't update: mark it `@live`, or
   `@live(enabled: false)` if that's meant. Don't leave the warning. A type with a stream but no key can't be live, whether `keys: { Type: null }`
   turns its identity off or the compiler finds none (no `Id` field and no `<Type>KeyInput`). The build says so once for the type, naming
   its fragments, and `@live` on it fails naming the cause.
   A field that takes an operation variable (`Label(Locale: $loc)`) can be in a `@live` fragment: the stream leaves it out, since one stream
   serves every query holding the record, and each holding query reads it again with its own variables.
4. **Draw what it says.** `useLiveHealth(typename?)` tells you whether the data is being kept current, so a page can show "live updates
   unavailable". Unknown is never drawn as healthy: `unconfirmed` means no update yet, not that all is well.
5. **Run the doctor before a deploy** (below). What a router admits for an identity can't be known at build time.

With that, a record's fields update from events. A list of a live type also picks up new rows, removed rows, re-sorting and totals, in the
same order and with loaded pages kept. A count or generated aggregate of a live type does too.

## What keeps data current

- **Records:** an event writes what it carries, and the queries holding the record re-read what a stream can't carry, which also catches a
  changed relation link. Order is by record version. Without a version the last write to arrive wins: for a row rewritten while users watch
  it, ask the backend for a managed version (`#[graphql_orm(version = "managed")]`). The client then needs no configuration.
- **Lists and `@follows`:** a list of a live type opens one stream for the type before its first read, even when empty. For queries over
  key-less view objects, custom count/summary resolvers, or derived views that have no `@live` fragments, mark the query
  `@follows(types: ["Ticket", "Vendor"])` (or `@follows` to derive every streamable object type reached by its selection). It shares the
  same single un-narrowed stream per type with `@live` queries, generates a minimal signal-only stream if no `@live` fragments exist for
  that type, and uses `minRereadMs` coalescing, `useLiveHealth()`, `doctor` and `inspect()`. It needs a regenerated module, and an
  un-narrowed stream costs the server a row-policy check per event per subscriber. `live.listStreams: false` makes lists and `@follows`
  queries poll instead.
  - `@paged` keeps its page. `@connection` reads what's loaded, `live.maxRereadRows` (100) rows per request: offset in one request, keyset
    in up to `live.maxRereadPages` (10). Set `maxRereadRows` to the service's maximum page size. Past the bound it keeps the loaded tail
    and sets `QueryState.listRefreshTruncated`: show that on screen, because those rows may be stale.
  - **Skipping unaffected list, count, and aggregate re-reads:** on regenerated modules, a root list, count, or grouped aggregate query
    (with explicit `Metrics`) skips its automatic HTTP re-read when: (a) its `Where` filters the type's primary key (`Eq` / `InList`) and
    the event is for another key, or (b) the event is a non-propagated, full `UPDATED` (on a held record in the store, or on an unheld
    record already seen on the active list stream via a bounded per-type LRU cache) and every active field referenced by its `Where`,
    `OrderBy`, `GroupBy`, and `Metrics` was carried by the stream and unchanged since the query's last read (held records still update
    in-place in the store). `CREATED`, `DELETED`, `PROPAGATED`, thin, first-seen unheld events, uncarried filter/sort/group/metric fields,
    relation filters, `@follows`, aggregates without explicit `Metrics`, and nested lists still re-read. Set `live.listReread: "always"` to
    restore unconditional re-reads globally, or pass `listReread` per query (`watchQuery`, `loadQuery`, `useQuery`, `usePagedQuery`).
- **Rate limit:** automatic reads are limited per query by `live.minRereadMs` (default 2000 ms, overridable per query via `minRereadMs` on
  `watchQuery`, `loadQuery`, `useQuery`, and `usePagedQuery` — useful for sidebar counts or high-churn lists): one at the start of a burst
  and one at the end, a read already running is followed by one more, and they wait while the page is hidden.
- **After a burst:** graphql-orm-router before 0.9.0 can drop frames under a burst with no signal (graphql-orm#359), so after at least 32 events on a type settle,
  the queries holding it read once more. That's one extra read per burst per query, coalesced across types. `live.burstRead` adjusts or turns it off.
  From router 0.9.0 a drop ends the streams with `SUBSCRIPTION_CONTINUITY_LOST`, and they restart and read on their own.
- **First load:** a query reads once more after its records first gain a stream (`live.settleMs`, 250 ms), because older servers don't
  acknowledge a subscribe. On services with `changed_started = true`, the compiler passes `Started: true` and selects `Started` so
  admission confirms immediately (`unconfirmed` → `live`). `settleMs: false` removes the extra confirming read.
- **Ended streams and replay:** ended streams restart by themselves and re-read, whatever ended them, backing off to about once a minute.
  On services with `changed_replay = true` and `changed_started = true`, the client tracks each stream's `Cursor` and resumes with `After`
  on reconnect/restart (skipping full refetch when every active stream for the type resumes); `SUBSCRIPTION_REPLAY_RESET` clears the cursor
  and refetches. Otherwise a reconnected socket re-reads open live queries automatically.
- **Refused streams** wait about five minutes and poll meanwhile (`polling.liveFallbackMs`, 30 s), then work with no reload once the server
  accepts them. `live.refusalBackoff` changes this. Full streams refused with `INVALID_INPUT` or `SUBSCRIPTION_SELECTION_UNSUPPORTED` switch
  automatically to keys-only thin streams with holder re-reads (passing `clientMetadata` keeps non-carried fields out at build time).
- **A socket closed for authentication** (close code 4401, the router's answer to an expired or invalid bearer, or 4403) stops every
  stream: nothing reconnects with credentials that can't work. Every type holding records reports reason `unauthenticated` with `code`
  `"4401"` or `"4403"`, and polls meanwhile. Send the user to sign in or renew the token, make graphql-ws's `connectionParams` return the
  new one, then call `client.reconnectLive()`: the streams start again and their queries read. A `connected` socket reported by
  `graphqlWsTransport` starts them again too, once: if that connection is closed again within a minute, only `reconnectLive()` resumes. Disposing the client for a new identity clears it. An `UNAUTHENTICATED` error on one stream
  isn't this: the router recovers it on the same connection, so it's a refusal like any other.

## Limits to design around

- **Deletes:** a direct delete reaches subscribers when the host enables `key_only_deletes` (sending `DELETED` with `Entity: null` and
  `Id`/`Key`) or grants `RowPolicy::can_read_deleted_preimage`. Without either, the server sends nothing, so a list corrects on its next
  event or poll. Don't promise instant deletes where nothing polls.
- `DELETED` removes the record, except with change kind `PROPAGATED`: a child went, the record stays, and its queries read again.
- A record can disappear under a mounted component: see "Deleted rows" in the data skill.
- A write made around the ORM (in-memory state, raw SQL) sends no event. Record the gap instead of adding a hand-written subscription.
- `Changed` fires on writes, not on clock expiry. For a lifetime field, see the data skill.
- For data that isn't an entity (progress, AI text, terminal output), use the [streams skill](../graphql-orm-client-streams/SKILL.md).
- With `installFreshness` (data skill), an event that carries every stored field of a record restarts its age, but an open
  stream with no event doesn't: nothing acknowledges a subscribe, so a quiet stream can't prove the record is unchanged.

## Drawing status

`useLiveHealth(typename?)` or `client.liveHealth()`. Each type has a `state`:

| State | Meaning |
| --- | --- |
| `live` | An event or a `Started: true` signal (`changed_started`) has arrived on an open stream |
| `unconfirmed` | Open, with no event or `Started` signal yet. Without `changed_started`, a quiet stream looks the same as an unanswered one |
| `connecting` | Starting, or restarting |
| `polling` | No stream right now, and a poll keeps it fresh. `pollMs` says how often |
| `refused`, `unavailable` | Nothing keeps it fresh. `reason` and `code` say why |
| `idle` | Nothing held |

Each type also has `reason`, `code`, `lastEventAt`, `lastReadAt`, `retryAt`, `burstReads`, `lastBurstReadAt` and the `fragments` held. A null
time means it hasn't happened, not zero. The socket is `unknown` without `graphqlWsTransport`.

To measure, sample `liveHealth().reads` (sent requests by cause), `streams` (open managed subscriptions, not your own `client.subscribe` ones)
and `refusedStreams`. These are absent with no live layer.

A `@live` fragment that can't stay live warns once in development, naming it. `live: { onDiagnostic }` sends these elsewhere.

## Diagnosing stale data

Start with the doctor, which needs no code. Put the credential in an environment variable, then:

```sh
pnpm exec graphql-orm-client doctor --url https://router.example/graphql --token-env ROUTER_TOKEN
```

It checks every document against the served schema and opens each live stream for up to `--stream-ms` (3000), for that token's identity. It runs
introspection and subscriptions only. `--json` prints the report as JSON. It prints each error's code and a fixed description; `--server-messages`
adds what the server said. It won't send the token to an `http:` or `ws:` URL on another machine unless you pass `--allow-insecure-credentials`.
graphql-orm-router 0.11.0 and later refuse introspection unless their configuration sets `"introspection": true`; the doctor then exits 5,
`introspection unavailable or disabled`.

| Verdict | Meaning | Exit |
| --- | --- | --- |
| `admitted` | An event or `Started: true` (`changed_started`) arrived | 0 |
| `not-refused` | No error and no event (servers without `changed_started`) | 0; 1 with `--strict` |
| `fallback-admitted`, `fallback-not-refused` | The full selection was refused (`INVALID_INPUT` or `SUBSCRIPTION_SELECTION_UNSUPPORTED`), and keys only works. Every event then means a re-read | 0; the second is 1 with `--strict` |
| `refused <code>` | The server said no | 1 |
| `polling` | No `Changed` subscription, and every live fragment on the type polls by design: `@poll(reason)`, or live only through `live: "default"` | 0 |
| `missing` | A `@live` fragment with no `Changed` subscription and no `@poll(reason)`, or a stream the served schema lacks | 1 |
| `invalid` | The document no longer validates against the served schema | 1 |
| `unknown` | It couldn't be tested | 1 |

Then, in the running application:

1. Is the fragment live, and is the record on screen? Check `client.liveHealth()`: `state` and `reason` say what's wrong, and `fragments` what it affects.
2. Does the server send `Changed` for that write? It has to go through the ORM, and a change on a child needs `propagate_change = "up"`.
3. Is an older poll result overwriting a newer event? That needs a record version.
4. Reasons worth knowing:
   - `selection-refused`: the server refused the full selection (`SUBSCRIPTION_SELECTION_UNSUPPORTED` or `INVALID_INPUT`), so this client uses keys only and re-reads on every event. Supplying `clientMetadata` avoids this at build time.
   - `over-cap`: too many streams. The router allows 32 operations per connection by default, and open streams stay while the rest poll.
   - `identity-mismatch`: a server `NodeId` doesn't match the key fields in any order, so no stream opens and the query polls.
   - `list-key-required`, `list-streams-disabled`: this list polls. `list-refresh-truncated`: its loaded tail may be stale.
   - `unauthenticated`: the server closed the socket for authentication. Renew the credentials and call `client.reconnectLive()`.
5. `client.live.status()` has more per type: `held`, `subscriptions`, `restartAttempts`, and `lastEnd` for why a stream ended. A climbing
   `restartAttempts` usually means a custom `live.subscribe` isn't getting a fresh connection after a schema reload: use `graphqlWsTransport`.
6. Frequent `SUBSCRIPTION_CONTINUITY_LOST` means a bulk writer is outrunning the server's `event_channel_capacity`.
7. To see why a record is or isn't on screen, in development, attach the inspector:

   ```ts
   if (import.meta.env.DEV) void import("graphql-orm-client/inspector").then(({ inspect }) => {
     const inspector = inspect(client, { enabled: import.meta.env.DEV })
     inspector.subscribe((event) => { if (event.type === "read") console.debug(event.read.operation, event.read.cause) })
   })
   ```

   `records()` lists each stored record with `heldBy` (the queries keeping it) and `coveredBy` (the streams writing its events), `queries()` and
   `streams()` the rest, and `reads()` why each query was read: `event` or `list` when an event made it read again, else a `liveHealth().reads`
   cause such as `poll`, `burst`, `confirm`, `restart` or `reconnect`. It never sees a response, so `@sensitive` and `no-store` results can't
   reach it, and it empties when the client is disposed. It doesn't attach where `NODE_ENV` is `production`; where nothing sets `NODE_ENV`, pass
   `enabled: import.meta.env.DEV`, not `true`. Don't import it outside a development check, and don't put it on `window`.

Test what happens when streams fail with `graphql-orm-client/test`: see Testing in the data skill.

## Settings

Each of these changes a default on purpose. Reach for them when you have a reason.

| Setting | Effect |
| --- | --- |
| `live: "default"` (generator) | Fragments on keyed object types are live with no directive. `@live(enabled: false)` opts one out. Opt-in, and `{ default: ["src/area/**"] }` limits it to fragments written in files matching those globs, not the files that spread them. The generator warns about a pattern that matches no fragment's file, and prints one line per pattern: files, fragments, and how many are newly live, already live, opted out, keyless or without a stream. Each newly live type costs one operation on a connection |
| `liveSelection: "as-written"` (generator) | Keeps the older stream text. On graphql-orm before 0.92.0 the server refuses it on an entity with `NodeId`. A live fragment can't use an operation variable here; the build names the fragment, field and variable |
| `strict` (generator) | `liveWithoutStream`, `pollWithoutReason`, `rawSubscriptions`, `queryOwnership` and `fragmentNotLive`, each `"error"`, `"warn"` or `"off"`. All default to `"error"` except `fragmentNotLive`, which warns. `fragmentNotLive` also covers fragments on a keyless type that has a stream |
| `queryOwners`, `subscriptionPaths` (generator) | Globs for where queries and raw subscriptions may be written. Off unless set |
| `live.maxKeyedSubscriptions` | Per-record streams in `key` mode (50). `0` means one stream per type in `key` and `keys` mode when the argument is optional, at a row-policy check per event per subscriber |
| `versions: { Type: null }` (generator) | Stops selecting a version field some users can't read |
| `live.restart: false`, `live.refusalBackoff: false` | Older behaviour, for migration. `restart: false` can leave data stale |
| `live.unauthenticated: "restart"` | Older behaviour, for migration: a 4401 or 4403 close restarts with back-off, as `socket-down`. Only for a `connectionParams` that fetches a fresh token on every connect |

`pollMs` needs `query Name @poll(reason: "...") { ... }`. On a regenerated module an undeclared one throws where `process.env.NODE_ENV`
is set and isn't `production`, as in development and tests. Elsewhere, including a bundle that doesn't define it, it warns and still
polls. `polling.undeclared: "error"` throws everywhere, and `"warn"` or `"off"` relax it. Fallback polling needs no declaration.
