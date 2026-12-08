// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
import { buildSchema } from "graphql"
import { afterEach, describe, expect, it } from "vitest"
import { createClient, readFragment } from "../src/client.js"
import type { ListRereadPolicy } from "../src/index.js"
import { compile } from "../src/compiler/index.js"
import { inspect } from "../src/inspector.js"
import { encodeNodeId } from "../src/node-id.js"
import { ClientProvider, usePagedQuery, useQuery } from "../src/react/index.js"
import { createMockNetwork, createMockStreams, createTestClock } from "../src/test/index.js"

afterEach(cleanup)

const schema = buildSchema(`
  enum SortDirection { ASC DESC }
  enum LegacyOrderField { NAME STATUS }
  enum ChangeAction { CREATED UPDATED DELETED }
  enum ChangeKind { DIRECT PROPAGATED }
  input StringFilter { Eq: String }
  input BooleanFilter { Eq: Boolean }
  input ItemKeyInput { Id: ID! }
  input VendorWhereInput { Name: StringFilter }
  input ItemWhereInput {
    And: [ItemWhereInput!]
    Or: [ItemWhereInput!]
    Not: ItemWhereInput
    Id: StringFilter
    Name: StringFilter
    Status: StringFilter
    Priority: StringFilter
    Archived: BooleanFilter
    Hidden: StringFilter
    Vendor: VendorWhereInput
  }
  input ItemOrderByInput { Id: SortDirection Name: SortDirection Status: SortDirection HeartbeatAt: SortDirection }
  input LegacyOrderInput { Field: LegacyOrderField! Direction: SortDirection }
  input KeysetPageInput { limit: Int after: String includeTotalCount: Boolean }
  input OffsetPageInput { Limit: Int Offset: Int }
  type Vendor { NodeId: ID! Id: ID! Name: String! Items: [Item!]! }
  type Item {
    NodeId: ID!
    Id: ID!
    Name: String!
    Status: String!
    Priority: String!
    Archived: Boolean!
    Hidden: String!
    HeartbeatAt: String!
    RecordVersion: Int!
    Vendor: Vendor
  }
  type PageInfo { TotalCount: Int! HasNextPage: Boolean! HasPreviousPage: Boolean! EndCursor: String }
  type ItemEdge { Node: Item! Cursor: String! }
  type ItemConnection { Edges: [ItemEdge!]! PageInfo: PageInfo! }
  type ItemAggregateRow { Groups: [String!]! Metrics: [String!]! SourceEntity: Item }
  type Query {
    Items(Where: ItemWhereInput, OrderBy: [ItemOrderByInput!], Page: KeysetPageInput): ItemConnection!
    ItemsOffset(Where: ItemWhereInput, OrderBy: ItemOrderByInput, Page: OffsetPageInput): ItemConnection!
    ItemsDefaultWhere(Where: ItemWhereInput = { Status: { Eq: "OPEN" } }, Page: KeysetPageInput): ItemConnection!
    ItemsLegacyOrder(OrderBy: [LegacyOrderInput!], Page: KeysetPageInput): ItemConnection!
    ItemsSearch(Search: String, Where: ItemWhereInput, Page: KeysetPageInput): ItemConnection!
    ItemsAggregate(Where: ItemWhereInput): [ItemAggregateRow!]!
    Vendor(Id: ID!): Vendor
    Item(Id: ID!): Item
  }
  type Mutation {
    UpdateItem(Id: ID!, Status: String!): Item!
  }
  type Subscription {
    ItemChanged(Keys: [ItemKeyInput!]): ItemChangedEvent!
  }
  type ItemChangedEvent {
    Action: ChangeAction!
    ChangeKind: ChangeKind!
    Id: ID
    Item: Item
  }
`)

const sources = [
  `fragment ItemRow on Item @live { Name Status Priority Archived HeartbeatAt }`,
  `fragment ItemWithVendor on Item @live { Name Status HeartbeatAt Vendor { Name } }`,
  `query ListItems($Where: ItemWhereInput, $OrderBy: [ItemOrderByInput!], $Page: KeysetPageInput) {
    Items(Where: $Where, OrderBy: $OrderBy, Page: $Page) @connection(key: "items") {
      Edges { Cursor Node { ...ItemRow } }
      PageInfo { TotalCount HasNextPage EndCursor }
    }
  }`,
  `query CountItems($Where: ItemWhereInput) {
    Items(Where: $Where, Page: { limit: 1, includeTotalCount: true }) {
      PageInfo { TotalCount }
    }
  }`,
  `query PagedItems($Where: ItemWhereInput, $OrderBy: ItemOrderByInput, $Page: OffsetPageInput) {
    ItemsOffset(Where: $Where, OrderBy: $OrderBy, Page: $Page) @paged {
      Edges { Node { ...ItemRow } }
      PageInfo { TotalCount HasNextPage HasPreviousPage }
    }
  }`,
  `query VarDefaultItems($Where: ItemWhereInput = { Status: { Eq: "OPEN" } }) {
    Items(Where: $Where, Page: { limit: 10 }) {
      Edges { Node { ...ItemRow } }
      PageInfo { TotalCount }
    }
  }`,
  `query SchemaDefaultItems {
    ItemsDefaultWhere(Page: { limit: 10 }) {
      Edges { Node { ...ItemRow } }
      PageInfo { TotalCount }
    }
  }`,
  `query ConditionalList($show: Boolean!, $Where: ItemWhereInput) {
    Items(Where: $Where, Page: { limit: 10 }) @include(if: $show) {
      Edges { Node { ...ItemRow } }
      PageInfo { TotalCount }
    }
  }`,
  `query LegacyOrderItems($OrderBy: [LegacyOrderInput!]) {
    ItemsLegacyOrder(OrderBy: $OrderBy, Page: { limit: 10 }) {
      Edges { Node { ...ItemRow } }
    }
  }`,
  `query SearchItems($Search: String) {
    ItemsSearch(Search: $Search, Page: { limit: 10 }) {
      Edges { Node { ...ItemRow } }
    }
  }`,
  `query AggregateItems($Where: ItemWhereInput) {
    ItemsAggregate(Where: $Where) { Groups Metrics }
  }`,
  `query NestedItems($Id: ID!) {
    Vendor(Id: $Id) { Name Items { ...ItemRow } }
  }`,
  `query FollowedItems @follows(types: ["Item"]) {
    Items(Page: { limit: 1 }) { PageInfo { TotalCount } }
  }`,
  `query ListWithVendor($Where: ItemWhereInput) {
    Items(Where: $Where, Page: { limit: 10 }) {
      Edges { Node { ...ItemWithVendor } }
    }
  }`,
  `mutation UpdateItemStatus($Id: ID!, $Status: String!) {
    UpdateItem(Id: $Id, Status: $Status) { Id Name Status Priority Archived HeartbeatAt RecordVersion }
  }`,
]

const compiled = compile(schema, sources)

interface ItemRecord {
  Id: string
  Name: string
  Status: string
  Priority: string
  Archived: boolean
  Hidden: string
  HeartbeatAt: string
  RecordVersion: number
}

function makeItem(id: string, overrides: Partial<ItemRecord> = {}): Record<string, unknown> {
  return {
    __typename: "Item",
    NodeId: encodeNodeId("Item", [id]),
    Id: id,
    Name: `Item ${id}`,
    Status: "OPEN",
    Priority: "NORMAL",
    Archived: false,
    Hidden: "v1",
    HeartbeatAt: "2026-12-08T00:00:00Z",
    RecordVersion: 1,
    Vendor: { __typename: "Vendor", NodeId: encodeNodeId("Vendor", ["v1"]), Id: "v1", Name: "Acme" },
    ...overrides,
  }
}

function makeHarness(options: { listReread?: ListRereadPolicy; minRereadMs?: number; items?: Record<string, unknown>[] } = {}) {
  const clock = createTestClock()
  const streams = createMockStreams()
  const records = new Map<string, Record<string, unknown>>()
  for (const item of options.items ?? [
    makeItem("i1", { Name: "Alpha", Status: "OPEN", Priority: "HIGH" }),
    makeItem("i2", { Name: "Beta", Status: "CLOSED", Priority: "NORMAL" }),
  ]) {
    records.set(String(item.Id), item)
  }
  const counts = new Map<string, number>()
  let gate: Promise<void> | undefined

  const filterMatches = (item: Record<string, unknown>, where: any): boolean => {
    if (!where) return true
    if (Array.isArray(where.And) && !where.And.every((w: any) => filterMatches(item, w))) return false
    if (Array.isArray(where.Or) && where.Or.length && !where.Or.some((w: any) => filterMatches(item, w))) return false
    if (where.Not && filterMatches(item, where.Not)) return false
    for (const field of ["Id", "Name", "Status", "Priority", "Archived", "Hidden"]) {
      const f = where[field]
      if (f?.Eq !== undefined && item[field] !== f.Eq) return false
    }
    return true
  }

  const connectionFor = (where: any, orderBy?: any) => {
    let list = [...records.values()].filter((item) => filterMatches(item, where))
    const orders = Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []
    if (orders.length) {
      list = list.sort((a, b) => {
        for (const entry of orders) {
          for (const [k, dir] of Object.entries(entry)) {
            if (!dir) continue
            const cmp = String(a[k]).localeCompare(String(b[k]))
            if (cmp !== 0) return dir === "DESC" ? -cmp : cmp
          }
        }
        return 0
      })
    }
    return {
      __typename: "ItemConnection",
      Edges: list.map((node) => ({ __typename: "ItemEdge", Cursor: String(node.Id), Node: node })),
      PageInfo: {
        __typename: "PageInfo",
        TotalCount: list.length,
        HasNextPage: false,
        HasPreviousPage: false,
        EndCursor: list.length ? String(list.at(-1)!.Id) : null,
      },
    }
  }

  const network = createMockNetwork({
    respond: async (request) => {
      counts.set(request.name, (counts.get(request.name) ?? 0) + 1)
      if (gate && request.kind === "query") await gate
      if (request.name === "UpdateItemStatus") {
        const id = String(request.variables.Id)
        const status = String(request.variables.Status)
        const current = records.get(id)!
        const updated = { ...current, Status: status, RecordVersion: Number(current.RecordVersion) + 1 }
        records.set(id, updated)
        return { data: { UpdateItem: updated } }
      }
      if (request.name === "AggregateItems") {
        return { data: { ItemsAggregate: [{ __typename: "ItemAggregateRow", Groups: [], Metrics: [String(records.size)] }] } }
      }
      if (request.name === "NestedItems") {
        return { data: { Vendor: { __typename: "Vendor", NodeId: encodeNodeId("Vendor", ["v1"]), Id: "v1", Name: "Acme", Items: [...records.values()] } } }
      }
      const where = request.name === "SchemaDefaultItems" ? { Status: { Eq: "OPEN" } } : request.variables.Where
      const conn = connectionFor(where, request.variables.OrderBy)
      return {
        data: {
          Items: conn,
          ItemsOffset: conn,
          ItemsDefaultWhere: conn,
          ItemsLegacyOrder: conn,
          ItemsSearch: conn,
        },
      }
    },
  })

  const client = createClient({
    network,
    store: { ...clock.store, retainMs: 50 },
    polling: clock.polling,
    live: {
      ...clock.live,
      artifacts: compiled.live,
      subscribe: streams.subscribe,
      debounceMs: 0,
      settleMs: false,
      resyncJitterMs: 0,
      minRereadMs: options.minRereadMs ?? 2000,
      ...(options.listReread ? { listReread: options.listReread } : {}),
      onDiagnostic: null,
    },
  })

  const emit = (
    item: Record<string, unknown>,
    opts: { action?: "CREATED" | "UPDATED" | "DELETED"; changeKind?: "DIRECT" | "PROPAGATED" } = {}
  ) => {
    streams.one("LiveItem").next({
      data: {
        ItemChanged: {
          __typename: "ItemChangedEvent",
          Action: opts.action ?? "UPDATED",
          ChangeKind: opts.changeKind ?? "DIRECT",
          Id: item.Id,
          Item: item,
        },
      },
    })
  }

  return {
    client,
    clock,
    streams,
    network,
    records,
    emit,
    reads: (name: string) => counts.get(name) ?? 0,
    setGate: (p: Promise<void> | undefined) => { gate = p },
  }
}

describe("list re-read filtering on UPDATED events (#125)", () => {
  it("compiles listDeps for root lists/connections and omits aggregates, nested lists, custom args, and @follows", () => {
    expect(compiled.operations.ListItems!.listDeps?.Item).toHaveLength(1)
    expect(compiled.operations.ListItems!.listDeps!.Item![0]!.combinators).toEqual(["And", "Not", "Or"])
    expect(compiled.operations.CountItems!.listDeps?.Item).toHaveLength(1)
    expect(compiled.operations.PagedItems!.listDeps?.Item).toHaveLength(1)
    expect(compiled.operations.VarDefaultItems!.listDeps?.Item?.[0]?.defaults).toEqual({ Where: { Status: { Eq: "OPEN" } } })
    expect(compiled.operations.SchemaDefaultItems!.listDeps?.Item?.[0]?.where).toEqual({
      kind: "literal",
      name: "Where",
      value: { Status: { Eq: "OPEN" } },
    })
    expect(compiled.operations.ConditionalList!.listDeps?.Item?.[0]?.conditions).toBeDefined()
    expect(compiled.operations.SearchItems!.listDeps).toBeUndefined()
    expect(compiled.operations.AggregateItems!.listDeps).toBeUndefined()
    expect(compiled.operations.NestedItems!.listDeps).toBeUndefined()
    expect(compiled.operations.FollowedItems!.listDeps).toBeUndefined()
  })

  it("skips HTTP re-reads for lists and filtered count queries on non-filter/non-sort scalar heartbeats while patching in-place", async () => {
    const h = makeHarness()
    const inspector = inspect(h.client, { enabled: true })
    const listAll = h.client.watchQuery<any>(compiled.operations.ListItems!, { Page: { limit: 50 }, OrderBy: [{ Name: "ASC" }, { Id: "ASC" }] })
    const countOpen = h.client.watchQuery<any>(compiled.operations.CountItems!, { Where: { Status: { Eq: "OPEN" } } })
    const countHigh = h.client.watchQuery<any>(compiled.operations.CountItems!, { Where: { Priority: { Eq: "HIGH" } } })
    listAll.open()
    countOpen.open()
    countHigh.open()
    await h.clock.tick()

    expect(h.reads("ListItems")).toBe(1)
    expect(h.reads("CountItems")).toBe(2)

    // Repeated heartbeat updates on held rows patch in-place with zero HTTP re-reads.
    for (let v = 2; v <= 5; v++) {
      const updated1 = makeItem("i1", { Name: "Alpha", Status: "OPEN", Priority: "HIGH", HeartbeatAt: `2026-12-08T00:00:0${v}Z`, RecordVersion: v })
      const updated2 = makeItem("i2", { Name: "Beta", Status: "CLOSED", Priority: "NORMAL", HeartbeatAt: `2026-12-08T00:00:0${v}Z`, RecordVersion: v })
      h.records.set("i1", updated1)
      h.records.set("i2", updated2)
      h.emit(updated1)
      h.emit(updated2)
      await h.clock.tick(2500)
    }

    expect(h.reads("ListItems")).toBe(1)
    expect(h.reads("CountItems")).toBe(2)
    const row1 = readFragment<{ HeartbeatAt: string }>(compiled.fragments.ItemRow!, listAll.getState().data.Items.Edges[0].Node)
    expect(row1.HeartbeatAt).toBe("2026-12-08T00:00:05Z")
    expect(inspector.reads().filter((r) => r.cause === "list")).toHaveLength(0)

    // Changing Status re-reads CountItems(Status=OPEN), but skips ListItems (unsorted by Status) and CountItems(Priority=HIGH).
    const statusChanged = makeItem("i2", { Name: "Beta", Status: "OPEN", Priority: "NORMAL", HeartbeatAt: "2026-12-08T00:00:06Z", RecordVersion: 6 })
    h.records.set("i2", statusChanged)
    h.emit(statusChanged)
    await h.clock.tick(2500)

    expect(h.reads("ListItems")).toBe(1)
    expect(h.reads("CountItems")).toBe(3)
    expect(countOpen.getState().data.Items.PageInfo.TotalCount).toBe(2)
    expect(countHigh.getState().data.Items.PageInfo.TotalCount).toBe(1)
    expect(inspector.reads().filter((r) => r.cause === "list")).toHaveLength(1)

    // Changing Name (referenced by ListItems OrderBy) triggers ListItems re-read.
    const renamed = makeItem("i1", { Name: "Zeta", Status: "OPEN", Priority: "HIGH", HeartbeatAt: "2026-12-08T00:00:07Z", RecordVersion: 7 })
    h.records.set("i1", renamed)
    h.emit(renamed)
    await h.clock.tick(2500)

    expect(h.reads("ListItems")).toBe(2)
    expect(h.reads("CountItems")).toBe(3)
    const firstAfterSort = readFragment<{ Name: string }>(compiled.fragments.ItemRow!, listAll.getState().data.Items.Edges[0].Node)
    expect(firstAfterSort.Name).toBe("Beta")

    inspector.dispose()
    h.client.dispose()
  })

  it("handles nested And/Or/Not combinators, single-object OrderBy, variable/schema defaults, and conditional root lists", async () => {
    const h = makeHarness()
    const combo = h.client.watchQuery<any>(compiled.operations.ListItems!, {
      Page: { limit: 10 },
      Where: { And: [{ Not: { Archived: { Eq: true } } }, { Or: [{ Status: { Eq: "OPEN" } }] }] },
    })
    const paged = h.client.watchQuery<any>(compiled.operations.PagedItems!, {
      Page: { Limit: 10, Offset: 0 },
      OrderBy: { HeartbeatAt: "DESC" },
    })
    const varDef = h.client.watchQuery<any>(compiled.operations.VarDefaultItems!, {})
    const varNull = h.client.watchQuery<any>(compiled.operations.VarDefaultItems!, { Where: null })
    const schemaDef = h.client.watchQuery<any>(compiled.operations.SchemaDefaultItems!, {})
    const condOff = h.client.watchQuery<any>(compiled.operations.ConditionalList!, { show: false, Where: { Hidden: { Eq: "v1" } } })
    combo.open(); paged.open(); varDef.open(); varNull.open(); schemaDef.open(); condOff.open()
    await h.clock.tick()

    const before = {
      ListItems: h.reads("ListItems"),
      PagedItems: h.reads("PagedItems"),
      VarDefaultItems: h.reads("VarDefaultItems"),
      SchemaDefaultItems: h.reads("SchemaDefaultItems"),
      ConditionalList: h.reads("ConditionalList"),
    }

    // Heartbeat change affects ONLY PagedItems (sorted by HeartbeatAt).
    const hb = makeItem("i1", { Name: "Alpha", Status: "OPEN", Priority: "HIGH", HeartbeatAt: "2026-12-08T00:01:00Z", RecordVersion: 2 })
    h.records.set("i1", hb)
    h.emit(hb)
    await h.clock.tick(2500)

    expect(h.reads("ListItems")).toBe(before.ListItems)
    expect(h.reads("PagedItems")).toBe(before.PagedItems + 1)
    expect(h.reads("VarDefaultItems")).toBe(before.VarDefaultItems)
    expect(h.reads("SchemaDefaultItems")).toBe(before.SchemaDefaultItems)
    expect(h.reads("ConditionalList")).toBe(before.ConditionalList)

    // Archived change affects combo (nested inside And -> Not -> Archived).
    const arch = makeItem("i1", { Name: "Alpha", Status: "OPEN", Priority: "HIGH", Archived: true, HeartbeatAt: "2026-12-08T00:01:00Z", RecordVersion: 3 })
    h.records.set("i1", arch)
    h.emit(arch)
    await h.clock.tick(2500)
    expect(h.reads("ListItems")).toBe(before.ListItems + 1)

    // Status change affects VarDefaultItems({}) and SchemaDefaultItems, NOT VarDefaultItems({ Where: null }).
    const st = makeItem("i1", { Name: "Alpha", Status: "CLOSED", Priority: "HIGH", Archived: true, HeartbeatAt: "2026-12-08T00:01:00Z", RecordVersion: 4 })
    h.records.set("i1", st)
    h.emit(st)
    await h.clock.tick(2500)
    expect(h.reads("VarDefaultItems")).toBe(before.VarDefaultItems + 1)
    expect(h.reads("SchemaDefaultItems")).toBe(before.SchemaDefaultItems + 1)

    h.client.dispose()
  })

  it("re-reads on CREATED, DELETED, PROPAGATED (including PROPAGATED UPDATED), unheld updates, and thin events", async () => {
    const h = makeHarness()
    const list = h.client.watchQuery<any>(compiled.operations.ListItems!, { Page: { limit: 10 }, Where: { Status: { Eq: "OPEN" } } })
    list.open()
    await h.clock.tick()
    expect(h.reads("ListItems")).toBe(1)

    // CREATED
    const created = makeItem("i3", { Name: "Gamma", Status: "OPEN" })
    h.records.set("i3", created)
    h.emit(created, { action: "CREATED" })
    await h.clock.tick(2500)
    expect(h.reads("ListItems")).toBe(2)

    // PROPAGATED + UPDATED (graphql-orm #812)
    h.emit(makeItem("i1", { Name: "Alpha", Status: "OPEN", Priority: "HIGH", HeartbeatAt: "2026-12-08T00:02:00Z", RecordVersion: 2 }), {
      action: "UPDATED",
      changeKind: "PROPAGATED",
    })
    await h.clock.tick(2500)
    expect(h.reads("ListItems")).toBe(3)

    // Unheld record UPDATED (i2 has Status: CLOSED so ListItems(OPEN) doesn't hold it)
    h.emit(makeItem("i2", { Name: "Beta", Status: "OPEN", HeartbeatAt: "2026-12-08T00:02:00Z", RecordVersion: 2 }), { action: "UPDATED" })
    await h.clock.tick(2500)
    expect(h.reads("ListItems")).toBe(4)

    // DELETED
    h.records.delete("i3")
    const beforeDelete = h.reads("ListItems")
    h.emit(created, { action: "DELETED" })
    await h.clock.tick(2500)
    expect(h.reads("ListItems")).toBeGreaterThan(beforeDelete)

    // Thin stream fallback
    const beforeThin = h.reads("ListItems")
    h.streams.one("LiveItem").refuse("SUBSCRIPTION_SELECTION_UNSUPPORTED", { frame: "next" })
    await h.clock.tick(100)
    h.streams.one("LiveItem").next({
      data: {
        ItemChanged: {
          __typename: "ItemChangedEvent",
          Action: "UPDATED",
          ChangeKind: "DIRECT",
          Id: "i1",
          Item: { __typename: "Item", Id: "i1" },
        },
      },
    })
    await h.clock.tick(2500)
    expect(h.reads("ListItems")).toBe(beforeThin + 1)

    h.client.dispose()
  })

  it("re-reads conservatively for uncarried filter fields, relation filters, custom args, enum OrderBy, @follows, aggregates, nested lists, and legacy artifacts", async () => {
    const h = makeHarness()
    const uncarried = h.client.watchQuery<any>(compiled.operations.ListItems!, { Page: { limit: 10 }, Where: { Hidden: { Eq: "v1" } } })
    const relFilter = h.client.watchQuery<any>(compiled.operations.ListItems!, { Page: { limit: 10 }, Where: { Vendor: { Name: { Eq: "Acme" } } } })
    const legacyOrder = h.client.watchQuery<any>(compiled.operations.LegacyOrderItems!, { OrderBy: [{ Field: "NAME", Direction: "ASC" }] })
    const search = h.client.watchQuery<any>(compiled.operations.SearchItems!, { Search: "a" })
    const agg = h.client.watchQuery<any>(compiled.operations.AggregateItems!, {})
    const nested = h.client.watchQuery<any>(compiled.operations.NestedItems!, { Id: "v1" })
    const followed = h.client.watchQuery<any>(compiled.operations.FollowedItems!, {})
    const legacyArtifact = { ...compiled.operations.CountItems!, listDeps: undefined }
    const legacy = h.client.watchQuery<any>(legacyArtifact, { Where: { Status: { Eq: "OPEN" } } })

    const all = [uncarried, relFilter, legacyOrder, search, agg, nested, followed, legacy]
    for (const q of all) q.open()
    await h.clock.tick()

    const before = {
      ListItems: h.reads("ListItems"),
      LegacyOrderItems: h.reads("LegacyOrderItems"),
      SearchItems: h.reads("SearchItems"),
      AggregateItems: h.reads("AggregateItems"),
      NestedItems: h.reads("NestedItems"),
      FollowedItems: h.reads("FollowedItems"),
      CountItems: h.reads("CountItems"),
    }

    const hb = makeItem("i1", { Name: "Alpha", Status: "OPEN", Priority: "HIGH", HeartbeatAt: "2026-12-08T00:05:00Z", RecordVersion: 2 })
    h.records.set("i1", hb)
    h.emit(hb)
    await h.clock.tick(2500)

    expect(h.reads("ListItems")).toBe(before.ListItems + 2)
    expect(h.reads("LegacyOrderItems")).toBe(before.LegacyOrderItems + 1)
    expect(h.reads("SearchItems")).toBe(before.SearchItems + 1)
    expect(h.reads("AggregateItems")).toBe(before.AggregateItems + 1)
    expect(h.reads("NestedItems")).toBe(before.NestedItems + 1)
    expect(h.reads("FollowedItems")).toBe(before.FollowedItems + 1)
    expect(h.reads("CountItems")).toBe(before.CountItems + 1)

    h.client.dispose()
  })

  it("re-reads when a local mutation updated a filtered field before the WebSocket event arrived, or during an optimistic layer", async () => {
    const h = makeHarness()
    const openList = h.client.watchQuery<any>(compiled.operations.ListItems!, { Page: { limit: 10 }, Where: { Status: { Eq: "OPEN" } } })
    const openCount = h.client.watchQuery<any>(compiled.operations.CountItems!, { Where: { Status: { Eq: "OPEN" } } })
    openList.open()
    openCount.open()
    await h.clock.tick()
    expect(h.reads("ListItems")).toBe(1)
    expect(h.reads("CountItems")).toBe(1)

    // Local HTTP mutation updates i1.Status to CLOSED in the store BEFORE the WS event arrives.
    await h.client.mutate(compiled.operations.UpdateItemStatus!, { Id: "i1", Status: "CLOSED" })
    // Now WS echo arrives with the exact same fields already in the store.
    h.emit(h.records.get("i1")!)
    await h.clock.tick(2500)

    expect(h.reads("ListItems")).toBe(2)
    expect(h.reads("CountItems")).toBe(2)
    expect(openCount.getState().data.Items.PageInfo.TotalCount).toBe(0)

    // Optimistic layer active disables skip safely.
    const allList = h.client.watchQuery<any>(compiled.operations.ListItems!, { Page: { limit: 10 } })
    allList.open()
    await h.clock.tick()
    const beforeAll = h.reads("ListItems")
    const layer = h.client.store.optimistic(() => {
      const rec = h.client.store.get(encodeNodeId("Item", ["i1"]))!
      h.client.store.setField(rec, "HeartbeatAt", "optimistic")
    })
    h.emit(makeItem("i1", { Name: "Alpha", Status: "CLOSED", Priority: "HIGH", HeartbeatAt: "2026-12-08T00:09:00Z", RecordVersion: 5 }))
    h.client.store.rollback(layer)
    await h.clock.tick(2500)
    expect(h.reads("ListItems")).toBeGreaterThan(beforeAll)

    h.client.dispose()
  })

  it("re-reads when a filtered field changes while a list read is in flight, and when a record was restored from persistence", async () => {
    const h = makeHarness()
    const openList = h.client.watchQuery<any>(compiled.operations.ListItems!, { Page: { limit: 10 }, Where: { Status: { Eq: "OPEN" } } })
    let release!: () => void
    h.setGate(new Promise<void>((r) => { release = r }))
    openList.open()
    await h.clock.tick(0)
    // Mutation commits while openList's initial read is in flight.
    await h.client.mutate(compiled.operations.UpdateItemStatus!, { Id: "i1", Status: "CLOSED" })
    h.setGate(undefined)
    release()
    await h.clock.tick(10)
    // Incoming WS event after the racy read must not be skipped.
    h.emit(makeItem("i1", { Name: "Alpha", Status: "CLOSED", Priority: "HIGH", HeartbeatAt: "2026-12-08T00:10:00Z", RecordVersion: 3 }))
    await h.clock.tick(2500)
    expect(h.reads("ListItems")).toBe(2)
    h.client.dispose()

    // Restored record cannot skip.
    const h2 = makeHarness()
    const id = encodeNodeId("Item", ["i1"])
    h2.client.store.restore([{ id, typename: "Item", fields: [["Id", "i1"], ["Name", "Alpha"], ["Status", "OPEN"], ["Priority", "HIGH"], ["Archived", false], ["HeartbeatAt", "t0"], ["RecordVersion", 1]] }])
    expect(h2.client.store.isRestored(id)).toBe(true)
    const q = h2.client.watchQuery<any>(compiled.operations.ListItems!, { Page: { limit: 10 } }, { policy: "store-or-network" })
    let release2!: () => void
    h2.setGate(new Promise<void>((r) => { release2 = r }))
    q.open()
    await h2.clock.tick(0)
    // Still restored before initial read finishes; event must schedule re-read (not skip).
    h2.emit(makeItem("i1", { Name: "Alpha", Status: "OPEN", Priority: "HIGH", HeartbeatAt: "t1", RecordVersion: 2 }))
    h2.setGate(undefined)
    release2()
    await h2.clock.tick(2500)
    expect(h2.reads("ListItems")).toBe(2)
    h2.client.dispose()
  })

  it("handles liveReread on a list query accurately: re-reads for held records, skips for non-held records when filter is clean", async () => {
    const h = makeHarness()
    const listAll = h.client.watchQuery<any>(compiled.operations.ListItems!, { Page: { limit: 10 } })
    const openWithVendor = h.client.watchQuery<any>(compiled.operations.ListWithVendor!, { Where: { Status: { Eq: "OPEN" } } })
    listAll.open()
    openWithVendor.open()
    await h.clock.tick()
    expect(h.reads("ListWithVendor")).toBe(1)

    // i2 is held by listAll (CLOSED), NOT held by openWithVendor (OPEN); Status unchanged -> openWithVendor skips!
    const hb2 = makeItem("i2", { Name: "Beta", Status: "CLOSED", Priority: "NORMAL", HeartbeatAt: "2026-12-08T00:03:00Z", RecordVersion: 2 })
    h.records.set("i2", hb2)
    h.emit(hb2)
    await h.clock.tick(2500)
    expect(h.reads("ListWithVendor")).toBe(1)

    // i1 IS held by openWithVendor (which selects Vendor relation -> liveReread) -> openWithVendor re-reads!
    const hb1 = makeItem("i1", { Name: "Alpha", Status: "OPEN", Priority: "HIGH", HeartbeatAt: "2026-12-08T00:03:00Z", RecordVersion: 2 })
    h.records.set("i1", hb1)
    h.emit(hb1)
    await h.clock.tick(2500)
    expect(h.reads("ListWithVendor")).toBe(2)
    h.client.dispose()
  })

  it("works with camelCase where/orderBy/and/or/not and camelCase Changed streams", async () => {
    const camelSchema = buildSchema(`
      enum SortDirection { ASC DESC }
      input StringFilter { eq: String }
      input ItemKeyInput { id: ID! }
      input ItemWhereInput { and: [ItemWhereInput!] or: [ItemWhereInput!] not: ItemWhereInput status: StringFilter }
      input ItemOrderByInput { name: SortDirection }
      input PageInput { limit: Int after: String includeTotalCount: Boolean }
      type Item { id: ID! name: String! status: String! heartbeatAt: String! }
      type PageInfo { totalCount: Int! hasNextPage: Boolean! endCursor: String }
      type ItemEdge { node: Item! cursor: String! }
      type ItemConnection { edges: [ItemEdge!]! pageInfo: PageInfo! }
      type Query { items(where: ItemWhereInput, orderBy: [ItemOrderByInput!], page: PageInput): ItemConnection! }
      type Subscription { itemChanged(keys: [ItemKeyInput!]): ItemChangedEvent! }
      type ItemChangedEvent { action: String! item: Item }
    `)
    const c = compile(
      camelSchema,
      [
        `fragment Row on Item @live { name status heartbeatAt }`,
        `query CamelList($where: ItemWhereInput, $orderBy: [ItemOrderByInput!]) {
          items(where: $where, orderBy: $orderBy, page: { limit: 10 }) { edges { node { ...Row } } pageInfo { totalCount } }
        }`,
      ],
      { keys: { Item: ["id"] }, connection: { edges: "edges", node: "node", pageInfo: "pageInfo", hasNextPage: "hasNextPage", endCursor: "endCursor", cursor: "cursor", paging: ["page"] } }
    )
    expect(c.operations.CamelList!.listDeps?.Item?.[0]?.combinators).toEqual(["and", "not", "or"])
    const clock = createTestClock()
    const streams = createMockStreams()
    let reads = 0
    let row = { __typename: "Item", id: "1", name: "A", status: "open", heartbeatAt: "t1" }
    const network = createMockNetwork({
      respond: () => {
        reads++
        return { data: { items: { __typename: "ItemConnection", edges: [{ __typename: "ItemEdge", cursor: "1", node: row }], pageInfo: { __typename: "PageInfo", totalCount: 1, hasNextPage: false, endCursor: "1" } } } }
      },
    })
    const client = createClient({
      network,
      store: clock.store,
      live: { ...clock.live, artifacts: c.live, subscribe: streams.subscribe, debounceMs: 0, settleMs: false, onDiagnostic: null },
    })
    const q = client.watchQuery(c.operations.CamelList!, { where: { and: [{ status: { eq: "open" } }] }, orderBy: [{ name: "ASC" }] })
    q.open()
    await clock.tick()
    expect(reads).toBe(1)

    // Heartbeat skips re-read
    row = { ...row, heartbeatAt: "t2" }
    streams.one("LiveItem").next({ data: { itemChanged: { __typename: "ItemChangedEvent", action: "UPDATED", item: row } } })
    await clock.tick(2500)
    expect(reads).toBe(1)

    // Status change triggers re-read
    row = { ...row, status: "closed" }
    streams.one("LiveItem").next({ data: { itemChanged: { __typename: "ItemChangedEvent", action: "UPDATED", item: row } } })
    await clock.tick(2500)
    expect(reads).toBe(2)
    client.dispose()
  })

  it("supports live.listReread: 'always' and per-query listReread / minRereadMs on watchQuery, loadQuery, useQuery, and usePagedQuery", async () => {
    // 1. Client-wide listReread: "always" restores pre-alpha.16 behavior; per-query "affected" can opt back in.
    const hAlways = makeHarness({ listReread: "always" })
    const qDefault = hAlways.client.watchQuery<any>(compiled.operations.ListItems!, { Page: { limit: 10 } })
    const qAffected = hAlways.client.watchQuery<any>(compiled.operations.CountItems!, { Where: { Status: { Eq: "OPEN" } } }, { listReread: "affected" })
    qDefault.open()
    qAffected.open()
    await hAlways.clock.tick()
    const hb = makeItem("i1", { Name: "Alpha", Status: "OPEN", Priority: "HIGH", HeartbeatAt: "t2", RecordVersion: 2 })
    hAlways.records.set("i1", hb)
    hAlways.emit(hb)
    await hAlways.clock.tick(2500)
    expect(hAlways.reads("ListItems")).toBe(2)
    expect(hAlways.reads("CountItems")).toBe(1)
    hAlways.client.dispose()

    // 2. Shared query handles: "always" wins over "affected", shortest minRereadMs wins & reschedules, closing restores defaults.
    const h = makeHarness({ minRereadMs: 2000 })
    const slow = h.client.watchQuery<any>(compiled.operations.CountItems!, { Where: { Status: { Eq: "OPEN" } } }, { minRereadMs: 10_000 })
    slow.open()
    await h.clock.tick()
    expect(h.reads("CountItems")).toBe(1)

    // First CREATED triggers immediate read (rereadAt was -Infinity), second CREATED waits 10s.
    h.emit(makeItem("i3", { Status: "OPEN" }), { action: "CREATED" })
    await h.clock.tick(1)
    expect(h.reads("CountItems")).toBe(2)
    h.emit(makeItem("i4", { Status: "OPEN" }), { action: "CREATED" })
    await h.clock.tick(4000)
    expect(h.reads("CountItems")).toBe(2)

    // Opening a second handle with shorter minRereadMs: 3000 reschedules immediately (4000ms already elapsed >= 3000ms).
    const fast = h.client.watchQuery<any>(compiled.operations.CountItems!, { Where: { Status: { Eq: "OPEN" } } }, { minRereadMs: 3000, listReread: "always" })
    fast.open()
    await h.clock.tick(1)
    expect(h.reads("CountItems")).toBe(3)

    // With fast ("always") open, heartbeat triggers re-read (after 3s).
    const listAll = h.client.watchQuery<any>(compiled.operations.ListItems!, { Page: { limit: 10 } })
    listAll.open()
    await h.clock.tick()
    const hb2 = makeItem("i1", { Name: "Alpha", Status: "OPEN", Priority: "HIGH", HeartbeatAt: "t3", RecordVersion: 3 })
    h.records.set("i1", hb2)
    h.emit(hb2)
    await h.clock.tick(3000)
    expect(h.reads("CountItems")).toBe(4)

    // Closing fast restores slow's "affected" policy and 10s minRereadMs.
    fast.close()
    const hb3 = makeItem("i1", { Name: "Alpha", Status: "OPEN", Priority: "HIGH", HeartbeatAt: "t4", RecordVersion: 4 })
    h.records.set("i1", hb3)
    h.emit(hb3)
    await h.clock.tick(12_000)
    expect(h.reads("CountItems")).toBe(4)

    // loadQuery forwards minRereadMs and listReread.
    const loaded = h.client.loadQuery(compiled.operations.CountItems!, { Where: { Priority: { Eq: "HIGH" } } }, { minRereadMs: 8000, listReread: "always" })
    await loaded.ready
    const beforeLoaded = h.reads("CountItems")
    h.emit(makeItem("i1", { Name: "Alpha", Status: "OPEN", Priority: "HIGH", HeartbeatAt: "t5", RecordVersion: 5 }))
    await h.clock.tick(1)
    expect(h.reads("CountItems")).toBe(beforeLoaded + 1)
    h.emit(makeItem("i1", { Name: "Alpha", Status: "OPEN", Priority: "HIGH", HeartbeatAt: "t6", RecordVersion: 6 }))
    await h.clock.tick(5000)
    expect(h.reads("CountItems")).toBe(beforeLoaded + 1)
    await h.clock.tick(3000)
    expect(h.reads("CountItems")).toBe(beforeLoaded + 2)

    // Disposing cancels pending per-query timers cleanly (first CREATED fires immediately for slow, second is queued).
    h.emit(makeItem("i5", { Status: "OPEN" }), { action: "CREATED" })
    const beforeDispose = h.reads("CountItems")
    h.emit(makeItem("i6", { Status: "OPEN" }), { action: "CREATED" })
    loaded.dispose()
    slow.close()
    listAll.close()
    h.client.dispose()
    await h.clock.tick(20_000)
    expect(h.reads("CountItems")).toBe(beforeDispose)
  })

  it("wires minRereadMs and listReread through React useQuery and usePagedQuery", async () => {
    const h = makeHarness({ minRereadMs: 2000 })
    function View() {
      useQuery(compiled.operations.ListItems!, { Page: { limit: 10 } }, { listReread: "affected" })
      useQuery(compiled.operations.CountItems!, { Where: { Status: { Eq: "OPEN" } } }, { minRereadMs: 7000, listReread: "always" })
      usePagedQuery(compiled.operations.PagedItems!, { Page: { Limit: 10, Offset: 0 } }, { minRereadMs: 6000 })
      return null
    }
    render(<ClientProvider client={h.client}><View /></ClientProvider>)
    await act(async () => { await h.clock.tick(10) })
    expect(h.reads("ListItems")).toBe(1)
    expect(h.reads("CountItems")).toBe(1)
    expect(h.reads("PagedItems")).toBe(1)

    // Heartbeat: ListItems & PagedItems skip; CountItems ("always") re-reads once then respects 7000ms minRereadMs.
    await act(async () => {
      h.emit(makeItem("i1", { Name: "Alpha", Status: "OPEN", Priority: "HIGH", HeartbeatAt: "t2", RecordVersion: 2 }))
      await h.clock.tick(10)
    })
    expect(h.reads("ListItems")).toBe(1)
    expect(h.reads("PagedItems")).toBe(1)
    expect(h.reads("CountItems")).toBe(2)

    await act(async () => {
      h.emit(makeItem("i1", { Name: "Alpha", Status: "OPEN", Priority: "HIGH", HeartbeatAt: "t3", RecordVersion: 3 }))
      await h.clock.tick(4000)
    })
    expect(h.reads("CountItems")).toBe(2)
    await act(async () => { await h.clock.tick(3000) })
    expect(h.reads("CountItems")).toBe(3)
    expect(h.reads("ListItems")).toBe(1)
    expect(h.reads("PagedItems")).toBe(1)

    // CREATED respects PagedItems minRereadMs: 6000.
    await act(async () => {
      h.emit(makeItem("i3", { Status: "OPEN" }), { action: "CREATED" })
      await h.clock.tick(10)
    })
    expect(h.reads("PagedItems")).toBe(2)
    await act(async () => {
      h.emit(makeItem("i4", { Status: "OPEN" }), { action: "CREATED" })
      await h.clock.tick(3000)
    })
    expect(h.reads("PagedItems")).toBe(2)
    await act(async () => { await h.clock.tick(3000) })
    expect(h.reads("PagedItems")).toBe(3)

    h.client.dispose()
  })
})
