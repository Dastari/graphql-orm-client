import { buildSchema, introspectionFromSchema } from "graphql"
import { describe, expect, it } from "vitest"
import { compile } from "../src/compiler/index.js"
import { createClient, readFragment } from "../src/client.js"
import { formatDoctorReport, runDoctor, type DoctorOptions, type DoctorSocket } from "../src/doctor/index.js"
import { encodeNodeId } from "../src/node-id.js"
import { createMockNetwork, createMockStreams, createTestClock, graphQLErrors } from "../src/test/index.js"

describe("#342 SUBSCRIPTION_SELECTION_UNSUPPORTED", () => {
  const schema = buildSchema(`
    type Query { Slots: [Slot!]! }
    input SlotKeyInput { Site: String! Name: String! }
    type Subscription { SlotChanged(Keys: [SlotKeyInput!]): SlotEvent! }
    type SlotEvent { Action: String! Slot: Slot }
    type Slot { NodeId: ID! Site: String! Name: String! State: String! RecordVersion: Int! Summary: String }
  `)
  const sources = [
    `fragment Row on Slot @live { State Summary }`,
    `query Page { Slots { ...Row } }`,
  ]
  const compiled = compile(schema, sources)
  for (const op of Object.values(compiled.operations)) delete (op as { lists?: readonly string[] }).lists

  it("triggers full->thin fallback on SUBSCRIPTION_SELECTION_UNSUPPORTED and backs off thin refusal with exact code", async () => {
    for (const frame of ["error", "next"] as const) {
      const clock = createTestClock()
      const streams = createMockStreams()
      let reads = 0
      let summary = "v1"
      const row = () => ({ __typename: "Slot", Site: "north", Name: "a", NodeId: encodeNodeId("Slot", ["north", "a"]), State: "free", RecordVersion: 1, Summary: summary })
      const client = createClient({
        network: { execute: async () => { reads++; return { data: { Slots: [row()] } } } },
        store: { ...clock.store, retainMs: 10 },
        polling: clock.polling,
        live: { ...clock.live, artifacts: compiled.live, subscribe: streams.subscribe, debounceMs: 0, settleMs: false, resyncJitterMs: 0, onDiagnostic: null },
      })
      const query = client.watchQuery(compiled.operations.Page!, {})
      query.open()
      await clock.tick()
      expect(streams.one("LiveSlot").request.text).toBe(compiled.live.Slot!.operation.text)

      // Full stream fails with SUBSCRIPTION_SELECTION_UNSUPPORTED -> switches to thin, no backoff.
      streams.one("LiveSlot").refuse("SUBSCRIPTION_SELECTION_UNSUPPORTED", { frame })
      await clock.tick()
      expect(client.live!.status().Slot!.backedOff).toBe(false)
      expect(client.live!.status().Slot!.selectionRefused).toBe(true)
      expect(streams.one("LiveSlot").request.text).toBe(compiled.live.Slot!.thinOperation!.text)
      expect(client.liveTypeHealth("Slot").reason).toBe("selection-refused")

      summary = "v2"
      streams.one("LiveSlot").emit({ __typename: "Slot", Site: "north", Name: "a" })
      await clock.tick()
      expect(reads).toBe(2)

      // Thin stream fails with SUBSCRIPTION_SELECTION_UNSUPPORTED -> enters refusal backoff preserving code.
      streams.one("LiveSlot").end()
      await clock.tick()
      streams.one("LiveSlot").refuse("SUBSCRIPTION_SELECTION_UNSUPPORTED", { frame })
      expect(client.live!.status().Slot).toMatchObject({
        backedOff: true,
        selectionRefused: true,
        lastRefusal: { reason: "refused", code: "SUBSCRIPTION_SELECTION_UNSUPPORTED" },
      })
      expect(client.liveTypeHealth("Slot")).toMatchObject({
        state: "refused",
        reason: "selection-refused",
        code: "SUBSCRIPTION_SELECTION_UNSUPPORTED",
      })
      client.dispose()
    }
  })

  it("doctor recognizes SUBSCRIPTION_SELECTION_UNSUPPORTED for fallback and thin refusal", async () => {
    const sdl = `
      type Query { Ticket(Id: ID!): Ticket }
      type Subscription { TicketChanged(Keys: [ID!]): TicketChangedEvent! }
      type TicketChangedEvent { Action: String! Ticket: Ticket }
      type Ticket { Id: ID! Title: String! }
    `
    const s = buildSchema(sdl)
    const docs = [`fragment F on Ticket @live { Title }`, `query Q($Id: ID!) { Ticket(Id: $Id) { ...F } }`]
    const c = compile(s, docs)

    const makeRouter = (script: (probe: number, send: (frame: object) => void) => void) => {
      let count = 0
      class Socket implements DoctorSocket {
        listeners: Record<string, ((event: any) => void)[]> = {}
        constructor() { setTimeout(() => this.fire("open", {}), 0) }
        addEventListener(event: string, listener: (event: any) => void) { (this.listeners[event] ??= []).push(listener) }
        fire(event: string, payload: object) { for (const l of this.listeners[event] ?? []) l(payload) }
        close() {}
        send(data: string) {
          const frame = JSON.parse(data)
          if (frame.type === "connection_init") return this.fire("message", { data: JSON.stringify({ type: "connection_ack" }) })
          if (frame.type === "subscribe") script(++count, (reply) => this.fire("message", { data: JSON.stringify({ id: frame.id, ...reply }) }))
        }
      }
      const fetch = (async () => new Response(JSON.stringify({ data: introspectionFromSchema(s) }))) as unknown as typeof globalThis.fetch
      return { fetch, WebSocket: Socket as unknown as NonNullable<DoctorOptions["WebSocket"]> }
    }

    // Full refused with SUBSCRIPTION_SELECTION_UNSUPPORTED, thin succeeds.
    const fallback = makeRouter((probe, send) => {
      if (probe === 1) send({ type: "error", payload: [{ message: "computed field", extensions: { code: "SUBSCRIPTION_SELECTION_UNSUPPORTED" } }] })
      else send({ type: "next", payload: { data: { TicketChanged: { Ticket: { Id: "t1" } } } } })
    })
    const fbReport = await runDoctor({ url: "https://router.example/graphql", compiled: c, streamMs: 5, ...fallback })
    expect(fbReport.passed).toBe(true)
    expect(fbReport.streams[0]).toMatchObject({
      verdict: "fallback-admitted",
      detail: expect.stringContaining("full refused SUBSCRIPTION_SELECTION_UNSUPPORTED"),
    })

    // Both full and thin refused with SUBSCRIPTION_SELECTION_UNSUPPORTED -> fixed description without leaking server text.
    const refused = makeRouter((_probe, send) => {
      send({ type: "error", payload: [{ message: "secret internal detail", extensions: { code: "SUBSCRIPTION_SELECTION_UNSUPPORTED" } }] })
    })
    const refReport = await runDoctor({ url: "https://router.example/graphql", compiled: c, streamMs: 5, ...refused })
    expect(refReport.passed).toBe(false)
    expect(refReport.streams[0]).toMatchObject({
      verdict: "refused",
      code: "SUBSCRIPTION_SELECTION_UNSUPPORTED",
      detail: "the stream selection is unsupported by the server; its message is withheld",
    })
    expect(formatDoctorReport(refReport)).not.toContain("secret internal detail")
  })
})

describe("#666 key_only_deletes", () => {
  it("selects Id/id for single-key and Key/key for composite-key events, leaving older schemas unchanged", () => {
    const singleSdl = buildSchema(`
      type Query { Widgets: [Widget!]! }
      type Subscription { WidgetChanged(Keys: [ID!]): WidgetChangedEvent! }
      type WidgetChangedEvent { Action: String! ChangeKind: String! Id: ID Widget: Widget }
      type Widget { Id: ID! Name: String! }
    `)
    const single = compile(singleSdl, [`fragment F on Widget @live { Name }`, `query Q { Widgets { ...F } }`])
    expect(single.live.Widget!.idField).toBe("Id")
    expect(single.live.Widget!.keyField).toBeUndefined()
    expect(single.live.Widget!.operation.text).toContain("Id")
    expect(single.live.Widget!.thinOperation!.text).toContain("Id")

    const lowerSdl = buildSchema(`
      type Query { Widgets: [Widget!]! }
      type Subscription { WidgetChanged(keys: [ID!]): WidgetChangedEvent! }
      type WidgetChangedEvent { action: String! changeKind: String! id: ID widget: Widget }
      type Widget { Id: ID! Name: String! }
    `)
    const lower = compile(lowerSdl, [`fragment F on Widget @live { Name }`, `query Q { Widgets { ...F } }`])
    expect(lower.live.Widget!.idField).toBe("id")

    const compositeSdl = buildSchema(`
      type Query { Slots: [Slot!]! }
      input SlotKeyInput { Name: String! Site: String! }
      type SlotKey { Name: String! Site: String! }
      type Subscription { SlotChanged(Keys: [SlotKeyInput!]): SlotChangedEvent! }
      type SlotChangedEvent { Action: String! ChangeKind: String! Key: SlotKey Slot: Slot }
      type Slot { NodeId: ID! Site: String! Name: String! State: String! }
    `)
    const comp = compile(compositeSdl, [`fragment F on Slot @live { State }`, `query Q { Slots { ...F } }`])
    expect(comp.live.Slot!.keyField).toBe("Key")
    expect(comp.live.Slot!.idField).toBeUndefined()
    expect(comp.live.Slot!.operation.text).toMatch(/Key\s*\{[\s\S]*Name[\s\S]*Site/)
    expect(comp.live.Slot!.thinOperation!.text).toMatch(/Key\s*\{[\s\S]*Name[\s\S]*Site/)

    const legacySdl = buildSchema(`
      type Query { Widgets: [Widget!]! }
      type Subscription { WidgetChanged(Keys: [ID!]): WidgetChangedEvent! }
      type WidgetChangedEvent { Action: String! Widget: Widget }
      type Widget { Id: ID! Name: String! }
    `)
    const legacy = compile(legacySdl, [`fragment F on Widget @live { Name }`, `query Q { Widgets { ...F } }`])
    expect(legacy.live.Widget!.idField).toBeUndefined()
    expect(legacy.live.Widget!.keyField).toBeUndefined()
  })

  it("deletes held single-key record on key-only DIRECT delete, keeps on PROPAGATED, and triggers holder reread", async () => {
    const schema = buildSchema(`
      type Query { Widget(Id: ID!): Widget Widgets: [Widget!]! }
      type Subscription { WidgetChanged(Keys: [ID!]): WidgetChangedEvent! }
      type WidgetChangedEvent { Action: String! ChangeKind: String! Id: ID Widget: Widget }
      type Widget { Id: ID! Name: String! RecordVersion: Int! }
    `)
    const compiled = compile(schema, [
      `fragment Row on Widget @live { Name }`,
      `query One($Id: ID!) { Widget(Id: $Id) { ...Row } }`,
    ])
    const clock = createTestClock()
    const streams = createMockStreams({ schema })
    let current: Record<string, unknown> | null = { __typename: "Widget", Id: "w1", Name: "alpha", RecordVersion: 1 }
    const network = createMockNetwork({ schema, respond: () => ({ data: { Widget: current } }) })
    const client = createClient({
      network,
      store: clock.store,
      polling: clock.polling,
      live: { ...clock.live, artifacts: compiled.live, subscribe: streams.subscribe, debounceMs: 0, settleMs: false, onDiagnostic: null },
    })
    const query = client.watchQuery<{ Widget: object | null }>(compiled.operations.One!, { Id: "w1" })
    query.open()
    await clock.tick()
    const id = encodeNodeId("Widget", ["w1"])
    expect(client.store.get(id)).toBeDefined()
    expect(client.liveHealth().types.Widget?.state).toBe("unconfirmed")

    // PROPAGATED key-only delete keeps record and triggers reread.
    current = { __typename: "Widget", Id: "w1", Name: "after-child", RecordVersion: 2 }
    streams.one("LiveWidget").next({
      data: { WidgetChanged: { __typename: "WidgetChangedEvent", Action: "DELETED", ChangeKind: "PROPAGATED", Id: "w1", Widget: null } },
    })
    expect(client.store.get(id)).toBeDefined()
    expect(client.liveHealth().types.Widget?.state).toBe("live")
    await clock.tick()
    expect(network.requests).toHaveLength(2)
    expect(readFragment<{ Name: string }>(compiled.fragments.Row!, query.getState().data!.Widget).Name).toBe("after-child")

    // DIRECT key-only delete deletes record from store, publishes, and rereads holder (respecting minRereadMs).
    current = null
    streams.one("LiveWidget").next({
      data: { WidgetChanged: { __typename: "WidgetChangedEvent", Action: "DELETED", ChangeKind: "DIRECT", Id: "w1", Widget: null } },
    })
    expect(client.store.get(id)).toBeUndefined()
    await clock.tick(2000)
    expect(network.requests).toHaveLength(3)
    expect(query.getState().data?.Widget).toBeNull()

    client.dispose()
  })

  it("resolves composite-key key-only delete respecting reordered NodeId keyOrder", async () => {
    // Introspection lists SlotKeyInput as (Name, Site) while server NodeId encodes [Site, Name].
    const schema = buildSchema(`
      type Query { Slot(Site: String!, Name: String!): Slot }
      input SlotKeyInput { Name: String! Site: String! }
      type SlotKey { Name: String! Site: String! }
      type Subscription { SlotChanged(Keys: [SlotKeyInput!]): SlotChangedEvent! }
      type SlotChangedEvent { Action: String! ChangeKind: String! Key: SlotKey Slot: Slot }
      type Slot { NodeId: ID! Site: String! Name: String! State: String! }
    `)
    const compiled = compile(schema, [
      `fragment Row on Slot @live { State }`,
      `query One($Site: String!, $Name: String!) { Slot(Site: $Site, Name: $Name) { ...Row } }`,
    ])
    const id = encodeNodeId("Slot", ["north", "s1"])
    const clock = createTestClock()
    const streams = createMockStreams({ schema })
    let present = true
    const network = createMockNetwork({
      schema,
      respond: () => ({ data: { Slot: present ? { __typename: "Slot", NodeId: id, Site: "north", Name: "s1", State: "open" } : null } }),
    })
    const client = createClient({
      network,
      store: clock.store,
      polling: clock.polling,
      live: { ...clock.live, artifacts: compiled.live, subscribe: streams.subscribe, debounceMs: 0, settleMs: false, onDiagnostic: null },
    })
    const query = client.watchQuery<{ Slot: object | null }>(compiled.operations.One!, { Site: "north", Name: "s1" })
    query.open()
    await clock.tick()
    expect(client.store.get(id)).toBeDefined()

    present = false
    streams.one("LiveSlot").next({
      data: { SlotChanged: { __typename: "SlotChangedEvent", Action: "DELETED", ChangeKind: "DIRECT", Key: { __typename: "SlotKey", Name: "s1", Site: "north" }, Slot: null } },
    })
    expect(client.store.get(id)).toBeUndefined()
    await clock.tick()
    expect(network.requests).toHaveLength(2)
    expect(query.getState().data?.Slot).toBeNull()
    client.dispose()
  })
})

describe("#341 changed_started", () => {
  const startedSdl = `
    type Query { Ticket(Id: ID!): Ticket }
    type Subscription { TicketChanged(Keys: [ID!], Started: Boolean): TicketChangedEvent! }
    type TicketChangedEvent { Started: Boolean! Action: String ChangeKind: String Id: ID Ticket: Ticket }
    type Ticket { Id: ID! Title: String! RecordVersion: Int! }
  `
  const schema = buildSchema(startedSdl)
  const docs = [`fragment Row on Ticket @live { Title }`, `query One($Id: ID!) { Ticket(Id: $Id) { ...Row } }`]

  it("emits Started: true and selects Started in PascalCase and camelCase", () => {
    const c = compile(schema, docs)
    expect(c.live.Ticket!.startedField).toBe("Started")
    expect(c.live.Ticket!.operation.text).toContain("Started: true")
    expect(c.live.Ticket!.operation.text).toMatch(/\bStarted\b/)
    expect(c.live.Ticket!.thinOperation!.text).toContain("Started: true")

    const lower = compile(
      buildSchema(`
        type Query { Ticket(Id: ID!): Ticket }
        type Subscription { TicketChanged(keys: [ID!], started: Boolean): TicketChangedEvent! }
        type TicketChangedEvent { started: Boolean! action: String ticket: Ticket }
        type Ticket { Id: ID! Title: String! }
      `),
      docs
    )
    expect(lower.live.Ticket!.startedField).toBe("started")
    expect(lower.live.Ticket!.operation.text).toContain("started: true")
  })

  it("transitions liveHealth from unconfirmed to live immediately on started frame without writes or burst reads", async () => {
    const c = compile(schema, docs)
    const clock = createTestClock()
    const streams = createMockStreams({ schema })
    const network = createMockNetwork({
      schema,
      respond: () => ({ data: { Ticket: { __typename: "Ticket", Id: "t1", Title: "init", RecordVersion: 1 } } }),
    })
    const client = createClient({
      network,
      store: clock.store,
      polling: clock.polling,
      live: { ...clock.live, artifacts: c.live, subscribe: streams.subscribe, debounceMs: 0, settleMs: false, burstRead: { events: 1, settleMs: 10 }, onDiagnostic: null },
    })
    const query = client.watchQuery(c.operations.One!, { Id: "t1" })
    query.open()
    await clock.tick()
    expect(client.liveHealth().types.Ticket?.state).toBe("unconfirmed")

    streams.one("LiveTicket").next({
      data: { TicketChanged: { __typename: "TicketChangedEvent", Started: true, Action: null, ChangeKind: null, Id: null, Ticket: null } },
    })
    expect(client.liveHealth().types.Ticket?.state).toBe("live")
    expect(client.store.get(encodeNodeId("Ticket", ["t1"]))?.fields.get("Title")).toBe("init")

    // Started frame did not trigger any reread or burst repair.
    await clock.tick(1000)
    expect(network.requests).toHaveLength(1)
    client.dispose()
  })

  it("doctor adds Started: true and confirms admission immediately even for snapshots compiled without Started", async () => {
    // Snapshot lacks Started, served schema has Started.
    const oldSnapshot = buildSchema(`
      type Query { Ticket(Id: ID!): Ticket }
      type Subscription { TicketChanged(Keys: [ID!]): TicketChangedEvent! }
      type TicketChangedEvent { Action: String! Ticket: Ticket }
      type Ticket { Id: ID! Title: String! }
    `)
    const oldCompiled = compile(oldSnapshot, docs)
    expect(oldCompiled.live.Ticket!.startedField).toBeUndefined()

    const sentQueries: string[] = []
    class Socket implements DoctorSocket {
      listeners: Record<string, ((event: any) => void)[]> = {}
      constructor() { setTimeout(() => this.fire("open", {}), 0) }
      addEventListener(event: string, listener: (event: any) => void) { (this.listeners[event] ??= []).push(listener) }
      fire(event: string, payload: object) { for (const l of this.listeners[event] ?? []) l(payload) }
      close() {}
      send(data: string) {
        const frame = JSON.parse(data)
        if (frame.type === "connection_init") return this.fire("message", { data: JSON.stringify({ type: "connection_ack" }) })
        if (frame.type === "subscribe") {
          sentQueries.push(frame.payload.query)
          if (frame.payload.query.includes("Started: true") && /\bStarted\b/.test(frame.payload.query)) {
            this.fire("message", {
              data: JSON.stringify({ id: frame.id, type: "next", payload: { data: { TicketChanged: { Started: true, Action: null, Ticket: null } } } }),
            })
          }
        }
      }
    }
    const fetch = (async () => new Response(JSON.stringify({ data: introspectionFromSchema(schema) }))) as unknown as typeof globalThis.fetch
    const startedAt = Date.now()
    const report = await runDoctor({
      url: "https://router.example/graphql",
      compiled: oldCompiled,
      streamMs: 5000,
      strict: true,
      fetch,
      WebSocket: Socket as unknown as NonNullable<DoctorOptions["WebSocket"]>,
    })
    expect(Date.now() - startedAt).toBeLessThan(2000)
    expect(report.passed).toBe(true)
    expect(report.streams[0]).toMatchObject({ verdict: "admitted" })
    expect(sentQueries[0]).toContain("Started: true")
  })
})

describe("#668 changed_replay", () => {
  const replaySdl = `
    type Query { Ticket(Id: ID!): Ticket Tickets: [Ticket!]! }
    type Subscription { TicketChanged(Keys: [ID!], Started: Boolean, After: String): TicketChangedEvent! }
    type TicketChangedEvent { Started: Boolean! Cursor: String Action: String ChangeKind: String Id: ID Ticket: Ticket }
    type Ticket { Id: ID! Title: String! RecordVersion: Int! }
  `
  const schema = buildSchema(replaySdl)
  const docs = [
    `fragment Row on Ticket @live { Title }`,
    `query One($Id: ID!) { Ticket(Id: $Id) { ...Row } }`,
    `query All { Tickets { ...Row } }`,
  ]
  const compiled = compile(schema, docs)

  it("emits optional $After variable and selects Cursor in full and thin subscriptions", () => {
    const live = compiled.live.Ticket!
    expect(live.startedField).toBe("Started")
    expect(live.afterArg).toBe("After")
    expect(live.cursorField).toBe("Cursor")
    expect(live.operation.text).toContain("$After: String")
    expect(live.operation.text).toContain("After: $After")
    expect(live.operation.text).toContain("Cursor")
    expect(live.thinOperation!.text).toContain("$After: String")
    expect(live.thinOperation!.text).toContain("Cursor")
  })

  it("resumes with After cursor on transient restart, applies replayed events with version ordering, and skips full refetch", async () => {
    const clock = createTestClock()
    const streams = createMockStreams({ schema })
    let title = "v1"
    let version = 1
    const network = createMockNetwork({
      schema,
      respond: () => ({ data: { Ticket: { __typename: "Ticket", Id: "t1", Title: title, RecordVersion: version } } }),
    })
    const client = createClient({
      network,
      store: clock.store,
      polling: clock.polling,
      live: { ...clock.live, artifacts: compiled.live, subscribe: streams.subscribe, debounceMs: 0, settleMs: false, resyncJitterMs: 0, onDiagnostic: null },
    })
    const query = client.watchQuery<{ Ticket: object | null }>(compiled.operations.One!, { Id: "t1" })
    query.open()
    await clock.tick()
    expect(network.requests).toHaveLength(1)

    const first = streams.one("LiveTicket")
    expect(first.variables.After).toBeUndefined()
    // Initial started frame with Cursor: null -> confirmed live.
    first.next({ data: { TicketChanged: { __typename: "TicketChangedEvent", Started: true, Cursor: null, Action: null, ChangeKind: null, Id: null, Ticket: null } } })
    expect(client.liveHealth().types.Ticket?.state).toBe("live")

    // Live event advances cursor to "cur-1" and RecordVersion to 2.
    first.next({
      data: {
        TicketChanged: {
          __typename: "TicketChangedEvent",
          Started: false,
          Cursor: "cur-1",
          Action: "UPDATED",
          ChangeKind: "DIRECT",
          Id: "t1",
          Ticket: { __typename: "Ticket", Id: "t1", Title: "v2", RecordVersion: 2 },
        },
      },
    })
    expect(readFragment<{ Title: string }>(compiled.fragments.Row!, query.getState().data!.Ticket).Title).toBe("v2")

    // Transient continuity loss -> restarts with After: "cur-1" and skips full refetch!
    first.loseContinuity()
    await clock.tick()
    const resumed = streams.one("LiveTicket")
    expect(resumed.variables.After).toBe("cur-1")
    expect(network.requests).toHaveLength(1)

    // Replay delivers an older version (dropped) and a newer version (applied), then Started: true, Cursor: null.
    resumed.next({
      data: {
        TicketChanged: {
          __typename: "TicketChangedEvent",
          Started: false,
          Cursor: "cur-2",
          Action: "UPDATED",
          ChangeKind: "DIRECT",
          Id: "t1",
          Ticket: { __typename: "Ticket", Id: "t1", Title: "stale", RecordVersion: 1 },
        },
      },
    })
    expect(readFragment<{ Title: string }>(compiled.fragments.Row!, query.getState().data!.Ticket).Title).toBe("v2")

    resumed.next({
      data: {
        TicketChanged: {
          __typename: "TicketChangedEvent",
          Started: false,
          Cursor: "cur-3",
          Action: "UPDATED",
          ChangeKind: "DIRECT",
          Id: "t1",
          Ticket: { __typename: "Ticket", Id: "t1", Title: "v3", RecordVersion: 3 },
        },
      },
    })
    resumed.next({ data: { TicketChanged: { __typename: "TicketChangedEvent", Started: true, Cursor: null, Action: null, ChangeKind: null, Id: null, Ticket: null } } })
    expect(readFragment<{ Title: string }>(compiled.fragments.Row!, query.getState().data!.Ticket).Title).toBe("v3")
    expect(client.liveHealth().types.Ticket?.state).toBe("live")
    expect(network.requests).toHaveLength(1)

    // Another transient end uses the latest cursor "cur-3" (not wiped by Started: true, Cursor: null).
    resumed.end()
    await clock.tick(10_000)
    expect(streams.one("LiveTicket").variables.After).toBe("cur-3")
    expect(network.requests).toHaveLength(1)

    client.dispose()
  })

  it("classifies SUBSCRIPTION_REPLAY_RESET as lost (never backoff), clears cursor, resubscribes without After, and refetches", async () => {
    for (const restartOption of [true, false] as const) {
      const clock = createTestClock()
      const streams = createMockStreams({ schema })
      let title = "v1"
      let version = 1
      const network = createMockNetwork({
        schema,
        respond: () => ({ data: { Ticket: { __typename: "Ticket", Id: "t1", Title: title, RecordVersion: version } } }),
      })
      const client = createClient({
        network,
        store: clock.store,
        polling: clock.polling,
        live: {
          ...clock.live,
          artifacts: compiled.live,
          subscribe: streams.subscribe,
          debounceMs: 0,
          settleMs: false,
          resyncJitterMs: 0,
          restart: restartOption,
          onDiagnostic: null,
        },
      })
      const query = client.watchQuery<{ Ticket: object | null }>(compiled.operations.One!, { Id: "t1" })
      query.open()
      await clock.tick()

      const s1 = streams.one("LiveTicket")
      s1.next({
        data: {
          TicketChanged: {
            __typename: "TicketChangedEvent",
            Started: false,
            Cursor: "expired-cursor",
            Action: "UPDATED",
            ChangeKind: "DIRECT",
            Id: "t1",
            Ticket: { __typename: "Ticket", Id: "t1", Title: "v2", RecordVersion: 2 },
          },
        },
      })
      s1.loseContinuity()
      await clock.tick()

      const s2 = streams.one("LiveTicket")
      expect(s2.variables.After).toBe("expired-cursor")
      expect(network.requests).toHaveLength(1)

      // Server rejects cursor with SUBSCRIPTION_REPLAY_RESET (`next` with error then `complete`).
      title = "recovered"
      version = 3
      s2.next({ data: null, errors: graphQLErrors("SUBSCRIPTION_REPLAY_RESET", "cursor expired") })
      s2.end()

      expect(client.live!.status().Ticket).toMatchObject({
        backedOff: false,
        lastEnd: { reason: "lost", code: "SUBSCRIPTION_REPLAY_RESET" },
      })
      expect(client.live!.refusedStreams).toBe(0)

      await clock.tick(5000)
      const s3 = streams.one("LiveTicket")
      expect(s3.variables.After).toBeUndefined()
      expect(network.requests).toHaveLength(2)
      expect(readFragment<{ Title: string }>(compiled.fragments.Row!, query.getState().data!.Ticket).Title).toBe("recovered")
      client.dispose()
    }
  })

  it("resumes with After cursor on socket reconnect without redundant refetch, and clears cursor on key-set change and disposal", async () => {
    const clock = createTestClock()
    const streams = createMockStreams({ schema })
    let rows = [{ __typename: "Ticket", Id: "t1", Title: "a", RecordVersion: 1 }]
    const network = createMockNetwork({ schema, respond: () => ({ data: { Tickets: rows } }) })
    // Drop list stream metadata to exercise keyed-mode cursor clearing on key-set change.
    const keyedOp = { ...compiled.operations.All! }
    delete (keyedOp as { lists?: readonly string[] }).lists

    const client = createClient({
      network,
      store: clock.store,
      polling: clock.polling,
      live: {
        ...clock.live,
        artifacts: compiled.live,
        subscribe: streams.subscribe,
        connection: {
          state: () => "connected",
          subscribe: (listener) => streams.onReconnect(() => listener({ reconnected: true })),
        },
        debounceMs: 0,
        settleMs: false,
        resyncJitterMs: 0,
        onDiagnostic: null,
      },
    })
    const query = client.watchQuery(keyedOp, {})
    query.open()
    await clock.tick()
    expect(network.requests).toHaveLength(1)

    streams.one("LiveTicket").next({
      data: {
        TicketChanged: {
          __typename: "TicketChangedEvent",
          Started: false,
          Cursor: "c10",
          Action: "UPDATED",
          ChangeKind: "DIRECT",
          Id: "t1",
          Ticket: { __typename: "Ticket", Id: "t1", Title: "a2", RecordVersion: 2 },
        },
      },
    })

    // Socket reconnects -> restarts with After: "c10" and skips redundant reconnect refetch!
    streams.reconnect()
    await clock.tick()
    expect(streams.one("LiveTicket").variables.After).toBe("c10")
    expect(network.requests).toHaveLength(1)

    // Key-set changes (t2 added) -> new chunk key has no saved cursor (After omitted).
    rows = [
      { __typename: "Ticket", Id: "t1", Title: "a2", RecordVersion: 2 },
      { __typename: "Ticket", Id: "t2", Title: "b1", RecordVersion: 1 },
    ]
    await query.refetch()
    await clock.tick(300)
    expect(streams.one("LiveTicket").variables.After).toBeUndefined()
    expect(streams.one("LiveTicket").variables.Keys).toEqual(["t1", "t2"])

    // Disposal clears cursors and stops all streams.
    client.dispose()
    expect(streams.open.size).toBe(0)
  })
})
