import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildSchema } from "graphql"
import { afterEach, describe, expect, it, vi } from "vitest"
import { compile, generate, type GraphqlClientMetadata } from "../src/compiler/index.js"
import { createClient, readFragment } from "../src/client.js"
import { installRelationBatching } from "../src/relations.js"
import { lifetimeTime } from "../src/store/lifetime.js"
import { Store } from "../src/store/store.js"

describe("#372 aggregate_source = true", () => {
  it("resolves aggregate source entity from SourceEntity / sourceEntity without relying on input matching", () => {
    const pascal = buildSchema(`
      type Widget { Id: ID! Name: String! }
      type Value { Field: String Value: String }
      type WidgetAggregateResultRow { Groups: [Value!]! Metrics: [Value!]! SourceEntity: Widget }
      type Query { CustomAggregate: [WidgetAggregateResultRow!]! }
      type Event { Action: String! Widget: Widget }
      type Subscription { WidgetChanged: Event! }
    `)
    const docs = [
      `fragment Row on Widget @live { Name }`,
      `query Summary { CustomAggregate { Metrics { Field Value } } }`,
    ]
    expect(compile(pascal, docs).operations.Summary!.lists).toEqual(["Widget"])
    // Still respects live opt-in: without a @live fragment on Widget, lists stays empty.
    expect(compile(pascal, [docs[1]!]).operations.Summary!.lists).toEqual([])

    const camel = buildSchema(`
      type Widget { Id: ID! Name: String! }
      type Value { field: String value: String }
      type WidgetAggregateResultRow { groups: [Value!]! metrics: [Value!]! sourceEntity: Widget }
      type Query { customAggregate: [WidgetAggregateResultRow!]! }
      type Event { Action: String! Widget: Widget }
      type Subscription { WidgetChanged: Event! }
    `)
    const camelDocs = [
      `fragment Row on Widget @live { Name }`,
      `query Summary { customAggregate { metrics { field value } } }`,
    ]
    expect(compile(camel, camelDocs).operations.Summary!.lists).toEqual(["Widget"])
  })
})

describe("#670 unix-milliseconds and sqlite-utc fractional seconds", () => {
  afterEach(() => vi.useRealTimers())

  it.each([
    [1700000000123, "unix-milliseconds", 1700000000123],
    ["1700000000456", "unix-milliseconds", 1700000000456],
    ["-500", "unix-milliseconds", -500],
    [8.65e15, "unix-milliseconds", null],
    [Number.NaN, "unix-milliseconds", null],
    [Number.POSITIVE_INFINITY, "unix-milliseconds", null],
    ["not-a-number", "unix-milliseconds", null],
    ["2026-01-01 00:00:00", "sqlite-utc", 1767225600000],
    ["2026-01-01 00:00:00.123", "sqlite-utc", 1767225600123],
    ["2026-01-01 00:00:00.5", "sqlite-utc", 1767225600500],
    ["2026-01-01 00:00:00.123456", "sqlite-utc", 1767225600123],
    ["2026-01-01 00:00:00.", "sqlite-utc", null],
    ["2026-02-30 00:00:00.123", "sqlite-utc", null],
    ["2026-01-01T00:00:00.123", "sqlite-utc", null],
    ["2026-01-01 00:00:00.123Z", "sqlite-utc", null],
  ] as const)("parses %s as %s -> %s", (value, format, expected) => {
    expect(lifetimeTime(value, format)).toBe(expected)
  })

  it("expires records with unix-milliseconds and sqlite-utc fractional seconds in Store", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1767225600000)
    const store = new Store({
      lifetimes: {
        Token: { field: "ExpiresMs", format: "unix-milliseconds" },
        Session: { field: "ExpiresText", format: "sqlite-utc" },
      },
    })
    const t = store.getOrCreate("t1", "Token")
    store.setField(t, "ExpiresMs", 1767225600250)
    const s = store.getOrCreate("s1", "Session")
    store.setField(s, "ExpiresText", "2026-01-01 00:00:00.500")
    store.publish()
    expect(store.lifetime("t1")).toBe("valid")
    expect(store.lifetime("s1")).toBe("valid")
    await vi.advanceTimersByTimeAsync(250)
    expect(store.lifetime("t1")).toBe("expired")
    expect(store.lifetime("s1")).toBe("valid")
    await vi.advanceTimersByTimeAsync(250)
    expect(store.lifetime("s1")).toBe("expired")
    store.dispose()
  })
})

describe("#340, #670, #672 GraphqlClientMetadata v1", () => {
  const schema = buildSchema(`
    type Query {
      Tickets: [Ticket!]!
      Vendors(Where: VendorWhereInput, Page: PageInput): VendorConnection!
      Tokens: [Token!]!
    }
    type Subscription {
      TicketChanged(Keys: [String!]): TicketChangedEvent!
    }
    type TicketChangedEvent { Action: String! Ticket: Ticket }
    type Ticket {
      Id: String!
      Title: String!
      ComputedSummary: String!
      RecordVersion: Int!
      VendorId: String
      Vendor: Vendor
      Audit: Vendor
      Hidden: Vendor
      Unfilterable: Vendor
    }
    type Vendor { Id: String! Name: String! }
    type VendorConnection { Edges: [VendorEdge!]! }
    type VendorEdge { Node: Vendor! }
    input VendorWhereInput { Id: StringFilter }
    input StringFilter { InList: [String!] }
    input PageInput { Limit: Int }
    type Token { Id: String! ExpiresAt: String! }
  `)

  const metadata: GraphqlClientMetadata = {
    version: 1,
    entities: [
      {
        entity_name: "Ticket",
        changed_stream: {
          root_field: "TicketChanged",
          carried_fields: ["Id", "Title", "RecordVersion", "VendorId"],
          identity_carried: true,
          started_signal: false,
        },
        relationships: [
          {
            field_name: "Vendor",
            target: "Vendor",
            key_mapping: { mode: "batchable", source_fields: ["VendorId"], target_fields: ["Id"], target_filterable: true },
          },
          {
            field_name: "Audit",
            target: "Vendor",
            key_mapping: { mode: "not_batchable", reason: "computed link" },
          },
          {
            field_name: "Hidden",
            target: "Vendor",
            key_mapping: { mode: "no_exposed_key" },
          },
          {
            field_name: "Unfilterable",
            target: "Vendor",
            key_mapping: { mode: "batchable", source_fields: ["VendorId"], target_fields: ["Id"], target_filterable: false },
          },
        ],
      },
      {
        entity_name: "Token",
        lifetime: { field: "ExpiresAt", encoding: "unix_milliseconds" },
      },
    ],
  }

  it("restricts live full projection to carried_fields so computed scalars never enter the stream", () => {
    const warnings: string[] = []
    const compiled = compile(
      schema,
      [`fragment Row on Ticket @live { Title ComputedSummary }`, `query Page { Tickets { ...Row } }`],
      { clientMetadata: metadata, onWarning: (m) => warnings.push(m) }
    )
    const live = compiled.live.Ticket!
    expect(live.operation.text).toContain("Title")
    expect(live.operation.text).toContain("RecordVersion")
    expect(live.operation.text).not.toContain("ComputedSummary")
    expect(live.rereadFragments).toEqual(["Row"])
    expect(compiled.operations.Page!.liveReread).toEqual(["Ticket"])
    expect(warnings).toContain("Fragment Row: stream excludes Ticket.ComputedSummary")

    // Without clientMetadata, ComputedSummary stays in the full projection (backwards compatibility).
    const without = compile(schema, [`fragment Row on Ticket @live { Title ComputedSummary }`, `query Page { Tickets { ...Row } }`])
    expect(without.live.Ticket!.operation.text).toContain("ComputedSummary")
  })

  it("auto-populates lifetimes from clientMetadata across all 4 encodings and lets options.lifetimes override", () => {
    const compiled = compile(schema, [`query AllTokens { Tokens { Id } }`], { clientMetadata: metadata })
    expect(compiled.operations.AllTokens!.text).toContain("ExpiresAt")
    expect(compiled.operations.AllTokens!.lifetimes).toEqual({ Token: { field: "ExpiresAt", format: "unix-milliseconds" } })

    // Explicit options.lifetimes overrides metadata.
    const overridden = compile(schema, [`query AllTokens { Tokens { Id } }`], {
      clientMetadata: metadata,
      lifetimes: { Token: { field: "ExpiresAt", format: "rfc3339" } },
    })
    expect(overridden.operations.AllTokens!.lifetimes).toEqual({ Token: { field: "ExpiresAt", format: "rfc3339" } })

    // Verify all 4 encoding mappings via array clientMetadata merge.
    for (const [encoding, expected] of [
      ["rfc3339_utc", "rfc3339"],
      ["unix_seconds", "unix-seconds"],
      ["unix_milliseconds", "unix-milliseconds"],
      ["sqlite_utc_text", "sqlite-utc"],
    ] as const) {
      const m: GraphqlClientMetadata = { version: 1, entities: [{ entity_name: "Token", lifetime: { field: "ExpiresAt", encoding } }] }
      const c = compile(schema, [`query AllTokens { Tokens { Id } }`], { clientMetadata: [m] })
      expect(c.operations.AllTokens!.lifetimes).toEqual({ Token: { field: "ExpiresAt", format: expected } })
    }
  })

  it("validates @batch against relationship metadata and derives omitted foreignKey / key end-to-end", async () => {
    // Rejects not_batchable, no_exposed_key, and target_filterable: false.
    expect(() => compile(schema, [
      `fragment R on Ticket { Audit @batch(foreignKey: "VendorId", root: "Vendors", key: "Id") { Name } }`,
      `query Q { Tickets { ...R } }`,
    ], { clientMetadata: metadata })).toThrow(/not batchable.*computed link/)

    expect(() => compile(schema, [
      `fragment R on Ticket { Hidden @batch(foreignKey: "VendorId", root: "Vendors", key: "Id") { Name } }`,
      `query Q { Tickets { ...R } }`,
    ], { clientMetadata: metadata })).toThrow(/no_exposed_key/)

    expect(() => compile(schema, [
      `fragment R on Ticket { Unfilterable @batch(foreignKey: "VendorId", root: "Vendors", key: "Id") { Name } }`,
      `query Q { Tickets { ...R } }`,
    ], { clientMetadata: metadata })).toThrow(/target_filterable/)

    // Without clientMetadata, omitting foreignKey or key still fails.
    expect(() => compile(schema, [
      `fragment R on Ticket { Vendor @batch(root: "Vendors") { Name } }`,
      `query Q { Tickets { ...R } }`,
    ])).toThrow(/requires literal foreignKey/)

    // With clientMetadata, omitting foreignKey and/or key derives them cleanly and auto-selects VendorId in query & live stream!
    const compiled = compile(schema, [
      `fragment Badge on Vendor { Name }`,
      `fragment Row on Ticket @live { Title Vendor @batch(root: "Vendors") { ...Badge } }`,
      `query Rows { Tickets { ...Row } }`,
    ], { clientMetadata: metadata })
    expect(compiled.operations.Rows!.text).toContain("VendorId")
    expect(compiled.operations.Rows!.text).not.toContain("Vendor {")
    expect(compiled.live.Ticket!.operation.text).toContain("VendorId")

    // Verify end-to-end runtime batching works with the derived foreignKey & key.
    const client = createClient({
      network: {
        execute: async (req) => {
          if (req.name === "Rows") return { data: { Tickets: [{ __typename: "Ticket", Id: "t1", Title: "hi", RecordVersion: 1, VendorId: "v1" }] } }
          return { data: { Vendors: { __typename: "VendorConnection", Edges: [{ __typename: "VendorEdge", Node: { __typename: "Vendor", Id: "v1", Name: "Acme" } }] } } }
        },
      },
    })
    installRelationBatching(client, { withoutDocument: "read" })
    const res = await client.execute(compiled.operations.Rows!, {})
    const ref = (res.snapshot.data as { Tickets: unknown[] }).Tickets[0]
    readFragment(compiled.fragments.Row!, ref)
    await new Promise((r) => setTimeout(r, 20))
    const row = readFragment<{ Vendor: { status: string; data?: unknown } }>(compiled.fragments.Row!, ref)
    expect(row.Vendor.status).toBe("ready")
    expect(readFragment<{ Name: string }>(compiled.fragments.Badge!, row.Vendor.data)).toMatchObject({ Name: "Acme" })
    client.dispose()
  })

  it("rejects malformed or unsupported clientMetadata versions and supports file paths in generate & CLI", () => {
    expect(() => compile(schema, [`query Q { Tokens { Id } }`], { clientMetadata: { version: 2, entities: [] } as unknown as GraphqlClientMetadata })).toThrow(/unsupported version 2/)

    const dir = mkdtempSync(join(tmpdir(), "graphql-orm-client-meta-"))
    try {
      const metaPath = join(dir, "metadata.json")
      writeFileSync(metaPath, JSON.stringify(metadata))
      const code = generate(schema, [`query AllTokens { Tokens { Id } }`], { clientMetadata: metaPath, importFrom: "x" })
      expect(code).toContain("unix-milliseconds")

      // CLI config JSON with relative clientMetadata path
      mkdirSync(join(dir, "src"), { recursive: true })
      writeFileSync(join(dir, "schema.graphql"), `
        type Query { Tokens: [Token!]! }
        type Token { Id: String! ExpiresAt: String! }
      `)
      writeFileSync(join(dir, "src", "tokens.ts"), `const Q = graphql(\`query AllTokens { Tokens { Id } }\`)`)
      writeFileSync(join(dir, "graphql-orm-client.config.json"), JSON.stringify({
        schema: "schema.graphql",
        documents: ["src"],
        out: "src/generated.ts",
        clientMetadata: ["metadata.json"],
      }))
      const out = execFileSync(process.execPath, ["bin/graphql-orm-client.mjs", "generate", "--config", join(dir, "graphql-orm-client.config.json")], { encoding: "utf8" })
      expect(out).toContain("Wrote src/generated.ts")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
