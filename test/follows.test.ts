import { buildSchema, introspectionFromSchema } from "graphql"
import { describe, expect, it } from "vitest"
import { createClient, readFragment } from "../src/client.js"
import { buildPersistedManifest, compile, CompileError } from "../src/compiler/index.js"
import { runDoctor, type DoctorOptions, type DoctorSocket } from "../src/doctor/index.js"
import { inspect } from "../src/inspector.js"
import { encodeNodeId } from "../src/node-id.js"
import { createMockNetwork, createMockStreams, createTestClock } from "../src/test/index.js"

const schema = buildSchema(`
  type Query {
    Summary: SummaryView!
    Dashboard: DashboardView!
    Tickets: TicketConnection!
    TicketsAggregate(Where: TicketWhereInput): [TicketAggregateResultRow!]!
    Vendors: [Vendor!]!
    Ticket(Id: ID!): Ticket
  }
  input TicketWhereInput { State: String }
  type SummaryView { OpenCount: Int! VendorCount: Int! }
  type DashboardView { Headline: String! Latest: Ticket }
  type TicketConnection { Edges: [TicketEdge!]! PageInfo: PageInfo! }
  type TicketEdge { Node: Ticket! }
  type PageInfo { TotalCount: Int! }
  type TicketAggregateResultRow { Groups: [String!]! Metrics: [String!]! SourceEntity: Ticket }
  type Ticket { Id: ID! Title: String! State: String! RecordVersion: Int! }
  type Vendor { Id: ID! Name: String! }
  type AuditEvent { Message: String! }
  type StaticMeta { Label: String! }
  type LockedItem { Id: ID! Name: String! }
  interface Named { Name: String! }
  type Subscription {
    TicketChanged(Keys: [ID!], Started: Boolean, After: String): TicketChangedEvent!
    VendorChanged(Keys: [ID!]): VendorChangedEvent!
    AuditEventChanged: AuditEventChangedEvent!
    LockedItemChanged(Keys: [ID!]!): LockedItemChangedEvent!
  }
  type TicketChangedEvent { Action: String ChangeKind: String Id: ID Started: Boolean! Cursor: String Ticket: Ticket }
  type VendorChangedEvent { Action: String! Id: ID Vendor: Vendor }
  type AuditEventChangedEvent { Action: String! AuditEvent: AuditEvent }
  type LockedItemChangedEvent { Action: String! LockedItem: LockedItem }
`)

describe("@follows compiler and policies", () => {
  it("compiles explicit @follows(types: [...]) with minimal signal LiveArtifacts and strips @follows from wire text", () => {
    const compiled = compile(schema, [
      `query OpenCounts @follows(types: ["Vendor", "Ticket", "Ticket"]) {
        Summary { OpenCount VendorCount }
      }`,
    ])
    const op = compiled.operations.OpenCounts!
    expect(op.text).not.toContain("@follows")
    expect(op.follows).toEqual(["Ticket", "Vendor"])
    expect(op.lists).toEqual(["Ticket", "Vendor"])
    expect(Object.keys(compiled.live).sort()).toEqual(["Ticket", "Vendor"])
    expect(compiled.live.Ticket!.operation.text).toMatch(/Ticket \{\s+__typename\s+Id\s+\}/)
    expect(compiled.live.Ticket!.operation.text).not.toContain("Title")
    expect(compiled.live.Ticket!.operation.text).toContain("Started: true")
    expect(compiled.live.Ticket!.operation.text).toContain("After: $After")
    expect(compiled.live.Ticket!.thinOperation).toBeUndefined()
    expect(compiled.live.Vendor!.operation.text).toMatch(/Vendor \{\s+__typename\s+Id\s+\}/)

    // Single-string coercion works per GraphQL list coercion.
    const single = compile(schema, [`query OneCount @follows(types: "Ticket") { Summary { OpenCount } }`])
    expect(single.operations.OneCount!.follows).toEqual(["Ticket"])
    expect(single.operations.OneCount!.lists).toEqual(["Ticket"])

    // Persisted manifest includes generated signal LiveArtifacts.
    const manifest = buildPersistedManifest(compiled)
    expect(manifest[compiled.live.Ticket!.operation.hash]).toBe(compiled.live.Ticket!.operation.text)
    expect(manifest[compiled.live.Vendor!.operation.hash]).toBe(compiled.live.Vendor!.operation.text)
  })

  it("derives followed types automatically from selections through key-less objects, count-only connections and aggregates", () => {
    const compiled = compile(schema, [
      `query Dash @follows { Dashboard { Headline Latest { Title } } }`,
      `query CountOnly @follows { Tickets { PageInfo { TotalCount } } }`,
      `query Agg @follows { TicketsAggregate { Metrics } }`,
    ])
    expect(compiled.operations.Dash!.follows).toEqual(["Ticket"])
    expect(compiled.operations.Dash!.lists).toEqual(["Ticket"])
    expect(compiled.operations.CountOnly!.follows).toEqual(["Ticket"])
    expect(compiled.operations.Agg!.follows).toEqual(["Ticket"])
    expect(Object.keys(compiled.live)).toEqual(["Ticket"])
  })

  it("shares the existing @live LiveArtifact when @live fragments also exist on the followed type", () => {
    const compiled = compile(schema, [
      `fragment TicketRow on Ticket @live { Title State }`,
      `query TicketDetail($Id: ID!) { Ticket(Id: $Id) { ...TicketRow } }`,
      `query SummaryCounts @follows(types: ["Ticket"]) { Summary { OpenCount } }`,
    ])
    expect(Object.keys(compiled.live)).toEqual(["Ticket"])
    expect(compiled.live.Ticket!.operation.text).toContain("Title")
    expect(compiled.live.Ticket!.operation.text).toContain("State")
    expect(compiled.live.Ticket!.thinOperation).toBeDefined()
    expect(compiled.operations.SummaryCounts!.follows).toEqual(["Ticket"])
    expect(compiled.operations.SummaryCounts!.lists).toEqual(["Ticket"])
  })

  it("supports a keyless followed type that has a usable Changed stream", () => {
    const compiled = compile(schema, [
      `query AuditSummary @follows(types: ["AuditEvent"]) { Summary { OpenCount } }`,
    ], { keys: { AuditEvent: null } })
    expect(compiled.live.AuditEvent).toBeDefined()
    expect(compiled.live.AuditEvent!.keyFields).toEqual([])
    expect(compiled.live.AuditEvent!.operation.text).toMatch(/AuditEvent \{\s+__typename\s+\}/)
    expect(compiled.liveUnavailable).toEqual([])
  })

  it("rejects invalid @follows declarations, @sensitive combinations, and streamless types unless @poll is declared", () => {
    expect(() => compile(schema, [`query Empty @follows(types: []) { Summary { OpenCount } }`])).toThrow(CompileError)
    expect(() => compile(schema, [`query Unknown @follows(types: ["NoSuchType"]) { Summary { OpenCount } }`])).toThrow(/unknown type NoSuchType/)
    expect(() => compile(schema, [`query NotObj @follows(types: ["Named"]) { Summary { OpenCount } }`])).toThrow(/not an object type/)
    expect(() => compile(schema, [`query NoneFound @follows { Summary { OpenCount } }`])).toThrow(/found no type with a usable Changed stream/)
    expect(() => compile(schema, [`query Secret @sensitive @follows(types: ["Ticket"]) { Summary { OpenCount } }`])).toThrow(/@sensitive cannot use @follows/)

    // Streamless type fails strict.liveWithoutStream by default, passes with @poll(reason) or strict: warn/off.
    expect(() => compile(schema, [`query NoStream @follows(types: ["StaticMeta"]) { Summary { OpenCount } }`])).toThrow(/StaticMeta has no usable Changed stream/)
    const polled = compile(schema, [
      `query PolledSummary @follows(types: ["StaticMeta"]) @poll(reason: "StaticMeta has no event stream") { Summary { OpenCount } }`,
    ])
    expect(polled.liveUnavailable).toEqual(["StaticMeta"])
    const warnings: string[] = []
    const warned = compile(schema, [`query Warned @follows(types: ["StaticMeta"]) { Summary { OpenCount } }`], {
      strict: { liveWithoutStream: "warn" },
      onWarning: (m) => warnings.push(m),
    })
    expect(warned.liveUnavailable).toEqual(["StaticMeta"])
    expect(warnings.some((w) => w.includes("StaticMeta has no usable Changed stream"))).toBe(true)
  })
})

describe("@follows runtime behaviour", () => {
  it("opens shared un-narrowed streams, coalesces event bursts, and shares a single stream with @live queries", async () => {
    const compiled = compile(schema, [
      `fragment TicketRow on Ticket @live { Title }`,
      `query TicketOne($Id: ID!) { Ticket(Id: $Id) { ...TicketRow } }`,
      `query SummaryA @follows(types: ["Ticket", "Vendor"]) { Summary { OpenCount VendorCount } }`,
      `query SummaryB @follows(types: ["Ticket"]) { Summary { OpenCount } }`,
    ])
    const clock = createTestClock()
    const streams = createMockStreams({ schema })
    let openCount = 1
    let vendorCount = 2
    let summaryAReads = 0
    let summaryBReads = 0
    const network = createMockNetwork({
      schema,
      operations: {
        TicketOne: () => ({ data: { Ticket: { __typename: "Ticket", Id: "t1", Title: "Initial", RecordVersion: 1 } } }),
        SummaryA: () => {
          summaryAReads++
          return { data: { Summary: { __typename: "SummaryView", OpenCount: openCount, VendorCount: vendorCount } } }
        },
        SummaryB: () => {
          summaryBReads++
          return { data: { Summary: { __typename: "SummaryView", OpenCount: openCount } } }
        },
      },
    })
    const client = createClient({
      network,
      store: { ...clock.store, retainMs: 100 },
      polling: clock.polling,
      live: {
        ...clock.live,
        artifacts: compiled.live,
        subscribe: streams.subscribe,
        debounceMs: 0,
        settleMs: false,
        minRereadMs: 2000,
        resyncJitterMs: 0,
        onDiagnostic: null,
      },
    })
    const inspector = inspect(client, { enabled: true })

    const one = client.watchQuery(compiled.operations.TicketOne!, { Id: "t1" })
    const a = client.watchQuery(compiled.operations.SummaryA!, {})
    const b = client.watchQuery(compiled.operations.SummaryB!, {})
    one.open()
    a.open()
    b.open()
    await clock.tick(1)

    // One shared un-narrowed Ticket stream serves TicketOne, SummaryA and SummaryB; one Vendor stream serves SummaryA.
    expect(streams.find("LiveTicket")).toHaveLength(1)
    expect(streams.find("LiveVendor")).toHaveLength(1)
    expect(summaryAReads).toBe(1)
    expect(summaryBReads).toBe(1)
    expect(a.getState().data).toEqual({ Summary: { __typename: "SummaryView", OpenCount: 1, VendorCount: 2 } })

    // changed_started moves Ticket health from unconfirmed -> live immediately without waiting for a write.
    expect(client.liveTypeHealth("Ticket").state).toBe("unconfirmed")
    streams.one("LiveTicket").next({ data: { TicketChanged: { Action: null, ChangeKind: null, Id: null, Started: true, Cursor: null, Ticket: null } } })
    await clock.tick(1)
    expect(client.liveTypeHealth("Ticket").state).toBe("live")
    expect(summaryAReads).toBe(1)

    // Burst of 100 Ticket events coalesces under minRereadMs.
    openCount = 10
    for (let i = 0; i < 100; i++) {
      streams.one("LiveTicket").next({
        data: {
          TicketChanged: {
            Action: "CREATED",
            ChangeKind: "DIRECT",
            Id: `t-${i}`,
            Started: false,
            Cursor: `c-${i}`,
            Ticket: { __typename: "Ticket", Id: `t-${i}`, Title: `T${i}`, RecordVersion: 1 },
          },
        },
      })
    }
    await clock.tick(1)
    expect(summaryAReads).toBe(2)
    expect(summaryBReads).toBe(2)
    expect(a.getState().data).toEqual({ Summary: { __typename: "SummaryView", OpenCount: 10, VendorCount: 2 } })
    expect(b.getState().data).toEqual({ Summary: { __typename: "SummaryView", OpenCount: 10 } })

    // After minRereadMs, coalesced trailing read runs once more; total reads stay bounded (<= 3).
    openCount = 11
    await clock.tick(2000)
    expect(summaryAReads).toBeLessThanOrEqual(3)
    expect(summaryBReads).toBeLessThanOrEqual(3)
    expect(a.getState().data).toEqual({ Summary: { __typename: "SummaryView", OpenCount: 11, VendorCount: 2 } })

    // A Vendor event refreshes SummaryA only, not SummaryB.
    const bBeforeVendor = summaryBReads
    vendorCount = 5
    await clock.tick(2000)
    streams.one("LiveVendor").next({
      data: { VendorChanged: { Action: "CREATED", Id: "v1", Vendor: { __typename: "Vendor", Id: "v1" } } },
    })
    await clock.tick(1)
    expect(a.getState().data).toEqual({ Summary: { __typename: "SummaryView", OpenCount: 11, VendorCount: 5 } })
    expect(summaryBReads).toBe(bBeforeVendor)

    // Inspector records list cause with typename.
    expect(inspector.reads().some((r) => r.operation === "SummaryA" && r.cause === "list" && r.typename === "Vendor")).toBe(true)

    // Closing SummaryA releases Vendor stream; Ticket stays open for SummaryB & TicketOne.
    a.close()
    await clock.tick(1)
    expect(streams.find("LiveVendor")).toHaveLength(0)
    expect(streams.find("LiveTicket")).toHaveLength(1)

    // Closing remaining holders releases streams and GC collects unretained records after retainMs.
    b.close()
    one.close()
    await clock.tick(1)
    expect(streams.find("LiveTicket")).toHaveLength(0)
    await clock.tick(200)
    expect(client.store.get(encodeNodeId("Ticket", ["t1"]))).toBeUndefined()

    inspector.dispose()
    client.dispose()
  })

  it("refreshes on keyless signal events without writing bogus records, and preserves version ordering on versioned data", async () => {
    const compiled = compile(schema, [
      `query AuditDash @follows(types: ["AuditEvent"]) { Dashboard { Headline Latest { Id Title RecordVersion } } }`,
    ], { keys: { AuditEvent: null } })
    const clock = createTestClock()
    const streams = createMockStreams({ schema })
    let responseIndex = 0
    const responses = [
      { Headline: "v2", Latest: { __typename: "Ticket", Id: "t1", Title: "Newer", RecordVersion: 2 } },
      // Stale older version arrives after newer version: must not overwrite Ticket t1's fields.
      { Headline: "v2-refresh", Latest: { __typename: "Ticket", Id: "t1", Title: "Older", RecordVersion: 1 } },
    ]
    const client = createClient({
      network: createMockNetwork({
        schema,
        operations: {
          AuditDash: () => ({ data: { Dashboard: { __typename: "DashboardView", ...responses[Math.min(responseIndex++, responses.length - 1)]! } } }),
        },
      }),
      store: { ...clock.store, retainMs: 10 },
      polling: clock.polling,
      live: {
        ...clock.live,
        artifacts: compiled.live,
        subscribe: streams.subscribe,
        debounceMs: 0,
        settleMs: false,
        minRereadMs: 0,
        onDiagnostic: null,
      },
    })
    const q = client.watchQuery(compiled.operations.AuditDash!, {})
    q.open()
    await clock.tick(1)
    expect(q.getState().data).toEqual({
      Dashboard: { __typename: "DashboardView", Headline: "v2", Latest: { __typename: "Ticket", Id: "t1", Title: "Newer", RecordVersion: 2 } },
    })

    // Keyless signal event arrives (no Id, Entity carries only __typename) -> triggers refresh, writes no AuditEvent record.
    streams.one("LiveAuditEvent").next({
      data: { AuditEventChanged: { Action: "CREATED", AuditEvent: { __typename: "AuditEvent" } } },
    })
    await clock.tick(1)
    expect(q.getState().data).toEqual({
      Dashboard: { __typename: "DashboardView", Headline: "v2-refresh", Latest: { __typename: "Ticket", Id: "t1", Title: "Newer", RecordVersion: 2 } },
    })
    expect(client.liveTypeHealth("AuditEvent").state).toBe("live")
    client.dispose()
  })

  it("handles reconnect replay, SUBSCRIPTION_REPLAY_RESET, fallback polling, and synchronous identity disposal", async () => {
    const compiled = compile(schema, [
      `query SummaryCounts @follows(types: ["Ticket", "LockedItem"]) { Summary { OpenCount } }`,
    ])
    const clock = createTestClock()
    const streams = createMockStreams({ schema })
    let openCount = 1
    let reads = 0
    const client = createClient({
      network: createMockNetwork({
        schema,
        operations: {
          SummaryCounts: () => {
            reads++
            return { data: { Summary: { __typename: "SummaryView", OpenCount: openCount } } }
          },
        },
      }),
      store: { ...clock.store, retainMs: 10 },
      polling: { ...clock.polling, liveFallbackMs: 5000 },
      live: {
        ...clock.live,
        artifacts: compiled.live,
        subscribe: streams.subscribe,
        connection: { state: () => "connected", subscribe: (listener) => streams.onReconnect(() => listener({ reconnected: true })) },
        debounceMs: 0,
        settleMs: false,
        minRereadMs: 0,
        resyncJitterMs: 0,
        onDiagnostic: null,
      },
    })
    const q = client.watchQuery(compiled.operations.SummaryCounts!, {})
    q.open()
    await clock.tick(1)
    expect(reads).toBe(1)

    // LockedItem requires Keys -> health reports list-key-required and fallback poll runs.
    expect(client.liveTypeHealth("LockedItem")).toMatchObject({ state: "polling", reason: "list-key-required" })
    expect(streams.find("LiveLockedItem")).toHaveLength(0)
    expect(streams.find("LiveTicket")).toHaveLength(1)

    // Receive event with cursor on Ticket, then reconnect -> resumes with After cursor.
    openCount = 2
    streams.one("LiveTicket").next({
      data: { TicketChanged: { Action: "UPDATED", ChangeKind: "DIRECT", Id: "t1", Started: false, Cursor: "cur-1", Ticket: { __typename: "Ticket", Id: "t1" } } },
    })
    await clock.tick(1)
    expect(reads).toBe(2)

    streams.reconnect()
    await clock.tick(1)
    const resumed = streams.find("LiveTicket").at(-1)!
    expect(resumed.request.variables).toEqual({ After: "cur-1" })

    // SUBSCRIPTION_REPLAY_RESET clears cursor, restarts without After, and refetches SummaryCounts.
    const readsBeforeReset = reads
    openCount = 3
    resumed.refuse("SUBSCRIPTION_REPLAY_RESET", { frame: "next" })
    await clock.tick(2000)
    expect(reads).toBeGreaterThan(readsBeforeReset)
    expect(q.getState().data).toEqual({ Summary: { __typename: "SummaryView", OpenCount: 3 } })
    expect(streams.find("LiveTicket").at(-1)!.request.variables).toEqual({})

    // Fallback poll keeps LockedItem fresh on interval.
    const readsBeforePoll = reads
    openCount = 4
    await clock.tick(5000)
    expect(reads).toBe(readsBeforePoll + 1)

    // Identity disposal clears store synchronously and stops all streams; late events do nothing.
    const activeStream = streams.find("LiveTicket").at(-1)!
    const readsBeforeDispose = reads
    client.dispose()
    expect(client.store.isDisposed).toBe(true)
    expect(streams.find("LiveTicket")).toHaveLength(0)
    activeStream.next({
      data: { TicketChanged: { Action: "CREATED", ChangeKind: "DIRECT", Id: "t9", Started: false, Cursor: "cur-9", Ticket: { __typename: "Ticket", Id: "t9" } } },
    })
    await clock.tick(10_000)
    expect(reads).toBe(readsBeforeDispose)
  })

  it("reports @follows streams and @poll streamless targets in doctor", async () => {
    const compiled = compile(schema, [
      `query Summary @follows(types: ["Ticket"]) { Summary { OpenCount } }`,
      `query Polled @follows(types: ["StaticMeta"]) @poll(reason: "no stream") { Summary { VendorCount } }`,
    ])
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
          this.fire("message", {
            data: JSON.stringify({ id: frame.id, type: "next", payload: { data: { TicketChanged: { Started: true } } } }),
          })
        }
      }
    }
    const fetch = (async () => new Response(JSON.stringify({ data: introspectionFromSchema(schema) }))) as unknown as typeof globalThis.fetch
    const report = await runDoctor({
      url: "https://router.example/graphql",
      compiled,
      streamMs: 20,
      fetch,
      WebSocket: Socket as unknown as NonNullable<DoctorOptions["WebSocket"]>,
    })
    expect(report.passed).toBe(true)
    expect(report.streams).toEqual(expect.arrayContaining([
      expect.objectContaining({ typename: "Ticket", verdict: "admitted", fragments: ["Summary"] }),
      expect.objectContaining({ typename: "StaticMeta", verdict: "polling", fragments: ["Polled"] }),
    ]))
  })
})
